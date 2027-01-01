// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.6 反映（RP-01〜10、ブラウザー）。1つのページに VM を2つ（送り手 `a`、受け手 `b`）作り、ページの中の hub
// （`loopback`）でつなぐ。`a` が前面で編集し、`b` が受けて反映する。一致は VM の要約（page2-entry `summary`）で比べる。
// Chromium だけ（applicability.ts の onlyInGroup）。実装の前は `attachSync` の骨組みの NotImplementedError で止まる。

import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import type {Page} from 'playwright';
import type {LoopbackEntry} from './page2-api.ts';
import type {Op} from '../../../src/types.ts';
import {inPage, loopbackPage, options, percentile, poll, useStage2Browser} from './harness2.ts';

const environment = useStage2Browser();

/** `a` sends, `b` receives: both on the in-page hub, `a` in front with the right to edit. */
async function senderAndReceiver(t: TestContext, instanceOptions?: {ownListener?: boolean}): Promise<Page> {
    const page = await loopbackPage(environment(), t, ['a', 'b'], undefined, instanceOptions);
    await inPage(page, api => api.setFront('a', true), null);
    await poll(() => inPage(page, api => api.instance('a').sync!.gateState(), null), state => state === 'editable', 3000, 'a editable');
    return page;
}

/** Waits until `b` applied everything `a` sent so far. */
async function received(page: Page): Promise<void> {
    await inPage(page, async api => {
        await api.instance('a').sync!.idle();
        await api.instance('b').sync!.whenApplied(api.instance('a').sync!.version());
        await api.settle();
    }, null);
}

const sentBy = (log: LoopbackEntry[], from: string) => log.filter(e => e.kind === 'applyOps' && e.from === from);

test('RP-01 block ops on the shown target: the workspace and the VM match the sender, and the workspace\'s undo stack does not grow', options('RP-01'), async t => {
    const page = await senderAndReceiver(t);
    const undoBefore = await inPage(page, api => api.workspace('b').undo, null);
    await inPage(page, async api => {
        const {ws} = api.instance('a');
        const Blockly = (globalThis as any).Blockly;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="rp01" x="40" y="200">' +
            '<value name="DEGREES"><shadow type="math_number" id="rp01-n"><field name="NUM">15</field></shadow></value></block></xml>'), ws);
        await api.settle();
        ws.getBlockById('rp01-n').setFieldValue('30', 'NUM');
        await api.settle();
        ws.getBlockById('rp01').moveBy(20, 10);
        await api.settle();
        // Into the stack of the script: a move with a new parent.
        ws.getBlockById('rp01').previousConnection.connect(ws.getBlockById('move').nextConnection);
        await api.settle();
    }, null);
    await received(page);
    const [a, b, wa, wb] = await inPage(page, api => [api.summary('a'), api.summary('b'), api.workspace('a'), api.workspace('b')] as const, null);
    assert.deepEqual(b.targets[1].blocks, a.targets[1].blocks);
    assert.ok(b.targets[1].blocks.rp01);
    assert.deepEqual(wb.blockIds, wa.blockIds);
    assert.equal(wb.undo, undoBefore, 'no undo entries for replayed events');
});

test('RP-11 with the code area wired by code-views\' attachCodeWorkspace (its own listener), the shown workspace gets the ops at once', options('RP-11'), async t => {
    const page = await senderAndReceiver(t, {ownListener: true});
    await inPage(page, async api => {
        const {ws} = api.instance('a');
        const Blockly = (globalThis as any).Blockly;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="rp01own" x="40" y="200">' +
            '<value name="DEGREES"><shadow type="math_number" id="rp01own-n"><field name="NUM">15</field></shadow></value></block></xml>'), ws);
        await api.settle();
        ws.getBlockById('rp01own-n').setFieldValue('30', 'NUM');
        await api.settle();
    }, null);
    await received(page);
    const [a, b, wa, wb] = await inPage(page, api => [api.summary('a'), api.summary('b'), api.workspace('a'), api.workspace('b')] as const, null);
    assert.deepEqual(b.targets[1].blocks, a.targets[1].blocks);
    assert.ok(wb.blockIds.includes('rp01own'), 'the receiver\'s shown workspace has the block without a reload');
    assert.deepEqual(wb.blockIds, wa.blockIds);
    const value = await inPage(page, api => api.instance('b').ws.getBlockById('rp01own-n')?.getFieldValue('NUM'), null);
    assert.equal(value, '30');
});

