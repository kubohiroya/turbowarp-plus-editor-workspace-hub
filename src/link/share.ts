// SPDX-License-Identifier: MPL-2.0
//
// 共有の始まり（詳細設計 10.3・10.4・10.11）。タブが読み込んだプロジェクトを hub の正本と結ぶ。
//
// - 正本がない（最初のタブ）：VM の内容を ID の最適化なしで書き出し（`vm.toJSON(undefined, {allowOptimization: false})`）、
//   `shareProject` で送る。アセットは Worker にないもの（`missingAssets`）だけ `putAsset` で送る。
// - `PROJECT_LOADED` は `vm.loadProject` が終わる前に届く。拡張ローダーは、終わるまで書き出しを `PROJECT_BUSY` で断るので、
//   断られなくなるまで待ってから書き出す。待つ間に別のプロジェクトを読み込んだら、待つのをやめる。
// - 正本があり、ほかのタブが開いている：自分の内容は捨て、正本を `replaceProject` で読み込み直す。未保存の印を
//   正本に合わせる（`setProjectChanged(unsaved)`）。読み込み直しの間は入力を止める（門の `reload`）。知らせを一度だけ出す。
// - 正本があり、開いているタブがない（作業コピー）：正本が最後の保存より新しいときだけ戻すかを尋ねる（D2）。
//   戻すなら正本を読み込み直す。戻さないなら `discardWorkingCopy` し、読み込んだ内容で最初のタブとしてやり直す。
// - 上限を超える（10.8）：共有しない。段階1の動き（保存の調停だけ）にし、一度だけ知らせる。後から開いたタブは、
//   正本が自分の上限を超えるときも共有しない。
// - hub がない（SharedWorker がない、単独）・`replaceProject` がない：共有しない。段階1の動き。
// - `rekeyed`（名前を付けて保存など）：移った先のプロジェクトに参加し直す。別のプロジェクトを読み込んだら、
//   前のプロジェクトを閉じ、権利を放す。
// - 保存（10.11）：`saved` の印の版が適用済みの版と等しければ、未保存の印を消す（`setProjectChanged(false)`）。
// - 後から開いたタブが受け取るのは最後のスナップショットと、その版（`snapshotVersion`）とキー。適用済みの版を
//   スナップショットの版にし、その後の記録は同期（sync.ts）が `catchUp` で反映する（10.4・10.7）。
// - 同期は `listen` で、始まりの結果と、プロジェクトのイベント（`ops` など）を受け取る。購読はタブとプロジェクトごとに
//   1つなので（3.4）、同期は project-session の購読を共に使う。
//
// 段階2の RPC は hub-link の口を通し、`Reflect.apply` だけで呼ぶ（IE 11 向けの変換、10.1・JN-12）。

import {applySettings, withSettings} from './settings.ts';
import type {
    AssetRecordV2, HubLimits, HubPortApiRoom, HubPortApiStage2, HubResult, IdentityKind, Md5Ext, ProjectEvent, ProjectKey, RequestId,
    ShareAnswer, TargetKey
} from '../types.ts';
import type {HubLink} from './hub-link.ts';
import type {EditGateHub, EditGateSignal} from './edit-gate.ts';
import type {RestoreChoice} from '../ui/restore-dialog.ts';
import {noticeWording, type NoticeCase} from '../ui/messages-stage2.ts';
import {expandPrimitives} from './edited-state.ts';
import type {ScratchVmLike} from './capture.ts';
import {normalizeLimits, projectJsonBytes} from './limits.ts';
import type {HubClock} from '../worker/hub-core.ts';

/** An asset as scratch-vm's `vm.assets` lists it. */
export interface VmAssetLike {
    assetId: string;
    dataFormat: string;
    assetType: {name: string};
    data: Uint8Array;
}

/** scratch-storage as the session uses it: what the VM has, and a cache for the canon's assets (10.4). */
export interface ShareStorageLike {
    get(assetId: string): unknown;
    cache(assetType: unknown, dataFormat: string, data: Uint8Array, assetId: string): unknown;
    AssetType: Record<string, unknown>;
}

/** The part of scratch-vm sharing reads. */
export interface ShareVm {
    toJSON(targetId?: string, options?: {allowOptimization?: boolean}): string;
    /** Every asset the loaded project uses. */
    readonly assets?: readonly VmAssetLike[];
    /** Its `storage` (ShareStorageLike) takes the canon's missing assets before the load; without it none are fetched. */
    readonly runtime?: object;
}

