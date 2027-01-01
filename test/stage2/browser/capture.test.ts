// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.5 捕捉（CP-01〜22、ブラウザー）。固定版の scratch-vm と scratch-blocks を GUI と同じ形でつないだページで、
// 段階2のタブ側（src/link/sync.ts）を、Worker の代わりのページの中の hub（`loopback`）につなぐ。送られたもの
// （`applyOps`・`putAsset` の順と中身）を hub の記録で確かめる。Chromium だけ（applicability.ts の onlyInGroup）。
// 実装の前は、どの試験も `attachSync` の骨組みの NotImplementedError で止まる（scripts/id-check.ts の pending）。

import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import type {Page} from 'playwright';
import type {LoopbackEntry} from './page2-api.ts';
import type {Op} from '../../../src/types.ts';
import {inPage, loopbackPage, options, poll, useStage2Browser} from './harness2.ts';

const environment = useStage2Browser();

/** One page with instance `a` on the in-page hub, in front and holding the right to edit. */
async function editing(t: TestContext, names = ['a']): Promise<Page> {
    const page = await loopbackPage(environment(), t, names);
    await inPage(page, api => api.setFront('a', true), null);
    await poll(() => inPage(page, api => api.instance('a').sync!.gateState(), null), state => state === 'editable', 3000, 'a editable');
    return page;
}

type Sent = Extract<LoopbackEntry, {kind: 'applyOps'}>;
const sentBy = (log: LoopbackEntry[], from: string) => log.filter((e): e is Sent => e.kind === 'applyOps' && e.from === from);
const opsOf = (log: LoopbackEntry[], from = 'a') => sentBy(log, from).flatMap(e => e.ops);
const ofType = <T extends Op['event']['type']>(ops: Op[], type: T) =>
    ops.filter(op => op.event.type === type) as (Op & {event: Extract<Op['event'], {type: T}>})[];

test('CP-01 creating, deleting, changing and moving a block sends create, delete, change and move with the old values', options('CP-01'), async t => {
    const page = await editing(t);
    const {log, sprite1} = await inPage(page, async api => {
        const {ws, sync, target} = api.instance('a');
        const Blockly = (globalThis as any).Blockly;
        const from = api.loopbackLog().length;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="cp01" x="40" y="200">' +
            '<value name="DEGREES"><shadow type="math_number" id="cp01-n"><field name="NUM">15</field></shadow></value></block></xml>'), ws);
        await api.settle();
        ws.getBlockById('cp01-n').setFieldValue('30', 'NUM');
        await api.settle();
        ws.getBlockById('cp01').moveBy(20, 10);
        await api.settle();
        ws.getBlockById('cp01').dispose(false);
        await api.settle();
        await sync!.idle();
        return {log: api.loopbackLog().slice(from), sprite1: sync!.targetKey(target('Sprite1').id)};
    }, null);
    const ops = opsOf(log);
    assert.ok(sprite1);
    assert.ok(ops.every(op => op.target === sprite1), JSON.stringify(ops.map(op => op.target)));
    const [create] = ofType(ops, 'create');
    assert.equal(create.event.blockId, 'cp01');
    assert.ok(create.event.ids.includes('cp01-n'));
    const change = ofType(ops, 'change').find(op => op.event.blockId === 'cp01-n');
    assert.ok(change);
    assert.deepEqual([change.event.oldValue, change.event.newValue], ['15', '30']);
    // domToWorkspace places the new block with a move of its own (0,0 → 40,200): the edit is the last move.
    const move = ofType(ops, 'move').filter(op => op.event.blockId === 'cp01' && op.event.newCoordinate).at(-1);
    assert.ok(move);
    assert.equal(move.event.oldCoordinate, '40,200');
    assert.equal(move.event.newCoordinate, '60,210');
    const [deleted] = ofType(ops, 'delete');
    assert.equal(deleted.event.blockId, 'cp01');
    assert.match(deleted.event.oldXml, /id="cp01"/);
    const order = ops.map(op => op.event.type).filter(type => ['create', 'change', 'move', 'delete'].includes(type));
    assert.deepEqual([order[0], order.at(-1)], ['create', 'delete']);
});

test('CP-02 switching the editing target (workspaceUpdate) sends none of the rebuild\'s events', options('CP-02'), async t => {
    const page = await editing(t);
    const log = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const from = api.loopbackLog().length;
        vm.setEditingTarget(target('Sprite2').id);
        await api.settle();
        vm.setEditingTarget(target('Sprite1').id);
        await api.settle();
        vm.setEditingTarget(target('Stage').id);
        await api.settle();
        await new Promise(resolve => setTimeout(resolve, 100));
        await sync!.idle();
        return api.loopbackLog().slice(from);
    }, null);
    assert.deepEqual(sentBy(log, 'a'), []);
});

