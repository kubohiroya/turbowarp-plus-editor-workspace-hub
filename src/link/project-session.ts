// SPDX-License-Identifier: MPL-2.0
//
// VM ごとのプロジェクトの記録（詳細設計 4.2・5.5）。読み込みと同定の変化を hub に伝え、
// 保存の印（`saved`）の写しを持つ。記録は VM をキーにした WeakMap に持ち、口の付け直し（言語の切り替え）では消さない。
//
// - `PROJECT_LOADED` で前のプロジェクトを閉じ、新しいプロジェクトを開く（`loadSeq` を1進める）。
// - GUI の状態が変わったら同定の材料を読み直す。ファイルかフォルダのハンドルが新しく現れたときだけ `updateIdentity`
//   を呼ぶ（URL の ID の変化は次の読み込みの前触れなので、読み込みで扱う）。直前に別のファイルへの保存を確定して
//   いれば理由は `saved-as`、そうでなければ `late`。
// - 段階2（10.4・10.11）：開いたプロジェクトと届いたイベントを共有の始まり（share.ts）へ渡す。共有中は、
//   ほかのタブの保存で基点を進める（中身が同じなので競合にしない）。正本の読み込み直しの PROJECT_LOADED は無視する。

import type {IdentityKind, OpenProjectAnswer, ProjectEvent, ProjectIdentity, ProjectKey, SaveMark} from '../types.ts';
import type {HubLink, LinkedProject} from './hub-link.ts';

/** The part of scratch-vm the session listens to (`vm.runtime` emits PROJECT_LOADED). */
export interface VmLike {
    runtime: {
        on(event: 'PROJECT_LOADED', listener: () => void): unknown;
        off?(event: 'PROJECT_LOADED', listener: () => void): unknown;
        removeListener?(event: 'PROJECT_LOADED', listener: () => void): unknown;
    };
}

/** Reads of the GUI state Plus Editor passes (8.2). */
export interface ProjectSessionReads {
    readFileHandle(): FileSystemFileHandle | null;
    readFolderHandle(): FileSystemDirectoryHandle | null;
    readUrlProjectId(): string | null;
    readTitle(): string | undefined;
    subscribe(listener: () => void): () => void;
}

/** The tab's record of the project its VM has loaded. */
export interface SessionRecord {
    key: ProjectKey;
    kind: IdentityKind;
    identity: ProjectIdentity;
    loadSeq: number;
    /** The save generation this tab's content starts from (4.3). */
    baseSaveSeq: number;
    /** The newest save generation this tab has heard of (its copy of the hub's `saveSeq`). */
    knownSaveSeq: number;
    lastSave: SaveMark | null;
    /** True when another tab saved after this tab's base: a save would conflict. */
    stale: boolean;
}

export interface ProjectSession {
    current(): SessionRecord | null;
    /** After this tab's own save was committed and recorded at `saveSeq`. */
    markSaved(mark: SaveMark): void;
}

export interface ProjectSessionAttachment {
    readonly session: ProjectSession;
    /** Stops listening. Does not close the project (a language switch attaches again, 5.5). */
    detach(): void;
}

/** Stage 2: how the session hands its project to sharing (share.ts), set by `installWorkspaceHub`. */
export interface ProjectSessionStage2 {
    /** A project was opened for a load. */
    loaded(project: LinkedProject, kind: IdentityKind): void;
    /** The tab saved over a file other tabs have open: `key` is its project now, but the contents differ. */
    apart(key: ProjectKey): void;
    /** The project's events, after the session took what it needs. */
    events(events: ProjectEvent[]): void;
    /** True while `key` is shared with other tabs (10.11). */
    shared(key: ProjectKey): boolean;
    /** The canon version this tab has applied of `key`; undefined when it does not share it. */
    appliedVersion(key: ProjectKey): number | undefined;
    /** True while the canon is being loaded into the VM: its PROJECT_LOADED is not a new load. */
    replacing(): boolean;
}

/** What the save arbitration needs beyond the public session. */
export interface SessionInternals extends ProjectSession {
    readonly link: HubLink | null;
    readonly reads: ProjectSessionReads | null;
    /** A save to another file was committed and recorded on `recordKey`: the next handle change is a Save As (4.2). */
    noteSavedAs(recordKey: ProjectKey): void;
    /** Stage 2: the canon version to send with `beginSave` while the project is shared (10.11). */
    appliedVersion(): number | undefined;
}

interface Loaded {
    project: LinkedProject;
    kind: IdentityKind;
    identity: ProjectIdentity;
    loadSeq: number;
    knownSaveSeq: number;
    lastSave: SaveMark | null;
}