/** The stage 2 methods of the port, as the tab calls them (every call is a promise). */
export type Stage2Calls = {
    [M in keyof HubPortApiStage2]: (...args: Parameters<HubPortApiStage2[M]>) => Promise<Awaited<ReturnType<HubPortApiStage2[M]>>>;
};

const STAGE2_METHODS: (keyof HubPortApiStage2)[] = [
    'shareProject', 'discardWorkingCopy', 'applyOps', 'undo', 'snapshot', 'catchUp', 'missingAssets', 'putAsset', 'getAsset',
    'claimEdit', 'releaseEdit'
];
const ROOM_METHODS: (keyof HubPortApiRoom)[] = ['joinRoom', 'roomState', 'roomWelcome', 'roomRemove', 'roomAdopt', 'command', 'roomLink', 'roomProgress', 'takeTarget', 'giveTarget', 'dropWant', 'endRoom', 'roomOutbox', 'roomReceive'];

/** The stage 2 methods over hub-link: sent with `Reflect.apply`, waiting while it reconnects, as `link.call`. */
export function stage2Calls(link: HubLink): Stage2Calls {
    return callsOver(link, STAGE2_METHODS) as Stage2Calls;
}
/** The co-creation methods over hub-link. */
export const roomCalls = (link: HubLink) => callsOver(link, ROOM_METHODS) as unknown as HubPortApiRoom;

function callsOver(link: HubLink, methods: readonly string[]): Record<string, unknown> {
    const calls: Record<string, unknown> = {};
    for (const method of methods) {
        // スプレッドで呼ばない（IE 11 向けの変換で `.apply` になり、comlink が壊れる、10.1）
        calls[method] = function stage2Call() {
            return Reflect.apply(link.call, link, [method].concat(Array.prototype.slice.call(arguments)));
        };
    }
    return calls;
}

/** The gate's hub calls over hub-link; the right is also sent with the heartbeat (`editing`, 10.9). */
export function editGateHub(link: HubLink): EditGateHub {
    const calls = stage2Calls(link);
    return {
        async claimEdit(key, options) {
            const answer = options ? await calls.claimEdit(key, options) : await calls.claimEdit(key);
            if (answer.ok) link.setEditing(key, true);
            return answer;
        },
        async releaseEdit(key) {
            link.setEditing(key, false);
            await calls.releaseEdit(key);
        }
    };
}

/** The project the session shares: the one project-session opened. `close` lets the link forget it (JN-08). */
export interface ShareProject {
    key: ProjectKey;
    kind?: IdentityKind;
    close?(): Promise<void>;
    /** Do not share: this tab's contents are not those of the tabs that have the project open. */
    apart?: boolean;
}

export type ShareOutcome =
    | {kind: 'shared'; key: ProjectKey; created: boolean; version: number; targetKeys: TargetKey[]}
    /**
     * `no-hub`: no SharedWorker, or the link works alone. `no-replace-project`: Plus Editor did not pass it.
     * `too-large`: this tab's project.json, or the canon, is over this tab's limit. `failed`: the hub answered an error.
     * `overwrote`: the tab saved over a file that other tabs have open with other contents.
     */
    | {kind: 'alone'; key: ProjectKey | null; reason: 'no-hub' | 'no-replace-project' | 'too-large' | 'failed' | 'overwrote'};

export interface ShareSessionOptions {
    vm: ShareVm;
    /** Null when the tab works alone. */
    calls: Stage2Calls | null;
    /** False while the link works alone (read at each start); the session then does not share. */
    available?(): boolean;
    /** `installWorkspaceHub`'s `limits`; normalized with `normalizeLimits`. */
    limits?: Partial<HubLimits>;
    replaceProject?(projectJson: string): Promise<void>;
    setProjectChanged?(changed: boolean): void;
    /** The restore question (ui/restore-dialog.ts). */
    askRestore(info: {changedAt: number | null}): Promise<RestoreChoice>;
    /** workbench's `showNotice`, with the package's wording. */
    notice(message: string): void;
    locale(): string;
    /** The edit gate: the session sends `reload` while it loads the canon. */
    gate?: {update(signal: EditGateSignal): void};
    nextReqId(): RequestId;
    /** Times the retries while the project is still loading. */
    clock: Pick<HubClock, 'setTimeout'>;
    log(message: string, detail?: unknown): void;
}

