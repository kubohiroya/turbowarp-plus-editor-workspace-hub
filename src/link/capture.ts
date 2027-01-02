// SPDX-License-Identifier: MPL-2.0
//
// 編集から op を作る（詳細設計 10.5）。
//
// - ブロックと変数：ターゲットごとの `blocks.blocklyListen` を、この VM のターゲットで包む（ブロック画面と
//   コードの別窓の両方が通る）。`vm.blockListener` は置き換えない。
// - 送らないもの：UI とドラッグ中のイベント、`remote:*`（反映中）と `rebuild:*`（読み直し）のまとまり、
//   編集の権利がない間のイベント。`rebuild:*` は `vm.prependListener('workspaceUpdate', …)` で付ける。
//   反映が起こす変数のイベント（Blockly が独自のまとまりを付ける）は、反映が先に登録した分だけ捨てる（落とし穴1）。
// - ブロック以外：VM の公開メソッドとターゲットの `setCostume` を、この VM のインスタンスで包み、前後の差分を
//   `state` などにする。スレッドの実行中の `setCostume`・モニターは送らない（Q10）。スライダーは実行中でも送る。
// - 包んだメソッドの中から呼ばれた包んだメソッド（`addCostume` の中の `setCostume` など）は、外側の差分に入れる。

import type {
    MonitorRecord, AssetDescriptor, AssetRecordV2, AssetSource, BlockEvent, Op, SettingKey, TabId, TargetKey, TargetState, UndoKey, VariableEvent
} from '../types.ts';
import {expandPrimitivesOf, type VmTargetLike} from './edited-state.ts';
import {naming, noteStageSize, projectStageSize, setByScript, stageSettings} from './stage-size.ts';

/** Blockly event groups the hub gives meaning to (10.5, 10.6). */
export const REMOTE_GROUP = 'remote:';
export const REBUILD_GROUP = 'rebuild:';
export const DRAG_GROUP = 'drag:';
/** The project's own undo buffer (`PROJECT_UNDO_KEY` of types.ts). */
const PROJECT: UndoKey = '__project__';

/** The scratch-vm the GUI made (the pinned Plus fork). Only what the hub touches; the rest is left as is. */
export interface ScratchVmLike {
    runtime: object;
    editingTarget?: object | null;
    [member: string]: unknown;
}

/** The global `Blockly` of scratch-blocks (what `getBlockly()` resolves to). */
export interface BlocklyLike {
    Events: object;
    Xml: object;
    [member: string]: unknown;
}

/** A Blockly event as the change listener gets it (`toJson()` and the old values undo needs). */
export interface BlocklyEventLike {
    type: string;
    group?: string;
    isUiEvent?: boolean;
    toJson(): Record<string, unknown>;
    [member: string]: unknown;
}

export type {AssetSource} from '../types.ts';

export interface CaptureOptions {
    vm: ScratchVmLike;
    blockly: BlocklyLike;
    tabId: TabId;
    /** The stable key of a target of this VM (10.7); undefined for a clone or a target not yet keyed. */
    keyOf(targetId: string): TargetKey | undefined;
    /** Gives a sprite this tab added a new key `s:<tab>:<n>` and records it. */
    addKey(targetId: string): TargetKey;
    /** Forgets the key of a sprite this tab deleted. */
    removeKey?(targetId: string): void;
    /** True while this tab may send edits (`editable`, and `releasing` for what was already under way). */
    mayCapture(): boolean;
    /** Co-creation: whether this person may do `op`. An op refused here is not sent. Default: every op. */
    mayDo?(op: Op): boolean;
    /** Co-creation: true when the host was asked to bring a sprite dragged on the stage to the front; its `state` then leaves that out. */
    bringToFront?(key: TargetKey): boolean;
    /** An op was refused: this VM has an edit nobody else gets. */
    refused?(op: Op): void;
    /** One op, with the assets it uses (the sync sends those the worker lacks before the op, 10.8). */
    emit(op: Op, assets: AssetSource[]): void;
    log?(message: string, detail?: unknown): void;
}

export interface Capture {
    /** Runs `apply` as a replay (`remote:*`): nothing it does through the wrapped methods is captured, until it settles. */
    suppress<T>(apply: () => T): T;
    /** The same for a section that is not one call. Returns its end. */
    hold(): () => void;
    /** True inside `suppress`. */
    readonly suppressed: boolean;
    /** A variable event a replay through Blockly will cause under Blockly's own group: dropped once when it comes (pitfall 1). */
    expectEcho(type: VariableEvent['type'], varId: string): void;
    /** Ends a drag that is under way (the edit gate stops input, 10.9): its `state` op is emitted now. */
    endDrag(): void;
    /** Resolves once the wrapped calls under way (an asset still loading) have emitted their ops. */
    settled(): Promise<void>;
    /** Sends the sprites added while nothing was captured, as they are now (the edit gate opened). */
    sendMissedSprites(): void;
    /** A whole sprite as `spriteAdd` and `spriteDelete` carry it. */
    serializeSprite(target: TargetLike): unknown;
    /** What a monitor request would change, as a `monitor` op says it; `known`: false when there is no such monitor. Undefined: nothing to tell. */
    monitorChange(method: string, arg: unknown): {id: string; before: MonitorRecord | null; after: MonitorRecord | null; known: boolean} | undefined;
    /** Puts the wrapped methods and listeners back. */
    dispose(): void;
}