test('CP-03 replaying a batch that arrived (remote:*) sends no echo', options('CP-03'), async t => {
    const page = await editing(t);
    const {log, shown} = await inPage(page, async api => {
        const {ws, sync} = api.instance('a');
        const from = api.loopbackLog().length;
        const sprite1 = api.canonKey(1) as Op['target'];
        const version = api.pushBatch('a', [
            {target: sprite1, event: {type: 'create', blockId: 'cp03', ids: ['cp03', 'cp03-n'],
                xml: '<block xmlns="http://www.w3.org/1999/xhtml" type="motion_turnright" id="cp03" x="10" y="300">' +
                    '<value name="DEGREES"><shadow type="math_number" id="cp03-n"><field name="NUM">15</field></shadow></value></block>'}},
            {target: sprite1, event: {type: 'change', blockId: 'cp03-n', element: 'field', name: 'NUM', oldValue: '15', newValue: '45'}},
            {target: sprite1, event: {type: 'var_create', varId: 'cp03-v', varName: 'remote var', varType: '', isLocal: true, isCloud: false}}
        ]);
        await sync!.whenApplied(version);
        await api.settle();
        await new Promise(resolve => setTimeout(resolve, 100));
        await sync!.idle();
        return {log: api.loopbackLog().slice(from), shown: ws.getBlockById('cp03')?.id ?? null};
    }, null);
    assert.equal(shown, 'cp03', 'the batch was replayed in the workspace');
    assert.deepEqual(sentBy(log, 'a'), []);
});

test('CP-04 without the right to edit, a block change in the VM is not sent', options('CP-04'), async t => {
    const page = await loopbackPage(environment(), t, ['a']);
    const {without, withRight} = await inPage(page, async api => {
        const {ws, sync, target} = api.instance('a');
        const Blockly = (globalThis as any).Blockly;
        const create = (id: string) => Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom(
            `<xml><block type="motion_turnright" id="${id}" x="40" y="200"></block></xml>`), ws);
        const from = api.loopbackLog().length;
        create('cp04-back');
        await api.settle();
        await new Promise(resolve => setTimeout(resolve, 100));
        await sync!.idle();
        const without = api.loopbackLog().slice(from);
        const inVm = !!target('Sprite1').blocks.getBlock('cp04-back');
        // A positive control: the same edit with the right is sent.
        api.setFront('a', true);
        for (let i = 0; i < 100 && sync!.gateState() !== 'editable'; i++) await new Promise(resolve => setTimeout(resolve, 20));
        const next = api.loopbackLog().length;
        create('cp04-front');
        await api.settle();
        await sync!.idle();
        return {without: {log: without, inVm}, withRight: api.loopbackLog().slice(next)};
    }, null);
    assert.ok(without.inVm, 'the VM has the block');
    assert.deepEqual(sentBy(without.log, 'a'), []);
    assert.ok(ofType(opsOf(withRight), 'create').some(op => op.event.blockId === 'cp04-front'));
});

test('CP-05 creating, renaming and deleting variables sends var_*: a local one on the sprite, a global one on the stage', options('CP-05'), async t => {
    const page = await editing(t);
    const {log, sprite1, stage} = await inPage(page, async api => {
        const {ws, sync, target} = api.instance('a');
        const from = api.loopbackLog().length;
        ws.createVariable('local one', '', 'cp05-l', true, false);
        ws.createVariable('global one', '', 'cp05-g', false, false);
        await api.settle();
        ws.renameVariableById('cp05-l', 'local two');
        await api.settle();
        ws.deleteVariableById('cp05-g');
        await api.settle();
        await sync!.idle();
        return {log: api.loopbackLog().slice(from), sprite1: sync!.targetKey(target('Sprite1').id), stage: sync!.targetKey(target('Stage').id)};
    }, null);
    const ops = opsOf(log);
    const creates = ofType(ops, 'var_create');
    const local = creates.find(op => op.event.varId === 'cp05-l');
    const global = creates.find(op => op.event.varId === 'cp05-g');
    assert.ok(local && global, JSON.stringify(ops));
    assert.deepEqual([local.target, local.event.isLocal], [sprite1, true]);
    assert.deepEqual([global.target, global.event.isLocal], [stage, false]);
    const rename = ofType(ops, 'var_rename').find(op => op.event.varId === 'cp05-l');
    assert.ok(rename);
    assert.deepEqual([rename.target, rename.event.oldName, rename.event.newName], [sprite1, 'local one', 'local two']);
    const deleted = ofType(ops, 'var_delete').find(op => op.event.varId === 'cp05-g');
    assert.ok(deleted);
    assert.equal(deleted.target, stage);
});

