// SPDX-License-Identifier: MPL-2.0
//
// タブ側の段階2のまとめ役（詳細設計 10.2・10.4〜10.12）。捕捉・反映・編集の結果だけの値・編集の権利をまとめ、
// 送信の直列化（前の `applyOps` の答えが来てから次を送る）、1つのマイクロタスクの op を1回の `applyOps` にする
// こと（op だけで 4MB を超えたら分ける）、版の飛びの `catchUp`、静かになって 100ms 後のスナップショット、
// Undo の依頼を受け持つ。
//
// 外から受け取るもの（`SyncInternals`）：Worker への口（`port`）、編集の権利（`gate`、製品では edit-gate.ts）、
// 共有の始まり（`share`、製品では share.ts）。`port` だけを渡すと、`front` で動く小さな門（sync-gate.ts）と、
// `port.shareProject` を直接呼ぶ共有の始まりを使う（Worker の代わりのページの中の hub、CP・RP）。
// 文書の Worker への結線（`port` なし）は、share.ts・edit-gate.ts の実装を待つ（#991）。
//
// Plus Editor の `attachToWorkspace` が `attachWorkspaceHub` を通してここを呼ぶ（10.13）。hub がない・共有しない
// （大きすぎる、`replaceProject` がない、SharedWorker がない）ときは、何も包まずに単独のタブのまま動く。

import type {
    AppliedBatch, AttachWorkspaceHubOptions, EditGateState, HubLimits, HubPortApiStage2, Op, ProjectEvent, ProjectKey,
    TabId, TargetKey, UndoKey, UndoProvider
} from '../types.ts';
import type {HubClock} from '../worker/hub-core.ts';
import {notImplemented} from '../not-implemented.ts';
import {attachCapture, md5extOf, originalsOf, runtimeOf, type AssetSource, type BlocklyLike, type ScratchVmLike} from './capture.ts';
import {canonProjectJson, createEditedState, expandPrimitives} from './edited-state.ts';
import {createReplay, workspaceOf} from './replay.ts';
import {createFrontGate, type SyncGate, type SyncGateDeps} from './sync-gate.ts';

export type {SyncGate, SyncGateDeps} from './sync-gate.ts';

/** The stage 2 calls the sync makes, for one project of one tab. Called with `Reflect.apply` only (10.1, #9). */
export interface SyncPort extends Pick<HubPortApiStage2, 'shareProject' | 'discardWorkingCopy' | 'applyOps' | 'undo' |
    'snapshot' | 'catchUp' | 'missingAssets' | 'putAsset' | 'getAsset' | 'claimEdit' | 'releaseEdit'> {
    readonly tabId: TabId;
    readonly key: ProjectKey;
    /** The project's events (`ops`, `editor`, `saved`, …). Returns the unsubscribe. */
    subscribe(listener: (events: ProjectEvent[]) => void): () => void;
    /** A fresh request id (3.5). */
    nextReqId(): number;
}

/** Whether the tab's unit of windows is in front (10.9), as the edit gate reads it. */
export interface FrontSource {
    isFront(): boolean;
    subscribe(listener: () => void): () => void;
}

/** What the sync gives the share step: the VM's project in the canon's form, its assets, and the canon loader. */
export interface SyncShareContext {
    port: SyncPort;
    /** This VM's project as the canon keeps it (ids not optimized, input values as blocks with this VM's ids). */
    projectJson(): string;
    /** Sends the assets of this VM's project the worker lacks. */
    uploadAssets(): Promise<void>;
    /** Loads the canon into the VM (`replaceProject`), its missing assets first; nothing it does is captured. */
    loadCanon(projectJson: string): Promise<void>;
}

/** How sharing started: the canon this tab now has. */
export interface SyncShared {
    version: number;
    targetKeys: TargetKey[];
    created: boolean;
    /** The canon as this tab has it (what it sent, or what it loaded). */
    projectJson: string;
}

/** Starts sharing the project (share.ts in Plus Editor). Null: the tab stays alone. */
export type SyncShareStart = (context: SyncShareContext) => Promise<SyncShared | null>;

/** Test-only replacements, and the collaborators the tab core passes until the document's link is wired (#991). */
export interface SyncInternals {
    /** In place of the document's link to the worker (a page without the worker, CP and RP). */
    port?: SyncPort;
    /** In place of `visibilityState`, `hasFocus()` and the events of the unit's windows (the small gate). */
    front?: FrontSource;
    /** The edit gate (edit-gate.ts `createEditGate` bound to the port and the document). Default: the small gate on `front`. */
    gate?: (deps: SyncGateDeps) => SyncGate;
    /** The share step (share.ts). Default: `port.shareProject`, then the canon or the assets. */
    share?: SyncShareStart;
    clock?: HubClock;
    log?(message: string, detail?: unknown): void;
}