/* --- what the hub reads of scratch-vm (untyped) ------------------------------------------------------------------- */

interface AssetLike {
    assetId: string;
    dataFormat: string;
    assetType: {name: string};
    data: Uint8Array;
}
interface CostumeLike {
    name: string;
    assetId: string;
    dataFormat: string;
    asset?: AssetLike;
    [field: string]: unknown;
}
interface VariableLike {
    id: string;
    name: string;
    type: string;
    value: unknown;
}
export interface TargetLike {
    id: string;
    isStage: boolean;
    isOriginal: boolean;
    blocks: BlocksLike;
    variables: Record<string, VariableLike>;
    currentCostume: number;
    sprite: {costumes: CostumeLike[]; sounds: CostumeLike[]; soundBank?: unknown; clones: TargetLike[]};
    getName(): string;
    getCostumes(): CostumeLike[];
    getSounds(): CostumeLike[];
    lookupVariableById(id: string): VariableLike | undefined;
    [field: string]: unknown;
}
export interface BlocksLike {
    blocklyListen(event: unknown): void;
    getBlock(id: string): {topLevel?: boolean; parent?: string | null} | undefined;
    _blocks: Record<string, {topLevel?: boolean; parent?: string | null}>;
    blockToXML?(blockId: string, comments?: unknown): string;
    [field: string]: unknown;
}
interface MonitorStateLike {
    get(id: string): Record<string, unknown> | undefined;
}
export interface RuntimeLike {
    targets: TargetLike[];
    executableTargets: TargetLike[];
    sequencer?: {activeThread?: unknown};
    storage?: unknown;
    renderer?: unknown;
    getTargetById(id: string): TargetLike | undefined;
    getTargetForStage(): TargetLike | undefined;
    getMonitorState?(): MonitorStateLike;
    _monitorState?: MonitorStateLike;
    [field: string]: unknown;
}

export const runtimeOf = (vm: ScratchVmLike) => vm.runtime as RuntimeLike;
export const originalsOf = (vm: ScratchVmLike) => runtimeOf(vm).targets.filter(target => target.isOriginal);
const isPromise = (value: unknown): value is Promise<unknown> =>
    !!value && typeof (value as {then?: unknown}).then === 'function';
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/* --- the state of a target ----------------------------------------------------------------------------------------- */

type StateField = keyof TargetState;
const SPRITE_FIELDS: StateField[] = ['name', 'x', 'y', 'direction', 'size', 'visible', 'draggable', 'rotationStyle'];
const COSTUME_FIELDS: StateField[] = ['costumes', 'currentCostume'];
const SOUND_FIELDS: StateField[] = ['sounds'];
/** Fields only a sprite has. */
const SPRITE_ONLY = new Set<StateField>(SPRITE_FIELDS);

export const md5extOf = (item: CostumeLike) => `${item.assetId}.${item.dataFormat}`;

function costumeDescriptor(costume: CostumeLike): AssetDescriptor {
    const descriptor: AssetDescriptor = {name: costume.name, assetId: costume.assetId, dataFormat: costume.dataFormat, md5ext: md5extOf(costume)};
    for (const field of ['rotationCenterX', 'rotationCenterY', 'bitmapResolution']) {
        if (costume[field] !== undefined) descriptor[field] = costume[field];
    }
    return descriptor;
}
function soundDescriptor(sound: CostumeLike): AssetDescriptor {
    const descriptor: AssetDescriptor = {name: sound.name, assetId: sound.assetId, dataFormat: sound.dataFormat, md5ext: md5extOf(sound)};
    for (const field of ['rate', 'sampleCount', 'format']) if (sound[field] !== undefined) descriptor[field] = sound[field];
    return descriptor;
}

const valueCopy = (value: unknown) => (Array.isArray(value) ? value.slice() : value);

/** The edit-set values of a target (`TargetState`), to diff before and after a wrapped call. */
export function targetStateOf(target: object, fields?: (keyof TargetState)[]): TargetState {
    const t = target as TargetLike;
    const runtime = t.runtime as RuntimeLike | undefined;
    const state: TargetState = {};
    const record = state as Record<string, unknown>;
    for (const field of fields ?? [...SPRITE_FIELDS, ...COSTUME_FIELDS, ...SOUND_FIELDS, 'values', 'volume']) {
        if (SPRITE_ONLY.has(field) && t.isStage) continue;
        switch (field) {
        case 'name': state.name = t.getName(); break;
        case 'costumes': state.costumes = t.getCostumes().map(costumeDescriptor); break;
        case 'sounds': state.sounds = t.getSounds().map(soundDescriptor); break;
        case 'layerOrder':
            if (runtime) state.layerOrder = runtime.executableTargets.indexOf(t);
            break;
        case 'values':
            state.values = Object.fromEntries(Object.values(t.variables)
                .filter(v => v.type !== 'broadcast_msg').map(v => [v.id, valueCopy(v.value)]));
            break;
        default:
            if (t[field] !== undefined) record[field] = t[field];
        }
    }
    return state;
}

