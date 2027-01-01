// SPDX-License-Identifier: MPL-2.0
//
// 届いた op を VM とブロック画面に反映する（詳細設計 10.6）。
//
// - `state`・`spriteAdd`・`spriteDelete`・`order`・`monitor`・`setting` は VM に直接反映する（捕捉の `suppress` の中で）。
//   足りないアセットは先に受け取り、`vmModules.loadCostume`・`loadSound` で読み込む。
// - 表示中のターゲットのブロックと変数は `Blockly.Events.fromJson(e, ws).run(true)` で再生する（まとまり
//   `remote:<版>`、`recordUndo = false`）。再生で出たイベントはその場で VM へ届ける（`fireNow_`）。届くのを
//   次のタスクまで待つと、その間に表示が切り替わり、別のターゲットに届くため。
//   表示していないターゲットは `target.blocks.blocklyListen(e)`（まとまり `remote:*` を付けた形で）。
// - `addSprite` は、追加したスプライトへ表示を切り替えさせない（`addSpriteQuietly`、落とし穴2）。
// - 反映の途中で待つもの（アセット、`addSprite`）の間も、このタブの編集は捕捉する：`suppress` は同期の区間だけに掛ける。
// - 変数の改名・削除は、来るはずのイベントを先に登録し、届いたら捨てる（落とし穴1）。
// - コードの別窓には `refreshExternalBlockViews(vm, targetIds)` で知らせる。

import type {AppliedBatch, AssetDescriptor, AssetRecordV2, Md5Ext, Op, TargetKey, TargetState} from '../types.ts';
import {
    REMOTE_GROUP, SETTING_METHODS, md5extOf, originalsOf, runtimeOf, type BlocklyLike, type Capture, type RuntimeLike,
    type ScratchVmLike, type TargetLike
} from './capture.ts';
import type {EditedState} from './edited-state.ts';

export interface ReplayOptions {
    vm: ScratchVmLike;
    blockly: BlocklyLike;
    capture: Pick<Capture, 'suppress' | 'hold' | 'expectEcho'>;
    edited: EditedState;
    /** The target of this VM with `key`, or undefined (deleted, or not here yet). */
    targetOf(key: TargetKey): string | undefined;
    /** Records the key of a sprite a `spriteAdd` created here, or forgets it (`undefined`). */
    bindKey(key: TargetKey, targetId: string | undefined): void;
    /** An asset this VM's storage lacks, from the worker (`getAsset`). */
    fetchAsset(md5ext: Md5Ext): Promise<AssetRecordV2 | null>;
    /** What Plus Editor passes (10.13). */
    vmModules: {loadCostume?: unknown; loadSound?: unknown};
    /** code-views' `refreshExternalBlockViews` (10.6 step 8), when a code window may be open. */
    refreshExternalBlockViews?(vm: object, targetIds: string[]): void;
    /** Plus Editor's code-area check (`AttachWorkspaceHubOptions.isCodeWorkspace`). */
    isCodeWorkspace?(vm: object, workspace: object): boolean;
    log?(message: string, detail?: unknown): void;
}

export interface Replay {
    /** Applies the ops of one batch, in order (the version checks are the caller's, 10.6 step 1). */
    apply(batch: AppliedBatch): Promise<void>;
    /** Applies ops with no batch around them (catching up from a log after a reload). */
    applyOps(ops: Op[], group: string): Promise<void>;
}

type LoadCostume = (md5ext: string, costume: object, runtime: object, optVersion?: number) => Promise<unknown>;
type LoadSound = (sound: object, runtime: object, soundBank: unknown) => Promise<unknown>;

interface StorageLike {
    AssetType: Record<string, unknown>;
    get(assetId: string): unknown;
    cache(assetType: unknown, dataFormat: string, data: Uint8Array, assetId: string): unknown;
}
interface EventsLike {
    setGroup(group: string | boolean): void;
    getGroup(): string;
    recordUndo: boolean;
    fromJson(json: object, workspace: unknown): {run(forward: boolean): void};
    fireNow_?(): void;
}
interface WorkspaceLike {
    id: string;
    listeners_?: unknown[];
    getVariableById?(id: string): {name: string} | null;
}

/**
 * The workspace the GUI wired to this VM (blocks.jsx): the one `isCodeWorkspace` names, or else the one listening
 * with `vm.blockListener`.
 */
