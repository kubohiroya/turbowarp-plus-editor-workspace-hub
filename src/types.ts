// SPDX-License-Identifier: MPL-2.0
//
// turbowarp-plus-editor-workspace-hub: types of the detailed design (turbowarp-plus-editor#989).
// Stage 1 is implemented; the stage 2 part is a sketch to be revisited after stage 1.
//
// It typechecks on its own (TypeScript 5.9.3):
//   npx -y -p typescript@5 tsc --noEmit --strict --lib es2022,dom <this file>
//   npx -y -p typescript@5 tsc --noEmit --strict --skipLibCheck --lib es2022,dom,webworker <this file>
// (`dom` and `webworker` together conflict inside TypeScript's own lib files, so the second needs --skipLibCheck.)
// The few comlink types it needs are declared below, so it does not import comlink.

/* ------------------------------------------------------------------------------------------------
 * comlink (the subset this API relies on; the real declarations are in comlink 4.4)
 * ---------------------------------------------------------------------------------------------- */

/** comlink's `releaseProxy` symbol. Calling it on a remote closes both ends of that proxy's port. */
export declare const releaseProxy: unique symbol;
/** comlink's `proxyMarker`: what `Comlink.proxy(value)` adds. */
export declare const proxyMarker: unique symbol;
export interface ProxyMarked {
    [proxyMarker]: true;
}
/** A function passed through `Comlink.proxy()` as the other side sees it: every call is a promise. */
export type RemoteFunction<F extends (...args: never[]) => unknown> =
    ((...args: Parameters<F>) => Promise<Awaited<ReturnType<F>>>) & {[releaseProxy](): void};
