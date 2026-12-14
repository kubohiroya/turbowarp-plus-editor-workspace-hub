// SPDX-License-Identifier: MPL-2.0
// 試験の補助（段階2）：段階2の保存で hub-core を動かし、共有したプロジェクト・op・アセットを作る。
// CN・UB・AS・DB・RC の試験が使う。タブは段階1と同じく hub-harness のポートの API を直接呼ぶ。

import {createHash} from 'node:crypto';
import type {TestContext} from 'node:test';
import type {
    AppliedBatch, AssetRecordV2, HubPortApi, HubPortApiStage2, Md5Ext, Op, OpEvent, ProjectEvent, ProjectIdentity,
    ProjectKey, ShareAnswer, TargetKey, UndoKey
} from '../../src/types.ts';
import {createMemoryStorageV2, type HubStorageV2} from '../../src/worker/storage-v2.ts';
import {FakeClock} from './fake-clock.ts';
import type {FakeListener} from './fake-listener.ts';
import {ok, startHub, type HubHarness, type HubHarnessOptions, type TabHarness} from './hub-harness.ts';

export type Stage2Api = HubPortApi & HubPortApiStage2;

/** The port API of a tab with the stage 2 methods (`createPortApi` returns both). */
export const api2 = (tab: TabHarness): Stage2Api => tab.api as Stage2Api;

/** The target key of the n-th target in the canon's order (10.4: `t:0`, `t:1`, ...). */
export const tKey = (index: number) => `t:${index}` as TargetKey;

/** A hub on version 2 storage (memory by default; the same object survives `restart`, as IndexedDB would). */
export async function startStage2Hub(t: TestContext, options: Omit<HubHarnessOptions, 'storage'> & {storage?: HubStorageV2} = {}):
    Promise<{h: HubHarness; storage: HubStorageV2}> {
    const clock = options.clock ?? new FakeClock();
    const storage = options.storage ?? createMemoryStorageV2({now: () => clock.now()});
    const h = await startHub(t, {...options, clock, storage});
    return {h, storage};
}

let projectCounter = 0;

/** A fresh URL project identity (the only kind a worker can match after every tab closed, D2). */
export const urlIdentity = (): ProjectIdentity => ({urlProjectId: `stage2-${++projectCounter}`});

/**
 * An SB3-shaped project.json: the stage, then one sprite per name. `assets` become the stage's costumes.
 * `padTo` grows the JSON (ASCII) to at least that many bytes.
 */