test('RP-02 block ops on a target not shown reach the VM, and switching to it shows them', options('RP-02'), async t => {
    const page = await senderAndReceiver(t);
    await inPage(page, async api => {
        const b = api.instance('b');
        b.vm.setEditingTarget(b.target('Sprite2').id);
        await api.settle();
        const {ws} = api.instance('a');
        const Blockly = (globalThis as any).Blockly;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="rp02" x="40" y="200"></block></xml>'), ws);
        await api.settle();
        ws.getBlockById('move-n').setFieldValue('77', 'NUM');
        await api.settle();
    }, null);
    await received(page);
    const result = await inPage(page, async api => {
        const b = api.instance('b');
        const shownBefore = api.workspace('b');
        b.vm.setEditingTarget(b.target('Sprite1').id);
        await api.settle();
        return {a: api.summary('a'), b: api.summary('b'), shownBefore, shownAfter: api.workspace('b'),
            field: b.ws.getBlockById('move-n')?.getFieldValue('NUM')};
    }, null);
    assert.equal(result.shownBefore.editingTarget, 'Sprite2');
    assert.deepEqual(result.b.targets[1].blocks, result.a.targets[1].blocks);
    assert.ok(result.shownAfter.blockIds.includes('rp02'));
    assert.equal(result.field, '77');
});

test('RP-03 renaming and deleting variables: the same in both, and no echo (pitfall 1)', options('RP-03'), async t => {
    const page = await senderAndReceiver(t);
    await inPage(page, async api => {
        const {ws} = api.instance('a');
        ws.createVariable('to rename', '', 'rp03-l', true, false);
        ws.createVariable('to delete', '', 'rp03-g', false, false);
        await api.settle();
        ws.renameVariableById('rp03-l', 'renamed');
        ws.renameVariableById('lv', 'lv renamed');
        await api.settle();
        ws.deleteVariableById('rp03-g');
        await api.settle();
    }, null);
    await received(page);
    const result = await inPage(page, async api => {
        await new Promise(resolve => setTimeout(resolve, 100));
        await api.instance('b').sync!.idle();
        return {a: api.summary('a'), b: api.summary('b'), log: api.loopbackLog()};
    }, null);
    assert.deepEqual(result.b.targets.map(target => target.variables), result.a.targets.map(target => target.variables));
    assert.deepEqual(result.b.targets[1].variables['rp03-l']?.[0], 'renamed');
    assert.equal(result.b.targets[0].variables['rp03-g'], undefined);
    assert.deepEqual(sentBy(result.log, 'b'), [], 'the receiver sends nothing back');
});

test('RP-04 spriteAdd: the sprite is added, the shown sprite stays, and its variables stay in the new sprite (pitfall 2)', options('RP-04'), async t => {
    const page = await senderAndReceiver(t);
    await inPage(page, async api => {
        await api.instance('a').vm.addSprite(api.spriteJson('a', 'Added'));
        await api.settle();
    }, null);
    await received(page);
    const result = await inPage(page, async api => {
        await api.settle();
        await new Promise(resolve => setTimeout(resolve, 50));
        return {a: api.summary('a'), b: api.summary('b'), shown: api.workspace('b').editingTarget, log: api.loopbackLog()};
    }, null);
    const added = result.b.targets.find(target => target.name === 'Added');
    assert.ok(added, 'the sprite was added');
    assert.equal(result.shown, 'Sprite1', 'the shown sprite stays');
    assert.deepEqual(Object.values(added.variables).map(v => v[0]), ['nv']);
    assert.ok(!Object.values(result.b.targets[1].variables).some(v => v[0] === 'nv'), 'not in Sprite1');
    assert.deepEqual(result.b.targets.map(target => target.name), result.a.targets.map(target => target.name));
    assert.deepEqual(sentBy(result.log, 'b'), []);
});