const sessions = new WeakMap<object, Session>();
/** The attachment that listens to PROJECT_LOADED now, per session. */
const attachments = new WeakMap<Session, object>();

/** Reads the identity from the GUI state (4.1): the URL id only for a real project id and without a file or folder. */
export function readIdentity(reads: ProjectSessionReads): ProjectIdentity {
    const identity: ProjectIdentity = {};
    const fileHandle = reads.readFileHandle();
    const folderHandle = reads.readFolderHandle();
    const urlProjectId = reads.readUrlProjectId();
    if (fileHandle) identity.fileHandle = fileHandle;
    if (folderHandle) identity.folderHandle = folderHandle;
    if (!fileHandle && !folderHandle && urlProjectId && urlProjectId !== '0') identity.urlProjectId = String(urlProjectId);
    return identity;
}

class Session implements SessionInternals {
    link: HubLink | null = null;
    reads: ProjectSessionReads | null = null;
    stage2: ProjectSessionStage2 | null = null;
    #loadSeq = 0;
    #loaded: Loaded | null = null;
    /** Opening, closing and identity updates run one after another, in the order they happened. */
    #chain: Promise<unknown> = Promise.resolve();
    #savedAs: ProjectKey | null = null;

    current(): SessionRecord | null {
        const loaded = this.#loaded;
        if (!loaded) return null;
        const baseSaveSeq = loaded.project.baseSaveSeq;
        return {
            key: loaded.project.key, kind: loaded.kind, identity: loaded.identity, loadSeq: loaded.loadSeq, baseSaveSeq,
            knownSaveSeq: loaded.knownSaveSeq, lastSave: loaded.lastSave, stale: loaded.knownSaveSeq > baseSaveSeq
        };
    }

    markSaved(mark: SaveMark): void {
        const loaded = this.#loaded;
        if (!loaded) return;
        loaded.project.setBase(Math.max(loaded.project.baseSaveSeq, mark.saveSeq));
        if (mark.saveSeq >= loaded.knownSaveSeq) {
            loaded.knownSaveSeq = mark.saveSeq;
            loaded.lastSave = mark;
        }
    }

    noteSavedAs(recordKey: ProjectKey): void {
        this.#savedAs = recordKey;
    }

    appliedVersion(): number | undefined {
        const key = this.#loaded?.project.key;
        if (!key || !this.stage2?.shared(key)) return undefined;
        return this.stage2.appliedVersion(key);
    }