/** A canon to load into the VM (a `reload` catch-up, 10.7). */
export interface CanonLoad {
    projectJson: string;
    version: number;
}

/** What the sync (sync.ts) hears from the session. */
export interface ShareListener {
    /** A start ended: shared, or alone. */
    started?(outcome: ShareOutcome): void;
    /** The project's events, after the session took what it needs (`ops` among them). */
    events?(events: ProjectEvent[]): void;
}

export interface ShareSession {
    /** Shares `project` (the previous one, if any, is closed and its right let go first). */
    start(project: ShareProject): Promise<ShareOutcome>;
    /** The tab saved over a file that other tabs have open with other contents: it works alone on `key` (4.2). */
    apart(key: ProjectKey): Promise<void>;
    /** The outcome of the last `start`; null before it. */
    current(): ShareOutcome | null;
    /** The project's events (`rekeyed`, `saved`, `editor`). */
    onEvents(events: ProjectEvent[]): Promise<void>;
    /** The canon version this tab has applied. */
    appliedVersion(): number;
    /** sync reports a version it applied (its own answer, or a batch it replayed). */
    noteApplied(version: number): void;
    /** Loads the canon into the VM (a `reload` catch-up): input stops meanwhile, the unsaved mark follows. */
    loadCanon(canon: CanonLoad): Promise<boolean>;
    /** True while the canon is being loaded into the VM (its PROJECT_LOADED is not a new load). */
    replacing(): boolean;
    /** The limits this tab uses (normalized), for `snapshot` and `putAsset`. */
    limits(): HubLimits;
    /** The sync listens to starts and events. Returns the unlisten. */
    listen(listener: ShareListener): () => void;
    dispose(): Promise<void>;
}

type Shared = Extract<ShareOutcome, {kind: 'shared'}>;
type Alone = Extract<ShareOutcome, {kind: 'alone'}>;

const md5extOf = (asset: {assetId: string; dataFormat: string}): Md5Ext => `${asset.assetId}.${asset.dataFormat}`;

/**
 * The VM's project as the canon keeps it (10.4): ids not optimized, and the short form of input values as blocks with
 * the ids this VM uses, so that every tab has the same ids. A VM without targets (tests) is written out as it is.
 */
export function shareProjectJson(vm: ShareVm): string {
    const json = vm.toJSON(undefined, {allowOptimization: false});
    const targets = (vm.runtime as {targets?: unknown} | undefined)?.targets;
    if (!Array.isArray(targets)) return json;
    const like = vm as unknown as ScratchVmLike;
    return JSON.stringify(withSettings(expandPrimitives(JSON.parse(json) as {targets: unknown[]}, like), like));
}

/** Where Plus Editor keeps the project's title, description and author in project.json. */
const PROJECT_INFO_KEY = 'turboWarpPlusProject';

/**
 * The canon with the project information this tab has. Edits of it are not shared, so the canon has what its first tab
 * had: the title from before the first save, for example. The tab read its own from the file it opened.
 */
function withOwnInfo(vm: ShareVm, canon: string): string {
    try {
        const own = (JSON.parse(vm.toJSON(undefined, {allowOptimization: false})) as Record<string, unknown>)[PROJECT_INFO_KEY];
        return own ? JSON.stringify({...JSON.parse(canon) as object, [PROJECT_INFO_KEY]: own}) : canon;
    } catch {
        return canon;
    }
}

/** How often the write-out is tried again while the VM refuses it because the project is still loading. */
export const BUSY_RETRY_MS = 50;

/** The extension loader's refusal to write the project out before `vm.loadProject` has ended. */
const isProjectBusy = (error: unknown) => (error as {code?: unknown} | null | undefined)?.code === 'PROJECT_BUSY';

/** ArrayBuffer の写し（Blob は使わない、R3） */
function arrayBufferOf(data: Uint8Array): ArrayBuffer {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    return copy.buffer;
}