/** The changed fields of two states (`values`: only the variables that changed). */
function diffState(before: TargetState, after: TargetState): {before: TargetState; after: TargetState} | null {
    const b: Record<string, unknown> = {};
    const a: Record<string, unknown> = {};
    const from = before as Record<string, unknown>;
    const to = after as Record<string, unknown>;
    for (const field of Object.keys(to)) {
        if (field === 'values') {
            const vb: Record<string, unknown> = {};
            const va: Record<string, unknown> = {};
            for (const [id, value] of Object.entries(after.values ?? {})) {
                if (!same(before.values?.[id], value)) {
                    vb[id] = before.values?.[id];
                    va[id] = value;
                }
            }
            if (Object.keys(va).length) {
                b.values = vb;
                a.values = va;
            }
        } else if (!same(from[field], to[field])) {
            b[field] = from[field];
            a[field] = to[field];
        }
    }
    return Object.keys(a).length ? {before: b as TargetState, after: a as TargetState} : null;
}

export function assetSource(asset: AssetLike): AssetSource {
    const md5ext = `${asset.assetId}.${asset.dataFormat}`;
    return {
        md5ext,
        bytes: asset.data.byteLength,
        record: () => ({
            md5ext, assetType: asset.assetType.name as AssetRecordV2['assetType'], dataFormat: asset.dataFormat,
            data: asset.data.slice().buffer as ArrayBuffer, bytes: asset.data.byteLength
        })
    };
}
/** The assets of a target's costumes and sounds, by md5ext. */
export function assetsOf(target: TargetLike): Map<string, AssetLike> {
    const map = new Map<string, AssetLike>();
    for (const item of [...target.getCostumes(), ...target.getSounds()]) if (item.asset) map.set(md5extOf(item), item.asset);
    return map;
}

/* --- block and variable events ------------------------------------------------------------------------------------- */

const BLOCK_TYPES = new Set(['create', 'delete', 'change', 'move']);
const VARIABLE_TYPES = new Set(['var_create', 'var_delete', 'var_rename']);
const coordinateText = (c: unknown) => {
    if (!c || typeof c !== 'object') return undefined;
    const {x, y} = c as {x: number; y: number};
    return `${Math.round(x)},${Math.round(y)}`;
};

/** `toJson()` of a block or variable event plus what undo needs (`oldValue`, `oldParentId`…, `oldXml`). */
export function serializeBlockEvent(event: BlocklyEventLike, blockly: BlocklyLike): BlockEvent | VariableEvent | null {
    if (!BLOCK_TYPES.has(event.type) && !VARIABLE_TYPES.has(event.type)) return null;
    if (typeof event.toJson !== 'function') return null;
    const json: Record<string, unknown> = {...event.toJson()};
    switch (event.type) {
    case 'change':
        json.oldValue = event.oldValue;
        break;
    case 'move':
        json.oldParentId = event.oldParentId;
        json.oldInputName = event.oldInputName;
        json.oldCoordinate = coordinateText(event.oldCoordinate);
        break;
    case 'delete': {
        const xml = blockly.Xml as {domToText(dom: unknown): string};
        if (event.oldXml) json.oldXml = xml.domToText(event.oldXml);
        break;
    }
    case 'var_rename':
        if (json.oldName === undefined) json.oldName = event.oldName;
        break;
    default:
    }
    for (const field of Object.keys(json)) {
        if (json[field] === undefined || (json[field] === null && field !== 'newValue' && field !== 'oldValue')) delete json[field];
    }
    return json as BlockEvent | VariableEvent;
}

/* --- monitors and settings ----------------------------------------------------------------------------------------- */

const MONITOR_FIELDS = ['id', 'spriteName', 'targetId', 'opcode', 'params', 'mode', 'sliderMin', 'sliderMax', 'isDiscrete',
    'x', 'y', 'width', 'height', 'visible'];

/** The setting each wrapped VM method changes, and how to read it. */
export const SETTINGS: Record<string, [SettingKey, (runtime: RuntimeLike) => unknown]> = {
    setFramerate: ['framerate', r => (r.frameLoop as {framerate?: number} | undefined)?.framerate],
    setInterpolation: ['interpolation', r => !!r.interpolationEnabled],
    setRuntimeOptions: ['runtimeOptions', r => ({...(r.runtimeOptions as object)})],
    setCompilerOptions: ['compilerOptions', r => ({...(r.compilerOptions as object)})],
    setStageSize: ['stageSize', projectStageSize],
    setStageSettings: ['stageSettings', stageSettings],
    storeProjectOptions: ['storeProjectOptions', () => null]
};
/** The setting keys the replay knows (`setting` ops), by the VM method that applies them. */
export const SETTING_METHODS: Record<string, string> = Object.fromEntries(Object.entries(SETTINGS).map(([method, [key]]) => [key, method]));

/* --- VM methods wrapped for `state` and the sprite ops (10.5) -------------------------------------------------------- */

