// SPDX-License-Identifier: MPL-2.0
//
// hub の中心（詳細設計 2.1・3〜7章）：登録簿、タブの生存の判定、プロジェクトの同定、保存の調停、転送の記録。
// ブラウザーの API に直接触れない。時計・ロック・保存を引数で受けるので、Node で試験できる。
//
// - 想定内の失敗は値で返す（3.3）。聞き手は待たずに呼び、拒否は捨てる（3.4）。
// - 状態を変える依頼は1つずつ順に処理する（ハンドルの照合が非同期なので、同じファイルを2つのタブが同時に開いても
//   1つのプロジェクトになるように）。変更は保存してから答え、ほかのタブへ送る（3.5、R6）。
// - ファイルとフォルダのハンドルはメモリにだけ持ち、保存しない（4.1、S1）。
// - 段階2（10章）：正本・op の記録・Undo・アセット・編集の権利の記録。正本の中身は使う時に保存から読み、
//   最後のタブが閉じたらメモリから外す（記録は IndexedDB に残り、次に開いた時に読み直す）。

import {releaseProxy} from 'comlink';
import {
    DEFAULT_TIMING, HUB_PROTOCOL, lockNames, type AppliedBatch, type AssetRecordV2, type BeginSaveAnswer, type BeginSaveRequest,
    type CatchUp, type CommitSaveAnswer, type CommitSaveRequest, type Epoch, type HeartbeatAnswer, type HelloAnswer,
    type HubDiagnostics, type HubError, type HubErrorCode, type HubLimits, type HubPortApi, type HubPortApiStage2, type HubResult,
    type HubRetention, type HubTiming, type IdentityKind, type Md5Ext, type OpBatch, type OpenProjectAnswer,
    type OpenProjectRequest, type ProjectEvent, type ProjectIdentity, type ProjectKey, type ProjectRecordV2, type RequestId,
    type SaveConflictDetail, type SaveMark, type SaveTarget, type ShareAnswer, type SubscriptionId, type TabId, type TargetKey,
    type TransferEntry, type UndoKey
} from '../types.ts';
import {sweepAssets} from './assets.ts';
import {
    applicable, applyBatchesToKeys, applyToKeys, assetsOfOps, assetsOfProject, catchUpFrom, effectiveLimits, targetKeysOf,
    utf8Length
} from './canon.ts';
import {DEFAULT_RETENTION, type HubStorage} from './storage.ts';
import {asStorageV2} from './storage-v2.ts';
import {createUndoBuffers, invertEntry, undoKeyOf, type UndoBuffers} from './undo-buffers.ts';

/** The same limit as turbowarp-script-transfer's `MAX_BYTES` (7.3): 8 MiB of the entry's JSON in UTF-8. */
export const MAX_TRANSFER_BYTES = 8 * 1024 * 1024;