export function workspaceOf(vm: ScratchVmLike, blockly: BlocklyLike,
    isCodeWorkspace?: (vm: object, workspace: object) => boolean): WorkspaceLike | undefined {
    const db = (blockly.Workspace as {WorkspaceDB_?: Record<string, WorkspaceLike>} | undefined)?.WorkspaceDB_;
    if (!db) return undefined;
    return Object.values(db).find(ws => isCodeWorkspace?.(vm, ws) ||
        (Array.isArray(ws.listeners_) && ws.listeners_.includes(vm.blockListener)));
}

const isBlockOp = (type: string) => type === 'create' || type === 'delete' || type === 'change' || type === 'move';
const isVariableOp = (type: string) => type === 'var_create' || type === 'var_delete' || type === 'var_rename';

export function createReplay(options: ReplayOptions): Replay {
    const {vm, blockly, capture, edited} = options;
    const runtime = runtimeOf(vm);
    const events = blockly.Events as unknown as EventsLike;
    const log = options.log ?? (() => {});
    const loadCostume = options.vmModules.loadCostume as LoadCostume | undefined;
    const loadSound = options.vmModules.loadSound as LoadSound | undefined;
    const storage = () => runtime.storage as StorageLike | undefined;
    const target = (key: TargetKey): TargetLike | undefined => {
        const id = options.targetOf(key);
        return id ? runtime.getTargetById(id) : undefined;
    };
    const call = (method: string, ...args: unknown[]): unknown => {
        const fn = vm[method] as ((...a: unknown[]) => unknown) | undefined;
        return typeof fn === 'function' ? Reflect.apply(fn, vm, args) : undefined;
    };

    /* --- assets ---------------------------------------------------------------------------------------------- */

    /** The asset of `md5ext` in this VM's storage, fetched from the worker first when it is missing. */
    async function ensureAsset(md5ext: string): Promise<unknown> {
        const store = storage();
        if (!store) return undefined;
        const assetId = md5ext.split('.')[0];
        const cached = store.get(assetId);
        if (cached) return cached;
        const record = await options.fetchAsset(md5ext);
        if (!record) {
            log('replay: an asset is missing in the worker', md5ext);
            return undefined;
        }
        store.cache(store.AssetType[record.assetType], record.dataFormat, new Uint8Array(record.data), assetId);
        return store.get(assetId);
    }

    async function costumesFrom(t: TargetLike, list: AssetDescriptor[], sounds: boolean): Promise<unknown[]> {
        const pool = (sounds ? t.getSounds() : t.getCostumes()).slice();
        const result: unknown[] = [];
        for (const descriptor of list) {
            const found = pool.findIndex(item => md5extOf(item) === descriptor.md5ext);
            if (found >= 0) {
                const [item] = pool.splice(found, 1);
                item.name = descriptor.name;
                result.push(item);
                continue;
            }
            const asset = await ensureAsset(descriptor.md5ext);
            const {md5ext, ...rest} = descriptor;
            const item: Record<string, unknown> = {...rest, md5: md5ext, asset};
            try {
                if (sounds) await loadSound?.(item, runtime, t.sprite.soundBank);
                else await loadCostume?.(md5ext, item, runtime);
            } catch (error) {
                log('replay: an asset did not load', error);
            }
            result.push(item);
        }
        return result;
    }

    /* --- VM state ------------------------------------------------------------------------------------------ */

    async function applyState(t: TargetLike, state: TargetState): Promise<void> {
        // 絵と音は先に読み込む。その間、このタブのほかの編集は捕捉を続ける
        const costumes = state.costumes && await costumesFrom(t, state.costumes, false);
        const sounds = state.sounds && await costumesFrom(t, state.sounds, true);
        capture.suppress(() => setState(t, state, costumes, sounds));
    }

    function setState(t: TargetLike, state: TargetState, costumes?: unknown[], sounds?: unknown[]): void {
        const set = (method: string, ...args: unknown[]) => {
            const fn = t[method] as ((...a: unknown[]) => unknown) | undefined;
            if (typeof fn === 'function') Reflect.apply(fn, t, args);
        };
        if (state.name !== undefined && !t.isStage) call('renameSprite', t.id, state.name);
        if (state.x !== undefined || state.y !== undefined) set('setXY', state.x ?? t.x, state.y ?? t.y, true);
        if (state.direction !== undefined) set('setDirection', state.direction);
        if (state.size !== undefined) set('setSize', state.size);
        if (state.visible !== undefined) set('setVisible', state.visible);
        if (state.draggable !== undefined) set('setDraggable', state.draggable);
        if (state.rotationStyle !== undefined) set('setRotationStyle', state.rotationStyle);
        if (state.volume !== undefined) t.volume = state.volume;
        if (state.layerOrder !== undefined) applyLayer(t, state.layerOrder);
        if (costumes) t.sprite.costumes = costumes as never;
        if (sounds) t.sprite.sounds = sounds as never;
        for (const [id, value] of Object.entries(state.values ?? {})) {
            const variable = t.variables[id] as {value: unknown; _monitorUpToDate?: boolean} | undefined;
            if (!variable) continue;
            variable.value = Array.isArray(value) ? value.slice() : value;
            variable._monitorUpToDate = false;
        }
        if (state.currentCostume !== undefined) set('setCostume', state.currentCostume);
        else if (state.costumes) set('setCostume', Math.min(t.currentCostume, t.getCostumes().length - 1));
    }

    /** The order of execution (and drawing): `layerOrder` is the index in `runtime.executableTargets` (10.5). */
    function applyLayer(t: TargetLike, layerOrder: number): void {
        const move = runtime.setExecutablePosition as ((target: unknown, index: number) => void) | undefined;
        if (typeof move === 'function') Reflect.apply(move, runtime, [t, layerOrder]);
        drawInOrder();
    }
    function drawInOrder(): void {
        const renderer = runtime.renderer as {setDrawableOrder?(id: unknown, order: number, group: string): void} | undefined;
        if (typeof renderer?.setDrawableOrder === 'function') {
            for (const each of runtime.executableTargets) if (!each.isStage) renderer.setDrawableOrder(each.drawableID, Infinity, 'sprite');
        }
    }

    /** The host's lists as they are (co-creation). */
    function applyRoster(order: TargetKey[], layers: TargetKey[]): void {
        applyOrder(order);
        const wanted = layers.map(target).filter((t): t is TargetLike => !!t);
        // 一覧にあるターゲットの場所だけを並べ直す：クローンは動かさない
        let next = 0;
        runtime.executableTargets = runtime.executableTargets.map(each => (wanted.includes(each) ? wanted[next++] : each));
        drawInOrder();
    }

    /** Blocks written before their writer saw a rename (co-creation). */
    function applyRefs(of: 'sprite' | 'variable', from: string, to: string): void {
        const method = of === 'sprite' ? 'updateAssetName' : 'updateBlocksAfterVarRename';
        for (const each of runtime.targets) {
            const update = (each.blocks as unknown as Record<string, unknown>)[method];
            if (typeof update === 'function') Reflect.apply(update, each.blocks, of === 'sprite' ? [from, to, 'sprite'] : [from, to]);
        }
    }

    function applyOrder(keys: TargetKey[]): void {
        const ordered = keys.map(target).filter((t): t is TargetLike => !!t);
        const rest = runtime.targets.filter(t => t.isOriginal && !ordered.includes(t));
        const others = runtime.targets.filter(t => !t.isOriginal);
        runtime.targets = [...ordered, ...rest, ...others];
    }

    function monitorIn(record: Record<string, unknown>, id: string): Record<string, unknown> {
        const out: Record<string, unknown> = {...record, id};
        const key = out.target as TargetKey | undefined;
        delete out.target;
        if (key) {
            const targetId = options.targetOf(key);
            if (targetId) out.targetId = targetId;
        }
        return out;
    }
    /** The monitor id of this VM: a sprite's monitor names its target (`<targetId>_xposition`). */
    function monitorIdIn(id: string, ...records: (Record<string, unknown> | null)[]): string {
        for (const record of records) {
            const key = record?.target as string | undefined;
            if (key && id.startsWith(`${key}_`)) {
                const targetId = options.targetOf(key as TargetKey);
                if (targetId) return targetId + id.slice(key.length);
            }
        }
        return id;
    }
    function applyMonitor(id: string, before: Record<string, unknown> | null, after: Record<string, unknown> | null): void {
        const local = monitorIdIn(id, after, before);
        const method = (name: string, ...args: unknown[]) => {
            const fn = runtime[name] as ((...a: unknown[]) => unknown) | undefined;
            if (typeof fn === 'function') Reflect.apply(fn, runtime, args);
        };
        if (after === null) method('requestRemoveMonitor', local);
        else if (before === null) method('requestAddMonitor', monitorIn(after, local));
        else method('requestUpdateMonitor', monitorIn(after, local));
    }

    function applySetting(key: string, after: unknown): void {
        const method = SETTING_METHODS[key];
        if (!method || after === undefined || after === null) return;
        switch (key) {
        case 'stageSize': {
            const {width, height} = after as {width: number; height: number};
            call(method, width, height, {project: {width, height}});
            return;
        }
        case 'storeProjectOptions':
            call(method);
            return;
        default:
            call(method, after);
        }
    }

    /* --- blocks and variables ------------------------------------------------------------------------------- */

    /** Plays a block or variable event in the workspace as a remote one (no undo, group `remote:*`), and delivers it now. */
    function playInWorkspace(ws: WorkspaceLike, json: Record<string, unknown>, group: string): void {
        const recordUndo = events.recordUndo;
        events.recordUndo = false;
        events.setGroup(group);
        try {
            events.fromJson(json, ws).run(true);
        } finally {
            events.setGroup(false);
            events.recordUndo = recordUndo;
        }
        events.fireNow_?.();
    }

    /** Deletes a variable, not the blocks that use it: those have ops of their own, and Blockly would ask about them. */
    function deleteInWorkspace(ws: WorkspaceLike, varId: string, group: string): void {
        const space = ws as unknown as {getVariableById(id: string): unknown; getVariableMap(): {deleteVariable(variable: unknown): void};
            refreshToolboxSelection_?(): void};
        events.setGroup(group);
        try {
            space.getVariableMap().deleteVariable(space.getVariableById(varId));
            space.refreshToolboxSelection_?.();
        } finally {
            events.setGroup(false);
        }
        events.fireNow_?.();
    }

    /** The event as scratch-vm's `blocklyListen` reads it: the XML as an element, the coordinate as numbers. */
    function vmEvent(json: Record<string, unknown>, group: string): Record<string, unknown> {
        const event: Record<string, unknown> = {...json, group};
        if (typeof json.xml === 'string') event.xml = {outerHTML: json.xml};
        if (typeof json.newCoordinate === 'string') {
            const [x, y] = json.newCoordinate.split(',').map(Number);
            event.newCoordinate = {x, y};
        }
        return event;
    }

    /** Returns the target the op changed, for the code windows. */
    function applyBlockOp(op: Op, group: string): TargetLike | undefined {
        const event = op.event as unknown as Record<string, unknown> & {type: string};
        const owner = target(op.target);
        if (!owner) return undefined;
        const ws = workspaceOf(vm, blockly, options.isCodeWorkspace);
        const editing = vm.editingTarget as TargetLike | null | undefined;
        const json: Record<string, unknown> = {...event};
        delete json.group;
        if (isVariableOp(event.type)) {
            const varId = event.varId as string;
            const shown = !!ws && (owner.isStage || owner === editing);
            if (shown) {
                const existing = ws!.getVariableById?.(varId) ?? null;
                if (event.type === 'var_create' && existing) return owner;
                if (event.type !== 'var_create' && !existing) return owner;
                if (event.type === 'var_rename' && existing!.name === event.newName) return owner;
                capture.expectEcho(event.type as 'var_create', varId);
                // 2人が同時に同じ名前で作った：ホストがすぐに片方を改名する。それまでの間も、Blockly は同じ名前を2つ持てない
                const space = ws as unknown as {getVariable(name: string, type: string): unknown; refreshToolboxSelection_?(): void};
                const name = event.varName as string;
                const meets = event.type === 'var_create' && !!space.getVariable(name, event.varType as string);
                if (meets) json.varName = `${name} ${varId}`;
                // 反映の印：部屋では、変数の改名と削除の呼び出しを命令に変えている（commands.ts）
                const release = capture.hold();
                try {
                    if (event.type === 'var_delete') deleteInWorkspace(ws!, varId, group);
                    else playInWorkspace(ws!, json, group);
                    if (meets) {
                        for (const made of [ws!.getVariableById?.(varId), (owner.variables as Record<string, {name: string}>)[varId]]) if (made) made.name = name;
                        space.refreshToolboxSelection_?.();
                    }
                } finally {
                    release();
                }
                return owner;
            }
            const method = (name: string, ...args: unknown[]) => {
                const fn = owner[name] as ((...a: unknown[]) => unknown) | undefined;
                if (typeof fn === 'function') Reflect.apply(fn, owner, args);
            };
            if (event.type === 'var_create') {
                if (!owner.lookupVariableById(varId)) method('createVariable', varId, event.varName, event.varType, event.isCloud);
            } else if (event.type === 'var_delete') {
                method('deleteVariable', varId);
            } else {
                method('renameVariable', varId, event.newName);
                const holders = owner.isStage ? runtime.targets : [owner];
                for (const holder of holders) {
                    const update = holder.blocks.updateBlocksAfterVarRename as ((id: string, name: unknown) => void) | undefined;
                    if (typeof update === 'function') Reflect.apply(update, holder.blocks, [varId, event.newName]);
                }
            }
            return owner;
        }
        if (ws && owner === editing) playInWorkspace(ws, json, group);
        else owner.blocks.blocklyListen(vmEvent(json, group));
        return owner;
    }

    /**
     * `vm.addSprite` shows the sprite it adds: the workspace would be built again, twice, under the user's hands. So the
     * VM's own code runs on an object that inherits from the VM: what it writes to `editingTarget` and the updates it
     * emits stay there, and the VM goes on showing what it showed. `added` gets the new target's id before the VM has
     * it, so that a sprite the user adds at the same time is never taken for this one. Only the synchronous end of the
     * install is hidden from the capture.
     */
    async function addSpriteQuietly(sprite: unknown, added: (targetId: string) => void): Promise<void> {
        type Method = (...args: unknown[]) => Promise<unknown>;
        const {installTargets, _loadExtensions: loadExtensions, addSprite} = vm as unknown as Record<string, Method>;
        const members = runtime as Record<string, unknown>;
        const shown = !!vm.editingTarget;
        const quiet = Object.create(vm) as Record<string, unknown>;
        let end = () => {};
        let target: TargetLike | null | undefined;
        quiet.installTargets = async (...args: unknown[]) => {
            target = (args[0] as (TargetLike | null)[]).find(Boolean);
            try {
                await Reflect.apply(installTargets, quiet, args);
            } finally {
                end();
            }
        };
        quiet._loadExtensions = async (...args: unknown[]) => {
            const loaded = await Reflect.apply(loadExtensions, vm, args);
            // この後すぐに、ターゲットを VM に入れる同期の区間が続く
            if (target) added(target.id);
            const release = capture.hold();
            const own = Object.getOwnPropertyDescriptor(members, 'setEditingTarget');
            members.setEditingTarget = () => {};
            end = () => {
                if (own) Object.defineProperty(members, 'setEditingTarget', own);
                else delete members.setEditingTarget;
                release();
                end = () => {};
            };
            return loaded;
        };
        quiet.emitTargetsUpdate = () => {};
        quiet.emitWorkspaceUpdate = () => {};
        const release = capture.hold();
        let adding: Promise<unknown>;
        try {
            adding = Reflect.apply(addSprite, quiet, [JSON.stringify(sprite)]);
        } finally {
            release();
        }
        await adding;
        if (!shown && target) call('setEditingTarget', target.id);
    }

    /* --- one op ------------------------------------------------------------------------------------------- */

    async function applyOne(op: Op, group: string, touched: Set<string>): Promise<void> {
        const event = op.event;
        switch (event.type) {
        case 'state': {
            const t = target(op.target);
            if (t) await applyState(t, event.after);
            return;
        }
        case 'spriteAdd': {
            if (options.targetOf(event.key)) return;
            for (const md5ext of event.assets) await ensureAsset(md5ext);
            await addSpriteQuietly(event.sprite, id => options.bindKey(event.key, id));
            const added = target(event.key);
            if (added && event.layerOrder !== undefined) applyLayer(added, event.layerOrder);
            return;
        }
        case 'spriteDelete': {
            const id = options.targetOf(event.key);
            if (!id || !runtime.getTargetById(id)) return;
            await capture.suppress(() => call('deleteSprite', id));
            options.bindKey(event.key, undefined);
            return;
        }
        case 'order':
            applyOrder(event.after);
            return;
        case 'roster':
            applyRoster(event.order, event.layers);
            return;
        case 'refs':
            applyRefs(event.of, event.from, event.to);
            return;
        case 'monitor':
            capture.suppress(() => applyMonitor(event.id, event.before, event.after));
            return;
        case 'setting':
            capture.suppress(() => applySetting(event.key, event.after));
            return;
        default: {
            if (!isBlockOp(event.type) && !isVariableOp(event.type)) return;
            const changed = applyBlockOp(op, group);
            if (changed) touched.add(changed.id);
        }
        }
    }

    async function applyOps(ops: Op[], group: string): Promise<void> {
        const touched = new Set<string>();
        let others = false;
        for (const op of ops) {
            edited.track(op);
            try {
                await applyOne(op, group, touched);
            } catch (error) {
                log('replay: an op was not applied', {op, error});
            }
            if (!isBlockOp(op.event.type) && !isVariableOp(op.event.type)) others = true;
        }
        if (others) call('emitTargetsUpdate', false);
        if (touched.size && options.refreshExternalBlockViews) {
            try {
                options.refreshExternalBlockViews(vm, [...touched]);
            } catch (error) {
                log('replay: refreshExternalBlockViews failed', error);
            }
        }
    }

    return {
        apply: batch => applyOps(batch.ops, `${REMOTE_GROUP}${batch.version}`),
        applyOps
    };
}

export type {RuntimeLike};