test('RP-05 an op that adds a costume only the worker has: the asset is fetched and loaded first', options('RP-05'), async t => {
    const page = await senderAndReceiver(t);
    const md5ext = await inPage(page, async api => {
        const {vm, target} = api.instance('a');
        const added = api.svgCostume('a', 'only in a', 'teal');
        await vm.addCostume(added.md5ext, added.costume, target('Sprite1').id);
        await api.settle();
        return added.md5ext;
    }, null);
    await received(page);
    const result = await inPage(page, (api, md5) => {
        const b = api.instance('b');
        return {
            costumes: api.summary('b').targets[1].costumes,
            stored: !!b.storage.get(md5.split('.')[0]),
            loaded: b.target('Sprite1').getCostumes().find((c: any) => c.name === 'only in a')?.asset?.assetId ?? null,
            log: api.loopbackLog()
        };
    }, md5ext);
    assert.ok(result.costumes.some(c => c.name === 'only in a' && c.md5ext === md5ext), JSON.stringify(result.costumes));
    assert.ok(result.stored, 'the asset is in b\'s storage');
    assert.equal(result.loaded, md5ext.split('.')[0]);
    const fetched = result.log.findIndex(e => e.kind === 'getAsset' && e.from === 'b' && e.md5ext === md5ext);
    assert.ok(fetched >= 0, 'b fetched the asset from the worker');
});

test('RP-06 state, order, monitor and setting reach the VM, and the wrapped methods send nothing', options('RP-06'), async t => {
    const page = await senderAndReceiver(t);
    await inPage(page, async api => {
        const {vm, target} = api.instance('a');
        vm.renameSprite(target('Sprite1').id, 'Renamed');
        vm.postSpriteInfo({x: 40, direction: 120});
        vm.reorderTarget(1, 2);
        vm.runtime.requestUpdateMonitor({id: 'gv', x: 120, y: 80});
        vm.setFramerate(60);
        vm.setStageSize(640, 360, {project: {width: 640, height: 360}});
        await api.settle();
    }, null);
    await received(page);
    const result = await inPage(page, async api => {
        await new Promise(resolve => setTimeout(resolve, 100));
        await api.instance('b').sync!.idle();
        return {a: api.summary('a'), b: api.summary('b'), log: api.loopbackLog()};
    }, null);
    const stateOf = (summary: typeof result.a) => summary.targets.map(({blocks: _blocks, ...rest}) => rest);
    assert.deepEqual(stateOf(result.b), stateOf(result.a));
    assert.deepEqual(result.b.targets.map(target => target.name), ['Stage', 'Sprite2', 'Renamed']);
    assert.deepEqual(result.b.monitors, result.a.monitors);
    // setStageSize keeps monitors where they were relative to the centre: 120 + (640 - 480) / 2.
    assert.equal(result.b.monitors.gv.x, 200);
    assert.deepEqual([result.b.settings.framerate, result.b.settings.stageWidth, result.b.settings.stageHeight], [60, 640, 360]);
    assert.deepEqual(sentBy(result.log, 'b'), []);
});

test('RP-12 stage settings reach the other VM and what it saves; taken away, both have none and the size they had', options('RP-12'), async t => {
    const page = await senderAndReceiver(t);
    const settings = {width: 640, height: 360, mode: 'short', fit: 'contain', backdrop: 'cover'};
    const both = () => inPage(page, api => ['a', 'b'].map(name => {
        const {stage, stageWidth, stageHeight} = api.summary(name).settings;
        return [stage, stageWidth, stageHeight];
    }), null);
    await inPage(page, async (api, arg) => { api.instance('a').vm.setStageSettings(arg); await api.settle(); }, settings);
    await received(page);
    assert.deepEqual(await both(), Array(2).fill([settings, 640, 360]));
    // 最初の適用の取り消しは、前の値（寸法だけ）を設定する
    await inPage(page, async api => { api.instance('a').vm.setStageSettings({width: 480, height: 360}); await api.settle(); }, null);
    await received(page);
    assert.deepEqual(await both(), Array(2).fill([null, 480, 360]));
    assert.deepEqual(sentBy(await inPage(page, api => api.loopbackLog(), null), 'b'), []);
});