test('CP-06 renameSprite and postSpriteInfo (x, y, direction, size, shown, rotation style) send state with before and after', options('CP-06'), async t => {
    const page = await editing(t);
    const {log, sprite1} = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const from = api.loopbackLog().length;
        vm.renameSprite(target('Sprite1').id, 'Hero');
        for (const info of [{x: 30}, {y: -20}, {direction: 45}, {size: 150}, {visible: false}, {rotationStyle: 'left-right'}]) {
            vm.postSpriteInfo(info);
            await api.settle();
        }
        await sync!.idle();
        return {log: api.loopbackLog().slice(from), sprite1: sync!.targetKey(target('Hero').id)};
    }, null);
    const states = ofType(opsOf(log), 'state');
    assert.ok(states.every(op => op.target === sprite1));
    const changed = (field: string, before: unknown, after: unknown) => assert.ok(
        states.some(op => (op.event.before as Record<string, unknown>)[field] === before && (op.event.after as Record<string, unknown>)[field] === after),
        `${field}: ${JSON.stringify(before)} → ${JSON.stringify(after)} in ${JSON.stringify(states)}`);
    changed('name', 'Sprite1', 'Hero');
    changed('x', 0, 30);
    changed('y', 0, -20);
    changed('direction', 90, 45);
    changed('size', 100, 150);
    changed('visible', true, false);
    changed('rotationStyle', 'all around', 'left-right');
});

test('CP-07 startDrag, postSpriteInfo × n and stopDrag are sent once, as a drag:* group with the change of layer order', options('CP-07'), async t => {
    const page = await editing(t);
    const {during, log, sprite1} = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const sprite = target('Sprite1');
        const from = api.loopbackLog().length;
        vm.startDrag(sprite.id);
        sprite.goToFront(); // what the GUI does at the start of a drag, not through the VM
        for (const [x, y] of [[5, 5], [10, 12], [20, 25]]) {
            vm.postSpriteInfo({x, y, force: true}); // as the GUI's stage drags (a dragged sprite ignores x and y without force)
            await api.settle();
        }
        const during = api.loopbackLog().slice(from);
        vm.stopDrag(sprite.id);
        await api.settle();
        await sync!.idle();
        return {during, log: api.loopbackLog().slice(from), sprite1: sync!.targetKey(sprite.id)};
    }, null);
    assert.deepEqual(sentBy(during, 'a'), [], 'nothing is sent during the drag');
    const sends = sentBy(log, 'a');
    assert.equal(sends.length, 1, JSON.stringify(sends));
    const ops = sends[0].ops;
    assert.ok(ops.length >= 1 && ops.every(op => op.target === sprite1 && /^drag:/.test(op.event.group ?? '')), JSON.stringify(ops));
    const states = ofType(ops, 'state');
    assert.ok(states.some(op => op.event.before.x === 0 && op.event.after.x === 20 && op.event.before.y === 0 && op.event.after.y === 25));
    assert.ok(states.some(op => typeof op.event.after.layerOrder === 'number' && op.event.before.layerOrder !== op.event.after.layerOrder),
        `the layer order change of goToFront: ${JSON.stringify(states)}`);
});

test('CP-08 choosing a costume while nothing runs (setCostume) sends state with currentCostume', options('CP-08'), async t => {
    const page = await editing(t);
    const {log, sprite1} = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const from = api.loopbackLog().length;
        vm.editingTarget.setCostume(1); // the costume tab calls the target directly
        await api.settle();
        await sync!.idle();
        return {log: api.loopbackLog().slice(from), sprite1: sync!.targetKey(target('Sprite1').id)};
    }, null);
    const states = ofType(opsOf(log), 'state');
    assert.ok(states.some(op => op.target === sprite1 && op.event.before.currentCostume === 0 && op.event.after.currentCostume === 1),
        JSON.stringify(states));
});

test('CP-09 setCostume from a running thread is not sent', options('CP-09'), async t => {
    const page = await editing(t);
    const {log, costume} = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const from = api.loopbackLog().length;
        vm.greenFlag(); // when flag clicked → switch costume to c2 → forever
        for (let i = 0; i < 50 && target('Sprite1').currentCostume !== 1; i++) await new Promise(resolve => setTimeout(resolve, 20));
        const costume = target('Sprite1').currentCostume;
        vm.stopAll();
        await api.settle();
        await sync!.idle();
        return {log: api.loopbackLog().slice(from), costume};
    }, null);
    assert.equal(costume, 1, 'the script switched the costume');
    assert.deepEqual(ofType(opsOf(log), 'state').filter(op => 'currentCostume' in op.event.after), []);
});