export function createShareSession(options: ShareSessionOptions): ShareSession {
    const {vm, log} = options;
    const limits = normalizeLimits(options.limits, log);
    let outcome: ShareOutcome | null = null;
    let project: ShareProject | null = null;
    /** 最後に始めたプロジェクト。前の後始末を待つ間は、まだ `project` になっていない */
    let latest: ShareProject | null = null;
    let applied = 0;
    /** 最後の保存の版。知らなければ null */
    let savedVersion: number | null = null;
    let replacing = false;
    let disposed = false;
    /** 一度だけ出した知らせ（場合とキー） */
    const noticed = new Set<string>();
    /** 始まりは順に行う（読み込み・rekeyed が重なっても、後のものが勝つ） */
    let chain: Promise<unknown> = Promise.resolve();
    let generation = 0;
    const listeners = new Set<ShareListener>();
    const tell = (call: (listener: ShareListener) => void) => {
        for (const listener of [...listeners]) {
            try {
                call(listener);
            } catch (error) {
                log('a share listener threw', error);
            }
        }
    };

    const notifyOnce = (which: NoticeCase, key: ProjectKey) => {
        const id = `${which}:${key}`;
        if (noticed.has(id)) return;
        noticed.add(id);
        try {
            options.notice(noticeWording(which, options.locale()));
        } catch (error) {
            log('the notice failed', error);
        }
    };
    const setChanged = (changed: boolean) => {
        try {
            options.setProjectChanged?.(changed);
        } catch (error) {
            log('setProjectChanged threw', error);
        }
    };
    const gateSignal = (signal: EditGateSignal) => {
        try {
            options.gate?.update(signal);
        } catch (error) {
            log('the edit gate threw', error);
        }
    };

    /** アセットのうち Worker にないものを送る。上限を超えるものがあれば 'too-large' */
    const sendAssets = async (calls: Stage2Calls): Promise<'ok' | 'too-large' | 'failed'> => {
        const assets = vm.assets ?? [];
        if (!assets.length) return 'ok';
        const byMd5 = new Map<Md5Ext, VmAssetLike>();
        for (const asset of assets) byMd5.set(md5extOf(asset), asset);
        for (const asset of byMd5.values()) {
            if (asset.data.byteLength > limits.assetBytes) return 'too-large';
        }
        const missing = await calls.missingAssets([...byMd5.keys()]);
        for (const md5ext of missing) {
            const asset = byMd5.get(md5ext);
            if (!asset) continue;
            const record: AssetRecordV2 = {
                md5ext, assetType: asset.assetType.name as AssetRecordV2['assetType'], dataFormat: asset.dataFormat,
                data: arrayBufferOf(asset.data), bytes: asset.data.byteLength
            };
            const answer = await calls.putAsset(record, options.nextReqId(), limits);
            if (!answer.ok) {
                if (answer.error.code === 'too-large') return 'too-large';
                log(`putAsset ${md5ext} failed: ${answer.error.code}`, answer.error);
                return 'failed';
            }
        }
        return 'ok';
    };

    /** 正本が使うアセットのうち、この VM のストレージにないものを Worker から受け取る */
    const fetchCanonAssets = async (calls: Stage2Calls, projectJson: string) => {
        const storage = (vm.runtime as {storage?: ShareStorageLike | null} | undefined)?.storage;
        if (!storage || typeof storage.get !== 'function' || typeof storage.cache !== 'function') return;
        let targets: {costumes?: {assetId: string; dataFormat: string; md5ext?: string}[];
            sounds?: {assetId: string; dataFormat: string; md5ext?: string}[]}[] = [];
        try {
            targets = (JSON.parse(projectJson) as {targets?: typeof targets}).targets ?? [];
        } catch {
            return;
        }
        const wanted = new Map<Md5Ext, string>();
        for (const target of targets) {
            for (const asset of [...(target.costumes ?? []), ...(target.sounds ?? [])]) {
                if (!asset?.assetId || storage.get(asset.assetId)) continue;
                wanted.set(asset.md5ext ?? md5extOf(asset), asset.assetId);
            }
        }
        for (const [md5ext, assetId] of wanted) {
            const record = await calls.getAsset(md5ext);
            if (!record) {
                log(`the hub has no asset ${md5ext}`);
                continue;
            }
            storage.cache(storage.AssetType[record.assetType], record.dataFormat, new Uint8Array(record.data), assetId);
        }
    };

    /** 正本を VM に読み込み直す。間は入力を止める（10.4、JN-11） */
    const replaceWith = async (calls: Stage2Calls, projectJson: string): Promise<boolean> => {
        const replace = options.replaceProject;
        if (!replace) return false;
        gateSignal({type: 'reload', active: true});
        replacing = true;
        try {
            await fetchCanonAssets(calls, projectJson);
            await replace(projectJson);
            applySettings(vm as unknown as ScratchVmLike, projectJson);
            return true;
        } catch (error) {
            log('loading the canon failed', error);
            return false;
        } finally {
            replacing = false;
            gateSignal({type: 'reload', active: false});
        }
    };

    /** 正本を受け取った後から開いたタブ（JN-02・JN-03・JN-14） */
    const joinCanon = async (calls: Stage2Calls, key: ProjectKey, answer: ShareAnswer, restored: boolean): Promise<ShareOutcome> => {
        const canon = answer.projectJson;
        if (canon === undefined) {
            log(`the hub sent no canon for ${key}`);
            return {kind: 'alone', key, reason: 'failed'};
        }
        if (projectJsonBytes(canon) > limits.projectJsonBytes) {
            notifyOnce('too-large', key);
            return {kind: 'alone', key, reason: 'too-large'};
        }
        if (!await replaceWith(calls, restored ? canon : withOwnInfo(vm, canon))) return {kind: 'alone', key, reason: 'failed'};
        // VM にあるのはスナップショットの版。その後の記録は同期が catchUp で反映する（10.7）
        applied = answer.snapshotVersion;
        savedVersion = answer.unsaved ? null : answer.version;
        setChanged(answer.unsaved);
        if (!restored) notifyOnce('joined', key);
        return {kind: 'shared', key, created: false, version: answer.snapshotVersion, targetKeys: answer.targetKeys};
    };

    const failed = (key: ProjectKey, answer: HubResult<unknown>): Alone => {
        if (!answer.ok && answer.error.code === 'too-large') {
            notifyOnce('too-large', key);
            return {kind: 'alone', key, reason: 'too-large'};
        }
        if (!answer.ok) log(`shareProject of ${key} failed: ${answer.error.code}`, answer.error);
        return {kind: 'alone', key, reason: 'failed'};
    };

    /** 読み込みが終わるのを待って、VM の内容を書き出す。待つ間に `superseded` になったら null */
    const writeOut = async (superseded: () => boolean): Promise<string | null> => {
        for (;;) {
            if (superseded()) return null;
            try {
                return shareProjectJson(vm);
            } catch (error) {
                if (!isProjectBusy(error)) throw error;
            }
            await new Promise<void>(resolve => { options.clock.setTimeout(resolve, BUSY_RETRY_MS); });
        }
    };

    const share = async (next: ShareProject, superseded: () => boolean): Promise<ShareOutcome> => {
        const key = next.key;
        const calls = options.calls;
        if (next.apart) return {kind: 'alone', key, reason: 'overwrote'};
        if (!calls || options.available?.() === false) return {kind: 'alone', key, reason: 'no-hub'};
        // 正本を読み込めないタブは、正本を作りもしない（JN-10）
        if (!options.replaceProject) return {kind: 'alone', key, reason: 'no-replace-project'};
        let projectJson: string | null;
        try {
            projectJson = await writeOut(superseded);
        } catch (error) {
            log('the project could not be written out for sharing', error);
            return {kind: 'alone', key, reason: 'failed'};
        }
        // 後の始まりが引き継ぐ。この結果は `current` にならない
        if (projectJson === null) return {kind: 'alone', key, reason: 'failed'};
        if (projectJsonBytes(projectJson) > limits.projectJsonBytes) {
            notifyOnce('too-large', key);
            return {kind: 'alone', key, reason: 'too-large'};
        }
        const sent = await sendAssets(calls);
        if (sent === 'too-large') {
            notifyOnce('too-large', key);
            return {kind: 'alone', key, reason: 'too-large'};
        }
        if (sent === 'failed') return {kind: 'alone', key, reason: 'failed'};

        const ask = () => calls.shareProject({key, projectJson, reqId: options.nextReqId(), limits});
        let answer = await ask();
        if (!answer.ok) return failed(key, answer);
        if (!answer.created && answer.workingCopyOnly) {
            // 開いているタブがなく、作業コピーだけが残っている（D2）
            const restore = answer.unsaved
                ? await options.askRestore({changedAt: answer.changedAt ?? null}) === 'restore'
                : false;
            if (restore) return joinCanon(calls, key, answer, true);
            await calls.discardWorkingCopy(key);
            answer = await ask();
            if (!answer.ok) return failed(key, answer);
        }
        if (!answer.created) return joinCanon(calls, key, answer, false);
        applied = answer.version;
        savedVersion = answer.unsaved ? null : answer.version;
        return {kind: 'shared', key, created: true, version: answer.version, targetKeys: answer.targetKeys};
    };

    /** 前のプロジェクトの権利を放し（閉じるなら閉じ）、`next` を共有する */
    const begin = (next: ShareProject, closePrevious: boolean): Promise<ShareOutcome> => {
        const gen = ++generation;
        latest = next;
        const run = async (): Promise<ShareOutcome> => {
            const previous = project;
            const before = outcome;
            if (before?.kind === 'shared' && options.calls) {
                await options.calls.releaseEdit(before.key).catch(error => log('releaseEdit failed', error));
            }
            if (closePrevious && previous && previous !== next && previous.close) {
                await previous.close().catch(error => log('closing the previous project failed', error));
            }
            project = next;
            outcome = null;
            applied = 0;
            savedVersion = null;
            let result: ShareOutcome;
            try {
                result = disposed ? {kind: 'alone', key: next.key, reason: 'no-hub'} : await share(next, () => gen !== generation);
            } catch (error) {
                log(`sharing ${next.key} failed`, error);
                result = {kind: 'alone', key: next.key, reason: 'failed'};
            }
            if (gen === generation) {
                outcome = result;
                tell(listener => listener.started?.(result));
            }
            return result;
        };
        const result = chain.then(run, run);
        chain = result.catch(() => undefined);
        return result;
    };

    return {
        start: next => begin(next, true),
        async apart(key) {
            if (latest) await begin({...latest, key, apart: true}, false);
        },
        current: () => outcome,
        async onEvents(events) {
            for (const event of events) {
                if (event.type === 'rekeyed') {
                    // 名前を付けて保存などで別のプロジェクトへ移った：移った先に参加し直す（10.3、JN-07）
                    // 始まりを待つ間に届いても落とさないよう、最後に始めたプロジェクトと照らす（JN-17）
                    if (latest && latest.key === event.key) {
                        const moved: ShareProject = {...latest, key: event.to, apart: false};
                        await begin(moved, false);
                    }
                } else if (event.type === 'saved') {
                    const now = outcome;
                    if (now?.kind !== 'shared' || now.key !== event.key || event.mark.version === undefined) continue;
                    savedVersion = event.mark.version;
                    // 保存した内容と同じ版を適用済みなら、未保存の印を消す（10.11、SV-01）
                    if (event.mark.version === applied) setChanged(false);
                } else if (event.type === 'editor') {
                    if (outcome?.key === event.key) gateSignal({type: 'editor', editor: event.editor});
                }
            }
            tell(listener => listener.events?.(events));
        },
        appliedVersion: () => applied,
        noteApplied(version) {
            if (version <= applied) return;
            applied = version;
            if (savedVersion === null || version > savedVersion) setChanged(true);
        },
        async loadCanon(canon) {
            const calls = options.calls;
            const now = outcome;
            if (!calls || now?.kind !== 'shared') return false;
            if (!await replaceWith(calls, withOwnInfo(vm, canon.projectJson))) return false;
            applied = canon.version;
            setChanged(savedVersion === null || canon.version > savedVersion);
            return true;
        },
        replacing: () => replacing,
        limits: () => ({...limits}),
        listen(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        async dispose() {
            if (disposed) return;
            disposed = true;
            generation++;
            listeners.clear();
            const now = outcome;
            outcome = null;
            if (now?.kind === 'shared' && options.calls) {
                await options.calls.releaseEdit(now.key).catch(error => log('releaseEdit failed', error));
            }
        }
    };
}

const sessions = new WeakMap<object, ShareSession>();

/** Registers the session `installWorkspaceHub` made for `vm`. */
export function bindShareSession(vm: object, session: ShareSession): void {
    sessions.set(vm, session);
}

/** The session `installWorkspaceHub` made for `vm` (10.13), once its project was loaded; tests and diagnostics. */
export function shareSessionOf(vm: object): ShareSession | undefined {
    return sessions.get(vm);
}