test('RP-07 a version gap: the receiver catches up (catchUp) and then applies', options('RP-07'), async t => {
    const page = await senderAndReceiver(t);
    await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        api.dropDeliveries('b', 1);
        vm.renameSprite(target('Sprite1').id, 'Missed');
        await api.settle();
        await sync!.idle();
        vm.postSpriteInfo({x: 64});
        await api.settle();
    }, null);
    await received(page);
    const result = await inPage(page, api => ({a: api.summary('a'), b: api.summary('b'), log: api.loopbackLog()}), null);
    assert.ok(result.log.some(e => e.kind === 'catchUp' && e.from === 'b'), 'b asked the worker to catch up');
    assert.equal(result.b.targets[1].name, 'Missed');
    assert.equal(result.b.targets[1].x, 64);
    assert.deepEqual(result.b.targets.map(({blocks: _blocks, ...rest}) => rest), result.a.targets.map(({blocks: _blocks, ...rest}) => rest));
});

test('RP-08 with 3000 blocks, applying one op takes 16 ms or less at p95', options('RP-08', 180_000), async t => {
    const page = await loopbackPage(environment(), t, ['b'], {sayBlocks: 3000});
    const times = await inPage(page, async api => {
        const key = api.canonKey(1) as Op['target'];
        const sync = api.instance('b').sync!;
        for (let i = 0; i < 60; i++) {
            const version = api.pushBatch('b', [{target: key, event: {type: 'move', blockId: `b${(i % 300) * 10}`,
                oldCoordinate: `${600 + i},${i}`, newCoordinate: `${601 + i},${i + 1}`}}]);
            await sync.whenApplied(version);
        }
        return api.replayTimes('b');
    }, null);
    assert.equal(times.length, 60, 'every batch was delivered and applied');
    const measured = times.slice(10);
    const p95 = percentile(measured, 0.95);
    t.diagnostic(`RP-08 replay of one op with 3000 blocks: p50 ${percentile(measured, 0.5).toFixed(2)} ms, p95 ${p95.toFixed(2)} ms (n=${measured.length})`);
    assert.ok(p95 <= 16, `p95 ${p95} ms`);
});

test('RP-09 quiet for 100 ms after replaying: a tab with the right sends a snapshot; one without does not', options('RP-09'), async t => {
    const page = await loopbackPage(environment(), t, ['a']);
    const result = await inPage(page, async api => {
        const {sync} = api.instance('a');
        const key = api.canonKey(1) as Op['target'];
        const waitFor = async (state: string) => {
            for (let i = 0; i < 150 && sync!.gateState() !== state; i++) await new Promise(resolve => setTimeout(resolve, 20));
            return sync!.gateState();
        };
        api.setFront('a', true);
        const front = await waitFor('editable');
        const first = api.pushBatch('a', [{target: key, event: {type: 'state', before: {x: 0}, after: {x: 33}}}]);
        await sync!.whenApplied(first);
        await new Promise(resolve => setTimeout(resolve, 400));
        const withRight = api.loopbackLog().filter(e => e.kind === 'snapshot');
        api.setFront('a', false);
        const back = await waitFor('idle');
        const second = api.pushBatch('a', [{target: key, event: {type: 'state', before: {x: 33}, after: {x: 44}}}]);
        await sync!.whenApplied(second);
        await new Promise(resolve => setTimeout(resolve, 400));
        return {front, back, first, withRight, withoutRight: api.loopbackLog().filter(e => e.kind === 'snapshot').slice(withRight.length)};
    }, null);
    assert.equal(result.front, 'editable');
    assert.ok(result.withRight.some(e => e.kind === 'snapshot' && e.version === result.first), JSON.stringify(result.withRight));
    assert.equal(result.back, 'idle');
    assert.deepEqual(result.withoutRight, []);
});

test('RP-10 with a code window open, an op is told to it through refreshExternalBlockViews', options('RP-10'), async t => {
    const page = await senderAndReceiver(t);
    await inPage(page, async api => {
        api.openCodeWindow('b', 'Sprite2');
        const a = api.instance('a');
        a.vm.setEditingTarget(a.target('Sprite2').id);
        await api.settle();
        const Blockly = (globalThis as any).Blockly;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="rp10" x="10" y="10"></block></xml>'), a.ws);
        await api.settle();
    }, null);
    await received(page);
    const result = await inPage(page, api => {
        const b = api.instance('b');
        return {refreshed: b.refreshed, sprite2: b.target('Sprite2').id, inVm: !!b.target('Sprite2').blocks.getBlock('rp10')};
    }, null);
    assert.ok(result.inVm);
    assert.ok(result.refreshed.some(ids => ids.includes(result.sprite2)), JSON.stringify(result.refreshed));
});