test('CP-10 adding, duplicating, deleting, renaming, reordering and editing costumes and backdrops sends state (costumes), a new asset before its op', options('CP-10'), async t => {
    const page = await editing(t);
    const steps = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const step = async (name: string, run: () => unknown) => {
            const from = api.loopbackLog().length;
            await run();
            await api.settle();
            await sync!.idle();
            return {name, log: api.loopbackLog().slice(from)};
        };
        const sprite1 = target('Sprite1');
        const added = api.svgCostume('a', 'added', 'orange');
        const backdrop = api.svgCostume('a', 'backdrop2', 'gray');
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle r="5" cx="5" cy="5" fill="black"/></svg>';
        return {
            keys: {sprite1: sync!.targetKey(sprite1.id), stage: sync!.targetKey(target('Stage').id)},
            md5: {added: added.md5ext, backdrop: backdrop.md5ext},
            list: [
                await step('add', () => vm.addCostume(added.md5ext, added.costume, sprite1.id)),
                await step('duplicate', () => vm.duplicateCostume(0)),
                await step('rename', () => vm.renameCostume(0, 'first')),
                await step('reorder', () => vm.reorderCostume(sprite1.id, 0, 2)),
                await step('delete', () => vm.deleteCostume(1)),
                await step('edit', () => vm.updateSvg(0, svg, 5, 5)),
                await step('backdrop', () => vm.addBackdrop(backdrop.md5ext, backdrop.costume))
            ],
            edited: sprite1.getCostumes()[0].md5 as string
        };
    }, null);
    for (const {name, log} of steps.list) {
        const states = ofType(opsOf(log), 'state').filter(op => Array.isArray(op.event.after.costumes));
        assert.equal(states.length, 1, `${name}: ${JSON.stringify(log)}`);
        assert.equal(states[0].target, name === 'backdrop' ? steps.keys.stage : steps.keys.sprite1, name);
    }
    const assetFirst = (name: string, md5ext: string) => {
        const {log} = steps.list.find(s => s.name === name)!;
        const put = log.findIndex(e => e.kind === 'putAsset' && e.md5ext === md5ext);
        const sent = log.findIndex(e => e.kind === 'applyOps');
        assert.ok(put >= 0 && put < sent, `${name}: the asset ${md5ext} before the op: ${JSON.stringify(log.map(e => e.kind))}`);
    };
    assetFirst('add', steps.md5.added);
    assetFirst('edit', steps.edited);
    assetFirst('backdrop', steps.md5.backdrop);
});

test('CP-11 adding, duplicating, deleting, renaming, reordering and editing sounds sends state (sounds)', options('CP-11'), async t => {
    const page = await editing(t);
    const steps = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const step = async (name: string, run: () => unknown) => {
            const from = api.loopbackLog().length;
            await run();
            await api.settle();
            await sync!.idle();
            return {name, log: api.loopbackLog().slice(from)};
        };
        const sprite1 = target('Sprite1');
        const first = api.wavSound('a', 'pop');
        const edited = api.wavSound('a', 'edited');
        const bytes = (edited.sound as {asset: {data: Uint8Array}}).asset.data;
        return {
            sprite1: sync!.targetKey(sprite1.id),
            list: [
                await step('add', () => vm.addSound(first.sound, sprite1.id)),
                await step('duplicate', () => vm.duplicateSound(0)),
                await step('rename', () => vm.renameSound(0, 'first')),
                await step('reorder', () => vm.reorderSound(sprite1.id, 0, 1)),
                await step('edit', () => vm.updateSoundBuffer(0, {length: 800, sampleRate: 8000}, bytes)),
                await step('delete', () => vm.deleteSound(1))
            ]
        };
    }, null);
    for (const {name, log} of steps.list) {
        const states = ofType(opsOf(log), 'state').filter(op => Array.isArray(op.event.after.sounds));
        assert.equal(states.length, 1, `${name}: ${JSON.stringify(log)}`);
        assert.equal(states[0].target, steps.sprite1, name);
    }
});

test('CP-12 shareCostumeToTarget and shareSoundToTarget send state of the target that received them', options('CP-12'), async t => {
    const page = await editing(t);
    const result = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const sprite2 = target('Sprite2');
        await vm.addSound(api.wavSound('a', 'pop').sound, target('Sprite1').id);
        await api.settle();
        await sync!.idle();
        const from = api.loopbackLog().length;
        await vm.shareCostumeToTarget(0, sprite2.id);
        await vm.shareSoundToTarget(0, sprite2.id);
        await api.settle();
        await sync!.idle();
        return {log: api.loopbackLog().slice(from), sprite2: sync!.targetKey(sprite2.id)};
    }, null);
    const states = ofType(opsOf(result.log), 'state');
    assert.ok(states.some(op => op.target === result.sprite2 && op.event.after.costumes?.some(c => c.name === 'c1')), JSON.stringify(states));
    assert.ok(states.some(op => op.target === result.sprite2 && op.event.after.sounds?.some(s => s.name === 'pop')), JSON.stringify(states));
    assert.ok(states.every(op => op.target === result.sprite2));
});