export function makeProject(options: {sprites?: string[]; assets?: Md5Ext[]; blocks?: Record<string, unknown>; padTo?: number} = {}): string {
    const costume = (md5ext: Md5Ext) => {
        const [assetId, dataFormat] = md5ext.split('.');
        return {name: assetId, assetId, md5ext, dataFormat, rotationCenterX: 0, rotationCenterY: 0};
    };
    const target = (name: string, isStage: boolean, layerOrder: number) => ({
        isStage, name, variables: {}, lists: {}, broadcasts: {}, blocks: isStage ? {} : options.blocks ?? {}, comments: {},
        currentCostume: 0, costumes: isStage ? (options.assets ?? []).map(costume) : [], sounds: [], volume: 100, layerOrder,
        ...(isStage ? {tempo: 60} : {visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'})
    });
    const project = {
        targets: [target('Stage', true, 0), ...(options.sprites ?? []).map((name, i) => target(name, false, i + 1))],
        monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: 'test', pad: ''}
    };
    const base = JSON.stringify(project);
    if (options.padTo && options.padTo > base.length) project.meta.pad = 'x'.repeat(options.padTo - base.length);
    return JSON.stringify(project);
}

/** Opens one URL project in every tab, subscribes each, and has the first tab share `projectJson`. */
export async function shareProject(tabs: TabHarness[], projectJson = makeProject({sprites: ['A', 'B']}), identity = urlIdentity()):
    Promise<{key: ProjectKey; identity: ProjectIdentity; share: ShareAnswer; listeners: FakeListener<ProjectEvent[]>[]}> {
    let key: ProjectKey | undefined;
    const listeners: FakeListener<ProjectEvent[]>[] = [];
    for (const tab of tabs) {
        const answer = await tab.open(identity);
        key ??= answer.key;
        listeners.push(await tab.subscribe(answer.key));
    }
    const share = ok(await api2(tabs[0]).shareProject({key: key!, projectJson, reqId: tabs[0].reqId()}));
    return {key: key!, identity, share, listeners};
}

/** A hub with `count` tabs sharing one project; the first tab holds the right to edit. */
export async function startEditing(t: TestContext, count = 2, options: {projectJson?: string; storage?: HubStorageV2; clock?: FakeClock} = {}) {
    const {h, storage} = await startStage2Hub(t, {storage: options.storage, clock: options.clock});
    const tabs: TabHarness[] = [];
    for (let i = 0; i < count; i++) tabs.push(await h.tab());
    const shared = await shareProject(tabs, options.projectJson);
    ok(await api2(tabs[0]).claimEdit(shared.key));
    return {h, storage, tabs, ...shared};
}

/** The `ops` batches a listener received, in order. */
export const opsBatches = (listener: FakeListener<ProjectEvent[]>): AppliedBatch[] =>
    listener.calls.flat().flatMap(event => event.type === 'ops' ? [event.batch] : []);

export function op(target: TargetKey, event: OpEvent, undoKey?: UndoKey): Op {
    return undoKey === undefined ? {target, event} : {target, undoKey, event};
}

const withGroup = (group?: string) => group === undefined ? {} : {group};

export const createBlock = (target: TargetKey, blockId: string, group?: string): Op =>
    op(target, {type: 'create', blockId, xml: `<block type="motion_movesteps" id="${blockId}"></block>`, ids: [blockId], ...withGroup(group)});

export const changeField = (target: TargetKey, blockId: string, oldValue: unknown, newValue: unknown, group?: string): Op =>
    op(target, {type: 'change', blockId, element: 'field', name: 'STEPS', oldValue, newValue, ...withGroup(group)});

export const moveBlock = (target: TargetKey, blockId: string, from: string, to: string, group?: string): Op =>
    op(target, {type: 'move', blockId, oldCoordinate: from, newCoordinate: to, ...withGroup(group)});

/** Sends one batch from an editing tab and returns the new version. */
export async function applyBatch(tab: TabHarness, key: ProjectKey, baseVersion: number, ops: Op[]): Promise<number> {
    return ok(await api2(tab).applyOps({key, reqId: tab.reqId(), baseVersion, ops})).version;
}

/** An asset record whose md5ext is the md5 of `seed`. `bytes` of data (ArrayBuffer, R3). */
export function makeAsset(seed: string, bytes = 64, dataFormat = 'svg'): AssetRecordV2 {
    const assetId = createHash('md5').update(seed).digest('hex');
    const data = new Uint8Array(bytes).fill(seed.charCodeAt(0) & 0xff).buffer;
    return {md5ext: `${assetId}.${dataFormat}`, assetType: dataFormat === 'wav' ? 'Sound' : 'ImageVector', dataFormat, data, bytes};
}

export const MB = 1024 * 1024;

/**
 * Storage whose writes stop answering once `arm()` was called: the worker stopped before the write landed.
 * A write is any method whose name starts with put, append or delete; it is not passed on to `inner`.
 */
export function hangingWrites<S extends object>(inner: S): {storage: S; arm(): void} {
    let armed = false;
    const storage = new Proxy(inner, {
        get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);
            if (typeof value !== 'function') return value;
            const write = typeof property === 'string' && /^(put|append|delete)/.test(property);
            // Decided at call time, so a method the core took earlier also stops.
            return (...args: unknown[]) => armed && write ? new Promise(() => {}) : Reflect.apply(value, target, args);
        }
    });
    return {storage, arm: () => { armed = true; }};
}