type Kind = 'state' | 'sprites' | 'order' | 'blocks';
const VM_METHODS: Record<string, {kind: Kind; fields: StateField[]}> = {
    renameSprite: {kind: 'state', fields: SPRITE_FIELDS},
    postSpriteInfo: {kind: 'state', fields: SPRITE_FIELDS},
    setVariableValue: {kind: 'state', fields: ['values']},
    ...Object.fromEntries(['addCostume', 'addCostumeFromLibrary', 'addBackdrop', 'duplicateCostume', 'deleteCostume', 'renameCostume',
        'reorderCostume', 'updateSvg', 'updateBitmap', 'shareCostumeToTarget'].map(m => [m, {kind: 'state' as Kind, fields: COSTUME_FIELDS}])),
    ...Object.fromEntries(['addSound', 'duplicateSound', 'deleteSound', 'renameSound', 'reorderSound', 'updateSoundBuffer',
        'shareSoundToTarget'].map(m => [m, {kind: 'state' as Kind, fields: SOUND_FIELDS}])),
    addSprite: {kind: 'sprites', fields: []},
    duplicateSprite: {kind: 'sprites', fields: []},
    deleteSprite: {kind: 'sprites', fields: []},
    reorderTarget: {kind: 'order', fields: []},
    shareBlocksToTarget: {kind: 'blocks', fields: []},
    shareBlocksToTargetWithReceipt: {kind: 'blocks', fields: []}
};
export const MONITOR_METHODS = ['requestUpdateMonitor', 'requestAddMonitor', 'requestShowMonitor', 'requestHideMonitor', 'requestRemoveMonitor'];

/** One wrapped call under way: what it may change, and what was there before. */
interface Call {
    fields: Set<StateField>;
    before: Map<TargetLike, TargetState>;
}

/** A wrapped call made inside `outer` may change more fields: take their values now, before it runs. */
function widen(outer: Call, fields: StateField[]): void {
    const added = fields.filter(field => !outer.fields.has(field));
    if (!added.length) return;
    for (const field of added) outer.fields.add(field);
    for (const [target, state] of outer.before) Object.assign(state, targetStateOf(target, added));
}

type Method = (...args: unknown[]) => unknown;

/** A later owner may keep this function. Release the capture closure even in that case. */
function forwardTo(slot: {method: Method}): Method {
    return function (this: unknown, ...args) { return Reflect.apply(slot.method, this, args); };
}