test('CP-13 adding, duplicating and deleting a sprite sends spriteAdd and spriteDelete: the whole sprite, ids not optimized, keys s:<tab>:<n>', options('CP-13'), async t => {
    const page = await editing(t);
    const result = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const step = async (run: () => unknown) => {
            const from = api.loopbackLog().length;
            await run();
            await api.settle();
            await sync!.idle();
            return api.loopbackLog().slice(from);
        };
        const sprite2Key = sync!.targetKey(target('Sprite2').id);
        const added = await step(() => vm.addSprite(api.spriteJson('a', 'Added')));
        const known = new Set(vm.runtime.targets.map((t: any) => t.id));
        const duplicated = await step(() => vm.duplicateSprite(target('Sprite1').id));
        const copy = vm.runtime.targets.find((t: any) => t.isOriginal && !known.has(t.id));
        const deleted = await step(() => vm.deleteSprite(target('Sprite2').id));
        return {added, duplicated, deleted, sprite2Key, addedKey: sync!.targetKey(target('Added').id),
            copyBlockIds: Object.keys(copy.blocks._blocks).sort()};
    }, null);
    const [add] = ofType(opsOf(result.added), 'spriteAdd');
    assert.ok(add, JSON.stringify(result.added));
    assert.match(add.event.key, /^s:loopback-a:\d+$/);
    assert.equal(add.event.key, result.addedKey);
    assert.equal(add.undoKey, '__project__');
    assert.equal((add.event.sprite as {name: string}).name, 'Added');
    assert.ok(add.event.assets.length >= 1);
    const [dup] = ofType(opsOf(result.duplicated), 'spriteAdd');
    assert.ok(dup);
    assert.match(dup.event.key, /^s:loopback-a:\d+$/);
    assert.notEqual(dup.event.key, add.event.key);
    assert.deepEqual(Object.keys((dup.event.sprite as {blocks: object}).blocks).sort(), result.copyBlockIds, 'the VM\'s own block ids');
    const [removed] = ofType(opsOf(result.deleted), 'spriteDelete');
    assert.ok(removed);
    assert.deepEqual([removed.event.key, removed.undoKey], [result.sprite2Key, '__project__']);
    assert.equal((removed.event.sprite as {name: string}).name, 'Sprite2');
});

test('CP-14 reorderTarget sends order', options('CP-14'), async t => {
    const page = await editing(t);
    const result = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const keys = [sync!.targetKey(target('Sprite1').id), sync!.targetKey(target('Sprite2').id)];
        const from = api.loopbackLog().length;
        vm.reorderTarget(1, 2); // the GUI's sprite list, shifted by one for the stage
        await api.settle();
        await sync!.idle();
        return {log: api.loopbackLog().slice(from), keys};
    }, null);
    const [order] = ofType(opsOf(result.log), 'order');
    assert.ok(order, JSON.stringify(result.log));
    const [s1, s2] = result.keys;
    const sprites = (list: string[]) => list.filter(key => key === s1 || key === s2);
    assert.deepEqual(sprites(order.event.before), [s1, s2]);
    assert.deepEqual(sprites(order.event.after), [s2, s1]);
    assert.equal(order.undoKey, '__project__');
});

test('CP-15 moving, hiding and changing the mode of a monitor sends monitor', options('CP-15'), async t => {
    const page = await editing(t);
    const log = await inPage(page, async api => {
        const {vm, sync} = api.instance('a');
        const from = api.loopbackLog().length;
        vm.runtime.requestUpdateMonitor({id: 'gv', x: 100, y: 50});
        await api.settle();
        vm.runtime.requestHideMonitor('gv');
        await api.settle();
        vm.runtime.requestUpdateMonitor({id: 'gv', mode: 'large'});
        await api.settle();
        // The runtime updates a monitor's value every frame: never an edit.
        vm.runtime.requestUpdateMonitor({id: 'gv', value: 3});
        await api.settle();
        await sync!.idle();
        return api.loopbackLog().slice(from);
    }, null);
    const monitors = ofType(opsOf(log), 'monitor').filter(op => op.event.id === 'gv');
    const changed = (field: string, before: unknown, after: unknown) => assert.ok(monitors.some(op =>
        op.event.before?.[field] === before && op.event.after?.[field] === after), `${field} in ${JSON.stringify(monitors)}`);
    changed('x', 5, 100);
    changed('visible', true, false);
    changed('mode', 'default', 'large');
    assert.ok(monitors.every(op => !('value' in (op.event.after ?? {}))), 'a value update is not sent');
    assert.ok(monitors.every(op => op.undoKey === '__project__'));
});

