// SPDX-License-Identifier: MPL-2.0
//
// 段階2のブラウザーの試験のページ（scripts/build.ts --test-page で dist/test-page2/page2.js になる）。
// 固定版の scratch-vm（vendor.js の `VirtualMachine`）と scratch-blocks（`Blockly`）を、GUI と同じ形
// （blocks.jsx：ブロック画面 → `vm.blockListener`、`workspaceUpdate` → `clearWorkspaceAndLoadFromXml`）でつなぎ、
// 段階2のタブ側（src/link/sync.ts）を付けて、Playwright から `window.hub2Test` で操作する。
//
// - CP・RP：1つのページに VM を1つか2つ作り、Worker の代わりにページの中の hub（`loopback`）につなぐ。
//   前面かどうかは `internals.front` で VM ごとに決める。
// - BR・PF：本物の SharedWorker（dist/hub-worker.js）に、ページごとに1つの VM（`main`）でつなぐ。
//   前面の切り替えは `visibilityState`・`hasFocus()`・`focus`・`blur`・`visibilitychange` を模す（AGENTS.md）。

import * as Comlink from 'comlink';
import {
    HUB_PROTOCOL, HUB_WORKER_NAME, installWorkspaceHub, lockNames, shareSessionOf, withSaveArbitration, workspaceHubReady, workspaceHubState,
    type AppliedBatch, type AssetRecordV2, type HubPortApi, type Op, type PreparedSave, type ProjectEvent, type ProjectKey,
    type SaveTarget, type TabId, type TargetKey
} from '../../../src/index.ts';
import {projectSessionFor} from '../../../src/link/project-session.ts';
import {attachSync, type FrontSource, type SyncPort} from '../../../src/link/sync.ts';
import {giveTarget, roomViewOf, startBridge, type Bridge} from '../../../src/link/co-creation.ts';
import {coCreationRoom, type RoomHandover} from '../../../src/link/room-port.ts';
import {lockWorkspace} from '../../../src/link/target-lock.ts';
import {vmBinding} from '../../../src/link/context.ts';
import {roomCalls, stage2Calls} from '../../../src/link/share.ts';
import type {ConflictDialogDeps} from '../../../src/ui/conflict-dialog.ts';
import type {
    BlockSummary, GateRecord, Hub2Page, LoopbackEntry, PageInstance, ProjectSpec, TargetSummary, VmSummary,
    WorkspaceSummary
} from './page2-api.ts';

declare const VirtualMachine: any;
declare const ScratchStorage: any;
declare const Blockly: any;
declare const vmModules: {loadCostume: unknown; loadSound: unknown};

const workerUrl = new URL(`/static/workspace-hub/test/hub-worker.js?test-hooks=1${location.search.replace(/^\?/, '&')}`, location.href);
const epochNow = () => performance.timeOrigin + performance.now();
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const settle = async () => {
    await tick();
    await tick();
};

/* --- the front of this page, imitated (BR, PF) ------------------------------------------------------------------- */

// Headless pages all report themselves shown and focused. Each page starts in the back; the tests bring one forward.
let pageFront = false;
let pageShown = false;
Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => (pageShown ? 'visible' : 'hidden')});
Object.defineProperty(document, 'hidden', {configurable: true, get: () => !pageShown});
document.hasFocus = () => pageFront;

/** The GUI's save of `main` through the arbitration, to `fileHandle` or as a download. */
async function saveTo(fileHandle: FileSystemFileHandle | null): Promise<{ok: boolean; error?: string; written?: VmSummary}> {
    const {vm} = instance('main');
    const target: SaveTarget = fileHandle ? {kind: 'handle', handle: fileHandle} : {kind: 'download', filename: 'Project.sb3'};
    const inner = async (): Promise<PreparedSave> => ({assertCurrent() {}, serialize: run => run(), commit() {}});
    try {
        const prepared = await withSaveArbitration(inner)(vm, run => run(), () => true, target);
        prepared?.assertCurrent();
        const json = prepared?.serialize(() => JSON.stringify(vm.toJSON())) ?? '';
        if (fileHandle) {
            const writable = await fileHandle.createWritable();
            await writable.write(json);
            await writable.close();
        }
        prepared?.commit();
        return {ok: true, written: summary('main')};
    } catch (error) {
        return {ok: false, error: (error as Error).name};
    }
}

function setPageFront(front: boolean, shown = front): void {
    if (front === pageFront && shown === pageShown) return;
    pageFront = front;
    pageShown = shown;
    if (front) {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new FocusEvent('focus'));
    } else {
        window.dispatchEvent(new FocusEvent('blur'));
        document.dispatchEvent(new Event('visibilitychange'));
    }
}