export interface SyncOptions extends AttachWorkspaceHubOptions {
    /** Default: what Plus Editor gave `installWorkspaceHub` for this VM (10.13). */
    replaceProject?(projectJson: string): Promise<void>;
    setProjectChanged?(changed: boolean): void;
    vmModules?: {loadCostume?: unknown; loadSound?: unknown};
    limits?: Partial<HubLimits>;
    /** code-views' `refreshExternalBlockViews` (10.6 step 8). */
    refreshExternalBlockViews?(vm: object, targetIds: string[]): void;
    internals?: SyncInternals;
}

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
    /** Undo or redo in the buffer of `targetId` (or `__project__` for the stage), through the worker (10.10). */
    undo(targetId: string, redo: boolean): Promise<boolean>;
    /** Resolves when the ops and assets sent so far have their answers. */
    idle(): Promise<void>;
    dispose(): void;
}

/** The ops of one `applyOps` are at most this many bytes (10.5); assets go separately. */
const OPS_BATCH_BYTES = 4 * 1024 * 1024;
/** Quiet this long after the last applied version, the tab with the right sends a snapshot (10.6 step 9). */
const SNAPSHOT_QUIET_MS = 100;
const PROJECT: UndoKey = '__project__';

const handles = new WeakMap<object, {handle: SyncHandle; gate: () => SyncGate | null}>();

const realClock: HubClock = {
    now: () => Date.now(),
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
    clearInterval: handle => globalThis.clearInterval(handle as ReturnType<typeof setInterval>)
};

/** Calls a port method with `Reflect.apply` (the IE 11 build turns spread calls on a comlink remote into `.apply`, #9). */
function invoke<A extends unknown[], R>(port: object, method: (...args: A) => R, args: A): R {
    return Reflect.apply(method, port, args) as R;
}

/** The default share step: `shareProject`; the first tab sends its assets, a later one loads the canon (10.4). */
export function portShare(limits?: Partial<HubLimits>, setProjectChanged?: (changed: boolean) => void): SyncShareStart {
    return async context => {
        const {port} = context;
        const projectJson = context.projectJson();
        const answer = await invoke(port, port.shareProject, [{key: port.key, projectJson, reqId: port.nextReqId(), limits}]);
        if (!answer.ok) return null;
        if (answer.created || answer.projectJson === undefined) {
            await context.uploadAssets();
            return {version: answer.version, targetKeys: answer.targetKeys, created: true, projectJson};
        }
        await context.loadCanon(answer.projectJson);
        setProjectChanged?.(answer.unsaved);
        return {version: answer.version, targetKeys: answer.targetKeys, created: false, projectJson: answer.projectJson};
    };
}