test('CP-16 frame rate, interpolation, runtime options and stage size send setting; turbo mode does not', options('CP-16'), async t => {
    const page = await editing(t);
    const log = await inPage(page, async api => {
        const {vm, sync} = api.instance('a');
        const from = api.loopbackLog().length;
        vm.setFramerate(60);
        vm.setInterpolation(true);
        vm.setRuntimeOptions({maxClones: 500});
        vm.setStageSize(640, 360, {project: {width: 640, height: 360}});
        await api.settle();
        vm.setTurboMode(true);
        await api.settle();
        await sync!.idle();
        return api.loopbackLog().slice(from);
    }, null);
    const settings = ofType(opsOf(log), 'setting');
    const has = (pattern: RegExp, value: (after: unknown) => boolean) =>
        assert.ok(settings.some(op => pattern.test(op.event.key) && value(op.event.after)), `${pattern} in ${JSON.stringify(settings)}`);
    has(/framerate/i, after => after === 60);
    has(/interpolat/i, after => after === true);
    has(/runtimeOptions/i, after => (after as {maxClones?: number}).maxClones === 500);
    has(/stage/i, after => JSON.stringify(after).includes('640'));
    assert.ok(settings.every(op => !/turbo/i.test(op.event.key)), 'turbo mode is the tab\'s own');
    assert.ok(settings.every(op => op.undoKey === '__project__'));
});

test('CP-23 a stage size that only fits the display sends nothing, nor the monitors it moves; the size of the project does', options('CP-23'), async t => {
    const page = await editing(t);
    const result = await inPage(page, async api => {
        const {vm, sync} = api.instance('a');
        const act = async (run: () => void) => {
            const from = api.loopbackLog().length;
            run();
            await api.settle();
            await sync!.idle();
            return api.loopbackLog().slice(from);
        };
        const project = {width: 480, height: 360};
        const x = () => api.summary('a').monitors.gv.x;
        const start = x();
        const fitted = await act(() => { vm.setStageSize(360, 658, {project}); vm.setStageSize(640, 300, {project}); });
        const shown = [vm.runtime.stageWidth, vm.runtime.stageHeight, x() - start];
        const changed = await act(() => vm.setStageSize(700, 300, {project: {width: 500, height: 400}}));
        const plain = await act(() => vm.setStageSize(700, 320, {project: {width: 700, height: 320}}));
        return {fitted, shown, changed, plain};
    }, null);
    assert.equal(result.fitted.length, 0, JSON.stringify(result.fitted));
    assert.deepEqual(result.shown, [640, 300, 80]);
    const sizes = (log: typeof result.fitted) => opsOf(log).map(op => op.event.type === 'setting' && [op.event.key, op.event.before, op.event.after]);
    assert.deepEqual(sizes(result.changed), [['stageSize', {width: 480, height: 360}, {width: 500, height: 400}]]);
    assert.deepEqual(sizes(result.plain), [['stageSize', {width: 500, height: 400}, {width: 700, height: 320}]]);
});

test('CP-24 the stage settings of Workbench are one setting; the size they set is not another', options('CP-24'), async t => {
    const page = await editing(t);
    const settings = {width: 640, height: 360, mode: 'short', fit: 'contain', backdrop: 'cover'};
    const log = await inPage(page, async (api, arg) => {
        const {vm, sync} = api.instance('a');
        const from = api.loopbackLog().length;
        for (let i = 0; i < 2; i++) {
            vm.setStageSettings(arg);
            await api.settle();
            await sync!.idle();
        }
        return api.loopbackLog().slice(from);
    }, settings);
    assert.deepEqual(opsOf(log).map(op => op.event.type === 'setting' && [op.event.key, op.event.before, op.event.after]),
        [['stageSettings', {width: 480, height: 360}, settings]]);
});

test('CP-25 a stage size a block sets is the result of the run: nothing is sent, and a person\'s size after it is', options('CP-25'), async t => {
    const page = await editing(t);
    const result = await inPage(page, async api => {
        const {vm, sync} = api.instance('a');
        const act = async (run: () => void) => {
            const from = api.loopbackLog().length;
            run();
            await api.settle();
            await sync!.idle();
            return api.loopbackLog().slice(from);
        };
        // 本物のブロックで：実行している間だけ sequencer.activeThread がある
        const sprite = api.instance('a').target('Sprite1');
        sprite.setXY = () => { vm.setStageSize(800, 600); };
        const block = await act(() => { vm.runtime._pushThread('move', sprite); vm.runtime._step(); });
        const shown = [vm.runtime.stageWidth, vm.runtime.stageHeight];
        const person = await act(() => vm.setStageSize(700, 320, {project: {width: 700, height: 320}}));
        return {block, shown, person};
    }, null);
    assert.deepEqual(result.shown, [800, 600]);
    assert.deepEqual(result.block, []);
    assert.deepEqual(opsOf(result.person).map(op => op.event.type === 'setting' && [op.event.key, op.event.before, op.event.after]),
        [['stageSize', {width: 480, height: 360}, {width: 700, height: 320}]]);
});