/** An object exposed with `Comlink.expose()` as the other side sees it after `Comlink.wrap()`. */
export type Remote<T> = {
    [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
} & {[releaseProxy](): void};

/* ------------------------------------------------------------------------------------------------
 * Names and constants
 * ---------------------------------------------------------------------------------------------- */

/** Bumped when the comlink API changes incompatibly. Part of the SharedWorker name. */
export const HUB_PROTOCOL = 1;
/** The SharedWorker name: tabs of another protocol get another worker. */
export const HUB_WORKER_NAME = `tw-plus-workspace-hub/p${HUB_PROTOCOL}`;
/** Web Lock names. The prefix follows the family's `tw-plus-<feature>:` convention (tw-plus-git-mutation, ...). */
export const LOCK_PREFIX = 'tw-plus-workspace-hub:';
export const lockNames = {
    /** Held by a tab for its whole life. The worker waits for it: granted means the tab is gone. */
    tab: (tabId: TabId) => `${LOCK_PREFIX}tab:${tabId}`,
    /** Held by the worker for its whole life. A tab waits for it: granted means the worker is gone. */
    worker: (epoch: Epoch) => `${LOCK_PREFIX}worker:${epoch}`,
    /** Stage 2. The right to edit one project. Held by at most one tab. */
    edit: (key: ProjectKey) => `${LOCK_PREFIX}edit:${key}`
} as const;
/** IndexedDB database name and the schema version this build writes. */
export const HUB_DB_NAME = 'tw-plus-workspace-hub';
export const HUB_DB_VERSION = 1; // stage 1; stage 2 is version 2

/** Timing (Q7). Every value can be overridden for tests. */
export interface HubTiming {
    /** Tab: heartbeat interval. Default 1000. */
    beatMs: number;
    /** Tab: no answer within this means the worker is lost. Default 2000. */
    answerTimeoutMs: number;
    /** Tab: the first connection must answer within this, or the tab works alone. Default 5000. */
    firstConnectTimeoutMs: number;
    /** Worker: a tab silent this long is dropped. Default 30000. */
    tabTimeoutMs: number;
    /** Worker: how often silence is checked. Default 1000. */
    sweepMs: number;
    /** Worker: a save ticket nobody committed is dropped after this. Default 120000. */
    saveTicketTtlMs: number;
    /** Tab: how long a save waits for a reconnecting worker before it goes ahead without arbitration. Default 3000. */
    saveWaitMs: number;
    /** Stage 2. Worker: the editing tab silent this long is no longer counted as the editor. Default 3000. */
    editorSilentMs: number;
}
export const DEFAULT_TIMING: HubTiming = {
    beatMs: 1000, answerTimeoutMs: 2000, firstConnectTimeoutMs: 5000, tabTimeoutMs: 30000, sweepMs: 1000,
    saveTicketTtlMs: 120000, saveWaitMs: 3000, editorSilentMs: 3000
};

/** Retention (Q4). */
export interface HubRetention {
    /** A project record no tab has opened for this long is deleted. Stage 1 default: 30 days. */
    projectRecordMs: number;
    /** Stage 2. The working copy of a project no tab has open is deleted after this. Default: 7 days. */
    workingCopyMs: number;
    /** Cleanup runs at most this often (at worker start and after a project closes). Default: 1 day. */
    cleanupEveryMs: number;
}

/* ------------------------------------------------------------------------------------------------
 * Identifiers
 * ---------------------------------------------------------------------------------------------- */

declare const brand: unique symbol;
type Brand<T, B extends string> = T & {readonly [brand]: B};
/** One page load. `crypto.randomUUID()`; not stored, so a duplicated tab gets its own. */
export type TabId = Brand<string, 'TabId'>;
/** One project in the hub: `p:` + a UUID the hub makes. Never derived from a file name. */
export type ProjectKey = Brand<string, 'ProjectKey'>;
/** One run of the worker: a tab that sees another epoch knows the worker was replaced. */
export type Epoch = Brand<string, 'Epoch'>;
/** Grows by one per request that changes state, per tab. Starts at 1 for every tab id. */
export type RequestId = number;
/** Stage 2. Stable key of a target: `t:<index>` from the canonical order, or `s:<tab>:<n>` for one a tab added. */
export type TargetKey = Brand<string, 'TargetKey'>;
/** Stage 2. The project's own undo buffer (adding and deleting sprites, settings). */
export const PROJECT_UNDO_KEY = '__project__';
export type UndoKey = TargetKey | typeof PROJECT_UNDO_KEY;
/** `assetId.dataFormat`, the key that removes duplicates across projects. */
export type Md5Ext = string;

/* ------------------------------------------------------------------------------------------------
 * Results and errors
 * ---------------------------------------------------------------------------------------------- */

/**
 * Expected failures come back as values, not as thrown errors: comlink sends only the message, name and
 * stack of a thrown Error, so a code or other fields would be lost. A thrown error means a bug.
 */
export type HubResult<T> = ({ok: true} & T) | {ok: false; error: HubError};

export type HubErrorCode =
    /** The tab speaks another protocol: it works alone. */
    | 'protocol-mismatch'
    /** The worker does not know this tab (it was replaced, or dropped the tab): say hello again. */
    | 'not-registered'
    /** The key names no project this worker has or can load. */
    | 'unknown-project'
    /** Another tab saved this file after this tab loaded it. */
    | 'save-conflict'
    /** Another live tab is saving this file now. */
    | 'save-busy'
    /** The file is open as another project in another tab. */
    | 'target-open-elsewhere'
    /** The ticket expired or belongs to a worker that was replaced. */
    | 'stale-ticket'
    /** Larger than the hub accepts. */
    | 'too-large'
    /** IndexedDB refused the write for lack of space (after one cleanup and retry). */
    | 'storage-quota'
    /** IndexedDB failed otherwise, or a newer schema took the database. */
    | 'storage-failed'
    | 'storage-blocked'
    /** Stage 2. */
    | 'not-editor'
    | 'version-gap'
    /** Co-creation: the other person has the target. */
    | 'not-owner'
    | 'offline'
    /** The room has another guest now. */
    | 'full'
    /** The project here was edited or belongs to a file: another one is not put in its place. */
    | 'unsaved';

export interface HubError {
    code: HubErrorCode;
    /** For the log, in English. What the user sees is worded by the tab side. */
    message: string;
    /** Facts the tab may show or act on (who saved, when). */
    detail?: SaveConflictDetail;
}
export interface SaveConflictDetail {
    savedBy: TabId | null;
    savedAt: number;
    /** The title the saving tab reported, if any, for the dialog. */
    savedTitle?: string;
    /** Whether the tab that saved is still open. */
    savedByOpen: boolean;
}

/* ------------------------------------------------------------------------------------------------
 * Connection
 * ---------------------------------------------------------------------------------------------- */

export interface HelloRequest {
    protocol: number;
    tabId: TabId;
    /** The package version of the tab, for diagnostics only. */
    clientVersion: string;
}
export interface HelloAnswer {
    protocol: number;
    epoch: Epoch;
    workerVersion: string;
    /** False when IndexedDB could not be opened: the hub works from memory only. */
    persistent: boolean;
    /**
     * True when the worker holds `lockNames.worker(epoch)`. A tab then waits for that lock and reconnects as soon as
     * the worker is gone, instead of after a heartbeat times out (5.2). Absent from a worker before 0.1.1.
     */
    workerLock?: boolean;
}

export interface Heartbeat {
    tabId: TabId;
    visible: boolean;
    /** Stage 2: the projects this tab holds the right to edit. */
    editing?: ProjectKey[];
}
export interface HeartbeatAnswer {
    epoch: Epoch;
    /** False: the worker dropped this tab (silent too long). The tab connects again and catches up. */
    known: boolean;
}

/* ------------------------------------------------------------------------------------------------
 * Projects (stage 1)
 * ---------------------------------------------------------------------------------------------- */

/**
 * What the tab knows about where its project came from (Q1). The hub matches in this order:
 * file handle (`isSameEntry`), project folder handle (`isSameEntry`), URL project id. With none of them the
 * project is new every time it is opened.
 */
export interface ProjectIdentity {
    fileHandle?: FileSystemFileHandle | null;
    folderHandle?: FileSystemDirectoryHandle | null;
    /** The GUI's project id when it is not the default project ('0') and there is no file or folder. */
    urlProjectId?: string | null;
}
export type IdentityKind = 'file' | 'folder' | 'url' | 'none';

export interface OpenProjectRequest {
    identity: ProjectIdentity;
    /** The tab's counter of project loads; tells a new load from the same load reported again. */
    loadSeq: number;
    /** The title the GUI shows, for the conflict dialog of other tabs. */
    title?: string;
    /** After a reconnect: what this tab had, so the hub keeps the key and the base it loaded from. */
    resume?: {key: ProjectKey; baseSaveSeq: number};
}
export interface OpenProjectAnswer {
    key: ProjectKey;
    kind: IdentityKind;
    /** The save generation this load is based on. */
    baseSaveSeq: number;
    /** The latest save the hub knows of, by any tab. */
    lastSave: SaveMark | null;
    /** Other live tabs that have this project open now. */
    otherTabs: number;
    /** True when no record matched and the hub made a new project. */
    created: boolean;
}

/** One save the hub recorded. */
export interface SaveMark {
    saveSeq: number;
    tabId: TabId;
    at: number;
    title?: string;
    /** Set when the save was recorded although the tab's base was older (a commit after a lost worker). */
    overwroteNewer?: boolean;
    /** Stage 2: the canon version the saved content had (10.11). Tabs at this version clear their unsaved mark. */
    version?: number;
}

/** Where a save goes, as the tab knows it (passed to the hook by Plus Editor's save connection). */
export type SaveTarget =
    | {kind: 'handle'; handle: FileSystemFileHandle}
    | {kind: 'folder'; folderHandle: FileSystemDirectoryHandle}
    | {kind: 'download'; filename: string};

export interface BeginSaveRequest {
    key: ProjectKey;
    baseSaveSeq: number;
    target: SaveTarget;
    reqId: RequestId;
    /** True after the user chose to overwrite in the conflict dialog. */
    force?: boolean;
    /** Stage 2: the canon version this tab has applied while the project is shared (10.11). */
    appliedVersion?: number;
}
export type BeginSaveAnswer = HubResult<{
    /** Null for a download: nothing to commit. */
    ticket: string | null;
    /** The project the save will be recorded on: the tab's own, or the project of the target file. */
    recordKey: ProjectKey | null;
}>;

export interface CommitSaveRequest {
    ticket: string | null;
    key: ProjectKey;
    /** Repeated so a commit can be recorded after the worker was replaced and the ticket is gone. */
    recordKey: ProjectKey | null;
    target: SaveTarget;
    baseSaveSeq: number;
    reqId: RequestId;
    title?: string;
}
export type CommitSaveAnswer = HubResult<{mark: SaveMark | null}>;

/** Events of one project, sent to its subscribers. */
export type ProjectEvent =
    | {type: 'saved'; key: ProjectKey; mark: SaveMark}
    | {type: 'tabs'; key: ProjectKey; openTabs: number}
    /** The record was merged into another (a tab saved this project as a file another project has). */
    | {type: 'rekeyed'; key: ProjectKey; to: ProjectKey}
    /** Stage 2. */
    | {type: 'ops'; key: ProjectKey; batch: AppliedBatch}
    | {type: 'editor'; key: ProjectKey; editor: TabId | null}
    /** Co-creation: owners changed, or something waits for the other hub. */
    | {type: 'room'; key: ProjectKey; room: RoomState | null}
    /** The project was replaced by the host's: every tab loads it. */
    | {type: 'reseed'; key: ProjectKey}
    | {type: 'progress'; key: ProjectKey; id: string; sent: number; total: number}
    /** A command is done, as `version`, or refused. Every tab gets it; the one that asked knows the id. */
    | {type: 'command'; key: ProjectKey; id: string; version?: number; refused?: CommandRefusal};

/** What the tab passes to `subscribe`, wrapped with `Comlink.proxy()`. Returns nothing: the hub never waits. */
export type ProjectListener = ((events: ProjectEvent[]) => void) & ProxyMarked;
export type SubscriptionId = Brand<string, 'SubscriptionId'>;

/* ------------------------------------------------------------------------------------------------
 * Script transfer (stage 1)
 * ---------------------------------------------------------------------------------------------- */

/** The same record `turbowarp-script-transfer` keeps in localStorage today: `{time, script}`. */
export interface TransferEntry {
    /** Milliseconds; the newer one wins, as in the existing clipboard. */
    time: number;
    /** A ScriptFile of turbowarp-script-transfer; the hub does not read it. */
    script: unknown;
}
export type TransferListener = ((entry: TransferEntry) => void) & ProxyMarked;

/* ------------------------------------------------------------------------------------------------
 * The API the worker exposes on each port (stage 1)
 * ---------------------------------------------------------------------------------------------- */

/**
 * One object per connected port (`onconnect = e => Comlink.expose(createPortApi(hub), e.ports[0])`).
 * After `hello`, every call on the port is on behalf of that tab, so no call repeats the tab id.
 * A call before `hello` answers `not-registered`.
 */
export interface HubPortApi {
    hello(request: HelloRequest): Promise<HubResult<HelloAnswer>>;
    heartbeat(beat: Heartbeat): HeartbeatAnswer;
    /** From `pagehide`. Not awaited by the tab. */
    bye(): void;

    openProject(request: OpenProjectRequest): Promise<HubResult<OpenProjectAnswer>>;
    /** The file, folder or URL id changed after the load (a file handle set later, Save As). */
    updateIdentity(key: ProjectKey, identity: ProjectIdentity, reason: 'late' | 'saved-as'): Promise<HubResult<OpenProjectAnswer>>;
    closeProject(key: ProjectKey): Promise<void>;
    /** One subscription per tab and project; a second one releases the first. */
    subscribe(key: ProjectKey, listener: ProjectListener): Promise<HubResult<{id: SubscriptionId}>>;
    unsubscribe(id: SubscriptionId): Promise<void>;

    beginSave(request: BeginSaveRequest): Promise<BeginSaveAnswer>;
    commitSave(request: CommitSaveRequest): Promise<CommitSaveAnswer>;
    abortSave(ticket: string): Promise<void>;

    transferPut(entry: TransferEntry, reqId: RequestId): Promise<HubResult<{persisted: boolean}>>;
    transferGet(): Promise<TransferEntry | null>;
    transferSubscribe(listener: TransferListener): Promise<HubResult<{id: SubscriptionId}>>;

    /** Tests and diagnostics only. */
    diagnostics(): HubDiagnostics;
}

export interface HubDiagnostics {
    epoch: Epoch;
    persistent: boolean;
    tabs: {tabId: TabId; lastBeatAt: number; projects: ProjectKey[]}[];
    projects: {key: ProjectKey; kind: IdentityKind; saveSeq: number; openTabs: number; subscriptions: number}[];
    /** Every signal that a tab is gone, in order: for tests of the three ways of detection. */
    tabSignals: {tabId: TabId; via: 'bye' | 'lock' | 'silence'; at: number; dropped: boolean}[];
}

/** The tab's view of the API through `Comlink.wrap(port)`. */
export type HubRemote = Remote<HubPortApi>;

/* ------------------------------------------------------------------------------------------------
 * Persistence: IndexedDB `tw-plus-workspace-hub`
 * ---------------------------------------------------------------------------------------------- */

/** Store `meta`, out-of-line keys. */
export interface MetaRecords {
    schema: {schemaVersion: number; createdAt: number; writtenBy: string};
    lastCleanup: number;
}

/** Store `projects` (version 1), keyPath `key`. Indexes: `urlProjectId`, `lastOpenedAt`. */
export interface ProjectRecordV1 {
    v: 1;
    key: ProjectKey;
    kind: IdentityKind;
    // No file or folder handle: the Worker keeps handles in memory only (S1; Chromium 153 closes when a stored
    // handle is read back). Reconnecting tabs send theirs again with `resume`.
    urlProjectId?: string;
    saveSeq: number;
    lastSave: SaveMark | null;
    /** Last applied request id per tab, so a request sent again is not applied twice. */
    seen: Record<string, RequestId>;
    createdAt: number;
    lastOpenedAt: number;
    /** Set when the last tab closes it; cleared when a tab opens it. */
    lastClosedAt: number | null;
}

/** Store `transfer`, out-of-line key `'latest'`. */
export interface TransferRecordV1 {
    v: 1;
    entry: TransferEntry;
    bytes: number;
}

/* --- version 2 (stage 2, sketch) --- */

/** Store `projects` (version 2): version 1 plus the working copy's bookkeeping. */
export interface ProjectRecordV2 extends Omit<ProjectRecordV1, 'v'> {
    v: 2;
    /** Version of the canonical project: grows by one per applied op. */
    version: number;
    /** The version the stored snapshot is at; ops after it are in `ops`. */
    snapshotVersion: number;
    /** Stable keys of the snapshot's targets, in the snapshot's order. */
    targetKeys: TargetKey[];
    /** md5ext of every asset the working copy and its undo entries use. */
    assets: Md5Ext[];
}
/** Store `snapshots`, keyPath `key`: the edit-only project.json (SB3-compatible). */
export interface SnapshotRecordV2 {
    key: ProjectKey;
    version: number;
    projectJson: string;
}
/** Store `ops`, keyPath `[key, version]`: ops after the snapshot. */
export interface OpRecordV2 {
    key: ProjectKey;
    version: number;
    batch: AppliedBatch;
}
/** Store `undo`, keyPath `[key, undoKey]`. */
export interface UndoRecordV2 {
    key: ProjectKey;
    undoKey: UndoKey;
    undo: UndoEntry[];
    redo: UndoEntry[];
}
/** Store `assets`, keyPath `md5ext`. ArrayBuffer, never Blob (WebKit refused Blobs, R3). */
export interface AssetRecordV2 {
    md5ext: Md5Ext;
    assetType: 'ImageVector' | 'ImageBitmap' | 'Sound';
    dataFormat: string;
    data: ArrayBuffer;
    bytes: number;
}

/* ------------------------------------------------------------------------------------------------
 * Ops (stage 2, sketch; revisited after stage 1)
 * ---------------------------------------------------------------------------------------------- */

/** Blockly events as `toJson()` gives them, plus what undo needs that `toJson()` leaves out (feasibility). */
export type BlockEvent =
    | {type: 'create'; blockId: string; xml: string; ids: string[]; group?: string}
    | {type: 'delete'; blockId: string; oldXml: string; ids: string[]; group?: string}
    | {type: 'change'; blockId: string; element: string; name?: string; newValue: unknown; oldValue: unknown; group?: string}
    | {type: 'move'; blockId: string; newParentId?: string; newInputName?: string; newCoordinate?: string;
        oldParentId?: string; oldInputName?: string; oldCoordinate?: string; group?: string};
export type VariableEvent =
    | {type: 'var_create'; varId: string; varName: string; varType: string; isLocal: boolean; isCloud: boolean; group?: string}
    | {type: 'var_delete'; varId: string; varName: string; varType: string; isLocal: boolean; isCloud: boolean; group?: string}
    | {type: 'var_rename'; varId: string; oldName: string; newName: string; group?: string};

/** Values of a target an edit sets: the fields of `state`. */
export interface TargetState {
    name?: string;
    x?: number;
    y?: number;
    direction?: number;
    size?: number;
    visible?: boolean;
    draggable?: boolean;
    rotationStyle?: string;
    currentCostume?: number;
    /** The index in `runtime.executableTargets` (the order of execution and drawing, 0 = the stage), not the renderer's order (10.5). */
    layerOrder?: number;
    volume?: number;
    costumes?: AssetDescriptor[];
    sounds?: AssetDescriptor[];
    /** Variable and list values set by an edit (a slider while nothing runs). */
    values?: Record<string, unknown>;
}
export interface AssetDescriptor {
    name: string;
    assetId: string;
    dataFormat: string;
    md5ext: Md5Ext;
    [field: string]: unknown;
}
/**
 * The project settings a `setting` op carries, named after the VM method that sets them (10.5):
 * `setFramerate` → `framerate` (number), `setInterpolation` → `interpolation` (boolean), `setRuntimeOptions` →
 * `runtimeOptions`, `setCompilerOptions` → `compilerOptions` (objects), `setStageSize` → `stageSize`
 * (`{width, height}`), `storeProjectOptions` → `storeProjectOptions` (`before` null, `after` true: the options were stored).
 * `setStageSettings` → `stageSettings` is Workbench's: the stage settings of the project, whole, or only `{width, height}`
 * when the project has none.
 */
export type SettingKey = 'framerate' | 'interpolation' | 'runtimeOptions' | 'compilerOptions' | 'stageSize' | 'stageSettings' | 'storeProjectOptions';
/**
 * A monitor in a `monitor` op: the runtime's monitor record without `value` (a run changes it every frame). Target ids
 * differ between tabs, so `targetId` is replaced by `target` (the key), and a sprite's monitor id `<targetId>_<rest>`
 * is sent as `<targetKey>_<rest>`. In a change, `before` and `after` hold only the fields that changed, and `target`.
 */
export interface MonitorRecord {
    id?: string;
    target?: TargetKey;
    spriteName?: string | null;
    opcode?: string;
    params?: Record<string, unknown>;
    mode?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    visible?: boolean;
    [field: string]: unknown;
}
export type NonBlockEvent =
    | {type: 'state'; before: TargetState; after: TargetState; group?: string}
    /** `layerOrder`: where it is drawn, when not in front (a duplicate goes behind the original). */
    | {type: 'spriteAdd'; key: TargetKey; sprite: unknown; assets: Md5Ext[]; layerOrder?: number; group?: string}
    | {type: 'spriteDelete'; key: TargetKey; sprite: unknown; assets: Md5Ext[]; group?: string}
    | {type: 'setting'; key: SettingKey; before: unknown; after: unknown; group?: string}
    /** The order of the sprites, by key (`reorderTarget`). */
    | {type: 'order'; before: TargetKey[]; after: TargetKey[]; group?: string}
    /** A monitor's record before and after (`null`: none), from the runtime's monitor requests. */
    | {type: 'monitor'; id: string; before: MonitorRecord | null; after: MonitorRecord | null; group?: string}
    /** Co-creation: the sprites' order and drawing order as the host's hub has them. Applied as they are. */
    | {type: 'roster'; order: TargetKey[]; layers: TargetKey[]; group?: string}
    /** Co-creation: blocks that still name a renamed sprite (`from`: its old name) or variable (`from`: its id) get the new name. */
    | {type: 'refs'; of: 'sprite' | 'variable'; from: string; to: string; group?: string};
export type OpEvent = BlockEvent | VariableEvent | NonBlockEvent;

/**
 * One edit. `target` is the key of the target the event belongs to. The ops of the whole project (`setting`,
 * `monitor`, `order`) use the stage's key as `target` and `undoKey: '__project__'`; `spriteAdd` and `spriteDelete`
 * use the sprite's key as `target` and `undoKey: '__project__'` (10.5, 10.10).
 */
export interface Op {
    target: TargetKey;
    /** The buffer the op is undone from, when it is not the target's own. */
    undoKey?: UndoKey;
    event: OpEvent;
}
/** What a tab sends: one microtask's worth of ops, in order. */
export interface OpBatch {
    key: ProjectKey;
    reqId: RequestId;
    /** The version the tab had applied when it made these ops. */
    baseVersion: number;
    ops: Op[];
}
/** What subscribers receive. */
export interface AppliedBatch {
    /** `peer`: the other person's hub (co-creation). */
    from: TabId | 'hub' | 'peer';
    /** The version after these ops. */
    version: number;
    ops: Op[];
    sentAt: number;
}
export interface UndoEntry {
    /** A Blockly event group, `vm:<tab>:<n>`, `drag:<tab>:<n>`, or `batch:<version>`. */
    group: string;
    ops: Op[];
    /** Co-creation: the other person changed this later. Without ops: a mark in a target's buffer. */
    other?: boolean;
}
/** Why an undo did nothing (co-creation): the other person's edit is newer, or this person does not edit the target now. */
export type UndoRefusal = CommandRefusal;

/** Stage 2 additions to the port API. */
export interface HubPortApiStage2 {
    /** The first tab sends its project; a later tab gets the canon back (10.4). */
    shareProject(request: {key: ProjectKey; projectJson: string; reqId: RequestId; limits?: Partial<HubLimits>}): Promise<HubResult<ShareAnswer>>;
    /** Drops the working copy left after every tab closed, when the user opens the file's content instead (10.4). */
    discardWorkingCopy(key: ProjectKey): Promise<void>;
    applyOps(batch: OpBatch): Promise<HubResult<{version: number}>>;
    undo(key: ProjectKey, undoKey: UndoKey, redo: boolean, reqId: RequestId): Promise<HubResult<{applied: boolean; refused?: UndoRefusal;
        /** The host was asked: a `command` event with this id tells the end. */
        command?: string}>>;
    snapshot(key: ProjectKey, projectJson: string, targetKeys: TargetKey[], version: number, limits?: Partial<HubLimits>): Promise<HubResult<{taken: boolean}>>;
    catchUp(key: ProjectKey, fromVersion: number): Promise<HubResult<CatchUp>>;
    missingAssets(md5exts: Md5Ext[]): Promise<Md5Ext[]>;
    putAsset(record: AssetRecordV2, reqId: RequestId, limits?: Partial<HubLimits>): Promise<HubResult<{persisted: boolean}>>;
    getAsset(md5ext: Md5Ext): Promise<AssetRecordV2 | null>;
    /** The tab got (or let go of) the Web Lock `edit:<key>`. The lock itself is the tab's; the hub only records it. */
    /** `steal`: the holder went silent and this tab waited (10.9, D4). */
    claimEdit(key: ProjectKey, options?: {steal?: boolean}): Promise<HubResult<{version: number}>>;
    releaseEdit(key: ProjectKey): Promise<void>;
}
/** Co-creation (src/worker/room.ts). */
export interface HubPortApiRoom {
    /** `joinRoom` starts it; again, it answers the room there is. */
    /** `open`: the host waits for a guest, who gets the project by `roomWelcome`. */
    joinRoom(key: ProjectKey, side: RoomSide, open?: boolean): Promise<HubResult<{room: RoomState}>>;
    /** Asks the host's hub for a change of the whole project (`isCommandOp`). The end comes as a `command` event. */
    command(key: ProjectKey, id: string, command: RoomCommand): Promise<HubResult<{}>>;
    /** The room of the project, if there is one; `fresh`: whether another project may take its place (`roomAdopt`). */
    roomState(key: ProjectKey): Promise<HubResult<{room: RoomState | null; fresh: boolean}>>;
    /** At the host: the project now, for a guest who comes. `full` with `ROOM_PEOPLE` in the room. */
    /** `who`: the browser that asks (`RoomPeer.who`): one that lost its line comes back to its own place. */
    roomWelcome(key: ProjectKey, who?: string): Promise<HubResult<{welcome: RoomWelcome}>>;
    /** At the host: a guest is out, and the guest's targets are nobody's. The guest keeps the project as it is. */
    roomRemove(key: ProjectKey, person: RoomPerson): Promise<HubResult<{}>>;
    /** At a guest: the project here becomes the host's, in its room. Only an unedited project without a file. */
    roomAdopt(key: ProjectKey, welcome: RoomWelcome): Promise<HubResult<{}>>;
    /** The bridge tab: the other side answers, or no longer. */
    /** `person`, here and below: whose line it is. Without it, the only one (at a guest, always the host). */
    roomLink(key: ProjectKey, linked: boolean, person?: RoomPerson): Promise<HubResult<{}>>;
    /** The bridge tab: how much of a command's images and sounds the other hub has, in bytes. Every tab gets it. */
    roomProgress(key: ProjectKey, id: string, sent: number, total: number): Promise<HubResult<{}>>;
    /** "I'll do it": nobody's target is this person's, the other's is asked for (`wants`). The answer comes as a `room` event. */
    takeTarget(key: ProjectKey, target: TargetKey): Promise<HubResult<{}>>;
    /** Lets an own target go to `to`, or to nobody, after the edits this hub already has. It is theirs when the host says so (`room` event). */
    giveTarget(key: ProjectKey, target: TargetKey, to: RoomPerson | null): Promise<HubResult<{}>>;
    /** The asking for a target is over: the owner keeps it, or the asker no longer wants it. */
    dropWant(key: ProjectKey, target: TargetKey): Promise<HubResult<{}>>;
    /**
     * The host ends the co-creation for all; a guest leaves it, and it goes on while another guest is there. Each keeps
     * the project as it is, all of it their own. While the other side answers, both send what the other lacks first;
     * without a line it ends here at once.
     */
    endRoom(key: ProjectKey): Promise<HubResult<{}>>;
    /** The bridge tab: what the other hub has not received (`ack`: the last it has). */
    roomOutbox(key: ProjectKey, ack: number, person?: RoomPerson): Promise<HubResult<{messages: RoomMessage[]}>>;
    /** The bridge tab: messages of the other hub, in order. Those already applied are skipped. */
    roomReceive(key: ProjectKey, messages: RoomMessage[], person?: RoomPerson): Promise<HubResult<{received: number}>>;
}

/* --- co-creation --- */

export type RoomSide = 'host' | 'guest';
/** A person in a room, as all in it call them. `guest` is the first guest's place, `guest2` the second's. */
export type RoomPerson = RoomSide | `guest${number}`;
/** How many people a room takes, the host among them. */
export const ROOM_PEOPLE = 5;
/** Another person in the room. */
export interface RoomPeer {
    id: RoomPerson;
    /** Whether their line to the host works. At a guest, the host's is the own line. */
    linked: boolean;
    /** For those this hub has a line to (at the host: all; at a guest: the host): the tab that carries it, their stay, and their last message here. */
    bridge?: TabId | null;
    stay?: string | null;
    received?: number;
}
/** What a guest gets to come in: the project as the host's canon keeps it, and the place in the messages after it. */
export interface RoomWelcome {
    room: string;
    projectJson: string;
    targetKeys: TargetKey[];
    /** The ops after `projectJson`, in order. */
    batches: Op[][];
    owners: Record<string, RoomPerson | null>;
    /** Who the guest is, and the others there. */
    me: RoomPerson;
    people: RoomPeer[];
    /** The host's last message that is already in the project. */
    seq: number;
    assets: Md5Ext[];
}
export interface RoomState {
    /** At a guest: this stay. At the host: that of the first guest there. Another one's messages do not fit. Null when both sides opened the project themselves. */
    id: string | null;
    /** This hub's side. */
    side: RoomSide;
    /** This hub's person. */
    me: RoomPerson;
    /** The others, the host first. */
    people: RoomPeer[];
    /** Who edits each target. Null: nobody yet. */
    owners: Record<string, RoomPerson | null>;
    /** The stage's key: its variables are for all sprites, and change by commands only. */
    stage: TargetKey;
    /** Own targets being let go: nobody edits them until the host answers. */
    giving: TargetKey[];
    /** Who asks for a target the other person has. */
    wants: Record<string, RoomPerson>;
    /** The co-creation is about to end, by this person (`asked`) or the other (`agreed`): nobody edits until then. */
    ending: 'asked' | 'agreed' | null;
    /** Whether the other side answers now (at the host: any guest). Without it a guest can edit its own targets, and nothing of the whole project. */
    linked: boolean;
    /** The tab that carries the messages, while linked (at the host: the first guest's; `people` has each). */
    bridge: TabId | null;
    /** Messages some other hub has not confirmed. */
    waiting: number;
    received: number;
}
/** A change of something the whole project has one of. It says what is wanted; the host's hub says what comes of it. */
export type RoomCommand =
    /** `behind`: drawn right behind this one (a duplicate). */
    | {do: 'add'; key: TargetKey; sprite: unknown; assets: Md5Ext[]; behind?: TargetKey}
    | {do: 'delete'; key: TargetKey; sprite: unknown; assets: Md5Ext[]}
    | {do: 'rename'; key: TargetKey; name: string}
    /** Drawn in front of all. */
    | {do: 'front'; key: TargetKey}
    /** To the place before another sprite; null: the last. */
    | {do: 'move'; key: TargetKey; before: TargetKey | null}
    | {do: 'setting'; key: SettingKey; before: unknown; after: unknown}
    | {do: 'monitor'; id: string; before: MonitorRecord | null; after: MonitorRecord | null}
    | {do: 'undo'; ops: Op[]}
    | {do: 'renameVariable'; varId: string; name: string}
    /** `check`: only asks whether it may be deleted. */
    | {do: 'deleteVariable'; varId: string; check?: boolean}
    /** A variable for all sprites with a name the host picks (blocks with a sprite's own variable shared to the stage). */
    /** `join`: one for all sprites with the same name and type will do (pasted blocks). */
    | {do: 'addVariable'; varId: string; varType: string; name: string; join?: boolean}
    /** Keeps a name for a variable, list or message this person is about to make or rename. */
    | {do: 'name'; varType: string; name: string; scope: TargetKey};
/** `version`: the two pages are of versions that do not fit; `offline`: the host cannot be asked now; `gone`: what it is about is not there; `name-used`: another variable has it; `in-use`: blocks of the other person use the variable. */
export type CommandRefusal = 'version' | 'full' | 'unsaved' | 'offline' | 'not-owner' | 'other-newer' | 'gone' | 'name-used' | 'in-use';
export type RoomMessageBody =
    | {kind: 'ops'; ops: Op[]; assets: Md5Ext[];
        /** Whose they are. */
        by: RoomPerson;
        /** The command they come from. */
        command?: string;
        /** The last message of the receiver's hub that the tab had when it made them. */
        seen?: number}
    /** A guest asks the host's hub. `received`: the last message of the host the guest's hub had. */
    | {kind: 'command'; id: string; command: RoomCommand; received: number; assets: Md5Ext[]}
    /** The end of a command that made no ops. */
    | {kind: 'answer'; id: string; refused?: CommandRefusal}
    | {kind: 'give'; target: TargetKey; to: RoomPerson | null}
    | {kind: 'want'; target: TargetKey}
    /** A guest: see `dropWant`. */
    | {kind: 'unwant'; target: TargetKey}
    /** The last message of a hub: the one that ends the co-creation, and the other's answer to it. */
    | {kind: 'end'}
    /** The host: who asks for it now. */
    | {kind: 'wanted'; target: TargetKey; by: RoomPerson | null}
    | {kind: 'owner'; target: TargetKey; owner: RoomPerson | null}
    /** The host: who is in the room now. */
    | {kind: 'people'; people: RoomPeer[]}
    /** In the place of a message for others: the numbers go on. */
    | {kind: 'none'};
export type RoomMessage = RoomMessageBody & {seq: number};

/** Stage 2: size limits in bytes (10.8). Defaults 5 MB and 10 MB; neither may exceed 50 MB. */
export interface HubLimits {
    projectJsonBytes: number;
    assetBytes: number;
}
export const DEFAULT_LIMITS: HubLimits = {projectJsonBytes: 5 * 1024 * 1024, assetBytes: 10 * 1024 * 1024};
export const LIMIT_CEILING_BYTES = 50 * 1024 * 1024;
export interface ShareAnswer {
    /** The canon's version now (the last applied op). */
    version: number;
    /**
     * The version `projectJson` is at: the last snapshot's. Equal to `version` when the canon was created now. A later
     * tab loads `projectJson`, takes this as its applied version and catches up with `catchUp(key, snapshotVersion)`
     * (10.4, 10.7).
     */
    snapshotVersion: number;
    /** The keys of the targets of `projectJson` (of this tab's project when it was created), in order. */
    targetKeys: TargetKey[];
    /** True when this tab's project became the canon. */
    created: boolean;
    /** The canon's last snapshot, when it was not created from this tab's project. */
    projectJson?: string;
    /** Whether the canon is newer than the last save (the unsaved mark, and the restore question when no tab is open). */
    unsaved: boolean;
    /** True when no other tab has the project open: a later tab asks before restoring (D2). */
    workingCopyOnly: boolean;
    /** When the canon last changed (ms), for the restore question. */
    changedAt?: number;
}
/**
 * What `catchUp(key, fromVersion)` answers (10.7).
 * - `log`: `batches` are every batch after `fromVersion`; `version` is the canon's version now.
 * - `reload`: the tab's version is older than the last snapshot. `version` is the snapshot's version, `projectJson`
 *   and `targetKeys` are the snapshot's, and `batches` are every batch after it. The tab loads the snapshot, takes
 *   `version` as applied, then applies `batches` in order.
 */
export type CatchUp =
    | {how: 'log'; version: number; batches: AppliedBatch[]}
    | {how: 'reload'; version: number; projectJson: string; targetKeys: TargetKey[]; batches: AppliedBatch[]};

/** Stage 2. States of the edit gate in the tab (section 9). */
export type EditGateState = 'idle' | 'waiting' | 'catching-up' | 'editable' | 'releasing' | 'reconnecting';

/* ------------------------------------------------------------------------------------------------
 * Tab side: what the package exports for Plus Editor's connections (stage 1)
 * ---------------------------------------------------------------------------------------------- */

/** The GUI's save preparation as Plus Editor's save connection calls it (workbench `prepareProjectSb3Save`). */
export type Serialize = <T>(run: () => T) => T;
export interface PreparedSave {
    assertCurrent(): void;
    serialize<T>(run: () => T): T;
    commit(): void;
}
export type PrepareProjectSb3Save = (vm: object, serialize: Serialize, current: () => boolean,
    target?: SaveTarget) => Promise<PreparedSave | undefined>;
/** project-folder's lock around a folder save (`saveWithLock`). */
export type SaveWithLock = <T>(save: () => Promise<T>) => Promise<T>;

export interface WorkspaceHubFeedback {
    /** A localized snackbar for sharing and co-creation. */
    notice?(text: string, timeout?: number): void;
    /** Keep the cursor busy until the work completes. */
    waitCursor?(until: Promise<void>): void;
}

/** What Plus Editor hands to `installWorkspaceHub` from `installExtensionHost`. */
export interface InstallWorkspaceHubOptions {
    /** Missing callbacks use the optional workbench peer. */
    feedback?: WorkspaceHubFeedback;
    document: Document;
    /** Same-origin URL of the worker script the build copied (dist/hub-worker.js). */
    workerUrl: URL;
    readFileHandle(): FileSystemFileHandle | null;
    readFolderHandle(): FileSystemDirectoryHandle | null;
    readUrlProjectId(): string | null;
    readTitle(): string | undefined;
    /** Called whenever any of the reads above may have changed (the GUI's store subscription). */
    subscribe(listener: () => void): () => void;
    getLocale(): string;
    timing?: Partial<HubTiming>;
    /** Stage 2 (10.13). Without `replaceProject` the tab does not share edits and works as in stage 1. */
    vmModules?: {loadCostume?: unknown; loadSound?: unknown};
    /** Loads a project.json into the VM as the GUI's restore points do; keeps the file handle and the title. */
    replaceProject?(projectJson: string): Promise<void>;
    /** Sets the GUI's unsaved mark. */
    setProjectChanged?(changed: boolean): void;
    /** Stage 2: size limits for sharing (10.8). Missing values take the defaults; values over the ceiling are capped. */
    limits?: Partial<HubLimits>;
    /** Tests: replace the SharedWorker. */
    connect?: (name: string) => MessagePort | null;
}
export interface WorkspaceHubInstallation {
    dispose(): void;
}

/** The port `turbowarp-script-transfer` accepts as `sharedClipboard` (new optional field). */
export interface SharedScriptClipboard {
    /** True while the hub is connected. */
    available(): boolean;
    /** The newest entry the hub has sent; synchronous because the menu reads it as it opens. */
    latest(): TransferEntry | null;
    put(entry: TransferEntry): Promise<void>;
    subscribe(listener: (entry: TransferEntry) => void): () => void;
}

/** Stage 2: what Plus Editor's `attachToWorkspace` passes (10.13). */
export interface AttachWorkspaceHubOptions {
    vm: object;
    getBlockly(): Promise<unknown>;
    document: Document;
    /**
     * Whether a workspace is the GUI's code area for this VM: code-views' `isCodeWorkspace`. Without it, the
     * code area is the workspace that listens with `vm.blockListener`, which misses the one `attachCodeWorkspace`
     * wires with its own listener.
     */
    isCodeWorkspace?(vm: object, workspace: object): boolean;
}
/** Stage 2: the port code-views takes to hand undo to the hub (10.10, 10.16). */
export interface UndoProvider {
    undo(vm: object, targetId: string, redo: boolean): Promise<boolean>;
    canUndo(vm: object, targetId: string, redo: boolean): boolean;
}

/** Stage 2: an asset an op uses (capture → sync). The record (a copy of the data) is made only when the worker lacks it (10.8). */
export interface AssetSource {
    md5ext: Md5Ext;
    bytes: number;
    record(): AssetRecordV2;
}

/**
 * Stage 2: the calls the sync makes for one project of one tab (link/sync.ts). Over the document's link they are
 * `stage2Calls(link)` for the project the share session shares; tests pass an in-page hub. Called with
 * `Reflect.apply` only (10.1, #9).
 */
export interface SyncPort extends Pick<HubPortApiStage2, 'shareProject' | 'discardWorkingCopy' | 'applyOps' | 'undo' |
    'snapshot' | 'catchUp' | 'missingAssets' | 'putAsset' | 'getAsset' | 'claimEdit' | 'releaseEdit'> {
    readonly tabId: TabId;
    readonly key: ProjectKey;
    /** The project's events (`ops`, `editor`, `saved`, ...). Returns the unsubscribe. */
    subscribe(listener: (events: ProjectEvent[]) => void): () => void;
    /** A fresh request id (3.5). */
    nextReqId(): RequestId;
}

/** Stage 2, tests: whether the tab's unit of windows is in front, in place of the windows' focus (10.9). */
export interface FrontSource {
    isFront(): boolean;
    subscribe(listener: () => void): () => void;
}

/** Stage 2: the sync of one VM (link/sync.ts `attachSync`), for the exports and tests. */
export interface SyncHandle {
    /** True while this tab shares the project's edits with the worker. */
    shared(): boolean;
    gateState(): EditGateState;
    /** Called on every change of the gate's state. Returns the unsubscribe. */
    onGateState(listener: (state: EditGateState) => void): () => void;
    /** The canon version this tab has applied. */
    version(): number;
    /** Resolves once this tab has applied `version`. */
    whenApplied(version: number): Promise<void>;
    /** The stable key of a target of this VM (10.7). */
    targetKey(targetId: string): TargetKey | undefined;
    /** Undo or redo in the buffer of `targetId` (or `__project__`), through the worker (10.10). */
    undo(targetId: string, redo: boolean): Promise<boolean>;
    /** Resolves when the ops and assets captured so far were sent and answered. */
    idle(): Promise<void>;
    dispose(): void;
}

export interface WorkspaceHubModule {
    installWorkspaceHub(vm: object, options: InstallWorkspaceHubOptions): WorkspaceHubInstallation;
    /** Wraps the existing preparation: arbitration first, then the inner one. Without a hub it returns `inner`'s behaviour. */
    withSaveArbitration(inner?: PrepareProjectSb3Save): PrepareProjectSb3Save;
    withFolderSaveArbitration(inner?: SaveWithLock): SaveWithLock;
    sharedScriptClipboard(document: Document): SharedScriptClipboard | undefined;
    /** Stage 2: capture, replay and the edit gate for the VM's workspace. */
    attachWorkspaceHub(options: AttachWorkspaceHubOptions): {dispose(): void};
    /** Stage 2: puts a window the tab opened into the tab's unit (10.9). Returns the detach. */
    attachWindow(vm: object, window: Window): () => void;
    /** Stage 2: the undo port for code-views, or undefined while the VM's project is not shared. */
    undoProvider(vm: object): UndoProvider | undefined;
}

/** The tab's connection state, for tests and (stage 2) the indicator. */
export type LinkState =
    | {kind: 'connecting'}
    | {kind: 'connected'; epoch: Epoch}
    | {kind: 'reconnecting'; reason: 'no-answer' | 'new-worker' | 'forgotten' | 'worker-error' | 'worker-gone' | 'pageshow'; since: number}
    /** `hub-error`: the hub threw (a bug, 3.3); the tab records it and works alone. */
    | {kind: 'alone'; reason: 'no-shared-worker' | 'no-web-locks' | 'first-connect-timeout' | 'protocol-mismatch' | 'hub-error' | 'disposed'};