/** The clock the core runs on. The worker passes the real one; tests pass a fake one. */
export interface HubClock {
    now(): number;
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
    setInterval(callback: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
}

/** The part of `LockManager` the hub and the link use (exclusive locks only). */
export interface LockManagerLike {
    request<T>(name: string, callback: (lock: unknown) => T | Promise<T>): Promise<T>;
    request<T>(name: string, options: {signal?: AbortSignal; ifAvailable?: boolean}, callback: (lock: unknown) => T | Promise<T>): Promise<T>;
}

export interface HubLogEntry {
    level: 'info' | 'warn' | 'error';
    message: string;
    detail?: unknown;
}

export interface HubCoreOptions {
    clock: HubClock;
    /** Null where the worker has no Web Locks: tabs are then detected only by `bye` and silence. */
    locks: LockManagerLike | null;
    storage: HubStorage;
    workerVersion: string;
    timing?: Partial<HubTiming>;
    retention?: Partial<HubRetention>;
    /** Defaults to MAX_TRANSFER_BYTES. */
    maxTransferBytes?: number;
    /** UUIDs for the epoch, project keys, tickets and subscriptions. Defaults to `crypto.randomUUID`. */
    newId?: () => string;
    log?: (entry: HubLogEntry) => void;
}

export interface HubCore {
    readonly epoch: Epoch;
    /** Reads what the storage has, runs the start-up cleanup, and starts the silence sweep. */
    start(): Promise<void>;
    diagnostics(): HubDiagnostics;
    /** Keys of the projects at least one live tab has open (the storage's quota path keeps them). */
    openKeys(): ReadonlySet<ProjectKey>;
    /** Stops timers (tests; a real worker just ends). */
    stop(): void;
}

/* ------------------------------------------------------------------------------------------------
 * State
 * ---------------------------------------------------------------------------------------------- */

/** A remote function as comlink gives it to the worker: every call is a promise, and it can be released. */
type RemoteListener<A> = ((arg: A) => unknown) & {[releaseProxy]?: () => void};

interface TabState {
    tabId: TabId;
    lastBeatAt: number;
    visible: boolean;
    /** Answers of state-changing requests by request id, so a request sent again gets the same answer (3.5). */
    answers: Map<RequestId, unknown>;
    /** Answers of `updateIdentity` by the key it was called with: the old key may be gone when it is sent again. */
    moved: Map<ProjectKey, HubResult<OpenProjectAnswer>>;
}

interface OpenState {
    loadSeq: number;
    title?: string;
    answer: OpenProjectAnswer;
}

interface ProjectState {
    /** Replaced (not changed in place) by the stage 2 writes, which store the next record before they keep it. */
    record: ProjectRecordV2;
    /** In memory only, never stored (S1). */
    fileHandle?: FileSystemFileHandle;
    folderHandle?: FileSystemDirectoryHandle;
    /** Live tabs that have the project open. */
    openBy: Map<TabId, OpenState>;
    /** Stage 2: the working copy. Undefined until read from storage; null when there is none. */
    canon?: Canon | null;
    /** Stage 2: the tab that told the hub it holds the Web Lock `edit:<key>` (claimEdit). Not stored. */
    editor?: TabId | null;
}

/** The working copy in memory (10.7). The version is the record's. */
interface Canon {
    /** The snapshot's project.json, version and target keys. */
    projectJson: string;
    snapshotVersion: number;
    snapshotKeys: TargetKey[];
    /** Batches after the snapshot, by version. */
    log: AppliedBatch[];
    /** The target keys now: the snapshot's with the log applied. */
    keys: TargetKey[];
    undo: UndoBuffers;
    changedAt: number;
}

interface Ticket {
    id: string;
    tabId: TabId;
    /** The project the save will be recorded on. */
    key: ProjectKey;
    issuedAt: number;
    /** Stage 2: the canon version the saving tab had applied, when it matched the canon (10.11). */
    appliedVersion?: number;
}

interface Subscription {
    id: SubscriptionId;
    tabId: TabId;
    key: ProjectKey;
    listener: RemoteListener<ProjectEvent[]>;
}

interface TransferSubscription {
    id: SubscriptionId;
    tabId: TabId;
    listener: RemoteListener<TransferEntry>;
}

/** What `createPortApi` needs from a core; kept off the public HubCore. */
interface CoreInternals {
    hello(port: PortState, request: Parameters<HubPortApi['hello']>[0]): Promise<HubResult<HelloAnswer>>;
    heartbeat(port: PortState, beat: Parameters<HubPortApi['heartbeat']>[0]): HeartbeatAnswer;
    bye(port: PortState): void;
    openProject(tabId: TabId, request: OpenProjectRequest): Promise<HubResult<OpenProjectAnswer>>;
    updateIdentity(tabId: TabId, key: ProjectKey, identity: ProjectIdentity, reason: 'late' | 'saved-as'): Promise<HubResult<OpenProjectAnswer>>;
    closeProject(tabId: TabId, key: ProjectKey): Promise<void>;
    subscribe(tabId: TabId, key: ProjectKey, listener: RemoteListener<ProjectEvent[]>): Promise<HubResult<{id: SubscriptionId}>>;
    unsubscribe(tabId: TabId, id: SubscriptionId): Promise<void>;
    beginSave(tabId: TabId, request: BeginSaveRequest): Promise<BeginSaveAnswer>;
    commitSave(tabId: TabId, request: CommitSaveRequest): Promise<CommitSaveAnswer>;
    abortSave(tabId: TabId, ticket: string): Promise<void>;
    transferPut(tabId: TabId, entry: TransferEntry, reqId: RequestId): Promise<HubResult<{persisted: boolean}>>;
    transferGet(): TransferEntry | null;
    transferSubscribe(tabId: TabId, listener: RemoteListener<TransferEntry>): Promise<HubResult<{id: SubscriptionId}>>;
    isRegistered(tabId: TabId): boolean;
    // Stage 2 (10.2).
    shareProject(tabId: TabId, request: {key: ProjectKey; projectJson: string; reqId: RequestId; limits?: Partial<HubLimits>}): Promise<HubResult<ShareAnswer>>;
    discardWorkingCopy(tabId: TabId, key: ProjectKey): Promise<void>;
    applyOps(tabId: TabId, batch: OpBatch): Promise<HubResult<{version: number}>>;
    undo(tabId: TabId, key: ProjectKey, undoKey: UndoKey, redo: boolean, reqId: RequestId): Promise<HubResult<{applied: boolean}>>;
    snapshot(tabId: TabId, key: ProjectKey, projectJson: string, targetKeys: TargetKey[], version: number,
        limits?: Partial<HubLimits>): Promise<HubResult<{taken: boolean}>>;
    catchUp(tabId: TabId, key: ProjectKey, fromVersion: number): Promise<HubResult<CatchUp>>;
    missingAssets(md5exts: Md5Ext[]): Promise<Md5Ext[]>;
    putAsset(tabId: TabId, record: AssetRecordV2, reqId: RequestId, limits?: Partial<HubLimits>): Promise<HubResult<{persisted: boolean}>>;
    getAsset(md5ext: Md5Ext): Promise<AssetRecordV2 | null>;
    claimEdit(tabId: TabId, key: ProjectKey, options?: {steal?: boolean}): Promise<HubResult<{version: number}>>;
    releaseEdit(tabId: TabId, key: ProjectKey): Promise<void>;
}

interface PortState {
    tabId: TabId | null;
}

const internals = new WeakMap<HubCore, CoreInternals>();

const error = (code: HubErrorCode, message: string, detail?: HubError['detail']): {ok: false; error: HubError} =>
    ({ok: false, error: detail ? {code, message, detail} : {code, message}});
const NOT_REGISTERED = () => error('not-registered', 'this port has not said hello, or the hub dropped the tab: say hello again');
const ANSWER_CACHE = 64;
const SIGNAL_LOG = 1000;
/** An asset a tab sent is kept by the sweep this long, so the op that refers to it can still arrive (10.8). */
const ASSET_GRACE_MS = 60 * 60 * 1000;

const union = (a: readonly Md5Ext[], b: readonly Md5Ext[]): Md5Ext[] => [...new Set([...a, ...b])];
const withoutWorkingCopy = (record: ProjectRecordV2): ProjectRecordV2 =>
    ({...record, version: 0, snapshotVersion: 0, targetKeys: [], assets: []});

async function sameEntry(a: FileSystemHandle | undefined | null, b: FileSystemHandle | undefined | null): Promise<boolean> {
    if (!a || !b) return false;
    if (a === b) return true;
    try {
        return typeof a.isSameEntry === 'function' && await a.isSameEntry(b);
    } catch {
        return false;
    }
}

function kindOf(identity: ProjectIdentity): IdentityKind {
    if (identity.fileHandle) return 'file';
    if (identity.folderHandle) return 'folder';
    if (identity.urlProjectId) return 'url';
    return 'none';
}

/* ------------------------------------------------------------------------------------------------
 * The core
 * ---------------------------------------------------------------------------------------------- */

export function createHubCore(options: HubCoreOptions): HubCore {
    const {clock, locks} = options;
    // 段階1の保存を渡されたときは、段階2のストアをメモリに持つ形で包む。
    const storage = asStorageV2(options.storage, {now: () => clock.now(), retention: options.retention});
    const timing: HubTiming = {...DEFAULT_TIMING, ...options.timing};
    const retention: HubRetention = {...DEFAULT_RETENTION, ...options.retention};
    const maxTransferBytes = options.maxTransferBytes ?? MAX_TRANSFER_BYTES;
    const newId = options.newId ?? (() => crypto.randomUUID());
    const log = (level: HubLogEntry['level'], message: string, detail?: unknown) => {
        try {
            options.log?.({level, message, detail});
        } catch {
            // Logging must not break the hub.
        }
    };

    const epoch = newId() as Epoch;
    const tabs = new Map<TabId, TabState>();
    const projects = new Map<ProjectKey, ProjectState>();
    /** Projects whose working copy left memory when the last tab closed (CN-13); their handles are still matched. */
    const dormant = new Map<ProjectKey, ProjectState>();
    /** md5ext → when a tab sent it (the sweep keeps it for ASSET_GRACE_MS). */
    const recentAssets = new Map<Md5Ext, number>();
    const tickets = new Map<string, Ticket>();
    const subscriptions = new Map<SubscriptionId, Subscription>();
    const transferSubscriptions = new Map<SubscriptionId, TransferSubscription>();
    const lockWaits = new Set<TabId>();
    const lockAbort = new AbortController();
    const signals: HubDiagnostics['tabSignals'] = [];
    let transfer: TransferEntry | null = null;
    let sweepTimer: unknown;
    let stopped = false;

    /* --- one state change at a time --- */
    let tail: Promise<unknown> = Promise.resolve();
    const serial = <T>(run: () => Promise<T>): Promise<T> => {
        const next = tail.then(run, run);
        tail = next.catch(() => undefined);
        return next;
    };

    /* --- listeners: never awaited, rejections dropped (3.4) --- */
    const call = <A>(listener: RemoteListener<A>, arg: A) => {
        try {
            void Promise.resolve(listener(arg)).catch(() => undefined);
        } catch {
            // A listener whose port is gone.
        }
    };
    const release = (listener: {[releaseProxy]?: () => void}) => {
        try {
            listener[releaseProxy]?.();
        } catch {
            // Already released.
        }
    };
    const emit = (key: ProjectKey, events: ProjectEvent[], except?: TabId) => {
        for (const subscription of subscriptions.values()) {
            if (subscription.key === key && subscription.tabId !== except) call(subscription.listener, events);
        }
    };

    /* --- records --- */
    const persist = async (project: ProjectState) => {
        const result = await storage.putProjectV2(project.record);
        if (!result.ok) log('warn', `storing project ${project.record.key} failed; the memory record is kept`, result.error);
        return result;
    };
    const liveOpeners = (project: ProjectState) => [...project.openBy.keys()].filter(tabId => tabs.has(tabId));
    const newProject = (identity: ProjectIdentity, key = `p:${newId()}` as ProjectKey): ProjectState => {
        const now = clock.now();
        const record: ProjectRecordV2 = {
            v: 2, key, kind: kindOf(identity), saveSeq: 0, lastSave: null, seen: {}, createdAt: now, lastOpenedAt: now, lastClosedAt: null,
            version: 0, snapshotVersion: 0, targetKeys: [], assets: []
        };
        const project: ProjectState = {record, openBy: new Map()};
        setIdentity(project, identity);
        projects.set(key, project);
        return project;
    };
    const setIdentity = (project: ProjectState, identity: ProjectIdentity) => {
        project.record.kind = kindOf(identity);
        project.fileHandle = identity.fileHandle ?? undefined;
        project.folderHandle = identity.folderHandle ?? undefined;
        if (!identity.fileHandle && !identity.folderHandle && identity.urlProjectId) project.record.urlProjectId = identity.urlProjectId;
        else delete project.record.urlProjectId;
    };
    /** Handles the tab sent with `resume`: the worker gets them back after a restart (4.1). */
    const restoreHandles = (project: ProjectState, identity: ProjectIdentity) => {
        if (project.record.kind === 'file' && !project.fileHandle && identity.fileHandle) project.fileHandle = identity.fileHandle;
        if (project.record.kind !== 'none' && !project.folderHandle && identity.folderHandle) project.folderHandle = identity.folderHandle;
    };

    /**
     * The project an identity names (4.1): by the strongest material it has. A file is matched by file only, a
     * folder by folder only, a URL id by URL id only; no material matches nothing.
     */
    const match = async (identity: ProjectIdentity, except?: ProjectKey): Promise<ProjectState | undefined> => {
        const found = await matchAmong(identity, [...projects.values(), ...dormant.values()].filter(project => project.record.key !== except));
        return found && lookup(found.record.key);
    };
    const matchAmong = async (identity: ProjectIdentity, candidates: ProjectState[]): Promise<ProjectState | undefined> => {
        if (identity.fileHandle) {
            for (const project of candidates) if (await sameEntry(project.fileHandle, identity.fileHandle)) return project;
            return undefined;
        }
        if (identity.folderHandle) {
            for (const project of candidates) {
                if (project.record.kind === 'folder' && await sameEntry(project.folderHandle, identity.folderHandle)) return project;
            }
            return undefined;
        }
        if (identity.urlProjectId) {
            return candidates.find(project => project.record.kind === 'url' && project.record.urlProjectId === identity.urlProjectId);
        }
        return undefined;
    };
    const fileProject = async (handle: FileSystemFileHandle): Promise<ProjectState | undefined> => {
        for (const project of [...projects.values(), ...dormant.values()]) {
            if (await sameEntry(project.fileHandle, handle)) return lookup(project.record.key);
        }
        return undefined;
    };
    /** The project of a key, bringing it back from `dormant` (it is read again from storage when used). */
    const lookup = (key: ProjectKey): ProjectState | undefined => {
        const known = projects.get(key);
        if (known) return known;
        const asleep = dormant.get(key);
        if (!asleep) return undefined;
        dormant.delete(key);
        projects.set(key, asleep);
        return asleep;
    };

    const answerFor = (project: ProjectState, tabId: TabId, baseSaveSeq: number, created: boolean): OpenProjectAnswer => ({
        key: project.record.key, kind: project.record.kind, baseSaveSeq, lastSave: project.record.lastSave,
        otherTabs: liveOpeners(project).filter(other => other !== tabId).length, created
    });
    const sendTabs = (project: ProjectState, except?: TabId) =>
        emit(project.record.key, [{type: 'tabs', key: project.record.key, openTabs: liveOpeners(project).length}], except);

    /** Adds `tabId` to the openers of `project`. */
    const join = (project: ProjectState, tabId: TabId, open: OpenState) => {
        const joined = !project.openBy.has(tabId);
        project.openBy.set(tabId, open);
        project.record.lastOpenedAt = clock.now();
        project.record.lastClosedAt = null;
        if (joined) sendTabs(project, tabId);
    };
    /** Removes `tabId` from the openers of `project`; stores lastClosedAt when it was the last. Not awaited by drop. */
    const leave = (project: ProjectState, tabId: TabId): Promise<unknown> => {
        if (!project.openBy.delete(tabId)) return Promise.resolve();
        if (project.editor === tabId) setEditor(project, null);
        for (const subscription of [...subscriptions.values()]) {
            if (subscription.tabId === tabId && subscription.key === project.record.key) {
                subscriptions.delete(subscription.id);
                release(subscription.listener);
            }
        }
        sendTabs(project, tabId);
        if (liveOpeners(project).length > 0) return Promise.resolve();
        project.record.lastClosedAt = clock.now();
        if (project.canon) {
            // 作業コピーはメモリから外す。記録とハンドルは残し、次に開いた時に保存から読み直す（CN-13）。
            project.canon = undefined;
            projects.delete(project.record.key);
            dormant.set(project.record.key, project);
        }
        return persist(project).then(() => scheduleCleanup());
    };
    /** Records the editor and tells the subscribers (10.9). */
    const setEditor = (project: ProjectState, editor: TabId | null) => {
        if ((project.editor ?? null) === editor) return;
        project.editor = editor;
        emit(project.record.key, [{type: 'editor', key: project.record.key, editor}], editor ?? undefined);
    };
    /** Moves the subscriptions of `from` (of one tab, or all) to `to`; a tab keeps one subscription per project. */
    const moveSubscriptions = (from: ProjectKey, to: ProjectKey, tabId?: TabId) => {
        for (const subscription of [...subscriptions.values()]) {
            if (subscription.key !== from || (tabId && subscription.tabId !== tabId)) continue;
            const existing = [...subscriptions.values()].find(other => other.key === to && other.tabId === subscription.tabId);
            if (existing) {
                subscriptions.delete(subscription.id);
                release(subscription.listener);
            } else {
                subscription.key = to;
            }
        }
    };

    /* --- tickets --- */
    const ticketLive = (ticket: Ticket) => tabs.has(ticket.tabId) && clock.now() - ticket.issuedAt < timing.saveTicketTtlMs;
    const busyTicket = (key: ProjectKey, tabId: TabId) =>
        [...tickets.values()].find(ticket => ticket.key === key && ticket.tabId !== tabId && ticketLive(ticket));
    const dropTickets = (filter: (ticket: Ticket) => boolean) => {
        for (const [id, ticket] of tickets) if (filter(ticket)) tickets.delete(id);
    };

    /* --- tab lifetime (5.3) --- */
    const signal = (tabId: TabId, via: 'bye' | 'lock' | 'silence') => {
        const dropped = tabs.has(tabId);
        signals.push({tabId, via, at: clock.now(), dropped});
        if (signals.length > SIGNAL_LOG) signals.splice(0, signals.length - SIGNAL_LOG);
        if (dropped) dropTab(tabId, via);
    };
    const dropTab = (tabId: TabId, via: string) => {
        tabs.delete(tabId);
        log('info', `tab ${tabId} dropped (${via})`);
        for (const subscription of [...subscriptions.values()]) {
            if (subscription.tabId !== tabId) continue;
            subscriptions.delete(subscription.id);
            release(subscription.listener);
        }
        for (const subscription of [...transferSubscriptions.values()]) {
            if (subscription.tabId !== tabId) continue;
            transferSubscriptions.delete(subscription.id);
            release(subscription.listener);
        }
        for (const project of projects.values()) void leave(project, tabId);
        dropTickets(ticket => ticket.tabId === tabId);
    };
    const waitForTabLock = (tabId: TabId) => {
        if (!locks || lockWaits.has(tabId)) return;
        lockWaits.add(tabId);
        // Granted means the tab is gone (its page ended or crashed): it held the lock for its whole life.
        locks.request(lockNames.tab(tabId), {signal: lockAbort.signal}, () => {
            lockWaits.delete(tabId);
            if (!stopped) signal(tabId, 'lock');
        }).catch(() => { lockWaits.delete(tabId); });
    };
    const sweep = () => {
        const now = clock.now();
        for (const tab of [...tabs.values()]) if (now - tab.lastBeatAt > timing.tabTimeoutMs) signal(tab.tabId, 'silence');
        dropTickets(ticket => !ticketLive(ticket));
    };

    /* --- cleanup (6.4) --- */
    const openKeys = () => new Set([...projects.values()].filter(project => liveOpeners(project).length > 0).map(project => project.record.key));
    const scheduleCleanup = async () => {
        try {
            const result = await storage.cleanup({now: clock.now(), openKeys: openKeys()});
            for (const key of result.deleted) {
                const project = projects.get(key) ?? dormant.get(key);
                if (project && liveOpeners(project).length === 0) {
                    projects.delete(key);
                    dormant.delete(key);
                }
            }
            for (const key of result.workingCopies) {
                const project = projects.get(key) ?? dormant.get(key);
                if (!project || liveOpeners(project).length > 0) continue;
                project.record = withoutWorkingCopy(project.record);
                project.canon = null;
            }
            if (result.ran) {
                const since = clock.now() - ASSET_GRACE_MS;
                for (const [md5ext, at] of recentAssets) if (at < since) recentAssets.delete(md5ext);
                await sweepAssets(storage, {keep: new Set(recentAssets.keys())});
            }
        } catch (reason) {
            log('warn', 'cleanup failed', reason);
        }
    };

    /* --- request ids (3.5) --- */
    const remember = <T>(tab: TabState, reqId: RequestId, answer: T): T => {
        tab.answers.set(reqId, answer);
        if (tab.answers.size > ANSWER_CACHE) tab.answers.delete(tab.answers.keys().next().value!);
        return answer;
    };

    /** True once this worker holds its own lock (lockNames.worker), which the tabs wait for (5.2). */
    let workerLock = false;
    /** Takes the worker's lock and keeps it until the worker ends (or stop). False without Web Locks or on failure. */
    const holdWorkerLock = (): Promise<boolean> => new Promise(resolve => {
        if (!locks) return resolve(false);
        locks.request(lockNames.worker(epoch), {signal: lockAbort.signal}, () => {
            resolve(true);
            return new Promise<void>(release => lockAbort.signal.addEventListener('abort', () => release()));
        }).catch(reason => {
            log('warn', 'the worker lock could not be held', reason);
            resolve(false);
        });
    });

    const core: HubCore = {
        epoch,
        async start() {
            workerLock = await holdWorkerLock();
            for (const record of await storage.listProjectsV2()) {
                if (!projects.has(record.key)) projects.set(record.key, {record, openBy: new Map()});
            }
            transfer = (await storage.getTransfer())?.entry ?? null;
            await scheduleCleanup();
            if (!stopped) sweepTimer = clock.setInterval(sweep, timing.sweepMs);
        },
        diagnostics() {
            const tabProjects = (tabId: TabId) =>
                [...projects.values()].filter(project => project.openBy.has(tabId)).map(project => project.record.key);
            return {
                epoch,
                persistent: storage.isPersistent(),
                tabs: [...tabs.values()].map(tab => ({tabId: tab.tabId, lastBeatAt: tab.lastBeatAt, projects: tabProjects(tab.tabId)})),
                projects: [...projects.values()].map(project => ({
                    key: project.record.key, kind: project.record.kind, saveSeq: project.record.saveSeq,
                    openTabs: liveOpeners(project).length,
                    subscriptions: [...subscriptions.values()].filter(subscription => subscription.key === project.record.key).length
                })),
                tabSignals: signals.map(entry => ({...entry}))
            };
        },
        openKeys,
        stop() {
            stopped = true;
            if (sweepTimer !== undefined) clock.clearInterval(sweepTimer);
            sweepTimer = undefined;
            lockAbort.abort();
        }
    };

    /* --- stage 2: the working copy (10.7) --- */

    /** The canon of a project, read from storage the first time (null: not shared). */
    const loadCanon = async (project: ProjectState): Promise<Canon | null> => {
        if (project.canon !== undefined) return project.canon;
        const key = project.record.key;
        const snapshot = await storage.getSnapshot(key);
        if (!snapshot) return project.canon = null;
        const log = (await storage.listOps(key, snapshot.version)).map(record => record.batch);
        // 記録の版は op の記録と同じ書き込みで進むが、念のため記録の側に合わせる。
        const version = log.at(-1)?.version ?? snapshot.version;
        if (project.record.version !== version || project.record.snapshotVersion !== snapshot.version) {
            project.record = {...project.record, version, snapshotVersion: snapshot.version};
        }
        const snapshotKeys = [...project.record.targetKeys];
        return project.canon = {
            projectJson: snapshot.projectJson, snapshotVersion: snapshot.version, snapshotKeys, log,
            keys: applyBatchesToKeys(snapshotKeys, log), undo: createUndoBuffers(),
            changedAt: log.at(-1)?.sentAt ?? project.record.lastClosedAt ?? project.record.lastOpenedAt
        };
    };
    /**
     * Keeps a record that was stored as `next`. The open and close times may have moved meanwhile (a tab left while
     * the write was in flight): those are kept from memory and stored with the next write.
     */
    const adopt = (project: ProjectState, next: ProjectRecordV2) => {
        const {lastOpenedAt, lastClosedAt} = project.record;
        project.record = {...next, lastOpenedAt, lastClosedAt};
        if (lastOpenedAt !== next.lastOpenedAt || lastClosedAt !== next.lastClosedAt) void persist(project);
    };
    const ensureUndo = async (project: ProjectState, canon: Canon, undoKey: UndoKey) => {
        if (canon.undo.has(undoKey)) return;
        const stored = await storage.getUndo(project.record.key, undoKey);
        if (!canon.undo.has(undoKey)) canon.undo.load(undoKey, {undo: stored?.undo ?? [], redo: stored?.redo ?? []});
    };
    const storeUndo = async (project: ProjectState, canon: Canon, undoKey: UndoKey) => {
        const buffer = canon.undo.buffer(undoKey);
        const written = await storage.putUndo({key: project.record.key, undoKey, undo: [...buffer.undo], redo: [...buffer.redo]});
        if (!written.ok) log('warn', `storing the undo buffer ${undoKey} of ${project.record.key} failed; the memory one is kept`, written.error);
    };
    /**
     * Stores one batch with the record moved to its version, then keeps it (R6). Nothing changes in memory when the
     * write fails (DB-05). `reqId` of the tab is recorded in `seen` in the same write (10.12).
     */
    const appendBatch = async (project: ProjectState, canon: Canon, tabId: TabId, reqId: RequestId,
        from: AppliedBatch['from'], ops: AppliedBatch['ops']): Promise<{ok: true; batch: AppliedBatch} | {ok: false; error: HubError}> => {
        const record = project.record;
        const batch: AppliedBatch = {from, version: record.version + 1, ops, sentAt: clock.now()};
        const next: ProjectRecordV2 = {
            ...record, version: batch.version, seen: {...record.seen, [tabId]: reqId}, assets: union(record.assets, assetsOfOps(ops))
        };
        const written = await storage.appendOps({key: record.key, version: batch.version, batch}, next);
        if (!written.ok) {
            log('warn', `storing version ${batch.version} of ${record.key} failed`, written.error);
            return written;
        }
        adopt(project, next);
        canon.log.push(batch);
        canon.keys = ops.reduce(applyToKeys, canon.keys);
        canon.changedAt = batch.sentAt;
        return {ok: true, batch};
    };
    /** The version a request already applied got: the tab's last batch, or the version now (10.12, RC-03). */
    const appliedVersionOf = (project: ProjectState, canon: Canon, tabId: TabId) =>
        canon.log.findLast(batch => batch.from === tabId)?.version ?? project.record.version;
    const NOT_SHARED = (key: ProjectKey) => error('unknown-project', `project ${key} has no working copy`);

    const api: CoreInternals = {
        isRegistered: tabId => tabs.has(tabId),

        async hello(port, request) {
            if (request.protocol !== HUB_PROTOCOL) {
                return error('protocol-mismatch', `the worker speaks protocol ${HUB_PROTOCOL}, the tab ${request.protocol}`);
            }
            const tabId = request.tabId;
            port.tabId = tabId;
            const known = tabs.get(tabId);
            if (known) {
                known.lastBeatAt = clock.now();
            } else {
                tabs.set(tabId, {tabId, lastBeatAt: clock.now(), visible: true, answers: new Map(), moved: new Map()});
                waitForTabLock(tabId);
            }
            return {ok: true, protocol: HUB_PROTOCOL, epoch, workerVersion: options.workerVersion, persistent: storage.isPersistent(), workerLock};
        },

        heartbeat(port, beat) {
            const tab = port.tabId ? tabs.get(port.tabId) : undefined;
            if (!tab) return {epoch, known: false};
            tab.lastBeatAt = clock.now();
            tab.visible = beat.visible;
            return {epoch, known: true};
        },

        bye(port) {
            if (port.tabId) signal(port.tabId, 'bye');
        },

        openProject: (tabId, request) => serial(async () => {
            if (!tabs.has(tabId)) return NOT_REGISTERED();
            const identity = request.identity ?? {};
            for (const project of projects.values()) {
                const open = project.openBy.get(tabId);
                if (open && open.loadSeq === request.loadSeq && !request.resume) return {ok: true as const, ...open.answer};
            }
            let project: ProjectState | undefined;
            let baseSaveSeq: number;
            let created = false;
            if (request.resume) {
                // After a reconnect: keep the key and the base the tab loaded from (4.1, HC-15), unless another tab
                // already opened the same file under another key while this tab was away: then move there.
                const byHandle = identity.fileHandle || identity.folderHandle ? await match(identity, request.resume.key) : undefined;
                if (byHandle) {
                    project = byHandle;
                    baseSaveSeq = byHandle.record.saveSeq;
                } else {
                    project = lookup(request.resume.key);
                    if (!project) {
                        project = newProject(identity, request.resume.key);
                        project.record.saveSeq = request.resume.baseSaveSeq;
                    }
                    restoreHandles(project, identity);
                    baseSaveSeq = request.resume.baseSaveSeq;
                }
            } else {
                project = await match(identity);
                if (!project) {
                    project = newProject(identity);
                    created = true;
                }
                baseSaveSeq = project.record.saveSeq;
            }
            if (!tabs.has(tabId)) return NOT_REGISTERED();
            const answer = answerFor(project, tabId, baseSaveSeq, created);
            join(project, tabId, {loadSeq: request.loadSeq, title: request.title, answer});
            await persist(project);
            return {ok: true as const, ...answer};
        }),

        updateIdentity: (tabId, key, identity, reason) => serial(async () => {
            const tab = tabs.get(tabId);
            if (!tab) return NOT_REGISTERED();
            const project = lookup(key);
            if (!project) return tab.moved.get(key) ?? error('unknown-project', `no project ${key}`);
            const open = project.openBy.get(tabId);
            const loadSeq = open?.loadSeq ?? 0;
            const title = open?.title;
            const target = await match(identity, key);
            let result: OpenProjectAnswer;
            if (target) {
                // The file (or folder, or URL id) is a project the hub knows: move there; the base is its version now.
                const movers = reason === 'late' ? liveOpeners(project) : [tabId];
                if (!movers.includes(tabId)) movers.push(tabId);
                if (reason === 'late') {
                    emit(key, [{type: 'rekeyed', key, to: target.record.key}]);
                    moveSubscriptions(key, target.record.key);
                } else {
                    moveSubscriptions(key, target.record.key, tabId);
                }
                result = answerFor(target, tabId, target.record.saveSeq, false);
                for (const mover of movers) {
                    const moverOpen = project.openBy.get(mover);
                    project.openBy.delete(mover);
                    const moverAnswer = mover === tabId ? result : answerFor(target, mover, target.record.saveSeq, false);
                    join(target, mover, {loadSeq: moverOpen?.loadSeq ?? 0, title: moverOpen?.title, answer: moverAnswer});
                }
                await persist(target);
                if (reason === 'late' && project.openBy.size === 0) {
                    // The provisional record is merged into the one it turned out to be (4.2).
                    projects.delete(key);
                    dropTickets(ticket => ticket.key === key);
                    const deleted = await storage.deleteProject(key);
                    if (!deleted.ok) log('warn', `deleting the provisional project ${key} failed`, deleted.error);
                } else {
                    sendTabs(project);
                    if (liveOpeners(project).length === 0) {
                        project.record.lastClosedAt = clock.now();
                        await persist(project);
                    }
                }
            } else if (reason === 'late' && liveOpeners(project).every(other => other === tabId)) {
                // Nothing matches and no other tab shares the project: it simply learns its file.
                setIdentity(project, identity);
                result = answerFor(project, tabId, open?.answer.baseSaveSeq ?? project.record.saveSeq, false);
                await persist(project);
            } else {
                // Saved as a file the hub does not know (or the project is shared): a new project for this tab.
                const fresh = newProject(identity);
                moveSubscriptions(key, fresh.record.key, tabId);
                project.openBy.delete(tabId);
                sendTabs(project);
                result = answerFor(fresh, tabId, 0, true);
                join(fresh, tabId, {loadSeq, title, answer: result});
                await persist(fresh);
            }
            tab.moved.set(key, {ok: true, ...result});
            return {ok: true as const, ...result};
        }),

        closeProject: (tabId, key) => serial(async () => {
            const project = projects.get(key);
            if (!project) return;
            dropTickets(ticket => ticket.tabId === tabId && ticket.key === key);
            await leave(project, tabId);
        }),

        async subscribe(tabId, key, listener) {
            if (!tabs.has(tabId)) {
                release(listener);
                return NOT_REGISTERED();
            }
            if (!lookup(key)) {
                release(listener);
                return error('unknown-project', `no project ${key}`);
            }
            for (const subscription of [...subscriptions.values()]) {
                if (subscription.tabId === tabId && subscription.key === key) {
                    subscriptions.delete(subscription.id);
                    release(subscription.listener);
                }
            }
            const id = `s:${newId()}` as SubscriptionId;
            subscriptions.set(id, {id, tabId, key, listener});
            return {ok: true, id};
        },

        async unsubscribe(tabId, id) {
            const subscription = subscriptions.get(id) ?? transferSubscriptions.get(id);
            if (!subscription || subscription.tabId !== tabId) return;
            subscriptions.delete(id);
            transferSubscriptions.delete(id);
            release(subscription.listener);
        },

        beginSave: (tabId, request) => serial(async (): Promise<BeginSaveAnswer> => {
            const tab = tabs.get(tabId);
            if (!tab) return NOT_REGISTERED();
            const cached = tab.answers.get(request.reqId);
            if (cached) return cached as BeginSaveAnswer;
            const project = lookup(request.key);
            if (!project) return error('unknown-project', `no project ${request.key}`);
            // A new save of the tab replaces its earlier ticket (a write that failed never commits, 4.4).
            dropTickets(ticket => ticket.tabId === tabId);
            const target = request.target;
            if (target.kind === 'download') return remember(tab, request.reqId, {ok: true as const, ticket: null, recordKey: null});

            let recordProject = project;
            let checkCurrent = true;
            let appliedVersion: number | undefined;
            if (target.kind === 'handle' && !await sameEntry(project.fileHandle, target.handle)) {
                // Another file: not checked, unless another tab has that file open (4.4).
                const other = await fileProject(target.handle);
                if (other && other !== project) {
                    if (!request.force && liveOpeners(other).some(opener => opener !== tabId)) {
                        return remember(tab, request.reqId, error('target-open-elsewhere', 'the file is open in another tab',
                            conflictDetail(other)));
                    }
                    recordProject = other;
                } else if (!other) {
                    recordProject = newProject({fileHandle: target.handle});
                    recordProject.record.lastClosedAt = clock.now();
                }
                checkCurrent = recordProject === project;
            }
            if (checkCurrent) {
                const busy = busyTicket(project.record.key, tabId);
                if (busy) return remember(tab, request.reqId, error('save-busy', `tab ${busy.tabId} is saving this project now`));
                // 共有中で正本の版まで反映したタブは、今の保存の世代を基点とみなす（10.11）。
                if (request.appliedVersion !== undefined && await loadCanon(project) && request.appliedVersion === project.record.version) {
                    appliedVersion = request.appliedVersion;
                }
                if (!request.force && appliedVersion === undefined && request.baseSaveSeq < project.record.saveSeq) {
                    return remember(tab, request.reqId, error('save-conflict',
                        `another tab saved generation ${project.record.saveSeq} after this tab's base ${request.baseSaveSeq}`,
                        conflictDetail(project)));
                }
            }
            if (!tabs.has(tabId)) return NOT_REGISTERED();
            const ticket: Ticket = {id: newId(), tabId, key: recordProject.record.key, issuedAt: clock.now()};
            if (appliedVersion !== undefined) ticket.appliedVersion = appliedVersion;
            tickets.set(ticket.id, ticket);
            return remember(tab, request.reqId, {ok: true as const, ticket: ticket.id, recordKey: ticket.key});
        }),

        commitSave: (tabId, request) => serial(async (): Promise<CommitSaveAnswer> => {
            const tab = tabs.get(tabId);
            if (!tab) return NOT_REGISTERED();
            const cached = tab.answers.get(request.reqId);
            if (cached) return cached as CommitSaveAnswer;
            if (!request.recordKey) return remember(tab, request.reqId, {ok: true as const, mark: null});
            const ticket = request.ticket ? tickets.get(request.ticket) : undefined;
            const valid = !!ticket && ticket.tabId === tabId && ticket.key === request.recordKey;
            if (request.ticket) tickets.delete(request.ticket);
            let project = lookup(request.recordKey);
            if (!project) {
                // The worker was replaced and nothing was stored: record the save anyway (4.4).
                const target = request.target;
                project = newProject(target.kind === 'handle' ? {fileHandle: target.handle}
                    : target.kind === 'folder' ? {folderHandle: target.folderHandle} : {}, request.recordKey);
                project.record.saveSeq = request.recordKey === request.key ? request.baseSaveSeq : 0;
            }
            const record = project.record;
            if ((record.seen[tabId] ?? 0) >= request.reqId) {
                // Applied before the worker was replaced: do not record it twice.
                return remember(tab, request.reqId, {ok: true as const, mark: record.lastSave});
            }
            const overwroteNewer = !valid && request.recordKey === request.key && request.baseSaveSeq < record.saveSeq;
            const mark: SaveMark = {saveSeq: record.saveSeq + 1, tabId, at: clock.now()};
            if (request.title !== undefined) mark.title = request.title;
            if (overwroteNewer) mark.overwroteNewer = true;
            const version = valid ? ticket.appliedVersion : undefined;
            if (version !== undefined) mark.version = version;
            else if (project.canon) mark.version = record.version;
            record.saveSeq = mark.saveSeq;
            record.lastSave = mark;
            record.seen[tabId] = request.reqId;
            // Stored first, then answered and sent (R6).
            await persist(project);
            emit(record.key, [{type: 'saved', key: record.key, mark}], tabId);
            return remember(tab, request.reqId, {ok: true as const, mark});
        }),

        async abortSave(tabId, ticketId) {
            const ticket = tickets.get(ticketId);
            if (ticket && ticket.tabId === tabId) tickets.delete(ticketId);
        },

        transferPut: (tabId, entry, reqId) => serial(async () => {
            const tab = tabs.get(tabId);
            if (!tab) return NOT_REGISTERED();
            const cached = tab.answers.get(reqId);
            if (cached) return cached as HubResult<{persisted: boolean}>;
            let bytes: number;
            try {
                bytes = utf8Length(JSON.stringify(entry));
            } catch {
                return remember(tab, reqId, error('too-large', 'the entry cannot be measured as JSON'));
            }
            if (bytes > maxTransferBytes) return remember(tab, reqId, error('too-large', `${bytes} bytes, more than ${maxTransferBytes}`));
            if (transfer && entry.time <= transfer.time) return remember(tab, reqId, {ok: true as const, persisted: false});
            transfer = entry;
            const written = await storage.putTransfer({v: 1, entry, bytes});
            if (!written.ok) log('warn', 'storing the transfer failed; it is kept in memory', written.error);
            for (const subscription of transferSubscriptions.values()) {
                if (subscription.tabId !== tabId) call(subscription.listener, entry);
            }
            return remember(tab, reqId, {ok: true as const, persisted: written.ok});
        }),

        transferGet: () => transfer,

        async transferSubscribe(tabId, listener) {
            if (!tabs.has(tabId)) {
                release(listener);
                return NOT_REGISTERED();
            }
            for (const subscription of [...transferSubscriptions.values()]) {
                if (subscription.tabId !== tabId) continue;
                transferSubscriptions.delete(subscription.id);
                release(subscription.listener);
            }
            const id = `t:${newId()}` as SubscriptionId;
            transferSubscriptions.set(id, {id, tabId, listener});
            return {ok: true, id};
        },

        /* --- stage 2 (10.2) --- */

        shareProject: (tabId, request) => serial(async (): Promise<HubResult<ShareAnswer>> => {
            const tab = tabs.get(tabId);
            if (!tab) return NOT_REGISTERED();
            const cached = tab.answers.get(request.reqId);
            if (cached) return cached as HubResult<ShareAnswer>;
            const project = lookup(request.key);
            if (!project) return error('unknown-project', `no project ${request.key}`);
            const limits = effectiveLimits(request.limits);
            const canon = await loadCanon(project);
            const record = project.record;
            if (canon) {
                // 正本がある：替えずに今の正本を返す。タブの上限を超える正本は共有しない（10.8）。
                const bytes = utf8Length(canon.projectJson);
                if (bytes > limits.projectJsonBytes) {
                    return remember(tab, request.reqId, error('too-large', `the canon is ${bytes} bytes, more than ${limits.projectJsonBytes}`));
                }
                // 送るのは最後のスナップショットと、その版とキー。タブはそこから catchUp で追い付く（10.4・10.7）。
                return remember(tab, request.reqId, {
                    ok: true as const, version: record.version, snapshotVersion: canon.snapshotVersion,
                    targetKeys: [...canon.snapshotKeys], created: false,
                    projectJson: canon.projectJson, unsaved: record.version > (record.lastSave?.version ?? 0),
                    workingCopyOnly: liveOpeners(project).every(opener => opener === tabId), changedAt: canon.changedAt
                });
            }
            const projectJson = request.projectJson;
            const bytes = typeof projectJson === 'string' ? utf8Length(projectJson) : Infinity;
            if (bytes > limits.projectJsonBytes) {
                return remember(tab, request.reqId, error('too-large', `${bytes} bytes, more than ${limits.projectJsonBytes}`));
            }
            if (record.version > 0 || record.snapshotVersion > 0) {
                // 正本のない記録に残った版：古い作業コピーの残りを消してから作る。
                await storage.deleteWorkingCopy(record.key);
            }
            const targetKeys = targetKeysOf(projectJson);
            const next: ProjectRecordV2 = {...record, version: 0, snapshotVersion: 0, targetKeys, assets: assetsOfProject(projectJson)};
            const written = await storage.putSnapshot({key: record.key, version: 0, projectJson}, next);
            if (!written.ok) return written;
            adopt(project, next);
            project.canon = {
                projectJson, snapshotVersion: 0, snapshotKeys: [...targetKeys], log: [], keys: [...targetKeys],
                undo: createUndoBuffers(), changedAt: clock.now()
            };
            return remember(tab, request.reqId, {
                ok: true as const, version: 0, snapshotVersion: 0, targetKeys: [...targetKeys], created: true, unsaved: false,
                workingCopyOnly: false
            });
        }),

        discardWorkingCopy: (tabId, key) => serial(async () => {
            const project = lookup(key);
            if (!project || !tabs.has(tabId)) return;
            if (liveOpeners(project).some(opener => opener !== tabId)) {
                // ほかのタブが使っている正本は捨てない（10.4：開いているタブがない時だけ）。
                log('warn', `discardWorkingCopy of ${key} ignored: another tab has it open`);
                return;
            }
            const written = await storage.deleteWorkingCopy(key);
            if (!written.ok) log('warn', `dropping the working copy of ${key} failed`, written.error);
            project.record = withoutWorkingCopy(project.record);
            project.canon = null;
        }),

        applyOps: (tabId, batch) => serial(async (): Promise<HubResult<{version: number}>> => {
            const tab = tabs.get(tabId);
            if (!tab) return NOT_REGISTERED();
            const cached = tab.answers.get(batch.reqId);
            if (cached) return cached as HubResult<{version: number}>;
            const project = lookup(batch.key);
            if (!project) return error('unknown-project', `no project ${batch.key}`);
            const canon = await loadCanon(project);
            if (!canon) return NOT_SHARED(batch.key);
            if ((project.record.seen[tabId] ?? 0) >= batch.reqId) {
                // 保存した後、答える前に Worker が替わった：同じ版を答える（RC-03）。
                return remember(tab, batch.reqId, {ok: true as const, version: appliedVersionOf(project, canon, tabId)});
            }
            if (project.editor !== tabId) return error('not-editor', `tab ${tabId} has not claimed the edit of ${batch.key}`);
            if (batch.baseVersion !== project.record.version) {
                return error('version-gap', `the batch is based on ${batch.baseVersion}, the canon is at ${project.record.version}`);
            }
            const ops = Array.isArray(batch.ops) ? batch.ops : [];
            for (const undoKey of new Set(ops.map(undoKeyOf))) await ensureUndo(project, canon, undoKey);
            const appended = await appendBatch(project, canon, tabId, batch.reqId, tabId, ops);
            if (!appended.ok) return {ok: false, error: appended.error};
            for (const undoKey of canon.undo.record(appended.batch)) await storeUndo(project, canon, undoKey);
            emit(project.record.key, [{type: 'ops', key: project.record.key, batch: appended.batch}], tabId);
            return remember(tab, batch.reqId, {ok: true as const, version: appended.batch.version});
        }),

        undo: (tabId, key, undoKey, redo, reqId) => serial(async (): Promise<HubResult<{applied: boolean}>> => {
            const tab = tabs.get(tabId);
            if (!tab) return NOT_REGISTERED();
            const cached = tab.answers.get(reqId);
            if (cached) return cached as HubResult<{applied: boolean}>;
            const project = lookup(key);
            if (!project) return error('unknown-project', `no project ${key}`);
            const canon = await loadCanon(project);
            if (!canon) return NOT_SHARED(key);
            if ((project.record.seen[tabId] ?? 0) >= reqId) return remember(tab, reqId, {ok: true as const, applied: true});
            if (project.editor !== tabId) return error('not-editor', `tab ${tabId} has not claimed the edit of ${key}`);
            await ensureUndo(project, canon, undoKey);
            const entry = canon.undo.peek(undoKey, redo);
            if (!entry) return remember(tab, reqId, {ok: true as const, applied: false});
            const ops = redo ? entry.ops.map(op => ({...op})) : invertEntry(entry).ops;
            if (!applicable(canon.keys, ops)) {
                // 対象がもうない：その項目を捨て、何もしない（10.10、UB-09）。
                canon.undo.drop(undoKey, redo);
                await storeUndo(project, canon, undoKey);
                return remember(tab, reqId, {ok: true as const, applied: false});
            }
            const appended = await appendBatch(project, canon, tabId, reqId, 'hub', ops);
            if (!appended.ok) return {ok: false, error: appended.error};
            canon.undo.move(undoKey, redo);
            await storeUndo(project, canon, undoKey);
            // Undo の結果は、頼んだタブを含む全タブに送る。
            emit(key, [{type: 'ops', key, batch: appended.batch}]);
            return remember(tab, reqId, {ok: true as const, applied: true});
        }),

        snapshot: (tabId, key, projectJson, targetKeys, version, limits) => serial(async (): Promise<HubResult<{taken: boolean}>> => {
            if (!tabs.has(tabId)) return NOT_REGISTERED();
            const project = lookup(key);
            if (!project) return error('unknown-project', `no project ${key}`);
            const canon = await loadCanon(project);
            if (!canon) return NOT_SHARED(key);
            const record = project.record;
            // その版より後の op が来ていれば採らない（10.7、CN-09）。
            if (version !== record.version || version < canon.snapshotVersion) return {ok: true, taken: false};
            if (typeof projectJson !== 'string' || utf8Length(projectJson) > effectiveLimits(limits).projectJsonBytes) {
                return {ok: true, taken: false};
            }
            const next: ProjectRecordV2 = {
                ...record, snapshotVersion: version, targetKeys: [...targetKeys], assets: union(record.assets, assetsOfProject(projectJson))
            };
            const written = await storage.putSnapshot({key, version, projectJson}, next);
            if (!written.ok) {
                log('warn', `storing the snapshot ${version} of ${key} failed`, written.error);
                return {ok: true, taken: false};
            }
            adopt(project, next);
            canon.projectJson = projectJson;
            canon.snapshotVersion = version;
            canon.snapshotKeys = [...targetKeys];
            canon.log = canon.log.filter(batch => batch.version > version);
            canon.keys = applyBatchesToKeys(canon.snapshotKeys, canon.log);
            return {ok: true, taken: true};
        }),

        catchUp: (tabId, key, fromVersion) => serial(async (): Promise<HubResult<CatchUp>> => {
            if (!tabs.has(tabId)) return NOT_REGISTERED();
            const project = lookup(key);
            if (!project) return error('unknown-project', `no project ${key}`);
            const canon = await loadCanon(project);
            if (!canon) return NOT_SHARED(key);
            return {ok: true, ...catchUpFrom({...canon, version: project.record.version}, fromVersion)};
        }),

        async missingAssets(md5exts) {
            const have = new Set(await storage.listAssetKeys());
            return md5exts.filter(md5ext => !have.has(md5ext));
        },

        putAsset: (tabId, record, reqId, limits) => serial(async (): Promise<HubResult<{persisted: boolean}>> => {
            const tab = tabs.get(tabId);
            if (!tab) return NOT_REGISTERED();
            const cached = tab.answers.get(reqId);
            if (cached) return cached as HubResult<{persisted: boolean}>;
            if (!record || !(record.data instanceof ArrayBuffer)) {
                return remember(tab, reqId, error('storage-failed', 'asset data must be an ArrayBuffer (R3)'));
            }
            const bytes = record.data.byteLength;
            const limit = effectiveLimits(limits).assetBytes;
            if (bytes > limit) return remember(tab, reqId, error('too-large', `${record.md5ext} is ${bytes} bytes, more than ${limit}`));
            recentAssets.set(record.md5ext, clock.now());
            const written = await storage.putAsset({...record, bytes});
            if (!written.ok) return written;
            return remember(tab, reqId, {ok: true as const, persisted: storage.isPersistent()});
        }),

        async getAsset(md5ext) {
            return (await storage.getAsset(md5ext)) ?? null;
        },

        claimEdit: (tabId, key, claimOptions) => serial(async (): Promise<HubResult<{version: number}>> => {
            if (!tabs.has(tabId)) return NOT_REGISTERED();
            const project = lookup(key);
            if (!project) return error('unknown-project', `no project ${key}`);
            const holder = project.editor ?? null;
            if (holder && holder !== tabId && tabs.has(holder)) {
                // ロックはタブが持つ。記録を替えるだけで、前の持ち主の送り途中の op は失われる（10.9、D4）。
                log('info', `tab ${tabId} took the edit of ${key} from ${holder}${claimOptions?.steal ? ' (steal)' : ''}`);
            }
            await loadCanon(project);
            setEditor(project, tabId);
            return {ok: true, version: project.record.version};
        }),

        releaseEdit: (tabId, key) => serial(async () => {
            const project = projects.get(key);
            if (project?.editor === tabId) setEditor(project, null);
        })
    };

    function conflictDetail(project: ProjectState): SaveConflictDetail {
        const last = project.record.lastSave;
        const detail: SaveConflictDetail = {savedBy: last?.tabId ?? null, savedAt: last?.at ?? 0, savedByOpen: !!last && tabs.has(last.tabId)};
        if (last?.title !== undefined) detail.savedTitle = last.title;
        return detail;
    }

    internals.set(core, api);
    return core;
}

/** One API object per connected port (3.1): `Comlink.expose(createPortApi(core), port)`. */
export function createPortApi(core: HubCore): HubPortApi & HubPortApiStage2 {
    const api = internals.get(core);
    if (!api) throw new TypeError('createPortApi needs a core made by createHubCore');
    const port: PortState = {tabId: null};
    /** The tab of this port, if it said hello and the hub still has it. */
    const tab = () => port.tabId && api.isRegistered(port.tabId) ? port.tabId : null;
    return {
        hello: request => api.hello(port, request),
        heartbeat: beat => api.heartbeat(port, beat),
        bye: () => api.bye(port),
        async openProject(request) {
            const tabId = tab();
            return tabId ? api.openProject(tabId, request) : NOT_REGISTERED();
        },
        async updateIdentity(key, identity, reason) {
            const tabId = tab();
            return tabId ? api.updateIdentity(tabId, key, identity, reason) : NOT_REGISTERED();
        },
        async closeProject(key) {
            if (port.tabId) await api.closeProject(port.tabId, key);
        },
        async subscribe(key, listener) {
            const tabId = tab();
            if (!tabId) {
                try {
                    (listener as RemoteListener<unknown>)[releaseProxy]?.();
                } catch {
                    // Already released.
                }
                return NOT_REGISTERED();
            }
            return api.subscribe(tabId, key, listener as unknown as RemoteListener<ProjectEvent[]>);
        },
        async unsubscribe(id) {
            if (port.tabId) await api.unsubscribe(port.tabId, id);
        },
        async beginSave(request) {
            const tabId = tab();
            return tabId ? api.beginSave(tabId, request) : NOT_REGISTERED();
        },
        async commitSave(request) {
            const tabId = tab();
            return tabId ? api.commitSave(tabId, request) : NOT_REGISTERED();
        },
        async abortSave(ticket) {
            if (port.tabId) await api.abortSave(port.tabId, ticket);
        },
        async transferPut(entry, reqId) {
            const tabId = tab();
            return tabId ? api.transferPut(tabId, entry, reqId) : NOT_REGISTERED();
        },
        async transferGet() {
            return api.transferGet();
        },
        async transferSubscribe(listener) {
            const tabId = tab();
            if (!tabId) {
                try {
                    (listener as RemoteListener<unknown>)[releaseProxy]?.();
                } catch {
                    // Already released.
                }
                return NOT_REGISTERED();
            }
            return api.transferSubscribe(tabId, listener as unknown as RemoteListener<TransferEntry>);
        },
        diagnostics: () => core.diagnostics(),
        // Stage 2 (detailed design 10.2).
        async shareProject(request) {
            const tabId = tab();
            return tabId ? api.shareProject(tabId, request) : NOT_REGISTERED();
        },
        async discardWorkingCopy(key) {
            const tabId = tab();
            if (tabId) await api.discardWorkingCopy(tabId, key);
        },
        async applyOps(batch) {
            const tabId = tab();
            return tabId ? api.applyOps(tabId, batch) : NOT_REGISTERED();
        },
        async undo(key, undoKey, redo, reqId) {
            const tabId = tab();
            return tabId ? api.undo(tabId, key, undoKey, redo, reqId) : NOT_REGISTERED();
        },
        async snapshot(key, projectJson, targetKeys, version, limits) {
            const tabId = tab();
            return tabId ? api.snapshot(tabId, key, projectJson, targetKeys, version, limits) : NOT_REGISTERED();
        },
        async catchUp(key, fromVersion) {
            const tabId = tab();
            return tabId ? api.catchUp(tabId, key, fromVersion) : NOT_REGISTERED();
        },
        missingAssets: md5exts => api.missingAssets(md5exts),
        async putAsset(record, reqId, limits) {
            const tabId = tab();
            return tabId ? api.putAsset(tabId, record, reqId, limits) : NOT_REGISTERED();
        },
        getAsset: md5ext => api.getAsset(md5ext),
        async claimEdit(key, claimOptions) {
            const tabId = tab();
            return tabId ? api.claimEdit(tabId, key, claimOptions) : NOT_REGISTERED();
        },
        async releaseEdit(key) {
            if (port.tabId) await api.releaseEdit(port.tabId, key);
        }
    };
}