test('CP-26 a stage size a block sets after waiting is not sent, whether its script goes on or has ended; one a person types is', options('CP-26'), async t => {
    const page = await editing(t);
    const script = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const runtime = vm.runtime;
        const sprite = target('Sprite1');
        const from = api.loopbackLog().length;
        const run = async (setXY: () => unknown) => {
            sprite.setXY = setXY;
            runtime._pushThread('move', sprite);
            runtime._step();
            await new Promise(resolve => setTimeout(resolve, 100));
            runtime._step();
            return [runtime.stageWidth, runtime.stageHeight];
        };
        const shown = [
            await run(() => { setTimeout(() => vm.setStageSize(800, 600), 30); }),
            await run(() => { void fetch(location.href).then(() => vm.setStageSize(820, 600)); })
        ];
        await api.settle();
        await sync!.idle();
        const sent = api.loopbackLog().slice(from);
        // TurboWarp の「高度な設定」の入力欄と同じ呼び方
        const field = document.body.appendChild(Object.assign(document.createElement('input'), {id: 'width'}));
        field.addEventListener('blur', () => vm.setStageSize(Number(field.value), 320));
        return {shown, sent, from: api.loopbackLog().length};
    }, null);
    assert.deepEqual(script.shown, [[800, 600], [820, 600]]);
    assert.deepEqual(script.sent, []);
    await page.fill('#width', '700');
    await page.press('#width', 'Tab');
    const typed = await inPage(page, async (api, from: number) => {
        await api.settle();
        await api.instance('a').sync!.idle();
        return api.loopbackLog().slice(from);
    }, script.from);
    assert.deepEqual(opsOf(typed).map(op => op.event.type === 'setting' && [op.event.key, op.event.before, op.event.after]),
        [['stageSize', {width: 480, height: 360}, {width: 700, height: 320}]]);
});

test('CP-17 a slider sets a variable: state (values), whether or not the project runs (Scratch way)', options('CP-17'), async t => {
    const page = await editing(t);
    const result = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const sprite1 = target('Sprite1');
        const from = api.loopbackLog().length;
        vm.setVariableValue(sprite1.id, 'lv', 42);
        await api.settle();
        await sync!.idle();
        const idle = api.loopbackLog().slice(from);
        vm.greenFlag(); // a forever loop keeps a thread running
        for (let i = 0; i < 50 && vm.runtime.threads.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
        const running = vm.runtime.threads.length > 0;
        const next = api.loopbackLog().length;
        vm.setVariableValue(sprite1.id, 'lv', 7);
        await api.settle();
        await sync!.idle();
        const during = api.loopbackLog().slice(next);
        vm.stopAll();
        return {idle, during, running, sprite1: sync!.targetKey(sprite1.id)};
    }, null);
    const values = ofType(opsOf(result.idle), 'state').filter(op => op.event.after.values);
    assert.ok(values.some(op => op.target === result.sprite1 && Object.values(op.event.after.values!).includes(42)), JSON.stringify(values));
    assert.ok(result.running, 'a thread was running');
    const during = ofType(opsOf(result.during), 'state').filter(op => op.event.after.values);
    assert.ok(during.some(op => op.target === result.sprite1 && Object.values(op.event.after.values!).includes(7)), JSON.stringify(during));
});

test('CP-18 three changes in one microtask are one applyOps', options('CP-18'), async t => {
    const page = await editing(t);
    const log = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const from = api.loopbackLog().length;
        vm.renameSprite(target('Sprite1').id, 'One');
        vm.postSpriteInfo({x: 11});
        vm.postSpriteInfo({y: 22});
        await api.settle();
        await sync!.idle();
        return api.loopbackLog().slice(from);
    }, null);
    const sends = sentBy(log, 'a');
    assert.equal(sends.length, 1, JSON.stringify(sends));
    assert.equal(sends[0].ops.length, 3);
});

test('CP-19 the next change waits for the answer of the previous applyOps (sending is serial)', options('CP-19'), async t => {
    const page = await editing(t);
    const result = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const from = api.loopbackLog().length;
        api.holdAnswers();
        vm.renameSprite(target('Sprite1').id, 'First');
        for (let i = 0; i < 50 && !api.loopbackLog().slice(from).some(e => e.kind === 'applyOps'); i++) await new Promise(resolve => setTimeout(resolve, 10));
        vm.postSpriteInfo({x: 99});
        await api.settle();
        await new Promise(resolve => setTimeout(resolve, 100));
        const held = api.loopbackLog().slice(from);
        api.releaseAnswers();
        await sync!.idle();
        return {held, log: api.loopbackLog().slice(from)};
    }, null);
    assert.equal(sentBy(result.held, 'a').length, 1, 'only the first is sent before its answer');
    const kinds = result.log.filter(e => (e.kind === 'applyOps' || e.kind === 'answer') && e.from === 'a').map(e => e.kind);
    assert.deepEqual(kinds, ['applyOps', 'answer', 'applyOps', 'answer']);
});