/** Wraps the VM's methods and block listeners of `options.vm` (10.5). */
export function attachCapture(options: CaptureOptions): Capture {
    const {vm, blockly, tabId} = options;
    const runtime = runtimeOf(vm);
    const events = blockly.Events as {setGroup(group: string | boolean): void; getGroup(): string};
    const log = options.log ?? (() => {});
    const restores: (() => void)[] = [];
    const echoes = new Map<string, number>();
    const inflight = new Set<Call>();
    const pendingCalls = new Set<Promise<unknown>>();
    /** 記録できない間に増えたスプライト。キーがないままだと、その後の編集も送れない */
    const missed = new Set<TargetLike>();
    let suppressDepth = 0;
    let calls = 0;
    let rebuilds = 0;
    let disposed = false;
    let drag: {target: TargetLike; before: TargetState; group: string} | null = null;

    const running = () => !!runtime.sequencer?.activeThread;
    const stageKey = () => {
        const stage = runtime.getTargetForStage();
        return stage ? options.keyOf(stage.id) : undefined;
    };
    const emit = (op: Op, assets: AssetSource[] = []) => {
        if (options.mayDo && !options.mayDo(op)) {
            log('capture: an op on a target of the other person was not sent', op);
            options.refused?.(op);
            return;
        }
        try {
            options.emit(op, assets);
        } catch (error) {
            log('capture: emit failed', error);
        }
    };

    /** Replaces `owner[name]` with `make(original)`, put back on dispose. */
    function wrap<O extends object>(owner: O, name: string, make: (original: Method) => Method): void {
        const record = owner as Record<string, unknown>;
        const original = record[name];
        if (typeof original !== 'function') return;
        const own = Object.prototype.hasOwnProperty.call(owner, name);
        const slot = {method: make(original as Method)};
        const wrapper = forwardTo(slot);
        record[name] = wrapper;
        restores.push(() => {
            slot.method = original as Method;
            if (record[name] !== wrapper) return;
            if (own) record[name] = original;
            else delete record[name];
        });
    }

    /* --- blocks and variables ---------------------------------------------------------------------------------- */

    function onBlockEvent(target: TargetLike, event: BlocklyEventLike): void {
        if (!event || typeof event !== 'object' || typeof event.type !== 'string') return;
        const isVariable = VARIABLE_TYPES.has(event.type);
        if (!isVariable && !BLOCK_TYPES.has(event.type)) return;
        const varId = event.varId as string | undefined;
        if (isVariable && varId) {
            const signature = `${event.type}:${varId}`;
            const expected = echoes.get(signature) ?? 0;
            if (expected > 0) {
                if (expected === 1) echoes.delete(signature);
                else echoes.set(signature, expected - 1);
                return;
            }
        }
        const group = String(event.group ?? '');
        if (group.startsWith(REMOTE_GROUP) || group.startsWith(REBUILD_GROUP)) return;
        if (event.isUiEvent || !options.mayCapture()) return;
        // 読み込み（コードの別窓が開いた時など）の create は VM では何もしない：編集ではない
        if (event.type === 'create' && target.blocks.getBlock(event.blockId as string)) return;
        let key: TargetKey | undefined;
        if (isVariable) {
            const stage = runtime.getTargetForStage();
            if (event.type === 'var_create') {
                const local = !!event.isLocal && !target.isStage && !event.isCloud;
                const owner = local ? target : stage;
                if (owner?.lookupVariableById(varId!)) return;
                key = owner ? options.keyOf(owner.id) : undefined;
            } else {
                const owner = Object.prototype.hasOwnProperty.call(target.variables, varId!) ? target : stage;
                key = owner ? options.keyOf(owner.id) : undefined;
            }
        } else {
            key = options.keyOf(target.id);
        }
        if (!key) return;
        const serialized = serializeBlockEvent(event, blockly);
        if (serialized) emit({target: key, event: serialized});
    }

    const wrappedTargets = new WeakSet<object>();
    const wrappedBlocks = new WeakSet<object>();
    /** Wraps what is not wrapped yet: each original target's `setCostume` and its blocks' `blocklyListen`. */
    function wrapTargets(): void {
        if (disposed) return;
        for (const target of originalsOf(vm)) {
            if (!wrappedBlocks.has(target.blocks)) {
                wrappedBlocks.add(target.blocks);
                const blocks = target.blocks;
                wrap(blocks, 'blocklyListen', original => function (this: unknown, event: unknown) {
                    // ブロックはターゲット（とその複製）のもの。届いた時の持ち主で op を作る
                    const owner = originalsOf(vm).find(t => t.blocks === blocks);
                    if (owner) {
                        try {
                            onBlockEvent(owner, event as BlocklyEventLike);
                        } catch (error) {
                            log('capture: a block event was not captured', error);
                        }
                    }
                    return Reflect.apply(original, this, [event]);
                });
            }
            if (!wrappedTargets.has(target)) {
                wrappedTargets.add(target);
                wrap(target, 'setCostume', original => function (this: unknown, ...args: unknown[]) {
                    if (running()) return Reflect.apply(original, this, args);
                    return captureCall('setCostume', {kind: 'state', fields: ['currentCostume']}, args, () => Reflect.apply(original, this, args));
                });
            }
        }
    }

    /* --- wrapped calls ------------------------------------------------------------------------------------------- */

    /** Runs a wrapped call and emits the difference it made (10.5). Calls inside another wrapped call join it. */
    function captureCall(method: string, spec: {kind: Kind; fields: StateField[]}, args: unknown[], call: () => unknown): unknown {
        if (suppressDepth > 0 || disposed) return call();
        if (inflight.size > 0) {
            for (const outer of inflight) widen(outer, spec.fields);
            return call();
        }
        if (!options.mayCapture()) return spec.kind === 'sprites' ? callUncaptured(call) : call();
        const originals = originalsOf(vm);
        const before = new Map(originals.map(t => [t, targetStateOf(t, spec.fields)]));
        const self: Call = {fields: new Set(spec.fields), before};
        const beforeAssets = new Map<string, AssetLike>();
        if (spec.kind === 'state') for (const t of originals) for (const [md5ext, asset] of assetsOf(t)) beforeAssets.set(md5ext, asset);
        const orderBefore = spec.kind === 'order' ? originals.map(t => options.keyOf(t.id)) : null;
        let deleted: {key: TargetKey; sprite: unknown; assets: Map<string, AssetLike>} | null = null;
        if (method === 'deleteSprite') {
            const target = runtime.getTargetById(args[0] as string);
            const key = target && options.keyOf(target.id);
            if (target && key) deleted = {key, sprite: serializeSprite(target), assets: assetsOf(target)};
        }
        const sharedTo = spec.kind === 'blocks' ? runtime.getTargetById(args[1] as string) : undefined;
        const blocksBefore = sharedTo ? new Set(Object.keys(sharedTo.blocks._blocks)) : null;
        const variablesBefore = sharedTo ? new Set(originals.flatMap(t => Object.keys(t.variables))) : null;

        const finish = () => {
            inflight.delete(self);
            if (disposed) return;
            wrapTargets();
            const group = `vm:${tabId}:${++calls}`;
            const known = new Set(before.keys());
            for (const target of originalsOf(vm)) {
                if (!known.has(target)) {
                    // 新しいスプライト：キーを振り、全体を送る
                    if (spec.kind === 'sprites' && !options.keyOf(target.id)) emitSpriteAdd(target, group);
                    continue;
                }
                if (!self.fields.size) continue;
                const changed = diffState(before.get(target)!, targetStateOf(target, [...self.fields]));
                const key = options.keyOf(target.id);
                if (!changed || !key) continue;
                const event = {type: 'state' as const, ...changed, group};
                // 待つ間に届いた相手の編集も差分に出る：自分の編集ではない
                if (options.mayDo && !options.mayDo({target: key, event})) continue;
                const assets = new Map(beforeAssets);
                if (changed.after.costumes || changed.after.sounds) for (const [md5ext, asset] of assetsOf(target)) assets.set(md5ext, asset);
                const used = changed.after.costumes || changed.after.sounds
                    ? [...assets.entries()].filter(([md5ext]) => [...(changed.after.costumes ?? []), ...(changed.after.sounds ?? []),
                        ...(changed.before.costumes ?? []), ...(changed.before.sounds ?? [])].some(d => d.md5ext === md5ext))
                    : [];
                emit({target: key, event}, used.map(([, asset]) => assetSource(asset)));
            }
            if (deleted) {
                options.removeKey?.(args[0] as string);
                emit({target: deleted.key, undoKey: PROJECT, event: {type: 'spriteDelete', key: deleted.key, sprite: deleted.sprite,
                    assets: [...deleted.assets.keys()], group}}, [...deleted.assets.values()].map(assetSource));
            }
            if (orderBefore) {
                const orderAfter = originalsOf(vm).map(t => options.keyOf(t.id));
                const stage = stageKey();
                if (stage && !same(orderBefore, orderAfter) && orderBefore.every(Boolean) && orderAfter.every(Boolean)) {
                    emit({target: stage, undoKey: PROJECT, event: {type: 'order', before: orderBefore as TargetKey[], after: orderAfter as TargetKey[], group}});
                }
            }
            if (variablesBefore) emitNewVariables([sharedTo!], variablesBefore, group);
            if (sharedTo && blocksBefore) emitSharedBlocks(sharedTo, blocksBefore, group);
        };

        inflight.add(self);
        let result: unknown;
        try {
            result = call();
        } catch (error) {
            inflight.delete(self);
            throw error;
        }
        if (!isPromise(result)) {
            finish();
            return result;
        }
        const done = result.then(value => {
            finish();
            return value;
        }, error => {
            inflight.delete(self);
            throw error;
        });
        pendingCalls.add(done);
        const forget = () => { pendingCalls.delete(done); };
        done.then(forget, forget);
        return done;
    }

    /** Runs a call that may add sprites while nothing is captured, and remembers the ones it added. */
    function callUncaptured(call: () => unknown): unknown {
        const known = new Set(originalsOf(vm));
        const finish = () => {
            for (const target of originalsOf(vm)) if (!known.has(target)) missed.add(target);
            // 終わるまでの間に権利を得ていれば、もう記録できる
            sendMissedSprites();
        };
        const result = call();
        if (!isPromise(result)) {
            finish();
            return result;
        }
        return result.then(value => {
            finish();
            return value;
        });
    }

    function sendMissedSprites(): void {
        if (!missed.size || disposed || !options.mayCapture()) return;
        const targets = originalsOf(vm).filter(target => missed.has(target) && !options.keyOf(target.id));
        missed.clear();
        if (targets.length) wrapTargets();
        for (const target of targets) emitSpriteAdd(target, `vm:${tabId}:${++calls}`);
    }

    /** Gives a new sprite its key and sends the whole of it. */
    function emitSpriteAdd(target: TargetLike, group: string): void {
        const key = options.addKey(target.id);
        const assets = assetsOf(target);
        const layerOrder = runtime.executableTargets.indexOf(target);
        const inFront = layerOrder === runtime.executableTargets.length - 1;
        emit({target: key, undoKey: PROJECT, event: {type: 'spriteAdd', key, sprite: serializeSprite(target),
            assets: [...assets.keys()], ...(inFront ? {} : {layerOrder}), group}}, [...assets.values()].map(assetSource));
    }

    /** A whole sprite as `spriteAdd` and `spriteDelete` carry it: ids not optimized, input values as blocks. */
    function serializeSprite(target: TargetLike): unknown {
        const toJSON = vm.toJSON as (targetId?: string, options?: {allowOptimization?: boolean}) => string;
        const sprite = JSON.parse(Reflect.apply(toJSON, vm, [target.id, {allowOptimization: false}])) as unknown;
        return expandPrimitivesOf({targets: [sprite]}, [target as unknown as VmTargetLike]).targets[0];
    }

    /** Variables the VM made without Blockly, for blocks shared to another target. */
    function emitNewVariables(targets: TargetLike[], before: Set<string>, group: string): void {
        for (const target of targets) {
            const key = options.keyOf(target.id);
            for (const [varId, variable] of Object.entries(target.variables) as [string, VariableLike & {isCloud?: boolean}][]) {
                if (!key || before.has(varId)) continue;
                emit({target: key, event: {type: 'var_create', varId, varName: variable.name, varType: variable.type,
                    isLocal: !target.isStage, isCloud: !!variable.isCloud, group}});
            }
        }
    }

    /** Blocks `shareBlocksToTarget` put into a target the workspace does not show: one create per new script. */
    function emitSharedBlocks(target: TargetLike, before: Set<string>, group: string): void {
        const key = options.keyOf(target.id);
        if (!key || typeof target.blocks.blockToXML !== 'function') return;
        const added = Object.keys(target.blocks._blocks).filter(id => !before.has(id));
        const tops = added.filter(id => {
            const parent = target.blocks._blocks[id].parent;
            return !parent || before.has(parent);
        });
        for (const top of tops) {
            const ids = [top];
            for (let i = 0; i < ids.length; i++) {
                for (const id of added) if (target.blocks._blocks[id].parent === ids[i] && !ids.includes(id)) ids.push(id);
            }
            const xml = target.blocks.blockToXML(top, target.comments);
            emit({target: key, event: {type: 'create', blockId: top, xml, ids, group}});
        }
    }

    for (const [method, spec] of Object.entries(VM_METHODS)) {
        if (method === 'postSpriteInfo') continue;
        wrap(vm, method, original => function (this: unknown, ...args: unknown[]) {
            return captureCall(method, spec, args, () => Reflect.apply(original, this, args));
        });
    }
    // postSpriteInfo：ステージ上のドラッグ中は送らず、stopDrag でまとめる
    wrap(vm, 'postSpriteInfo', original => function (this: unknown, ...args: unknown[]) {
        if (drag && vm._dragTarget) return Reflect.apply(original, this, args);
        return captureCall('postSpriteInfo', VM_METHODS.postSpriteInfo, args, () => Reflect.apply(original, this, args));
    });

    /* --- dragging a sprite on the stage ------------------------------------------------------------------------ */

    const DRAG_FIELDS: StateField[] = [...SPRITE_FIELDS, 'layerOrder'];
    function endDrag(): void {
        const current = drag;
        drag = null;
        if (!current || disposed) return;
        const key = options.keyOf(current.target.id);
        const now = targetStateOf(current.target, DRAG_FIELDS);
        if (key && now.layerOrder !== current.before.layerOrder && options.bringToFront?.(key)) now.layerOrder = current.before.layerOrder;
        const changed = diffState(current.before, now);
        if (changed && key) emit({target: key, event: {type: 'state', ...changed, group: current.group}});
    }
    wrap(vm, 'startDrag', original => function (this: unknown, ...args: unknown[]) {
        const result = Reflect.apply(original, this, args);
        const target = runtime.getTargetById(args[0] as string);
        if (target && suppressDepth === 0 && options.mayCapture()) {
            drag = {target, before: targetStateOf(target, DRAG_FIELDS), group: `${DRAG_GROUP}${tabId}:${++calls}`};
        }
        return result;
    });
    wrap(vm, 'stopDrag', original => function (this: unknown, ...args: unknown[]) {
        const ending = drag && drag.target.id === args[0] ? drag : null;
        try {
            return Reflect.apply(original, this, args);
        } finally {
            if (ending && drag === ending) endDrag();
        }
    });

    /* --- settings ---------------------------------------------------------------------------------------------- */

    for (const [method, [key, read]] of Object.entries(SETTINGS)) {
        wrap(vm, method, original => function (this: unknown, ...args: unknown[]) {
            // ブロックが変えた寸法は実行の結果で、作品の編集ではない：このウインドウの表示として扱い、送らない
            const nested = suppressDepth > 0 || inflight.size > 0;
            const script = key === 'stageSize' && (nested ? running() : setByScript(runtime, args));
            const given = script ? naming(args, projectStageSize(runtime)) : args;
            const run = () => {
                try {
                    return Reflect.apply(original, this, given) as unknown;
                } finally {
                    if (key === 'stageSize') noteStageSize(runtime, given);
                }
            };
            if (nested || disposed || !options.mayCapture()) return run();
            const self: Call = {fields: new Set(), before: new Map()};
            const before = read(runtime);
            inflight.add(self);
            let result: unknown;
            try {
                result = run();
            } finally {
                inflight.delete(self);
            }
            const after = method === 'storeProjectOptions' ? true : read(runtime);
            const stage = stageKey();
            if (stage && !same(before, after)) {
                emit({target: stage, undoKey: PROJECT, event: {type: 'setting', key, before, after, group: `vm:${tabId}:${++calls}`}});
            }
            return result;
        });
    }

    /* --- monitors ---------------------------------------------------------------------------------------------- */

    const monitorState = (): MonitorStateLike | undefined =>
        typeof runtime.getMonitorState === 'function' ? runtime.getMonitorState() : runtime._monitorState;
    /** A monitor's record without its value, with the target as its key (target ids differ between tabs). */
    function monitorRecord(id: string): Record<string, unknown> | null {
        const record = monitorState()?.get(id);
        return record ? describeMonitor(record as Record<string, unknown>) : null;
    }
    const monitorField = (record: Record<string, unknown>, field: string) =>
        (typeof record.get === 'function' && !(field in record) ? (record as unknown as {get(f: string): unknown}).get(field) : record[field]);
    function describeMonitor(record: Record<string, unknown>): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const field of MONITOR_FIELDS) {
            const value = monitorField(record, field);
            if (value !== undefined) out[field] = value;
        }
        const targetId = out.targetId as string | null | undefined;
        delete out.targetId;
        if (targetId) {
            const key = options.keyOf(targetId);
            if (key) {
                out.target = key;
                if (typeof out.id === 'string' && out.id.startsWith(`${targetId}_`)) out.id = key + out.id.slice(targetId.length);
            }
        }
        return out;
    }
    const monitorIdOf = (method: string, arg: unknown): string | undefined => {
        if (method === 'requestUpdateMonitor' || method === 'requestAddMonitor') {
            if (!arg || typeof arg !== 'object') return undefined;
            const getter = (arg as {get?: unknown}).get;
            return typeof getter === 'function' && !('id' in arg) ? (arg as {get(f: string): string}).get('id') : (arg as {id?: string}).id;
        }
        return typeof arg === 'string' ? arg : undefined;
    };
    /** Only the fields that differ, when the monitor was there and still is. */
    function monitorDelta(before: Record<string, unknown> | null, after: Record<string, unknown> | null) {
        if (!before || !after) return {before, after};
        const b: Record<string, unknown> = {};
        const a: Record<string, unknown> = {};
        for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
            if (same(before[field], after[field]) && field !== 'target') continue;
            b[field] = before[field];
            a[field] = after[field];
        }
        return {before: b, after: a};
    }
    const monitorChange: Capture['monitorChange'] = (method, arg) => {
        const id = monitorIdOf(method, arg);
        if (!id) return undefined;
        const current = monitorState()?.get(id) as Record<string, unknown> | undefined;
        const before = current ? describeMonitor(current) : null;
        const fields: Record<string, unknown> = {};
        for (const field of MONITOR_FIELDS) {
            const now = current && monitorField(current, field);
            if (now !== undefined) fields[field] = now;
        }
        if (method === 'requestShowMonitor' || method === 'requestHideMonitor') {
            fields.visible = method === 'requestShowMonitor';
        } else if (method !== 'requestRemoveMonitor') {
            for (const field of MONITOR_FIELDS) {
                const value = monitorField(arg as Record<string, unknown>, field);
                if (value !== undefined && value !== null) fields[field] = value;
            }
        }
        const after = method === 'requestRemoveMonitor' ? null : describeMonitor(fields);
        if (same(before, after)) return undefined;
        return {id: (after?.id ?? before?.id ?? id) as string, ...monitorDelta(before, after), known: !!before || method === 'requestAddMonitor'};
    };
    for (const method of MONITOR_METHODS) {
        wrap(runtime, method, original => function (this: unknown, ...args: unknown[]) {
            // 実行中の表示・非表示と、値だけの更新は実行の結果：送らない
            if (suppressDepth > 0 || inflight.size > 0 || disposed || running() || !options.mayCapture()) {
                return Reflect.apply(original, this, args);
            }
            const id = monitorIdOf(method, args[0]);
            if (!id) return Reflect.apply(original, this, args);
            const self: Call = {fields: new Set(), before: new Map()};
            const before = monitorRecord(id);
            inflight.add(self);
            let result: unknown;
            try {
                result = Reflect.apply(original, this, args);
            } finally {
                inflight.delete(self);
            }
            const after = monitorRecord(id);
            const stage = stageKey();
            if (!stage || same(before, after)) return result;
            const {before: b, after: a} = monitorDelta(before, after);
            const opId = (after?.id ?? before?.id ?? id) as string;
            emit({target: stage, undoKey: PROJECT, event: {type: 'monitor', id: opId, before: b, after: a, group: `vm:${tabId}:${++calls}`}});
            return result;
        });
    }

    /* --- the rebuild group (Q11) ----------------------------------------------------------------------------------- */

    // GUI の聞き手より先に動き、読み直しで出るイベントのまとまりを rebuild:<番号> にする。イベントは後から
    // setTimeout で届くが、まとまりは作った時に決まる。マイクロタスクで外す。
    const onWorkspaceUpdate = () => {
        if (disposed) return;
        const group = `${REBUILD_GROUP}${++rebuilds}`;
        events.setGroup(group);
        queueMicrotask(() => {
            if (events.getGroup() === group) events.setGroup(false);
        });
    };
    const emitter = vm as unknown as {
        prependListener(name: string, listener: () => void): void;
        on(name: string, listener: () => void): void;
        removeListener(name: string, listener: () => void): void;
    };
    emitter.prependListener('workspaceUpdate', onWorkspaceUpdate);
    // 新しいターゲット（読み込み・追加）も包む
    const onTargetsUpdate = () => wrapTargets();
    emitter.on('targetsUpdate', onTargetsUpdate);
    wrapTargets();

    return {
        suppress<T>(apply: () => T): T {
            suppressDepth++;
            let result: T;
            try {
                result = apply();
            } catch (error) {
                suppressDepth--;
                throw error;
            }
            if (isPromise(result)) {
                return result.finally(() => { suppressDepth--; }) as T;
            }
            suppressDepth--;
            return result;
        },
        hold() {
            suppressDepth++;
            let held = true;
            return () => {
                if (held) suppressDepth--;
                held = false;
            };
        },
        get suppressed() {
            return suppressDepth > 0;
        },
        expectEcho(type, varId) {
            const signature = `${type}:${varId}`;
            echoes.set(signature, (echoes.get(signature) ?? 0) + 1);
        },
        endDrag,
        async settled() {
            while (pendingCalls.size) await Promise.allSettled([...pendingCalls]);
        },
        sendMissedSprites,
        serializeSprite,
        monitorChange,
        dispose() {
            if (disposed) return;
            disposed = true;
            emitter.removeListener('workspaceUpdate', onWorkspaceUpdate);
            emitter.removeListener('targetsUpdate', onTargetsUpdate);
            for (const restore of restores.splice(0).reverse()) restore();
        }
    };
}
