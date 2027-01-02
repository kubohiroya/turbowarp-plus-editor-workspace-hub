// SPDX-License-Identifier: MPL-2.0
//
// タブ側の段階2のまとめ役（詳細設計 10.2・10.4〜10.12）。捕捉・反映・編集の結果だけの値・編集の権利をまとめ、
// 送信の直列化（前の `applyOps` の答えが来てから次を送る）、1つのマイクロタスクの op を1回の `applyOps` にする
// こと（op だけで 4MB を超えたら分ける）、版の飛びとつなぎ直しの後の `catchUp`、静かになって 100ms 後の
// スナップショット、Undo の依頼、状態の帯を受け持つ。
//
// 文書の hub（Plus Editor、BR・PF）：共有の始まりは `installWorkspaceHub` が VM ごとに作った share.ts のセッション
// が行う（読み込みのたびに1度）。同期はそのセッションを `listen` して、共有が始まるたびに対応表と版を合わせ、
// edit-gate.ts の門を `startVmEditGate` で VM に1つ作る。イベントは project-session の購読を共に使う。
// RPC は hub-link の口（`stage2Calls`）で、`Reflect.apply` だけで呼ぶ（10.1、#9）。
//
// 試験の口（`internals.port`）：Worker の代わりのページの中の hub（CP・RP）。共有は `port.shareProject` を1度
// 呼び、門は同じ edit-gate.ts の門を、`internals.front` を窓に見立てて作る。
//
// hub がない・共有しない（大きすぎる、`replaceProject` がない、SharedWorker がない）ときは、何も送らずに
// 単独のタブのまま動く（門を作らないので入力も止めない）。

import {applySettings} from './settings.ts';
import type {
    AppliedBatch, AttachWorkspaceHubOptions, EditGateState, FrontSource, HubLimits, LinkState, Op, ProjectEvent, ProjectKey, RoomCommand,
    SyncHandle, SyncPort, TabId, TargetKey, UndoKey, UndoProvider
} from '../types.ts';
import type {HubClock} from '../worker/hub-core.ts';
import {attachCapture, md5extOf, originalsOf, runtimeOf, type AssetSource, type BlocklyLike, type ScratchVmLike} from './capture.ts';
import {vmBinding} from './context.ts';
import {bindEditGate, createEditGate, startVmEditGate, type EditGate, type EditGateLocks, type GateDocument,
    type GateWindow} from './edit-gate.ts';
import {canonProjectJson, createEditedState, expandPrimitives} from './edited-state.ts';
import {createReplay, workspaceOf} from './replay.ts';
import {roomCalls, shareSessionOf, stage2Calls, type ShareOutcome, type ShareSession, type Stage2Calls} from './share.ts';
import {attachCommands, type CommandEnd} from './commands.ts';
import {roomViewOf, type WorkHandle} from './co-creation.ts';
import {attachTargetLock} from './target-lock.ts';
import {createCommandStatus, showWaitCursor, spriteTile, type CommandStatusOptions} from '../ui/command-status.ts';
import {showStage2Notice} from '../ui/notice.ts';
import {createStatusBand, type StatusBand} from '../ui/status.ts';

export type {FrontSource, SyncHandle, SyncPort} from '../types.ts';