    readonly onLoaded = () => {
        const link = this.link;
        const reads = this.reads;
        if (!link || !reads) return;
        // 正本を読み込み直した（10.4）。同じプロジェクトのまま
        if (this.stage2?.replacing()) return;
        const loadSeq = ++this.#loadSeq;
        const identity = readIdentity(reads);
        const title = reads.readTitle();
        const previous = this.#loaded;
        this.#loaded = null;
        this.#savedAs = null;
        this.#run(async () => {
            if (previous) await previous.project.close();
            if (loadSeq !== this.#loadSeq || link.state().kind === 'alone') return;
            const request = title === undefined ? {identity, loadSeq} : {identity, loadSeq, title};
            const opened = await link.openProject(request, events => this.#onEvents(events), answer => this.#onReopen(answer));
            if (!opened.ok) return;
            if (loadSeq !== this.#loadSeq) {
                await opened.project.close();
                return;
            }
            const {answer} = opened.project;
            this.#loaded = {
                project: opened.project, kind: answer.kind, identity, loadSeq,
                knownSaveSeq: Math.max(answer.baseSaveSeq, answer.lastSave?.saveSeq ?? 0), lastSave: answer.lastSave
            };
            try {
                this.stage2?.loaded(opened.project, answer.kind);
            } catch {
                // 共有に失敗しても段階1の動きは続ける
            }
            // 開いている間に現れたハンドル（読み込みの直後に開く作品フォルダなど）を、ここで届ける
            this.onGuiChange();
        });
    };

    readonly onGuiChange = () => {
        const reads = this.reads;
        if (!reads || !this.#loaded) return;
        const identity = readIdentity(reads);
        const before = this.#loaded.identity;
        const appeared = (identity.fileHandle && identity.fileHandle !== before.fileHandle) ||
            (identity.folderHandle && identity.folderHandle !== before.folderHandle);
        if (!appeared) return;
        const loaded = this.#loaded;
        const reason = this.#savedAs ? 'saved-as' : 'late';
        this.#savedAs = null;
        loaded.identity = identity;
        this.#run(async () => {
            if (this.#loaded !== loaded) return;
            const before = loaded.project.key;
            const updated = await loaded.project.updateIdentity(identity, reason);
            if (!updated.ok || this.#loaded !== loaded) return;
            loaded.kind = updated.kind;
            this.#adopt(loaded, updated);
            if (updated.key === before) return;
            // 共有も移った先で始め直す。hub が `rekeyed` を送っていれば、共有の側は2度目を無視する（10.3）
            try {
                if (reason === 'saved-as' && updated.otherTabs > 0) this.stage2?.apart(updated.key);
                else this.stage2?.events([{type: 'rekeyed', key: before, to: updated.key}]);
            } catch {
                // 共有に失敗しても段階1の動きは続ける
            }
        });
    };

    #adopt(loaded: Loaded, answer: OpenProjectAnswer) {
        const latest = Math.max(answer.baseSaveSeq, answer.lastSave?.saveSeq ?? 0);
        if (latest >= loaded.knownSaveSeq || answer.key !== loaded.project.key) {
            loaded.knownSaveSeq = latest;
            loaded.lastSave = answer.lastSave ?? loaded.lastSave;
        }
    }

    #onReopen(answer: OpenProjectAnswer) {
        const loaded = this.#loaded;
        if (!loaded) return;
        // After a reconnect: the same key and base (4.1), or the key another tab opened the same file under.
        loaded.knownSaveSeq = Math.max(loaded.knownSaveSeq, answer.lastSave?.saveSeq ?? 0, answer.baseSaveSeq);
        if (answer.lastSave && answer.lastSave.saveSeq >= (loaded.lastSave?.saveSeq ?? 0)) loaded.lastSave = answer.lastSave;
    }

    #onEvents(events: ProjectEvent[]) {
        const loaded = this.#loaded;
        if (!loaded) return;
        for (const event of events) {
            // The link has already moved the project's key on `rekeyed`; only `saved` changes the record here.
            if (event.type === 'saved' && event.key === loaded.project.key && event.mark.saveSeq > loaded.knownSaveSeq) {
                loaded.knownSaveSeq = event.mark.saveSeq;
                loaded.lastSave = event.mark;
            }
            // 共有中は中身が同じなので、ほかのタブの保存を基点にする（10.11）。版のない保存は、正本と別の中身
            if (event.type === 'saved' && event.key === loaded.project.key && event.mark.version !== undefined &&
                this.stage2?.shared(event.key)) {
                loaded.project.setBase(Math.max(loaded.project.baseSaveSeq, event.mark.saveSeq));
            }
        }
        try {
            this.stage2?.events(events);
        } catch {
            // 共有の側の失敗で段階1の記録を止めない
        }
    }

    #run(step: () => Promise<void>) {
        this.#chain = this.#chain.then(step).catch(() => undefined);
    }
}

/** Attaches (or re-attaches) the session of `vm`. Projects are opened on PROJECT_LOADED (the hook is installed before the GUI loads one). */
export function attachProjectSession(vm: VmLike, link: HubLink, reads: ProjectSessionReads,
    stage2?: ProjectSessionStage2): ProjectSessionAttachment {
    let session = sessions.get(vm);
    if (!session) {
        session = new Session();
        sessions.set(vm, session);
    }
    session.link = link;
    session.reads = reads;
    if (stage2) session.stage2 = stage2;
    const attached = session;
    const off = () => {
        if (typeof vm.runtime.off === 'function') vm.runtime.off('PROJECT_LOADED', attached.onLoaded);
        else vm.runtime.removeListener?.('PROJECT_LOADED', attached.onLoaded);
    };
    // Attached again without a detach: listen once, not twice.
    off();
    vm.runtime.on('PROJECT_LOADED', attached.onLoaded);
    const unsubscribe = reads.subscribe(attached.onGuiChange);
    const token = {};
    attachments.set(attached, token);
    let detached = false;
    return {
        session: attached,
        detach() {
            if (detached) return;
            detached = true;
            unsubscribe();
            // A later attachment (attached before this one was detached) keeps listening.
            if (attachments.get(attached) !== token) return;
            attachments.delete(attached);
            off();
        }
    };
}

/** The session of `vm`, if one was attached in this document. */
export function projectSessionFor(vm: object): ProjectSession | undefined {
    return sessions.get(vm);
}

/** The session of `vm` with what the save arbitration needs. */
export function sessionInternals(vm: object): SessionInternals | undefined {
    return sessions.get(vm);
}