/* --- assets and the small project -------------------------------------------------------------------------------- */

const svgText = (color: string, pad = 0) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="${color}"/>` +
    `${pad > 0 ? `<!--${'x'.repeat(pad)}-->` : ''}</svg>`;

function svgAsset(storage: any, color: string, pad = 0): {assetId: string; md5ext: string; data: Uint8Array} {
    const data = new TextEncoder().encode(svgText(color, pad));
    const asset = storage.createAsset(storage.AssetType.ImageVector, 'svg', data, null, true);
    storage.cache(storage.AssetType.ImageVector, 'svg', data, asset.assetId);
    return {assetId: asset.assetId, md5ext: `${asset.assetId}.svg`, data};
}

/** A short 8-bit mono WAV of one level (the VM keeps the sound without an audio engine). Levels differ: so do the assets. */
function wavBytes(samples: number, level = 128): Uint8Array {
    const bytes = new Uint8Array(44 + samples);
    const view = new DataView(bytes.buffer);
    const text = (at: number, value: string) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i); };
    text(0, 'RIFF'); view.setUint32(4, 36 + samples, true); text(8, 'WAVE'); text(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true); view.setUint32(28, 8000, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true);
    text(36, 'data'); view.setUint32(40, samples, true); bytes.fill(level, 44);
    return bytes;
}

/** How many sounds `wavSound` made: each gets its own level, so an edited sound is a new asset. */
let wavSounds = 0;

const costumeOf = (a: {assetId: string; md5ext: string}, name: string) =>
    ({name, assetId: a.assetId, md5ext: a.md5ext, dataFormat: 'svg', rotationCenterX: 5, rotationCenterY: 5});

const targetJson = (isStage: boolean, name: string, extra: Record<string, unknown>) => ({
    isStage, name, variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, sounds: [], volume: 100,
    layerOrder: isStage ? 0 : 1,
    ...(isStage ? {tempo: 60, videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null}
        : {visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'}),
    ...extra
});

/**
 * Stage (backdrop, global variable `gv` with a monitor), Sprite1 (costumes c1 and c2, local variable `lv`, a script
 * "when flag clicked → switch costume to c2 → forever", and a lone `move (10) steps` with the ids `move` and
 * `move-n`), and Sprite2 (one costume, no blocks). With `sayBlocks`, Sprite1 also has that many `looks_say` blocks.
 */
function smallProject(storage: any, spec: ProjectSpec = {}): string {
    const [red, blue, green, white] = ['red', 'blue', 'green', 'white'].map(color => svgAsset(storage, color));
    const blocks: Record<string, unknown> = {
        hat: {opcode: 'event_whenflagclicked', next: 'switch', parent: null, inputs: {}, fields: {}, shadow: false, topLevel: true, x: 0, y: 0},
        switch: {opcode: 'looks_switchcostumeto', next: 'forever', parent: 'hat', inputs: {COSTUME: [1, 'switch-menu']}, fields: {}, shadow: false, topLevel: false},
        'switch-menu': {opcode: 'looks_costume', next: null, parent: 'switch', inputs: {}, fields: {COSTUME: ['c2', null]}, shadow: true, topLevel: false},
        forever: {opcode: 'control_forever', next: null, parent: 'switch', inputs: {}, fields: {}, shadow: false, topLevel: false},
        move: {opcode: 'motion_movesteps', next: null, parent: null, inputs: {STEPS: [1, 'move-n']}, fields: {}, shadow: false, topLevel: true, x: 300, y: 0},
        'move-n': {opcode: 'math_number', next: null, parent: 'move', inputs: {}, fields: {NUM: ['10', null]}, shadow: true, topLevel: false}
    };
    for (let i = 0; i < (spec.sayBlocks ?? 0); i++) {
        const head = i % 10 === 0;
        const last = i % 10 === 9 || i + 1 === spec.sayBlocks;
        blocks[`b${i}`] = {
            opcode: 'looks_say', next: last ? null : `b${i + 1}`, parent: head ? null : `b${i - 1}`,
            inputs: {MESSAGE: [1, `b${i}-m`]}, fields: {}, shadow: false, topLevel: head,
            ...(head ? {x: 600 + (i % 100) * 3, y: i * 5} : {})
        };
        blocks[`b${i}-m`] = {opcode: 'text', next: null, parent: `b${i}`, inputs: {}, fields: {TEXT: [`hello ${i}`, null]}, shadow: true, topLevel: false};
    }
    return JSON.stringify({
        targets: [
            targetJson(true, 'Stage', {costumes: [costumeOf(white, 'backdrop1')], variables: {gv: ['gv', 0]}}),
            targetJson(false, 'Sprite1', {costumes: [costumeOf(red, 'c1'), costumeOf(blue, 'c2')], variables: {lv: ['lv', 0]}, blocks, layerOrder: 1}),
            targetJson(false, 'Sprite2', {costumes: [costumeOf(green, 'g1')], layerOrder: 2, x: 50})
        ],
        monitors: [{id: 'gv', mode: 'default', opcode: 'data_variable', params: {VARIABLE: 'gv'}, spriteName: null, value: 0,
            width: 0, height: 0, x: 5, y: 5, visible: true, sliderMin: 0, sliderMax: 100, isDiscrete: true}],
        extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}
    });
}

/* --- the stage settings of Workbench (stage-runtime.ts), as far as the hub sees them ------------------------------ */

function addStageSettings(vm: any): void {
    const {toJSON} = vm;
    vm.setStageSettings = (value: {width: number; height: number; mode?: string}) => {
        const {plusstage: _old, ...others} = vm.runtime.extensionStorage ?? {};
        vm.runtime.extensionStorage = value.mode ? {...others, plusstage: {settings: value}} : others;
        const {width, height} = value;
        vm.setStageSize(width, height, {project: {width, height}});
    };
    vm.toJSON = function (target?: string, ...rest: unknown[]) {
        const json = toJSON.call(this, target, ...rest);
        const {plusstage} = vm.runtime.extensionStorage ?? {};
        if (target || !plusstage) return json;
        const project = JSON.parse(json);
        return JSON.stringify({...project, extensionStorage: {...project.extensionStorage, plusstage}});
    };
}

/* --- instances: a VM and its workspace, as the GUI wires them ---------------------------------------------------- */

const instances = new Map<string, PageInstance>();
/** The VM's asset loaders, as Plus Editor passes them; `delayCostumes` makes the costumes slow. */
let costumeDelay = 0;
const slowModules = {
    ...vmModules,
    async loadCostume(...args: unknown[]) {
        if (costumeDelay) await new Promise(resolve => setTimeout(resolve, costumeDelay));
        return (vmModules.loadCostume as (...rest: unknown[]) => Promise<unknown>)(...args);
    }
};
/** When each delivered version was applied (RP-08), recorded as `whenApplied` resolves. */
const appliedAt = new Map<string, number>();

function instance(name: string): PageInstance {
    const found = instances.get(name);
    if (!found) throw new Error(`no instance ${name}: createInstance first`);
    return found;
}

function originalTarget(vm: any, name: string): any {
    const target = vm.runtime.targets.find((t: any) => t.isOriginal && t.getName() === name);
    if (!target) throw new Error(`no target ${name}`);
    return target;
}

/**
 * The workspaces wired as `attachCodeWorkspace` wires them (code-views' code-workspace-registry), with their VM:
 * this page has a VM per instance, where the GUI's page has one.
 */
const codeWorkspaces = new WeakMap<object, object>();

async function createInstance(name: string, options: {ownListener?: boolean; toolbox?: string} = {}): Promise<void> {
    const vm = new VirtualMachine();
    addStageSettings(vm);
    const storage = new ScratchStorage();
    vm.attachStorage(storage);
    const div = document.createElement('div');
    div.id = `blocks-${name}`;
    div.style.cssText = 'width:800px;height:600px';
    document.body.append(div);
    const ws = Blockly.inject(div, {media: 'scratch-blocks/media/', toolbox: options.toolbox ?? '<xml></xml>', zoom: {startScale: 0.675}});
    // The GUI's own handler (blocks.jsx), left as the GUI has it. With code-views' attachCodeWorkspace the GUI
    // listens with the attachment's listener instead of vm.blockListener.
    const listener = options.ownListener ? (event: unknown) => vm.blockListener(event) : vm.blockListener;
    if (options.ownListener) codeWorkspaces.set(ws, vm);
    vm.on('workspaceUpdate', (data: {xml: string}) => {
        ws.removeChangeListener(listener);
        Blockly.Xml.clearWorkspaceAndLoadFromXml(Blockly.Xml.textToDom(data.xml), ws);
        ws.addChangeListener(listener);
    });
    ws.addChangeListener(listener);
    const record: PageInstance = {
        name, vm, ws, storage, gate: [], refreshed: [], shownChanges: [], front: false,
        target: (targetName: string) => originalTarget(vm, targetName)
    };
    ws.addChangeListener((event: any) => {
        if (event.type === 'change' && event.element === 'field') record.shownChanges.push({blockId: event.blockId, value: event.newValue, at: epochNow()});
    });
    vm.start();
    instances.set(name, record);
}

async function loadProject(name: string, spec?: ProjectSpec): Promise<void> {
    const {vm, storage} = instance(name);
    await vm.loadProject(smallProject(storage, spec));
    vm.setEditingTarget(originalTarget(vm, 'Sprite1').id);
    await settle();
}

function summary(name: string): VmSummary {
    const {vm} = instance(name);
    const blocksOf = (target: any): Record<string, BlockSummary> => {
        const all = target.blocks._blocks as Record<string, any>;
        return Object.fromEntries(Object.keys(all).sort().map(id => {
            const block = all[id];
            return [id, {
                opcode: block.opcode, parent: block.parent ?? null, next: block.next ?? null, topLevel: !!block.topLevel, shadow: !!block.shadow,
                fields: Object.fromEntries(Object.entries(block.fields as Record<string, {value: unknown}>).map(([k, f]) => [k, f.value])),
                inputs: Object.fromEntries(Object.entries(block.inputs as Record<string, {block: string | null; shadow: string | null}>)
                    .map(([k, input]) => [k, [input.block, input.shadow]]))
            } satisfies BlockSummary];
        }));
    };
    const targets: TargetSummary[] = vm.runtime.targets.filter((t: any) => t.isOriginal).map((t: any) => ({
        name: t.getName(), isStage: t.isStage,
        ...(t.isStage ? {} : {x: t.x, y: t.y, direction: t.direction, size: t.size, visible: t.visible, draggable: t.draggable, rotationStyle: t.rotationStyle}),
        currentCostume: t.currentCostume,
        costumes: t.getCostumes().map((c: any) => ({name: c.name, md5ext: c.md5 ?? `${c.assetId}.${c.dataFormat}`})),
        sounds: t.getSounds().map((s: any) => ({name: s.name, md5ext: s.md5 ?? `${s.assetId}.${s.dataFormat}`})),
        variables: Object.fromEntries(Object.entries(t.variables as Record<string, any>).filter(([, v]) => v.type !== 'broadcast_msg')
            .sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, v]) => [id, [v.name, v.type, v.value]])),
        blocks: blocksOf(t)
    }));
    const monitors = Object.fromEntries([...vm.runtime._monitorState.values()].map((m: any) =>
        [m.id, {visible: !!m.visible, x: m.x, y: m.y, mode: m.mode}]));
    return {
        targets, monitors,
        settings: {
            framerate: vm.runtime.frameLoop.framerate, interpolation: !!vm.runtime.interpolationEnabled,
            stageWidth: vm.runtime.stageWidth, stageHeight: vm.runtime.stageHeight, runtimeOptions: {...vm.runtime.runtimeOptions},
            stage: JSON.parse(vm.toJSON()).extensionStorage?.plusstage?.settings ?? null
        }
    };
}

function workspace(name: string): WorkspaceSummary {
    const {vm, ws} = instance(name);
    return {
        editingTarget: vm.editingTarget ? vm.editingTarget.getName() : null,
        blockIds: ws.getAllBlocks().map((b: any) => b.id).sort(),
        undo: ws.undoStack_.length,
        redo: ws.redoStack_.length
    };
}

function recordGate(record: PageInstance): (state: GateRecord['state']) => void {
    return state => {
        const costumes = record.vm.runtime.targets.filter((t: any) => t.isOriginal)
            .flatMap((t: any) => t.getCostumes().map((c: any) => c.name as string));
        record.gate.push({state, at: epochNow(), costumes});
    };
}

/* --- CP and RP: an in-page hub ----------------------------------------------------------------------------------- */

class Loopback {
    readonly key: ProjectKey;
    version = 0;
    canon: string | null = null;
    targetKeys: TargetKey[] = [];
    readonly log: LoopbackEntry[] = [];
    readonly batches: AppliedBatch[] = [];
    readonly listeners = new Map<string, (events: ProjectEvent[]) => void>();
    readonly drops = new Map<string, number>();
    readonly assets = new Map<string, AssetRecordV2>();
    readonly delivered = new Map<string, {version: number; at: number}[]>();
    held: Promise<void> | null = null;
    release: (() => void) | null = null;
    reqIds = 1;

    constructor(key: string) {
        this.key = key as ProjectKey;
    }

    deliver(to: string, batch: AppliedBatch): void {
        const drop = this.drops.get(to) ?? 0;
        if (drop > 0) {
            this.drops.set(to, drop - 1);
            return;
        }
        const listener = this.listeners.get(to);
        if (!listener) return;
        const at = epochNow();
        this.log.push({kind: 'deliver', to, at, version: batch.version});
        this.delivered.set(to, [...(this.delivered.get(to) ?? []), {version: batch.version, at}]);
        listener([{type: 'ops', key: this.key, batch}]);
        void instances.get(to)?.sync?.whenApplied(batch.version).then(() => { appliedAt.set(`${to}:${batch.version}`, epochNow()); });
    }

    port(name: string): SyncPort {
        const hub = this;
        const tabId = `loopback-${name}` as TabId;
        const at = epochNow;
        return {
            tabId, key: this.key,
            nextReqId: () => hub.reqIds++,
            subscribe(listener) {
                hub.listeners.set(name, listener);
                return () => { hub.listeners.delete(name); };
            },
            async shareProject({projectJson}) {
                hub.log.push({kind: 'shareProject', from: name, at: at()});
                if (hub.canon === null) {
                    hub.canon = projectJson;
                    hub.targetKeys = (JSON.parse(projectJson) as {targets: unknown[]}).targets.map((_, i) => `t:${i}` as TargetKey);
                    return {ok: true, version: hub.version, snapshotVersion: hub.version, targetKeys: hub.targetKeys, created: true, unsaved: false, workingCopyOnly: false};
                }
                return {ok: true, version: hub.version, snapshotVersion: hub.version, targetKeys: hub.targetKeys, created: false, projectJson: hub.canon, unsaved: false, workingCopyOnly: false};
            },
            async discardWorkingCopy() {},
            async applyOps(batch) {
                hub.log.push({kind: 'applyOps', from: name, at: at(), baseVersion: batch.baseVersion, ops: batch.ops});
                if (hub.held) await hub.held;
                const applied: AppliedBatch = {from: tabId, version: ++hub.version, ops: batch.ops, sentAt: Date.now()};
                hub.batches.push(applied);
                hub.log.push({kind: 'answer', from: name, at: at(), version: applied.version});
                for (const other of hub.listeners.keys()) if (other !== name) hub.deliver(other, applied);
                return {ok: true, version: applied.version};
            },
            async undo() {
                hub.log.push({kind: 'undo', from: name, at: at()});
                return {ok: true, applied: false};
            },
            async snapshot(_key, _json, _keys, version) {
                hub.log.push({kind: 'snapshot', from: name, at: at(), version});
                return {ok: true, taken: version === hub.version};
            },
            async catchUp(_key, fromVersion) {
                hub.log.push({kind: 'catchUp', from: name, at: at(), fromVersion});
                return {ok: true, how: 'log', version: hub.version, batches: hub.batches.filter(b => b.version > fromVersion)};
            },
            async missingAssets(md5exts) {
                hub.log.push({kind: 'missingAssets', from: name, at: at(), md5exts});
                return md5exts.filter(md5ext => !hub.assets.has(md5ext));
            },
            async putAsset(record) {
                hub.log.push({kind: 'putAsset', from: name, at: at(), md5ext: record.md5ext});
                hub.assets.set(record.md5ext, record);
                return {ok: true, persisted: true};
            },
            async getAsset(md5ext) {
                hub.log.push({kind: 'getAsset', from: name, at: at(), md5ext});
                return hub.assets.get(md5ext) ?? null;
            },
            async claimEdit() {
                hub.log.push({kind: 'claimEdit', from: name, at: at()});
                return {ok: true, version: hub.version};
            },
            async releaseEdit() {
                hub.log.push({kind: 'releaseEdit', from: name, at: at()});
            }
        };
    }
}

let loopbackHub: Loopback | null = null;
const fronts = new Map<string, Set<() => void>>();

function frontOf(record: PageInstance): FrontSource {
    const listeners = fronts.get(record.name) ?? new Set();
    fronts.set(record.name, listeners);
    return {
        isFront: () => record.front,
        subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        }
    };
}

async function loopback(names: string[], options: {key?: string} = {}): Promise<void> {
    loopbackHub = new Loopback(options.key ?? 'loopback-project');
    for (const name of names) {
        const record = instance(name);
        record.sync = await attachSync({
            vm: record.vm, document, getBlockly: async () => Blockly,
            replaceProject: async json => { await record.vm.loadProject(json); },
            setProjectChanged: () => {},
            vmModules: slowModules,
            refreshExternalBlockViews: (_vm, targetIds) => { record.refreshed.push([...targetIds]); },
            isCodeWorkspace: (vm, workspace) => codeWorkspaces.get(workspace) === vm,
            internals: {port: loopbackHub.port(name), front: frontOf(record)}
        });
        record.sync.onGateState(recordGate(record));
    }
}

function hubOrThrow(): Loopback {
    if (!loopbackHub) throw new Error('loopback() first');
    return loopbackHub;
}

/* --- BR and PF: the real worker ---------------------------------------------------------------------------------- */

const gui = {
    fileHandle: null as FileSystemFileHandle | null,
    urlProjectId: null as string | null,
    listeners: new Set<() => void>(),
    changed: undefined as boolean | undefined,
    replaced: 0,
    confirm: false
};
const shown: string[] = [];
const dialog: ConflictDialogDeps = {
    confirmDialog: async (_document, options) => { shown.push(`confirm:${options.title}\n${options.message}`); return gui.confirm; },
    noticeDialog: async (_document, options) => { shown.push(`notice:${options.title}`); },
    withoutWaitCursor: async <T>(_document: Document | undefined, ask: () => T): Promise<Awaited<T>> => await ask()
};
let observer: Comlink.Remote<HubPortApi & {__testStop(): void}> | null = null;

const replaceMain = async (json: string) => {
    gui.replaced++;
    const {vm} = instance('main');
    vm.quit();
    await vm.loadProject(json);
};

/* --- co-creation --- */

let bridge: Bridge | null = null;
let handover: RoomHandover | null = null;
const lines = new Map<number, (text: string) => void>();
function coDeps() {
    const {vm} = instance('main');
    const link = vmBinding(vm)!.hub.link;
    const key = projectSessionFor(vm)!.current()!.key;
    return {vm, key, view: roomViewOf(vm), calls: {...stage2Calls(link), ...roomCalls(link)}, nextReqId: () => link.nextReqId() as number};
}
function coKey(targetName: string): TargetKey {
    const {sync, target} = instance('main');
    const key = sync!.targetKey(target(targetName).id);
    if (!key) throw new Error(`no key for ${targetName}`);
    return key;
}

const api: Hub2Page = {
    createInstance,
    instance,
    loadProject,
    svgCostume(name, costumeName, color, padBytes = 0) {
        const {storage} = instance(name);
        const a = svgAsset(storage, color, padBytes);
        const asset = storage.get(a.assetId);
        return {md5ext: a.md5ext, costume: {...costumeOf(a, costumeName), asset}};
    },
    wavSound(name, soundName) {
        const {storage} = instance(name);
        const data = wavBytes(800, 128 + (wavSounds++ % 100));
        const asset = storage.createAsset(storage.AssetType.Sound, 'wav', data, null, true);
        storage.cache(storage.AssetType.Sound, 'wav', data, asset.assetId);
        return {sound: {name: soundName, assetId: asset.assetId, md5: `${asset.assetId}.wav`, md5ext: `${asset.assetId}.wav`, dataFormat: 'wav', format: '', rate: 8000, sampleCount: 800, asset}};
    },
    spriteJson(name, spriteName) {
        const {storage} = instance(name);
        const a = svgAsset(storage, 'purple');
        return JSON.stringify(targetJson(false, spriteName, {costumes: [costumeOf(a, 'p1')], variables: {[`${spriteName}-v`]: ['nv', 0]}}));
    },
    openCodeWindow(name, targetName) {
        const record = instance(name);
        const target = record.target(targetName);
        const div = document.createElement('div');
        div.style.cssText = 'width:400px;height:300px';
        document.body.append(div);
        const ws = Blockly.inject(div, {media: 'scratch-blocks/media/', toolbox: '<xml></xml>'});
        // code-views draws the blocks without events. With them, drawing would count as an edit of the target.
        Blockly.Events.disable();
        try {
            Blockly.Xml.clearWorkspaceAndLoadFromXml(Blockly.Xml.textToDom(`<xml>${target.blocks.toXML()}</xml>`), ws);
        } finally {
            Blockly.Events.enable();
        }
        // As code-views wires a code window: its workspace talks to its own target, not to the editing target.
        ws.addChangeListener((event: unknown) => target.blocks.blocklyListen(event));
        record.codeWindow = {ws, targetId: target.id};
    },
    summary,
    workspace,
    epochNow,
    settle,

    loopback,
    setFront(name, front) {
        const record = instance(name);
        if (record.front === front) return;
        record.front = front;
        for (const listener of [...(fronts.get(name) ?? [])]) listener();
    },
    loopbackLog: () => [...hubOrThrow().log],
    holdAnswers() {
        const hub = hubOrThrow();
        hub.held = new Promise(resolve => { hub.release = resolve; });
    },
    releaseAnswers() {
        const hub = hubOrThrow();
        hub.held = null;
        hub.release?.();
        hub.release = null;
    },
    dropDeliveries(name, count) { hubOrThrow().drops.set(name, count); },
    pushBatch(name, ops: Op[]) {
        const hub = hubOrThrow();
        const batch: AppliedBatch = {from: 'hub', version: ++hub.version, ops, sentAt: Date.now()};
        hub.batches.push(batch);
        hub.deliver(name, batch);
        return batch.version;
    },
    async replayTimes(name) {
        const hub = hubOrThrow();
        const record = instance(name);
        const sync = record.sync;
        if (!sync) throw new Error('loopback() first');
        const times: number[] = [];
        for (const {version, at} of hub.delivered.get(name) ?? []) {
            await sync.whenApplied(version);
            await Promise.resolve();
            times.push((appliedAt.get(`${name}:${version}`) ?? epochNow()) - at);
        }
        return times;
    },
    canonKey: index => `t:${index}`,

    async start(options = {}) {
        gui.urlProjectId = options.urlProjectId ?? null;
        gui.fileHandle = options.opfsFile
            ? await (await navigator.storage.getDirectory()).getFileHandle(options.opfsFile, {create: true})
            : null;
        gui.confirm = options.confirm ?? false;
        const {vm} = instance('main');
        installWorkspaceHub(vm, {
            document, workerUrl,
            readFileHandle: () => gui.fileHandle,
            readFolderHandle: () => null,
            readUrlProjectId: () => gui.urlProjectId,
            readTitle: () => 'Project',
            subscribe: listener => { gui.listeners.add(listener); return () => { gui.listeners.delete(listener); }; },
            getLocale: () => 'en',
            ...(options.stage1Only ? {} : {
                vmModules: slowModules,
                replaceProject: replaceMain,
                setProjectChanged: (changed: boolean) => { gui.changed = changed; }
            }),
            internals: {dialog}
        } as Parameters<typeof installWorkspaceHub>[1]);
        return workspaceHubReady(document);
    },
    async attach() {
        const record = instance('main');
        record.sync = await attachSync({
            vm: record.vm, document, getBlockly: async () => Blockly,
            replaceProject: replaceMain,
            setProjectChanged: changed => { gui.changed = changed; },
            vmModules: slowModules,
            internals: {commandStatus: {
                waitCursor(until) {
                    waitCursors++;
                    void until.then(() => { waitCursors--; });
                },
                notice: text => { notices.push(text); }
            }}
        });
        record.sync.onGateState(recordGate(record));
    },
    setPageFront,
    save: () => saveTo(gui.fileHandle),
    async saveAs(opfsFile, overwrite = false) {
        const handle = await (await navigator.storage.getDirectory()).getFileHandle(opfsFile, {create: true});
        gui.confirm = overwrite;
        const result = await saveTo(handle);
        if (!result.ok) return result;
        gui.fileHandle = handle;
        for (const listener of gui.listeners) listener();
        return result;
    },
    dialogs: () => [...shown],
    projectChanged: () => gui.changed,
    replaced: () => gui.replaced,
    key: () => projectSessionFor(instance('main').vm)?.current()?.key,
    shareOutcome: () => shareSessionOf(instance('main').vm)?.current() ?? null,
    async stopWorker() {
        const tabId = `observer-${crypto.randomUUID()}` as TabId;
        void navigator.locks.request(lockNames.tab(tabId), () => new Promise(() => {}));
        const worker = new SharedWorker(workerUrl, {name: HUB_WORKER_NAME});
        observer = Comlink.wrap(worker.port);
        const hello = await observer.hello({protocol: HUB_PROTOCOL, tabId, clientVersion: 'observer'});
        if (!hello.ok) throw new Error(`observer hello: ${hello.error.code}`);
        void observer.__testStop();
        observer = null;
    },
    linkState: () => workspaceHubState(document),
    async coJoin(side, open) {
        const {calls, key, view} = coDeps();
        const answer = await calls.joinRoom(key, side, open);
        if (!answer.ok) throw new Error(answer.error.message);
        view.set(answer.room);
        view.onRefused(reason => { refusals.push(reason); });
        view.onWork(() => { for (const {sent = 0, total = 0} of view.works()) if (total && sent >= progress[0]) progress = [sent, total]; });
        return answer.room;
    },
    coState: () => coDeps().view.state(),
    async coTake(targetName) {
        const {calls, key} = coDeps();
        const answer = await calls.takeTarget(key, coKey(targetName));
        if (!answer.ok) throw new Error(answer.error.message);
    },
    async coGive(targetName, toOther) {
        return {ok: await giveTarget({...coDeps(), target: coKey(targetName), to: toOther ? coDeps().view.state()!.people[0].id : null, idle: () => instance('main').sync!.idle()})};
    },
    coLockCodeWindow() {
        const {codeWindow, sync} = instance('main');
        const {view} = coDeps();
        lockWorkspace(codeWindow!.ws, () => !view.mayEdit(sync!.targetKey(codeWindow!.targetId)));
    },
    coBridge() {
        bridge = startBridge({...coDeps(), send: text => (globalThis as unknown as {coRelay(text: string): void}).coRelay(text),
            log: (message, detail) => console.warn(message, detail)});
    },
    coLine(line) {
        const room = coCreationRoom(instance('main').vm)!;
        const send = (kind: string) => (text: string) => { (globalThis as unknown as {coRelay(text: string, line: number): void}).coRelay(kind + text, line); };
        const join = room.side() === 'host' ? room.welcome(send('J')) : room.receive(send('J'));
        let carrying: Bridge | null = null;
        const carry = () => { carrying ??= room.bridge({send: send('B'), onOver() {}}); };
        // 参加者は、部屋に入ったらすぐに話し始める
        if (!room.state()) {
            const off = room.onChange(() => {
                if (!room.state()) return;
                off();
                carry();
            });
        }
        lines.set(line, text => {
            if (text[0] === 'J') return join.receive(text.slice(1));
            if (room.greets(text.slice(1))) carry();
            carrying?.receive(text.slice(1));
        });
    },
    coLineReceive(text, line) { lines.get(line)?.(text); },
    coUnbridge() {
        bridge?.dispose();
        bridge = null;
    },
    coRefusals: () => [...refusals],
    coStatus: () => ({
        cursor: waitCursors, notices: [...notices], sent: progress,
        line: [...document.querySelectorAll<HTMLElement>('.tw-plus-workspace-hub-command')].filter(each => !each.hidden).map(each => each.textContent).join(),
        dimmed: [...document.querySelectorAll<HTMLElement>('[aria-busy="true"]')].map(each => each.textContent ?? '')
    }),
    coTiles() {
        for (const target of instance('main').vm.runtime.targets) {
            const tile = document.createElement('div');
            tile.className = 'sprite-selector-item_sprite-selector-item_x1';
            tile.innerHTML = '<div class="sprite-selector-item_sprite-name_x2"></div>';
            tile.firstElementChild!.textContent = target.getName();
            document.body.append(tile);
        }
    },
    async coUndo(targetName, redo = false) {
        const {sync, target} = instance('main');
        let why: string | undefined;
        const off = coDeps().view.onRefused(reason => { why = reason; });
        const done = await sync!.undo(targetName === '__project__' ? targetName : target(targetName).id, redo);
        off();
        return done || why || false;
    },
    delayCostumes(ms) { costumeDelay = ms; },
    coReceive(text) { (bridge ?? handover)?.receive(text); },
    async coHost() { await coCreationRoom(instance('main').vm)!.host(); },
    coHandover(guest) {
        const room = coCreationRoom(instance('main').vm)!;
        const send = (text: string) => { (globalThis as unknown as {coRelay(text: string): void}).coRelay(text); };
        handover = guest ? room.receive(send) : room.welcome(send);
    },
    coPort: () => coCreationRoom(instance('main').vm),
    countInput() {
        const element = document.getElementById('blocks-main');
        if (!element) throw new Error('createInstance("main") first');
        const count = (type: string) => () => { inputCounts[type] = (inputCounts[type] ?? 0) + 1; };
        // Capturing listeners: they run before Blockly's own handlers (which stop some events), after the window's.
        for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'wheel', 'dragstart', 'drop']) element.addEventListener(type, count(type), true);
        for (const type of ['keydown', 'keyup', 'copy', 'paste']) document.addEventListener(type, count(type), true);
    },
    inputCounts: () => ({...inputCounts})
};
const refusals: string[] = [];
const notices: string[] = [];
let waitCursors = 0;
let progress: [number, number] = [0, 0];
const inputCounts: Record<string, number> = {};

(globalThis as unknown as {hub2Test: Hub2Page}).hub2Test = api;