/** Test-only replacements (CP, RP). Plus Editor passes none. */
export interface SyncInternals {
    /** In place of the document's link and share session: an in-page hub. */
    port?: SyncPort;
    /** With `port`: in place of the tab's window as the gate's unit (its focus and visibility). */
    front?: FrontSource;
    clock?: HubClock;
    /** In place of workbench's wait cursor and snackbar. */
    commandStatus?: Partial<Pick<CommandStatusOptions, 'waitCursor' | 'notice'>>;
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

/** The ops of one `applyOps` are at most this many bytes (10.5); assets go separately. */
const OPS_BATCH_BYTES = 4 * 1024 * 1024;
/** Quiet this long after the last applied version, the tab with the right sends a snapshot (10.6 step 9). */
const SNAPSHOT_QUIET_MS = 100;
/** A send refused with `not-editor` (the worker was replaced, the right is being taken again) waits this long for it. */
const EDITABLE_WAIT_MS = 5000;
const PROJECT: UndoKey = '__project__';

const handles = new WeakMap<object, SyncHandle>();

const realClock: HubClock = {
    now: () => Date.now(),
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
    clearInterval: handle => globalThis.clearInterval(handle as ReturnType<typeof setInterval>)
};

const STAGE2_METHODS: (keyof Stage2Calls)[] = [
    'shareProject', 'discardWorkingCopy', 'applyOps', 'undo', 'snapshot', 'catchUp', 'missingAssets', 'putAsset', 'getAsset',
    'claimEdit', 'releaseEdit'
];

/** The calls of a test port, each with `Reflect.apply` (as `stage2Calls` over the link). */
function portCalls(port: SyncPort): Stage2Calls {
    const calls: Record<string, unknown> = {};
    for (const method of STAGE2_METHODS) {
        calls[method] = function portCall() {
            return Promise.resolve(Reflect.apply(port[method] as (...args: unknown[]) => unknown, port, Array.prototype.slice.call(arguments)));
        };
    }
    return calls as Stage2Calls;
}

/** A window of the gate made of a front source (tests): `focus` and `blur` follow it. */
function frontWindow(front: FrontSource): GateWindow & {dispose(): void} {
    const target = new EventTarget();
    const document = new EventTarget() as GateDocument;
    Object.defineProperty(document, 'visibilityState', {get: () => (front.isFront() ? 'visible' : 'hidden')});
    Object.defineProperty(document, 'hasFocus', {value: () => front.isFront()});
    const off = front.subscribe(() => target.dispatchEvent(new Event(front.isFront() ? 'focus' : 'blur')));
    return Object.assign(target, {document, dispose: off});
}

/** A handle that shares nothing: the tab works alone. */
function aloneHandle(): SyncHandle {
    return {
        shared: () => false, gateState: () => 'idle', onGateState: () => () => {}, version: () => 0,
        whenApplied: () => Promise.resolve(), targetKey: () => undefined, undo: async () => false, idle: async () => {},
        dispose() {}
    };
}

/** One project this tab shares now. */
interface Current {
    key: ProjectKey;
    calls: Stage2Calls;
    gate: EditGate | null;
    /** Undoes what `begin` set up outside the gate. */
    stop(): void;
}

/** Starts capture, replay and the edit gate for the VM of `options` (10.13 `attachToWorkspace`). */
export async function attachSync(options: SyncOptions): Promise<SyncHandle> {
    const internals = options.internals ?? {};
    const vm = options.vm as ScratchVmLike;
    const port = internals.port;
    const binding = port ? undefined : vmBinding(options.vm);
    const session: ShareSession | undefined = port ? undefined : shareSessionOf(options.vm);
    // installWorkspaceHub がない（hub を使わない）：単独のタブ
    if (!port && (!binding || !session)) return aloneHandle();

    const blockly = await options.getBlockly() as BlocklyLike;
    const clock = internals.clock ?? binding?.hub.clock ?? realClock;
    const log = internals.log ?? binding?.hub.log ?? ((message: string, detail?: unknown) => console.warn(`workspace-hub: ${message}`, detail ?? ''));
    const link = binding?.hub.link;
    const tabId: TabId = port ? port.tabId : link!.tabId;
    const nextReqId = () => (port ? port.nextReqId() : link!.nextReqId());
    const limits = () => session?.limits() ?? options.limits;
    const runtime = runtimeOf(vm);
    const view = options.document.defaultView;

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
    /** Co-creation. Without a room it lets everything through. */
    const room = roomViewOf(options.vm);
    let current: Current | null = null;
    let disposed = false;
    let applied = 0;
    const waiters: {version: number; resolve: () => void}[] = [];
    let pending: Op[] = [];
    /** `pending` has an edit made before the first right was here (the gate's `starting`). */
    let early = false;
    let pendingAssets = new Map<string, AssetSource>();
    let flushQueued = false;
    let sendChain: Promise<void> = Promise.resolve();
    let sending = 0;
    let applyChain: Promise<void> = Promise.resolve();
    let snapshotTimer: unknown = null;
    const gateListeners = new Set<(state: EditGateState) => void>();

    const gateState = (): EditGateState => current?.gate?.state() ?? 'idle';
    const isShared = () => !!current && !disposed;

    const newKey = (): TargetKey => {
        let next: TargetKey;
        do next = `s:${tabId}:${++addedKeys}` as TargetKey; while (targetOfKey.has(next));
        return next;
    };
    const capture = attachCapture({
        vm, blockly, tabId, log,
        keyOf: id => keyOfTarget.get(id),
        addKey(id) {
            const next = newKey();
            bindKey(next, id);
            return next;
        },
        removeKey(id) {
            const old = keyOfTarget.get(id);
            if (old) bindKey(old, undefined);
        },
        mayCapture: () => isShared() && !session?.replacing() && (gateState() === 'editable' || gateState() === 'releasing' ||
            !!current?.gate?.starting()),
        mayDo: op => room.mayDo(op),
        refused: () => reloadCanon(),
        bringToFront(targetKey) {
            if (!room.state()) return false;
            const work = room.begin({what: 'front'});
            void command({do: 'front', key: targetKey}).then(work.end);
            return true;
        },
        emit(op, assets) {
            edited.track(op);
            pending.push(op);
            if (current?.gate?.starting()) early = true;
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
        fetchAsset: md5ext => current ? current.calls.getAsset(md5ext) : Promise.resolve(null),
        vmModules: options.vmModules ?? {},
        refreshExternalBlockViews: options.refreshExternalBlockViews,
        isCodeWorkspace: options.isCodeWorkspace
    });

    /* --- commands to the host's hub (co-creation, commands.ts) --- */

    const asked = new Map<string, (end: CommandEnd) => void>();
    let commandIds = 0;
    /** Asks after the edits made so far, and resolves when this VM has what came of it. */
    function command(what: RoomCommand, assets: AssetSource[] = [], work?: WorkHandle): Promise<CommandEnd> {
        const to = current;
        if (!to || !link || disposed) return Promise.resolve({refused: 'offline'});
        (blockly.Events as {fireNow_?(): void}).fireNow_?.();
        flush();
        const id = `${tabId}:${++commandIds}`;
        work?.command(id);
        return new Promise(resolve => {
            asked.set(id, resolve);
            void enqueueSend(async () => {
                try {
                    await uploadAssets(to, assets);
                    const answer = await roomCalls(link).command(to.key, id, what);
                    if (answer.ok) return;
                    log('sync: a command was not taken', answer.error);
                } catch (error) {
                    log('sync: a command was not sent', error);
                }
                endCommand(id, {refused: 'offline'});
            });
        });
    }
    function endCommand(id: string, end: CommandEnd): void {
        asked.get(id)?.(end);
        asked.delete(id);
    }
    const commands = attachCommands({
        vm, blockly, capture, newKey, command, log,
        active: () => isShared() && !!room.state() && !session?.replacing(),
        keyOf: id => keyOfTarget.get(id), targetOf: targetKey => targetOfKey.get(targetKey),
        leaving: (targetKey, now) => room.leaving(targetKey, now), begin: work => room.begin(work)
    });
    const commandStatus = binding && options.document.body ? createCommandStatus({
        document: options.document, container: options.document.body, clock, locale: binding.hub.getLocale, view: room,
        tileOf: work => work.sprite ? spriteTile(options.document, work.name) : undefined,
        waitCursor: until => showWaitCursor(options.document, until, log),
        notice: (text, timeout) => showStage2Notice(options.document, text, binding.hub.getLocale(), log, timeout),
        ...internals.commandStatus
    }) : null;

    // 担当でないターゲットの編集を止める。部屋がなければ何も止めない
    const targetLock = attachTargetLock({
        vm, blockly, workspace: () => workspaceOf(vm, blockly, options.isCodeWorkspace),
        keyOf: id => keyOfTarget.get(id), mayEdit: key => room.mayEdit(key), onChange: room.onChange, replaying: () => capture.suppressed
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
        const before = early;
        early = false;
        const to = current;
        if (!to) return;
        void enqueueSend(async () => {
            // 最初の権利を得る前の編集は、得てから送る。得られなければ、正本を読み直して消す
            if (before && !await to.gate?.started()) return reloadCanon();
            await sendOps(to, ops, assets);
        });
    }

    let reloading = false;
    /** 相手の担当に、この VM だけの編集が残った：自分の編集を送り終えてから、正本を読み直して消す（共同編集） */
    function reloadCanon(): void {
        if (reloading) return;
        reloading = true;
        queueMicrotask(() => {
            flush();
            void enqueueSend(() => enqueueApply(() => catchUpNow(-1))).finally(() => { reloading = false; });
        });
    }

    async function uploadAssets(to: Current, sources: AssetSource[]): Promise<void> {
        if (!sources.length) return;
        const missing = new Set(await to.calls.missingAssets(sources.map(source => source.md5ext)));
        for (const source of sources) {
            if (!missing.has(source.md5ext)) continue;
            missing.delete(source.md5ext);
            const answer = await to.calls.putAsset(source.record(), nextReqId(), limits());
            if (!answer.ok) log('sync: an asset was not stored', {md5ext: source.md5ext, error: answer.error});
        }
    }

    /** Ops in batches of at most 4 MB of JSON. */
    function chunks(ops: Op[]): Op[][] {
        const out: Op[][] = [];
        let part: Op[] = [];
        let bytes = 0;
        for (const op of ops) {
            const size = JSON.stringify(op).length;
            if (part.length && bytes + size > OPS_BATCH_BYTES) {
                out.push(part);
                part = [];
                bytes = 0;
            }
            part.push(op);
            bytes += size;
        }
        if (part.length) out.push(part);
        return out;
    }

    /** Resolves true once the gate is editable again, false when it lets the right go (or after a while). */
    function untilEditable(gate: EditGate | null): Promise<boolean> {
        if (!gate) return Promise.resolve(false);
        if (gate.state() === 'editable') return Promise.resolve(true);
        return new Promise(resolve => {
            let timer: unknown = null;
            const done = (value: boolean) => {
                off();
                if (timer !== null) clock.clearTimeout(timer);
                resolve(value);
            };
            const off = gate.onState(state => {
                if (state === 'editable') done(true);
                else if (state === 'idle' || state === 'releasing' || state === 'waiting') done(false);
            });
            timer = clock.setTimeout(() => done(false), EDITABLE_WAIT_MS);
        });
    }

    async function sendOps(to: Current, ops: Op[], assets: AssetSource[]): Promise<void> {
        await uploadAssets(to, assets);
        for (const chunk of chunks(ops)) {
            const reqId = nextReqId();
            let answer = await to.calls.applyOps({key: to.key, reqId, baseVersion: applied, ops: chunk});
            for (let retry = 0; !answer.ok && retry < 3 && current === to; retry++) {
                if (answer.error.code === 'version-gap') {
                    await enqueueApply(() => catchUpNow());
                } else if (answer.error.code === 'not-editor') {
                    // Worker が替わり、権利を取り直している途中（10.12）
                    if (!await untilEditable(to.gate)) break;
                } else {
                    break;
                }
                answer = await to.calls.applyOps({key: to.key, reqId, baseVersion: applied, ops: chunk});
            }
            if (!answer.ok) {
                log('sync: ops were not applied by the worker', answer.error);
                if (answer.error.code === 'not-owner') reloadCanon();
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
        session?.noteApplied(version);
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
        if (!isShared() || batch.version <= applied) return;
        if (batch.version > applied + 1) {
            // 版が飛んだ：Worker の記録から追い付く（このまとまりも含まれる）
            await catchUpNow();
            if (batch.version > applied) log('sync: a version gap the worker could not fill', {applied, version: batch.version});
            return;
        }
        if (batch.from !== tabId) await replay.apply(batch);
        markApplied(batch.version);
    }

    /** Applies what the worker has after `applied` (10.7): its log, or its snapshot and the log after it. */
    async function catchUpNow(from = applied): Promise<void> {
        const at = current;
        if (!at || disposed) return;
        const answer = await at.calls.catchUp(at.key, from);
        if (current !== at) return;
        if (!answer.ok) {
            log('sync: catchUp failed', answer.error);
            return;
        }
        const batches = [...answer.batches].sort((x, y) => x.version - y.version);
        if (answer.how === 'reload') {
            // スナップショットを読み込み、その版から記録を当てる
            const shown = keyOfTarget.get((vm.editingTarget as {id: string} | null | undefined)?.id ?? '');
            if (!await loadCanon(at, answer.projectJson, answer.version)) return;
            // 読み込みは先頭のスプライトを表示する
            const first = vm.editingTarget;
            bindAll(answer.targetKeys);
            edited.reset(answer.projectJson, answer.targetKeys);
            applied = answer.version;
            session?.noteApplied(answer.version);
            for (const batch of batches) {
                if (batch.version <= applied) continue;
                // 自分の op も、読み込み直した VM にはない
                await replay.apply(batch);
                markApplied(batch.version);
            }
            // 表示していたスプライトに戻す。スナップショットの後に足したものもあるので、記録を当ててから
            // Blockly は描いた時の変数のイベントを setTimeout 0 で送り、VM は表示中のスプライトの変数にする。先に切り替えない
            await new Promise(resolve => setTimeout(resolve, 0));
            if (current !== at) return;
            const before = shown && targetOfKey.get(shown);
            if (before && vm.editingTarget === first) (vm.setEditingTarget as (id: string) => void).call(vm, before);
            return;
        }
        for (const batch of batches) {
            if (batch.version <= applied) continue;
            // 自分の op は VM にある
            if (batch.from !== tabId) await replay.apply(batch);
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

    /** Loads a canon into the VM: the share session's load over the link (input stops, the unsaved mark follows). */
    async function loadCanon(to: Current, projectJson: string, version: number): Promise<boolean> {
        if (session) return session.loadCanon({projectJson, version});
        if (!options.replaceProject) return false;
        const store = storage();
        const project = JSON.parse(projectJson) as {targets: {costumes?: {assetId: string; dataFormat: string; md5ext?: string}[];
            sounds?: {assetId: string; dataFormat: string; md5ext?: string}[]}[]};
        if (store) {
            for (const target of project.targets) {
                for (const item of [...(target.costumes ?? []), ...(target.sounds ?? [])]) {
                    const md5ext = item.md5ext ?? `${item.assetId}.${item.dataFormat}`;
                    const assetId = md5ext.split('.')[0];
                    if (store.get(assetId)) continue;
                    const record = await to.calls.getAsset(md5ext);
                    if (record) store.cache(store.AssetType[record.assetType], record.dataFormat, new Uint8Array(record.data), assetId);
                }
            }
        }
        const replace = options.replaceProject;
        await capture.suppress(async () => {
            await replace(projectJson);
            applySettings(vm, projectJson);
        });
        return true;
    }

    /** This VM's project as the canon keeps it. */
    const projectJsonNow = () => {
        const toJSON = vm.toJSON as (targetId?: string, opts?: {allowOptimization?: boolean}) => string;
        const json = Reflect.apply(toJSON, vm, [undefined, {allowOptimization: false}]) as string;
        return JSON.stringify(expandPrimitives(JSON.parse(json) as {targets: unknown[]}, vm));
    };

    /* --- snapshot (10.7) ------------------------------------------------------------------------------------- */

    function scheduleSnapshot(): void {
        if (!isShared()) return;
        if (snapshotTimer !== null) clock.clearTimeout(snapshotTimer);
        snapshotTimer = clock.setTimeout(takeSnapshot, SNAPSHOT_QUIET_MS);
    }

    function takeSnapshot(): void {
        snapshotTimer = null;
        const at = current;
        if (!at || disposed || gateState() !== 'editable') return;
        const blocklyQueue = (blockly.Events as {FIRE_QUEUE_?: unknown[]}).FIRE_QUEUE_;
        if (pending.length || sending > 0 || (blocklyQueue?.length ?? 0) > 0) {
            scheduleSnapshot();
            return;
        }
        void enqueueSend(async () => {
            if (current !== at || pending.length || gateState() !== 'editable') return;
            const keys = currentKeys();
            if (keys.some(k => !k)) return;
            const version = applied;
            const json = canonProjectJson(vm, edited, keys as TargetKey[]);
            const answer = await at.calls.snapshot(at.key, json, keys as TargetKey[], version, limits());
            if (!answer.ok) log('sync: the snapshot was refused', answer.error);
        });
    }

    /* --- the gate (10.9) ------------------------------------------------------------------------------------- */

    async function drain(): Promise<void> {
        for (;;) {
            await capture.settled();
            // Blockly はイベントを setTimeout 0 で送る
            await new Promise(resolve => setTimeout(resolve, 0));
            flush();
            const chain = sendChain;
            await chain;
            if (chain === sendChain && !pending.length && !flushQueued) return;
        }
    }

    const gateDeps = {
        catchUp: () => enqueueApply(() => catchUpNow()),
        drain,
        endGesture() {
            capture.endDrag();
            (workspaceOf(vm, blockly, options.isCodeWorkspace) as {cancelCurrentGesture?(): void} | undefined)?.cancelCurrentGesture?.();
        }
    };

    function makeGate(key: ProjectKey, calls: Stage2Calls, fresh: boolean): {gate: EditGate | null; stop(): void} {
        if (!port) {
            const window = view as unknown as GateWindow | null;
            const gate = window ? startVmEditGate(options.vm, key, {window, fresh, ...gateDeps}) ?? null : null;
            return {gate, stop: () => gate?.dispose()};
        }
        const locks = (view?.navigator as {locks?: EditGateLocks} | undefined)?.locks;
        if (!locks) return {gate: null, stop: () => {}};
        const front = internals.front ? frontWindow(internals.front) : null;
        const gate = createEditGate({
            key, window: front ?? view as unknown as GateWindow, clock, log, fresh, ...gateDeps,
            locks: {request: (name, lockOptions, callback) => locks.request(name, lockOptions, callback),
                query: () => locks.query!()},
            hub: {claimEdit: (k, o) => (o ? calls.claimEdit(k, o) : calls.claimEdit(k)), releaseEdit: k => calls.releaseEdit(k)}
        });
        const unbind = bindEditGate(options.vm, gate);
        return {gate, stop() {
            unbind();
            gate.dispose();
            front?.dispose();
        }};
    }

    /* --- the status band (10.14) ----------------------------------------------------------------------------- */

    let band: StatusBand | null = null;
    const shown = () => options.document.visibilityState === 'visible';
    const showBand = () => {
        if (!band && current && binding && options.document.body) {
            band = createStatusBand({document: options.document, container: options.document.body, clock, locale: binding.hub.getLocale});
        }
        band?.update(current ? gateState() : 'editable', shown(), current?.gate?.heldElsewhere());
    };
    const onVisibility = () => showBand();
    if (binding) options.document.addEventListener('visibilitychange', onVisibility);

    /* --- sharing starts and ends ----------------------------------------------------------------------------- */

    function end(): void {
        const was = current;
        if (!was) return;
        current = null;
        room.set(null);
        for (const id of [...asked.keys()]) endCommand(id, {refused: 'offline'});
        if (snapshotTimer !== null) clock.clearTimeout(snapshotTimer);
        snapshotTimer = null;
        pending = [];
        early = false;
        pendingAssets = new Map();
        was.stop();
        for (const listener of [...gateListeners]) listener('idle');
        showBand();
    }

    /** This tab now shares `key`: its VM has the canon at `version`, with these keys in order. `fresh`: it made the canon. */
    function begin(key: ProjectKey, version: number, targetKeys: TargetKey[], calls: Stage2Calls, created: boolean, fresh = created): void {
        end();
        bindAll(targetKeys);
        edited.reset(projectJsonNow(), targetKeys);
        applied = version;
        const to: Current = {key, calls, gate: null, stop: () => {}};
        current = to;
        const made = makeGate(key, calls, fresh);
        to.gate = made.gate;
        const offState = made.gate?.onState(state => {
            if (state === 'editable') capture.sendMissedSprites();
            for (const listener of [...gateListeners]) listener(state);
            showBand();
        });
        const offElsewhere = made.gate?.onHeldElsewhere(showBand);
        to.stop = () => {
            offState?.();
            offElsewhere?.();
            made.stop();
        };
        showBand();
        // この人の別のタブが、もう部屋にいる
        if (link) {
            void roomCalls(link).roomState(key).then(answer => {
                if (answer.ok && answer.room && current === to && !room.state()) room.set(answer.room);
            }).catch(error => log('sync: the room was not read', error));
        }
        // 後から開いたタブ：スナップショットの後の記録と、始まるまでに届かなかった分（10.4）
        if (!created) void enqueueApply(() => catchUpNow());
    }

    let unlisten = () => {};
    let offLink = () => {};
    let offLoad = () => {};
    if (port) {
        const calls = portCalls(port);
        let started: {version: number; targetKeys: TargetKey[]; created: boolean} | null = null;
        if (options.replaceProject) {
            try {
                const answer = await calls.shareProject({key: port.key, projectJson: projectJsonNow(), reqId: nextReqId(), limits: limits()});
                if (answer.ok && (answer.created || answer.projectJson === undefined)) {
                    const placeholder: Current = {key: port.key, calls, gate: null, stop: () => {}};
                    await uploadAssets(placeholder, projectAssets());
                    started = {version: answer.version, targetKeys: answer.targetKeys, created: true};
                } else if (answer.ok && answer.projectJson !== undefined) {
                    const placeholder: Current = {key: port.key, calls, gate: null, stop: () => {}};
                    await loadCanon(placeholder, answer.projectJson, answer.snapshotVersion);
                    options.setProjectChanged?.(answer.unsaved);
                    started = {version: answer.snapshotVersion, targetKeys: answer.targetKeys, created: false};
                }
            } catch (error) {
                log('sync: sharing did not start', error);
            }
        }
        if (started) {
            begin(port.key, started.version, started.targetKeys, calls, started.created);
            unlisten = port.subscribe(events => onEvents(events));
        }
    } else {
        const calls = stage2Calls(link!);
        const onStarted = (outcome: ShareOutcome) => {
            if (disposed) return;
            if (outcome.kind === 'shared') begin(outcome.key, outcome.version, outcome.targetKeys, calls, outcome.created);
            else end();
        };
        unlisten = session!.listen({started: onStarted, events: events => onEvents(events)});
        const now = session!.current();
        if (now?.kind === 'shared') {
            // 同期より先に共有が始まっていた：その後に届いた分も catchUp で受け取る
            begin(now.key, session!.appliedVersion(), now.targetKeys, calls, false, now.created);
        }
        // 別のプロジェクトを読み込んだ：前のプロジェクトの共有をすぐやめる（正本の読み込み直しは除く）
        const onLoaded = () => {
            if (!session!.replacing()) end();
        };
        const emitter = runtime as unknown as {on(name: string, f: () => void): void; off?(name: string, f: () => void): void;
            removeListener?(name: string, f: () => void): void};
        emitter.on('PROJECT_LOADED', onLoaded);
        offLoad = () => (emitter.off ? emitter.off('PROJECT_LOADED', onLoaded) : emitter.removeListener?.('PROJECT_LOADED', onLoaded));
        // つなぎ直した後に1度だけ追い付く。権利を持っていた門は自分で追い付く（10.12）
        let wasDown = false;
        offLink = link!.onState((state: LinkState) => {
            if (state.kind === 'reconnecting' || state.kind === 'connecting') {
                wasDown = true;
                return;
            }
            if (state.kind !== 'connected' || !wasDown) return;
            wasDown = false;
            const gate = gateState();
            if (current && gate !== 'reconnecting' && gate !== 'catching-up') void enqueueApply(() => catchUpNow());
        });
    }

    function onEvents(events: ProjectEvent[]): void {
        for (const event of events) {
            if (event.type === 'room' && event.key === current?.key) {
                const was = room.state();
                room.set(event.room);
                // 共同編集が終わった：ホストへの頼みに、もう答えは来ない
                if (was && !event.room) for (const id of [...asked.keys()]) endCommand(id, {refused: 'offline'});
            }
            if (event.type === 'reseed' && event.key === current?.key) {
                // 新しい作品の代わりに、ホストの作品になった（途中からの参加）
                pending = [];
                pendingAssets = new Map();
                void enqueueApply(() => catchUpNow(-1)).finally(() => room.loaded());
            }
            if (event.type === 'progress') room.progress(event.id, event.sent, event.total);
            if (event.type === 'command' && asked.has(event.id)) {
                const {id, version, refused} = event;
                if (refused) endCommand(id, {refused});
                else void handle.whenApplied(version ?? 0).then(() => endCommand(id, {done: true}));
            }
            if (event.type !== 'ops' || !current || event.key !== current.key) continue;
            const batch = event.batch;
            void enqueueApply(() => receive(batch)).catch(() => {});
        }
    }

    const handle: SyncHandle = {
        shared: isShared,
        gateState,
        onGateState(listener) {
            gateListeners.add(listener);
            return () => { gateListeners.delete(listener); };
        },
        version: () => applied,
        whenApplied(version) {
            if (version <= applied) return Promise.resolve();
            return new Promise(resolve => { waiters.push({version, resolve}); });
        },
        targetKey: targetId => keyOfTarget.get(targetId),
        async undo(targetId, redo) {
            const at = current;
            if (!at || disposed) return false;
            const undoKey: UndoKey | undefined = targetId === PROJECT ? PROJECT : keyOfTarget.get(targetId);
            if (!undoKey) return false;
            flush();
            let done = false;
            let ending: Promise<CommandEnd> | null = null;
            let refused: CommandEnd | null = null;
            const work = room.state() ? room.begin({what: 'undo'}) : null;
            await enqueueSend(async () => {
                const answer = await at.calls.undo(at.key, undoKey, redo, nextReqId());
                if (!answer.ok) return log('sync: undo was refused', answer.error);
                done = answer.applied;
                if (answer.refused) refused = {refused: answer.refused};
                const {command: id} = answer;
                if (id) ending = new Promise(resolve => { asked.set(id, resolve); });
            });
            const end = await (ending as Promise<CommandEnd> | null);
            work?.end(refused ?? end ?? {done: true});
            return done || (!!end && 'done' in end);
        },
        idle: drain,
        dispose() {
            if (disposed) return;
            end();
            disposed = true;
            unlisten();
            offLink();
            offLoad();
            if (binding) options.document.removeEventListener('visibilitychange', onVisibility);
            band?.dispose();
            targetLock.dispose();
            commandStatus?.dispose();
            commands.dispose();
            capture.dispose();
            gateListeners.clear();
            if (handles.get(options.vm) === handle) handles.delete(options.vm);
        }
    };
    handles.set(options.vm, handle);
    return handle;
}

/** The sync of `vm`, when one is attached. */
export function syncFor(vm: object): SyncHandle | undefined {
    return handles.get(vm);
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