/** Starts capture, replay and the edit gate for the VM of `options` (10.13 `attachToWorkspace`). */
export async function attachSync(options: SyncOptions): Promise<SyncHandle> {
    const internals = options.internals ?? {};
    if (!internals.port) return notImplemented('attachSync over the document link (share.ts and edit-gate.ts)');
    const port: SyncPort = internals.port;
    const makeGate = internals.gate ?? (internals.front
        ? (deps: SyncGateDeps) => createFrontGate({key: port.key, front: internals.front!, hub: port, deps, applied: () => applied,
            clock: internals.clock, log})
        : null);
    if (!makeGate) return notImplemented('attachSync: the edit gate of the document (edit-gate.ts)');

    const vm = options.vm as ScratchVmLike;
    const blockly = await options.getBlockly() as BlocklyLike;
    const clock = internals.clock ?? realClock;
    const log = internals.log ?? ((message: string, detail?: unknown) => console.warn(`workspace-hub: ${message}`, detail ?? ''));
    const {tabId, key} = port;
    const runtime = runtimeOf(vm);

    /* --- keys of targets (10.7) ----------------------------------------------------------------------------- */

    const keyOfTarget = new Map<string, TargetKey>();
    const targetOfKey = new Map<TargetKey, string>();
    let addedKeys = 0;
    const bindKey = (targetKey: TargetKey, targetId: string | undefined) => {
        const old = targetOfKey.get(targetKey);
        if (old) keyOfTarget.delete(old);
        targetOfKey.delete(targetKey);
        if (targetId) {
            keyOfTarget.set(targetId, targetKey);
            targetOfKey.set(targetKey, targetId);
        }
    };
    const bindAll = (targetKeys: TargetKey[]) => {
        keyOfTarget.clear();
        targetOfKey.clear();
        originalsOf(vm).forEach((target, i) => { if (targetKeys[i]) bindKey(targetKeys[i], target.id); });
    };
    const currentKeys = () => originalsOf(vm).map(target => keyOfTarget.get(target.id));

    /* --- state ------------------------------------------------------------------------------------------- */

    const edited = createEditedState();
    let shared = false;
    let disposed = false;
    let applied = 0;
    let gate: SyncGate | null = null;
    const waiters: {version: number; resolve: () => void}[] = [];
    let pending: Op[] = [];
    let pendingAssets = new Map<string, AssetSource>();
    let flushQueued = false;
    let sendChain: Promise<void> = Promise.resolve();
    let sending = 0;
    let applyChain: Promise<void> = Promise.resolve();
    let snapshotTimer: unknown = null;

    const capture = attachCapture({
        vm, blockly, tabId, log,
        keyOf: id => keyOfTarget.get(id),
        addKey(id) {
            let next: TargetKey;
            do next = `s:${tabId}:${++addedKeys}` as TargetKey; while (targetOfKey.has(next));
            bindKey(next, id);
            return next;
        },
        removeKey(id) {
            const old = keyOfTarget.get(id);
            if (old) bindKey(old, undefined);
        },
        mayCapture: () => shared && !disposed && (gate?.state() === 'editable' || gate?.state() === 'releasing'),
        emit(op, assets) {
            edited.track(op);
            pending.push(op);
            for (const asset of assets) pendingAssets.set(asset.md5ext, asset);
            if (!flushQueued) {
                flushQueued = true;
                queueMicrotask(flush);
            }
        }
    });

    const replay = createReplay({
        vm, blockly, capture, edited, log,
        targetOf: targetKey => targetOfKey.get(targetKey),
        bindKey,
        fetchAsset: md5ext => invoke(port, port.getAsset, [md5ext]),
        vmModules: options.vmModules ?? {},
        refreshExternalBlockViews: options.refreshExternalBlockViews
    });

    /* --- sending (10.5: one microtask, serial, 4 MB) ------------------------------------------------------------- */

    function enqueueSend(job: () => Promise<void>): Promise<void> {
        sending++;
        const run = sendChain.then(job).catch(error => log('sync: a send failed', error));
        sendChain = run.finally(() => { sending--; });
        return run;
    }

    function flush(): void {
        flushQueued = false;
        if (!pending.length) return;
        const ops = pending;
        const assets = [...pendingAssets.values()];
        pending = [];
        pendingAssets = new Map();
        void enqueueSend(() => sendOps(ops, assets));
    }

    async function uploadAssets(sources: AssetSource[]): Promise<void> {
        if (!sources.length) return;
        const missing = new Set(await invoke(port, port.missingAssets, [sources.map(source => source.md5ext)]));
        for (const source of sources) {
            if (!missing.has(source.md5ext)) continue;
            missing.delete(source.md5ext);
            const answer = await invoke(port, port.putAsset, [source.record(), port.nextReqId(), options.limits]);
            if (!answer.ok) log('sync: an asset was not stored', {md5ext: source.md5ext, error: answer.error});
        }
    }

    /** Ops in batches of at most 4 MB of JSON. */
    function chunks(ops: Op[]): Op[][] {
        const out: Op[][] = [];
        let current: Op[] = [];
        let bytes = 0;
        for (const op of ops) {
            const size = JSON.stringify(op).length;
            if (current.length && bytes + size > OPS_BATCH_BYTES) {
                out.push(current);
                current = [];
                bytes = 0;
            }
            current.push(op);
            bytes += size;
        }
        if (current.length) out.push(current);
        return out;
    }

    async function sendOps(ops: Op[], assets: AssetSource[]): Promise<void> {
        await uploadAssets(assets);
        for (const chunk of chunks(ops)) {
            const send = () => invoke(port, port.applyOps, [{key, reqId: port.nextReqId(), baseVersion: applied, ops: chunk}]);
            let answer = await send();
            if (!answer.ok && answer.error.code === 'version-gap') {
                await enqueueApply(catchUpNow);
                answer = await send();
            }
            if (!answer.ok) {
                log('sync: ops were not applied by the worker', answer.error);
                continue;
            }
            const version = answer.version;
            await enqueueApply(() => noteOwn(version));
        }
    }

    /* --- applying (10.6) ------------------------------------------------------------------------------------- */

    function enqueueApply<T>(job: () => Promise<T>): Promise<T> {
        const run = applyChain.then(job);
        applyChain = run.then(() => {}, error => log('sync: applying failed', error));
        return run;
    }

    function markApplied(version: number): void {
        if (version <= applied) return;
        applied = version;
        for (const waiter of waiters.filter(w => w.version <= applied)) {
            waiters.splice(waiters.indexOf(waiter), 1);
            waiter.resolve();
        }
        scheduleSnapshot();
    }

    async function noteOwn(version: number): Promise<void> {
        if (version <= applied) return;
        if (version === applied + 1) markApplied(version);
        else await catchUpNow();
    }

    async function receive(batch: AppliedBatch): Promise<void> {
        if (!shared || disposed || batch.version <= applied) return;
        if (batch.version > applied + 1) {
            // 版が飛んだ：Worker の記録から追い付く（このまとまりも含まれる）
            await catchUpNow();
            if (batch.version <= applied) return;
            log('sync: a version gap the worker could not fill', {applied, version: batch.version});
            return;
        }
        if (batch.from !== tabId) await replay.apply(batch);
        markApplied(batch.version);
    }

    async function catchUpNow(): Promise<void> {
        if (!shared || disposed) return;
        const answer = await invoke(port, port.catchUp, [key, applied]);
        if (!answer.ok) {
            log('sync: catchUp failed', answer.error);
            return;
        }
        const batches = [...answer.batches].sort((x, y) => x.version - y.version);
        if (answer.how === 'reload') {
            await loadCanon(answer.projectJson);
            bindAll(answer.targetKeys);
            edited.reset(answer.projectJson, answer.targetKeys);
            applied = batches.length ? batches[0].version - 1 : answer.version;
        }
        for (const batch of batches) {
            if (batch.version <= applied) continue;
            // 自分の op は VM にある。読み込み直した後は正本にないので反映する
            if (answer.how === 'reload' || batch.from !== tabId) await replay.apply(batch);
            markApplied(batch.version);
        }
        markApplied(answer.version);
    }

    /* --- the canon (10.4, 10.7) ------------------------------------------------------------------------------ */

    const storage = () => runtime.storage as {get(id: string): unknown; cache(type: unknown, format: string, data: Uint8Array, id: string): unknown;
        AssetType: Record<string, unknown>} | undefined;

    /** Every asset of this VM's project. */
    function projectAssets(): AssetSource[] {
        const sources = new Map<string, AssetSource>();
        for (const target of originalsOf(vm)) {
            for (const item of [...target.getCostumes(), ...target.getSounds()]) {
                const asset = item.asset as {assetId: string; dataFormat: string; assetType: {name: string}; data: Uint8Array} | undefined;
                const md5ext = md5extOf(item);
                if (!asset || sources.has(md5ext)) continue;
                sources.set(md5ext, {
                    md5ext, bytes: asset.data.byteLength,
                    record: () => ({md5ext, assetType: asset.assetType.name as never, dataFormat: asset.dataFormat,
                        data: asset.data.slice().buffer as ArrayBuffer, bytes: asset.data.byteLength})
                });
            }
        }
        return [...sources.values()];
    }

    async function loadCanon(projectJson: string): Promise<void> {
        if (!options.replaceProject) throw new Error('replaceProject is missing');
        const store = storage();
        const project = JSON.parse(projectJson) as {targets: {costumes?: {assetId: string; dataFormat: string; md5ext?: string}[];
            sounds?: {assetId: string; dataFormat: string; md5ext?: string}[]}[]};
        if (store) {
            for (const target of project.targets) {
                for (const item of [...(target.costumes ?? []), ...(target.sounds ?? [])]) {
                    const md5ext = item.md5ext ?? `${item.assetId}.${item.dataFormat}`;
                    const assetId = md5ext.split('.')[0];
                    if (store.get(assetId)) continue;
                    const record = await invoke(port, port.getAsset, [md5ext]);
                    if (record) store.cache(store.AssetType[record.assetType], record.dataFormat, new Uint8Array(record.data), assetId);
                }
            }
        }
        const replace = options.replaceProject;
        await capture.suppress(() => replace(projectJson));
    }

    const projectJsonNow = () => {
        const toJSON = vm.toJSON as (targetId?: string, opts?: {allowOptimization?: boolean}) => string;
        const json = Reflect.apply(toJSON, vm, [undefined, {allowOptimization: false}]) as string;
        return JSON.stringify(expandPrimitives(JSON.parse(json) as {targets: unknown[]}, vm));
    };

    /* --- snapshot (10.7) ------------------------------------------------------------------------------------- */

    function scheduleSnapshot(): void {
        if (!shared || disposed) return;
        if (snapshotTimer !== null) clock.clearTimeout(snapshotTimer);
        snapshotTimer = clock.setTimeout(takeSnapshot, SNAPSHOT_QUIET_MS);
    }

    function takeSnapshot(): void {
        snapshotTimer = null;
        if (!shared || disposed || gate?.state() !== 'editable') return;
        const blocklyQueue = (blockly.Events as {FIRE_QUEUE_?: unknown[]}).FIRE_QUEUE_;
        if (pending.length || sending > 0 || (blocklyQueue?.length ?? 0) > 0) {
            scheduleSnapshot();
            return;
        }
        void enqueueSend(async () => {
            if (pending.length || gate?.state() !== 'editable') return;
            const keys = currentKeys();
            if (keys.some(k => !k)) return;
            const version = applied;
            const json = canonProjectJson(vm, edited, keys as TargetKey[]);
            const answer = await invoke(port, port.snapshot, [key, json, keys as TargetKey[], version, options.limits]);
            if (!answer.ok) log('sync: the snapshot was refused', answer.error);
        });
    }

    /* --- share, subscribe, gate ------------------------------------------------------------------------------ */

    async function drain(): Promise<void> {
        for (;;) {
            await capture.settled();
            // Blockly はイベントを setTimeout 0 で送る
            await new Promise(resolve => setTimeout(resolve, 0));
            flush();
            const current = sendChain;
            await current;
            if (current === sendChain && !pending.length && !flushQueued) return;
        }
    }

    const share = internals.share ?? portShare(options.limits, options.setProjectChanged);
    let outcome: SyncShared | null = null;
    if (options.replaceProject) {
        try {
            outcome = await share({port, projectJson: projectJsonNow, uploadAssets: () => uploadAssets(projectAssets()), loadCanon});
        } catch (error) {
            log('sync: sharing did not start', error);
        }
    }
    let unsubscribe = () => {};
    if (outcome) {
        bindAll(outcome.targetKeys);
        edited.reset(outcome.projectJson, outcome.targetKeys);
        applied = outcome.version;
        shared = true;
        unsubscribe = port.subscribe(events => {
            for (const event of events) {
                if (event.type === 'ops') void enqueueApply(() => receive(event.batch)).catch(() => {});
            }
        });
        const ws = () => workspaceOf(vm, blockly) as {cancelCurrentGesture?(): void} | undefined;
        gate = makeGate({
            catchUp: () => enqueueApply(catchUpNow),
            drain,
            endGesture() {
                capture.endDrag();
                ws()?.cancelCurrentGesture?.();
            }
        });
    }

    const handle: SyncHandle = {
        shared: () => shared && !disposed,
        gateState: () => gate?.state() ?? 'idle',
        onGateState: listener => gate?.onState(listener) ?? (() => {}),
        version: () => applied,
        whenApplied(version) {
            if (version <= applied) return Promise.resolve();
            return new Promise(resolve => { waiters.push({version, resolve}); });
        },
        targetKey: targetId => keyOfTarget.get(targetId),
        async undo(targetId, redo) {
            if (!shared || disposed) return false;
            const undoKey: UndoKey | undefined = targetId === PROJECT ? PROJECT : keyOfTarget.get(targetId);
            if (!undoKey) return false;
            flush();
            let done = false;
            await enqueueSend(async () => {
                const answer = await invoke(port, port.undo, [key, undoKey, redo, port.nextReqId()]);
                done = answer.ok && answer.applied;
            });
            return done;
        },
        idle: drain,
        dispose() {
            if (disposed) return;
            disposed = true;
            if (snapshotTimer !== null) clock.clearTimeout(snapshotTimer);
            unsubscribe();
            gate?.dispose();
            capture.dispose();
            handles.delete(options.vm);
        }
    };
    handles.set(options.vm, {handle, gate: () => gate});
    return handle;
}

/** The sync of `vm`, when one is attached. */
export function syncFor(vm: object): SyncHandle | undefined {
    return handles.get(vm)?.handle;
}

/** Puts a window the tab opened into the tab's unit (10.9). Returns the detach. */
export function attachSyncWindow(vm: object, window: Window): () => void {
    const gate = handles.get(vm)?.gate();
    return gate?.attachWindow ? gate.attachWindow(window as never) : () => {};
}

/** The port code-views takes (10.10), or undefined while the VM's project is not shared. */
export function syncUndoProvider(vm: object): UndoProvider | undefined {
    const handle = syncFor(vm);
    if (!handle?.shared()) return undefined;
    return {
        undo: (_vm, targetId, redo) => handle.undo(targetId, redo),
        canUndo: () => handle.shared()
    };
}