test('CP-20 a block changed in a code window (code-views) is sent', options('CP-20'), async t => {
    const page = await editing(t);
    const result = await inPage(page, async api => {
        const {sync, target} = api.instance('a');
        const Blockly = (globalThis as any).Blockly;
        api.openCodeWindow('a', 'Sprite2');
        await api.settle();
        const from = api.loopbackLog().length;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="cp20" x="10" y="10"></block></xml>'),
            api.instance('a').codeWindow!.ws);
        await api.settle();
        await sync!.idle();
        return {log: api.loopbackLog().slice(from), sprite2: sync!.targetKey(target('Sprite2').id)};
    }, null);
    const creates = ofType(opsOf(result.log), 'create').filter(op => op.event.blockId === 'cp20');
    assert.equal(creates.length, 1, JSON.stringify(result.log));
    assert.equal(creates[0].target, result.sprite2);
});

test('CP-21 a sprite added before the tab may edit is sent once when it may, and so are its later edits', options('CP-21'), async t => {
    const page = await loopbackPage(environment(), t, ['a']);
    const early = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const known = new Set(vm.runtime.targets.map((t: any) => t.id));
        await vm.duplicateSprite(target('Sprite1').id);
        await api.settle();
        const copy = vm.runtime.targets.find((t: any) => t.isOriginal && !known.has(t.id));
        return {id: copy.id as string, name: copy.sprite.name as string, state: sync!.gateState(), key: sync!.targetKey(copy.id),
            log: api.loopbackLog()};
    }, null);
    assert.notEqual(early.state, 'editable');
    assert.equal(early.key, undefined);
    assert.deepEqual(opsOf(early.log), []);
    await inPage(page, api => api.setFront('a', true), null);
    await poll(() => inPage(page, api => api.instance('a').sync!.gateState(), null), state => state === 'editable', 3000, 'a editable');
    const result = await inPage(page, async (api, id: string) => {
        const {vm, ws, sync} = api.instance('a');
        const Blockly = (globalThis as any).Blockly;
        await sync!.idle();
        vm.setEditingTarget(id);
        await api.settle();
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="cp21" x="10" y="10"></block></xml>'), ws);
        await api.settle();
        await sync!.idle();
        return {key: sync!.targetKey(id), log: api.loopbackLog()};
    }, early.id);
    const adds = ofType(opsOf(result.log), 'spriteAdd');
    assert.equal(adds.length, 1, JSON.stringify(opsOf(result.log)));
    assert.equal(adds[0].event.key, result.key);
    assert.equal((adds[0].event.sprite as {name: string}).name, early.name);
    assert.equal(ofType(opsOf(result.log), 'create').find(op => op.event.blockId === 'cp21')?.target, result.key);
});

test('CP-22 a sprite whose adding began before the tab may edit and ended after it is sent once', options('CP-22'), async t => {
    const page = await loopbackPage(environment(), t, ['a']);
    await inPage(page, api => {
        const {vm} = api.instance('a');
        // Hold the sprite until the tab may edit.
        const install = vm.installTargets;
        const held = new Promise<void>(resolve => { (globalThis as any).letIn = resolve; });
        vm.installTargets = async function (...args: unknown[]) {
            await held;
            vm.installTargets = install;
            return install.apply(this, args);
        };
        (globalThis as any).adding = vm.addSprite(api.spriteJson('a', 'Slow'));
    }, null);
    await inPage(page, api => api.setFront('a', true), null);
    await poll(() => inPage(page, api => api.instance('a').sync!.gateState(), null), state => state === 'editable', 3000, 'a editable');
    const result = await inPage(page, async api => {
        const {vm, sync, target} = api.instance('a');
        const missing = !vm.runtime.targets.some((t: any) => t.sprite.name === 'Slow');
        (globalThis as any).letIn();
        await (globalThis as any).adding;
        await api.settle();
        await sync!.idle();
        return {missing, key: sync!.targetKey(target('Slow').id), log: api.loopbackLog()};
    }, null);
    assert.equal(result.missing, true);
    const adds = ofType(opsOf(result.log), 'spriteAdd');
    assert.equal(adds.length, 1, JSON.stringify(opsOf(result.log)));
    assert.equal(adds[0].event.key, result.key);
});
