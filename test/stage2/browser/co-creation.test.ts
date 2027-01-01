// SPDX-License-Identifier: MPL-2.0
//
// 2人での共同編集の試験（CO、turbowarp-plus-editor#1073）：2人がそれぞれ2枚のタブを開き、同時に編集する。

import {describe, test} from 'node:test';
import assert from 'node:assert/strict';
import type {Page} from 'playwright';
import {TOOLBOX, allSame, busy, connect, own, show, toFront, twoPeople} from './co-harness.ts';
import {inPage, options, poll, useStage2Browser} from './harness2.ts';

const environment = useStage2Browser();

// 試験ごとに別のコンテキストなので、並べて走らせてよい
describe('co-creation', {concurrency: 3}, () => {
test('CO-01 two people edit different sprites at the same time, each with two tabs: the four tabs end the same', options('CO-01', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co01');
    const {a1, a2, b1, b2} = pair;
    await own(a1, 'Sprite1');
    await own(b1, 'Sprite2');
    await show(b1, 'Sprite2');
    await Promise.all([busy(a1, 'a', 30), busy(b1, 'b', 30)]);
    // どちらも、続きを自分のもう1枚のタブで編集する
    await show(b2, 'Sprite2');
    await Promise.all([toFront(a2, a1), toFront(b2, b1)]);
    await Promise.all([busy(a2, 'c', 20), busy(b2, 'd', 20)]);
    const end = await allSame(pair);
    const [, one, two] = end.summary.targets;
    assert.equal(Object.keys(one.blocks).filter(id => /^[ac]\d+$/.test(id)).length, 30 - 7 + 20 - 5);
    assert.equal(Object.keys(two.blocks).filter(id => /^[bd]\d+$/.test(id)).length, 30 - 7 + 20 - 5);
    assert.equal(one.blocks['a0-n'].fields.NUM, '100');
});

test('CO-02 a costume of one person arrives while the other renames, moves and adds a costume to an own sprite', options('CO-02', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co02');
    const {a1, b1} = pair;
    await own(a1, 'Sprite1');
    await own(b1, 'Sprite2');
    await show(b1, 'Sprite2');
    const work = (page: Page, name: string, color: string) => inPage(page, async (api, arg) => {
        const {vm, target} = api.instance('main');
        for (let i = 0; i < 8; i++) {
            const costume = api.svgCostume('main', `${arg.color}${i}`, `${arg.color}`, 1000 + i);
            await vm.addCostume(costume.md5ext, costume.costume, target(arg.name).id);
            vm.postSpriteInfo({x: i * 10, y: -i, direction: 10 * i});
            await new Promise(resolve => setTimeout(resolve, 5));
            vm.postSpriteInfo({size: 50 + i});
            await new Promise(resolve => setTimeout(resolve, 5));
        }
    }, {name, color});
    await Promise.all([work(a1, 'Sprite1', 'navy'), work(b1, 'Sprite2', 'olive')]);
    const end = await allSame(pair);
    assert.equal(end.summary.targets[1].costumes.length, 10);
    assert.equal(end.summary.targets[2].costumes.length, 9);
    assert.equal(end.summary.targets[1].x, 70);
    assert.equal(end.summary.targets[2].size, 57);
});

test('CO-03 both add sprites at the same time: the same sprites in the same order, each its maker\'s', options('CO-03', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co03');
    const {a1, b1} = pair;
    const add = (page: Page, prefix: string) => inPage(page, async (api, arg) => {
        const {vm} = api.instance('main');
        for (let i = 0; i < 4; i++) {
            await vm.addSprite(api.spriteJson('main', `${arg}${i}`));
            vm.postSpriteInfo({x: i + 1});
            await api.settle();
        }
    }, prefix);
    await Promise.all([add(a1, 'Host'), add(b1, 'Guest')]);
    const end = await allSame(pair);
    assert.equal(end.summary.targets.length, 11);
    const xs = Object.fromEntries(end.summary.targets.map(each => [each.name, each.x]));
    for (const name of ['Host', 'Guest']) for (let i = 0; i < 4; i++) assert.equal(xs[`${name}${i}`], i + 1, `${name}${i}`);
    const room = await inPage(b1, api => {
        const {sync, vm} = api.instance('main');
        const {owners} = api.coState()!;
        return Object.fromEntries(vm.runtime.targets.map((each: any) => [each.getName(), owners[sync!.targetKey(each.id)!]]));
    }, null);
    assert.equal(room.Host2, 'host');
    assert.equal(room.Guest2, 'guest');
});

test('CO-04 settings and the order of sprites changed by both at the same time: the last at the host, everywhere', options('CO-04', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co04');
    const {a1, b1} = pair;
    const change = (page: Page, start: number) => inPage(page, async (api, arg) => {
        const {vm} = api.instance('main');
        for (let i = 0; i < 12; i++) {
            vm.setFramerate(arg + i);
            if (i % 2) vm.reorderTarget(1, 2);
            await new Promise(resolve => setTimeout(resolve, 3 + (i * 7) % 11));
        }
    }, start);
    await Promise.all([change(a1, 30), change(b1, 60)]);
    await allSame(pair);
});

test('CO-05 the line drops while both edit; a new pair of bridge tabs goes on, and nothing is lost or done twice', options('CO-05', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co05');
    const {a1, a2, b1, b2, relay} = pair;
    await own(a1, 'Sprite1');
    await own(b1, 'Sprite2');
    await show(b1, 'Sprite2');
    const editing = Promise.all([busy(a1, 'a', 40), busy(b1, 'b', 40)]);
    await new Promise(resolve => setTimeout(resolve, 250));
    relay.connected = false;
    await editing;
    for (const page of [a1, b1]) await inPage(page, api => api.coUnbridge(), null);
    assert.ok(await inPage(a1, api => api.coState()!.waiting, null) > 0, 'edits wait in the hub');
    await connect(relay, a2, b2);
    const end = await allSame(pair);
    assert.equal(Object.keys(end.summary.targets[1].blocks).filter(id => /^a\d+$/.test(id)).length, 30);
    assert.equal(Object.keys(end.summary.targets[2].blocks).filter(id => /^b\d+$/.test(id)).length, 30);
});

test('CO-06 a sprite passes from one to the other: the edits under way come first, and the new owner goes on', options('CO-06', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co06');
    const {a1, b1} = pair;
    await own(a1, 'Sprite1');
    await busy(a1, 'a', 10);
    assert.equal((await inPage(b1, api => api.coGive('Sprite1', true), null)).ok, false, 'only the owner gives');
    assert.equal((await inPage(a1, api => api.coGive('Sprite1', true), null)).ok, true);
    await poll(() => inPage(b1, api => {
        const {sync, target} = api.instance('main');
        return api.coState()!.owners[sync!.targetKey(target('Sprite1').id)!];
    }, null), owner => owner === 'guest', 5000, 'the guest has it');
    // 担当が移った時には、前の担当の編集が全部届いている
    assert.ok(await inPage(b1, api => !!api.instance('main').target('Sprite1').blocks.getBlock('a9'), null));
    await busy(b1, 'b', 10);
    await allSame(pair);
});

test('CO-07 own edits made while a slow costume of the other person is being applied are kept', options('CO-07', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co07');
    const {a1, b1} = pair;
    await own(a1, 'Sprite1');
    await own(b1, 'Sprite2');
    await show(b1, 'Sprite2');
    await inPage(b1, api => api.delayCostumes(600), null);
    await inPage(a1, async api => {
        const {vm, target} = api.instance('main');
        const costume = api.svgCostume('main', 'slow', 'teal');
        await vm.addCostume(costume.md5ext, costume.costume, target('Sprite1').id);
    }, null);
    // 相手の絵を読み込んでいる最中に、自分のスプライトを1度だけ動かし、名前を変え、スプライトを足す
    await new Promise(resolve => setTimeout(resolve, 300));
    await inPage(b1, async api => {
        const {vm, target} = api.instance('main');
        if (target('Sprite1').getCostumes().length !== 2) throw new Error('the costume is already there: the test is not the one meant');
        vm.postSpriteInfo({x: 123});
        vm.renameSprite(target('Sprite2').id, 'Mine');
        await vm.addSprite(api.spriteJson('main', 'New'));
        await api.settle();
    }, null);
    const end = await allSame(pair);
    assert.deepEqual(end.summary.targets.map(each => each.name), ['Stage', 'Sprite1', 'Mine', 'New']);
    assert.equal(end.summary.targets[2].x, 123);
    assert.equal(end.summary.targets[1].costumes.length, 3);
});

test('CO-08 a sprite the other person adds does not rebuild the code area being worked in', options('CO-08', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co08');
    const {a1, b1} = pair;
    await inPage(b1, api => {
        const {vm, ws} = api.instance('main');
        (globalThis as any).rebuilt = 0;
        (globalThis as any).kept = ws.getBlockById('move');
        vm.on('workspaceUpdate', () => { (globalThis as any).rebuilt++; });
    }, null);
    await inPage(a1, async api => {
        const {vm} = api.instance('main');
        for (let i = 0; i < 3; i++) {
            await vm.addSprite(api.spriteJson('main', `Host${i}`));
            await api.settle();
        }
    }, null);
    await show(a1, 'Sprite1');
    await allSame(pair);
    const result = await inPage(b1, api => {
        const {vm, ws} = api.instance('main');
        return {rebuilt: (globalThis as any).rebuilt, same: ws.getBlockById('move') === (globalThis as any).kept, shown: vm.editingTarget.getName()};
    }, null);
    assert.deepEqual(result, {rebuilt: 0, same: true, shown: 'Sprite1'});
});

test('CO-09 both add sprites of the same name at the same time, then rename them alike: one name each, the same everywhere', options('CO-09', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co09');
    const {a1, b1} = pair;
    const add = (page: Page, x: number) => inPage(page, async (api, arg) => {
        const {vm} = api.instance('main');
        await vm.addSprite(api.spriteJson('main', 'Cat'));
        vm.postSpriteInfo({x: arg});
        await api.settle();
    }, x);
    await Promise.all([add(a1, 1), add(b1, 2)]);
    const xs = (all: Awaited<ReturnType<typeof allSame>>) => Object.fromEntries(all.summary.targets.map(each => [each.name, each.x]));
    // 先にホストにあった方が、名前を保つ
    const first = xs(await allSame(pair));
    assert.deepEqual([first.Cat, first.Cat2], [1, 2]);
    const rename = (page: Page) => inPage(page, async api => {
        const {vm} = api.instance('main');
        vm.renameSprite(vm.editingTarget.id, 'Dog');
        await api.settle();
    }, null);
    await Promise.all([rename(a1), rename(b1)]);
    const then = xs(await allSame(pair));
    assert.deepEqual([then.Dog, then.Dog2].sort(), [1, 2]);
    assert.equal('Cat' in then, false);
});

test('CO-10 both add, duplicate, drag to the front and delete at the same time: the same drawing order everywhere', options('CO-10', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co10');
    const {a1, b1} = pair;
    await own(a1, 'Sprite1');
    await own(b1, 'Sprite2');
    const work = (page: Page, prefix: string, dragged: string) => inPage(page, async (api, arg) => {
        const {vm, target} = api.instance('main');
        for (let i = 0; i < 3; i++) {
            await vm.addSprite(api.spriteJson('main', `${arg.prefix}${i}`));
            await api.settle();
            const {id} = target(arg.dragged);
            vm.startDrag(id);
            target(arg.dragged).goToFront();
            vm.postSpriteInfo({x: i * 10});
            // stopDrag は表示を切り替える。読み込みのイベントが届く前に複製すると、元の変数が複製に混ざる（VM 単体でも起きる）
            vm.stopDrag(id);
            await api.settle();
            await vm.duplicateSprite(id);
            await api.settle();
        }
        vm.deleteSprite(target(`${arg.prefix}1`).id);
        await api.settle();
    }, {prefix, dragged});
    await Promise.all([work(a1, 'Host', 'Sprite1'), work(b1, 'Guest', 'Sprite2')]);
    const end = await allSame(pair);
    assert.equal(end.layers.length, 3 + 2 * (3 + 3 - 1));
    assert.equal(end.layers[0], 'Stage');
    assert.equal(new Set(end.layers).size, end.layers.length, 'every name once');
});

test('CO-11 undo goes back over the own edits only, in either tab of the person, until the other\'s newer edit', options('CO-11', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co11');
    const {a1, a2, b1} = pair;
    const undo = (page: Page, name: string, redo = false) => inPage(page, (api, arg) => api.coUndo(arg.name, arg.redo), {name, redo});
    const type = (page: Page, value: string) => inPage(page, async (api, arg) => {
        api.instance('main').ws.getBlockById('move-n').setFieldValue(arg, 'NUM');
        await api.settle();
        await api.instance('main').sync!.idle();
    }, value);
    const value = async () => (await allSame(pair)).summary.targets[1].blocks['move-n'].fields.NUM;
    const handOver = async (from: Page, to: Page, side: string) => {
        await inPage(from, api => api.coGive('Sprite1', true), null);
        await poll(() => inPage(to, api => {
            const {sync, target} = api.instance('main');
            return api.coState()!.owners[sync!.targetKey(target('Sprite1').id)!];
        }, null), owner => owner === side, 5000, 'handed over');
    };
    await own(a1, 'Sprite1');
    await type(a1, '20');
    await type(a1, '30');
    assert.equal(await undo(a1, 'Sprite1'), true);
    assert.equal(await value(), '20');
    assert.equal(await undo(a1, 'Sprite1', true), true);
    assert.equal(await value(), '30');
    // 自分のもう1枚のタブからも戻せる
    await toFront(a2, a1);
    assert.equal(await undo(a2, 'Sprite1'), true);
    assert.equal(await value(), '20');

    await handOver(a2, b1, 'guest');
    assert.equal(await undo(a2, 'Sprite1'), 'not-owner');
    assert.equal(await undo(b1, 'Sprite1'), false, 'nothing of the guest to undo yet');
    await type(b1, '99');
    await handOver(b1, a2, 'host');
    assert.equal(await undo(a2, 'Sprite1'), 'other-newer');
    assert.equal(await value(), '99');
    await type(a2, '40');
    assert.equal(await undo(a2, 'Sprite1'), true, 'an own edit after it can be undone');
    assert.equal(await undo(a2, 'Sprite1'), 'other-newer');
    assert.equal(await value(), '99');
});

test('CO-12 undo of what belongs to the whole project: a deleted sprite comes back; a setting the other changed later stays', options('CO-12', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co12');
    const {a1, b1} = pair;
    await own(b1, 'Sprite2');
    const undo = (page: Page) => inPage(page, api => api.coUndo('__project__'), null);
    await inPage(b1, async api => {
        const {vm, target} = api.instance('main');
        vm.deleteSprite(target('Sprite2').id);
        vm.setFramerate(45);
        await api.settle();
    }, null);
    assert.equal((await allSame(pair)).summary.targets.length, 2);
    await inPage(a1, api => { api.instance('main').vm.setFramerate(50); }, null);
    assert.equal((await allSame(pair)).summary.settings.framerate, 50);
    assert.equal(await undo(b1), 'other-newer');
    assert.equal((await allSame(pair)).summary.settings.framerate, 50);
    // 相手が触っていない、その前の自分の操作は戻せる
    assert.equal(await undo(b1), true);
    const end = await allSame(pair);
    assert.deepEqual(end.summary.targets.map(each => each.name), ['Stage', 'Sprite1', 'Sprite2']);
    assert.equal(await inPage(b1, api => {
        const {sync, target} = api.instance('main');
        return api.coState()!.owners[sync!.targetKey(target('Sprite2').id)!];
    }, null), 'guest');
});

test('CO-13 what belongs to the whole project changes nowhere before the host has decided, and not at all without a line', options('CO-13', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co13', 250);
    const {a1, b1, relay} = pair;
    await own(b1, 'Sprite2');
    await show(b1, 'Sprite2');
    const act = (page: Page) => inPage(page, async api => {
        const {vm, target} = api.instance('main');
        const state = () => JSON.stringify([api.summary('main'), vm.runtime.executableTargets.map((each: any) => each.getName())]);
        const why: string[] = [];
        const before = state();
        const {id} = target('Sprite2');
        vm.renameSprite(id, 'Renamed');
        vm.reorderTarget(2, 1);
        vm.setFramerate(50);
        vm.setStageSize(400, 300, {project: {width: 400, height: 300}});
        vm.runtime.requestHideMonitor('gv');
        const added = vm.addSprite(api.spriteJson('main', 'New'));
        const copied = vm.duplicateSprite(id);
        await new Promise(resolve => setTimeout(resolve, 100));
        const same = state() === before;
        await Promise.all([added, copied]);
        return {same, after: state() === before, why};
    }, null);
    assert.deepEqual(await act(b1), {same: true, after: false, why: []});
    const end = await allSame(pair);
    assert.ok(end.summary.targets.some(each => each.name === 'Renamed'));
    assert.equal(end.summary.targets.length, 5);
    assert.deepEqual([end.summary.settings.framerate, end.summary.settings.stageWidth, end.summary.monitors.gv.visible], [50, 400, false]);

    // 線が切れたら、参加者の頼みは断られ、手元も変わらない。自分のスプライトの編集とホストの操作は続く
    relay.connected = false;
    for (const page of [a1, b1]) await inPage(page, api => api.coUnbridge(), null);
    await poll(() => inPage(b1, api => api.coState()!.linked, null), linked => !linked, 5000, 'the guest knows');
    const refused = await inPage(b1, async api => {
        const {vm} = api.instance('main');
        const before = JSON.stringify(api.summary('main'));
        const count = api.coRefusals().length;
        vm.setFramerate(77);
        await vm.addSprite(api.spriteJson('main', 'Alone'));
        const same = JSON.stringify(api.summary('main')) === before;
        vm.setEditingTarget(vm.runtime.targets.find((each: any) => each.getName() === 'Renamed').id);
        vm.postSpriteInfo({x: 77});
        return {same, why: api.coRefusals().slice(count)};
    }, null);
    assert.deepEqual(refused, {same: true, why: ['offline', 'offline']});
    await inPage(a1, async api => { await api.instance('main').vm.addSprite(api.spriteJson('main', 'Host')); }, null);
    await connect(relay, a1, b1);
    const then = await allSame(pair);
    assert.equal(then.summary.targets.find(each => each.name === 'Renamed')!.x, 77);
    assert.ok(then.summary.targets.some(each => each.name === 'Host'));
    assert.equal(then.summary.settings.framerate, 50);
});

test('CO-14 both make a variable of the same name at the same time: there is one, and the second is told', options('CO-14', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co14', 40, TOOLBOX);
    const {a1, b1} = pair;
    const make = (page: Page, name: string, type = '') => inPage(page, async (api, arg) => {
        const Blockly = (globalThis as any).Blockly;
        const {ws} = api.instance('main');
        let said = '';
        Blockly.alert = (text: string) => { said = text; };
        Blockly.prompt = (_message: string, _text: string, answered: (...args: unknown[]) => void) => answered(arg.name, [], {});
        const id = await Promise.race([
            new Promise<string | null>(resolve => { Blockly.Variables.createVariable(ws, resolve, arg.type); }),
            new Promise<string>(resolve => setTimeout(() => resolve('no answer'), 6000))
        ]);
        await api.settle();
        return {id, said: !!said};
    }, {name, type});
    const made = await Promise.all([make(a1, 'score'), make(b1, 'score')]);
    assert.equal(made.filter(each => each.id && each.id !== 'no answer').length, 1, JSON.stringify(made));
    assert.equal(made.filter(each => each.said).length, 1);
    // メッセージは、同じ名前なら同じものを使う
    const messages = await Promise.all([make(a1, 'go', 'broadcast_msg'), make(b1, 'go', 'broadcast_msg')]);
    assert.ok(messages.some(each => each.id && each.id !== 'no answer'), JSON.stringify(messages));
    const end = await allSame(pair);
    assert.equal(Object.values(end.summary.targets[0].variables).filter(([name]) => name === 'score').length, 1);
    const names = await Promise.all([pair.a1, pair.a2, pair.b1, pair.b2].map(page => inPage(page, api =>
        Object.values(api.instance('main').vm.runtime.getTargetForStage().variables).filter((v: any) => v.name === 'go').map((v: any) => v.id), null)));
    for (const each of names) assert.deepEqual(each, names[0]);
    assert.equal(names[0].length, 1);
});

test('CO-15 a sprite is renamed while the other writes a block with its old name: the block has the new name everywhere', options('CO-15', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co15', 120);
    const {a1, b1} = pair;
    await own(a1, 'Sprite1');
    await own(b1, 'Sprite2');
    const work = (page: Page, mine: string, other: string, id: string) => inPage(page, async (api, arg) => {
        const {vm, ws, target} = api.instance('main');
        const Blockly = (globalThis as any).Blockly;
        vm.setEditingTarget(target(arg.mine).id);
        await api.settle();
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom(`<xml><block type="sensing_touchingobject" id="${arg.id}" x="10" y="300">` +
            `<value name="TOUCHINGOBJECTMENU"><shadow type="sensing_touchingobjectmenu" id="${arg.id}-m">` +
            `<field name="TOUCHINGOBJECTMENU">${arg.other}</field></shadow></value></block></xml>`), ws);
        vm.renameSprite(target(arg.mine).id, 'Dog');
        await api.settle();
    }, {mine, other, id});
    await Promise.all([work(a1, 'Sprite1', 'Sprite2', 'ta'), work(b1, 'Sprite2', 'Sprite1', 'tb')]);
    const {summary: {targets: [, one, two]}} = await allSame(pair);
    assert.deepEqual([one.name, two.name], ['Dog', 'Dog2']);
    assert.equal(one.blocks['ta-m'].fields.TOUCHINGOBJECTMENU, 'Dog2');
    assert.equal(two.blocks['tb-m'].fields.TOUCHINGOBJECTMENU, 'Dog');
});

/** A block that sets the variable for all sprites, in the shown target. */
const useGlobal = (page: Page, id: string) => inPage(page, async (api, arg) => {
    const {ws, vm} = api.instance('main');
    const Blockly = (globalThis as any).Blockly;
    const {name} = vm.runtime.getTargetForStage().variables.gv;
    Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom(`<xml><block type="data_setvariableto" id="${arg}" x="10" y="400"><field name="VARIABLE" id="gv" variabletype="">${name}</field>` +
        `<value name="VALUE"><shadow type="text" id="${arg}-t"><field name="TEXT">0</field></shadow></value></block></xml>`), ws);
    await api.settle();
}, id);
const variables = (page: Page, change: 'rename' | 'delete', name = '') => inPage(page, async (api, arg) => {
    const Blockly = (globalThis as any).Blockly;
    const {ws, vm} = api.instance('main');
    Blockly.confirm = (_text: string, answered: (ok: boolean) => void) => answered(true);
    const state = () => JSON.stringify([vm.runtime.getTargetForStage().variables.gv, ws.getAllBlocks().length]);
    const before = state();
    const count = api.coRefusals().length;
    if (arg.change === 'rename') ws.renameVariableById('gv', arg.name);
    else ws.deleteVariableById('gv');
    const same = state() === before;
    await new Promise(resolve => setTimeout(resolve, 500));
    return {same, why: api.coRefusals().slice(count)};
}, {change, name});

test('CO-16 a variable for all sprites: renamed and deleted by the host\'s order, and kept while the other person uses it', options('CO-16', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co16');
    const {a1, b1} = pair;
    await own(a1, 'Sprite1');
    await own(b1, 'Sprite2');
    await show(b1, 'Sprite2');
    await useGlobal(b1, 'u1');
    await useGlobal(b1, 'u2');
    // 参加者が、ステージの担当でなくても変えられる。返事までは変わらない
    assert.deepEqual(await variables(b1, 'rename', 'points'), {same: true, why: []});
    const renamed = await allSame(pair);
    assert.equal(renamed.summary.targets[0].variables.gv[0], 'points');
    assert.equal(renamed.summary.targets[2].blocks.u1.fields.VARIABLE, 'points');
    assert.deepEqual(await variables(a1, 'rename', 'mine'), {same: true, why: ['in-use']});
    assert.deepEqual(await variables(a1, 'delete'), {same: true, why: ['in-use']});
    assert.deepEqual((await allSame(pair)).summary.targets, renamed.summary.targets);
    // 使っている自分のブロックごと消える
    assert.deepEqual(await variables(b1, 'delete'), {same: true, why: []});
    const end = await allSame(pair);
    assert.equal('gv' in end.summary.targets[0].variables, false);
    assert.equal('u1' in end.summary.targets[2].blocks || 'u2' in end.summary.targets[2].blocks, false);
});

test('CO-17 a variable is deleted while the other person begins to use it: it is there, everywhere', options('CO-17', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co17', 200);
    const {a1, b1} = pair;
    await own(b1, 'Sprite2');
    await show(b1, 'Sprite2');
    await Promise.all([variables(a1, 'delete'), useGlobal(b1, 'u1')]);
    const end = await allSame(pair);
    assert.equal(end.summary.targets[0].variables.gv[0], end.summary.targets[2].blocks.u1.fields.VARIABLE);
});

test('CO-18 blocks with a sprite\'s own variable shared to the stage and to a sprite: the variable comes too, with one name each', options('CO-18', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co18', 100, TOOLBOX);
    const {a1, b1} = pair;
    for (const name of ['Stage', 'Sprite1', 'Sprite2']) await own(a1, name);
    const share = inPage(a1, async api => {
        const {vm, target} = api.instance('main');
        const blocks = () => [{id: 'x', opcode: 'data_setvariableto', next: null, parent: null, shadow: false, topLevel: true, x: 0, y: 0, inputs: {},
            fields: {VARIABLE: {name: 'VARIABLE', id: 'lv', value: 'lv', variableType: ''}}}];
        const from = target('Sprite1').id;
        await vm.shareBlocksToTarget(blocks(), target('Stage').id, from);
        await vm.shareBlocksToTarget(blocks(), target('Sprite2').id, from);
    }, null);
    // 同じ名前を、相手が同時に作る
    const make = inPage(b1, async api => {
        const Blockly = (globalThis as any).Blockly;
        Blockly.alert = () => {};
        Blockly.prompt = (_message: string, _text: string, answered: (...args: unknown[]) => void) => answered('Stage: lv', [], {});
        await Promise.race([new Promise(resolve => { Blockly.Variables.createVariable(api.instance('main').ws, resolve, ''); }), new Promise(resolve => setTimeout(resolve, 3000))]);
    }, null);
    await Promise.all([share, make]);
    const {summary: {targets: [stage, , two]}} = await allSame(pair);
    const names = Object.values(stage.variables).map(([name]) => name);
    assert.equal(new Set(names).size, names.length, names.join());
    const used = Object.values(stage.blocks).find(each => each.opcode === 'data_setvariableto')!.fields.VARIABLE;
    assert.equal(stage.variables.StageVarFromLocal_lv[0], used);
    assert.deepEqual(Object.values(two.variables).map(([name]) => name), ['lv']);
});

test('CO-19 while a guest waits: the cursor, the tile and the line, the same press once, and the result in the snackbar', options('CO-19', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co19', 700);
    const {b1, a1} = pair;
    await own(b1, 'Sprite2');
    await inPage(b1, api => api.coTiles(), null);
    const seen = await inPage(b1, async api => {
        const {vm, target} = api.instance('main');
        const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
        const {id} = target('Sprite2');
        const early = api.coStatus();
        vm.renameSprite(id, 'Renamed');
        vm.renameSprite(id, 'Renamed');
        const added = [vm.addSprite(api.spriteJson('main', 'New')), vm.addSprite(api.spriteJson('main', 'New')), vm.duplicateSprite(target('Sprite1').id), vm.duplicateSprite(target('Sprite1').id)];
        await wait(400);
        const middle = api.coStatus();
        await wait(800);
        const late = api.coStatus();
        await Promise.all(added);
        await wait(100);
        return {early, middle, late, end: api.coStatus()};
    }, null);
    assert.deepEqual([seen.early.cursor, seen.early.line], [0, '']);
    assert.deepEqual([seen.middle.cursor, seen.middle.line, seen.middle.dimmed.sort()], [1, '', ['Sprite1', 'Sprite2']]);
    assert.equal(seen.late.cursor, 1);
    assert.notEqual(seen.late.line, '');
    assert.deepEqual([seen.end.cursor, seen.end.line, seen.end.dimmed, seen.end.notices.length], [0, '', [], 1]);
    assert.match(seen.end.notices[0], /Sprite2.*Renamed/);
    assert.ok(seen.end.sent[1] > 0 && seen.end.sent[0] === seen.end.sent[1], 'the host confirmed the images');
    assert.equal((await allSame(pair)).summary.targets.length, 5, 'one new sprite and one copy');
    // ホストは待たない
    await own(a1, 'Sprite1');
    const host = await inPage(a1, async api => {
        const {vm, target} = api.instance('main');
        vm.renameSprite(target('Sprite1').id, 'Mine');
        await new Promise(resolve => setTimeout(resolve, 100));
        return {name: vm.runtime.targets.some((each: any) => each.getName() === 'Mine'), ...api.coStatus()};
    }, null);
    assert.deepEqual([host.name, host.cursor, host.line, host.notices], [true, 0, '', []]);
    await allSame(pair);
});

test('CO-20 changed and changed back before the answer: the last one stays; a cut line is said, and it goes on after', options('CO-20', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co20', 250);
    const {a1, b1, relay} = pair;
    const before = await inPage(b1, async api => {
        const {vm} = api.instance('main');
        const start = {rate: vm.runtime.frameLoop.framerate, monitor: api.summary('main').monitors.gv.visible};
        vm.setFramerate(55);
        vm.setFramerate(start.rate);
        vm.runtime[start.monitor ? 'requestHideMonitor' : 'requestShowMonitor']('gv');
        vm.runtime[start.monitor ? 'requestShowMonitor' : 'requestHideMonitor']('gv');
        await new Promise(resolve => setTimeout(resolve, 1500));
        return start;
    }, null);
    const back = await allSame(pair);
    assert.deepEqual([back.summary.settings.framerate, back.summary.monitors.gv.visible], [before.rate, before.monitor]);

    await inPage(b1, async api => { api.instance('main').vm.setFramerate(44); await new Promise(resolve => setTimeout(resolve, 50)); }, null);
    relay.connected = false;
    for (const page of [a1, b1]) await inPage(page, api => api.coUnbridge(), null);
    await poll(() => inPage(b1, api => api.coStatus(), null), ({line, cursor}) => line !== '' && cursor === 0, 5000, 'the guest is told');
    await connect(relay, a1, b1);
    assert.equal((await allSame(pair)).summary.settings.framerate, 44);
    const end = await inPage(b1, api => api.coStatus(), null);
    assert.deepEqual([end.cursor, end.line, end.notices], [0, '', []]);
});

test('CO-21 added sprites are shown one right after the other: each keeps its own variables', options('CO-21', 60_000), async t => {
    const pair = await twoPeople(environment(), t, 'co21');
    await inPage(pair.b1, async api => {
        const {vm, target} = api.instance('main');
        // Blockly は、表示を替えたときの変数の通知を後で出す。それより先に次が表示される並びを、いつも起こす
        const {setTimeout: later} = window;
        const held: (() => void)[] = [];
        const {fireNow_: fire} = (globalThis as any).Blockly.Events;
        (window as any).setTimeout = (run: () => void, ...rest: unknown[]) => run === fire ? held.push(run) : Reflect.apply(later, window, [run, ...rest]);
        try {
            await Promise.all([vm.duplicateSprite(target('Sprite1').id), vm.addSprite(api.spriteJson('main', 'New')), vm.duplicateSprite(target('Sprite2').id)]);
        } finally {
            window.setTimeout = later;
            for (const run of held) run();
        }
        if (!held.length) throw new Error('Blockly kept nothing for later');
    }, null);
    const {summary} = await allSame(pair);
    const names = Object.fromEntries(summary.targets.map(each => [each.name, Object.values(each.variables).map(([name]) => name)]));
    assert.deepEqual(names, {Stage: ['gv'], Sprite1: ['lv'], Sprite2: [], Sprite3: ['lv'], New: ['nv'], Sprite4: []});
});

const pasted = (page: Page, id: string, name: string) => inPage(page, async (api, arg) => {
    const Blockly = (globalThis as any).Blockly;
    const {ws} = api.instance('main');
    ws.paste(Blockly.Xml.textToDom(`<xml><block type="data_setvariableto" id="p" x="20" y="500"><field name="VARIABLE" id="${arg.id}" variabletype="">${arg.name}</field></block></xml>`).firstChild);
    await new Promise(resolve => setTimeout(resolve, 600));
}, {id, name});

test('CO-24 a stage fitted to one person\'s window changes at once and stays theirs', options('CO-24', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co24', 250);
    const {a1, b1} = pair;
    const look = (page: Page) => inPage(page, api => {
        const {settings, monitors} = api.summary('main');
        return [settings.stageWidth, settings.stageHeight, monitors.gv.x];
    }, null);
    const before = await look(a1);
    const fitted = await inPage(b1, api => {
        const {vm} = api.instance('main');
        vm.setStageSize(640, 300, {project: {width: vm.runtime.stageWidth, height: vm.runtime.stageHeight}});
        return [vm.runtime.stageWidth, vm.runtime.stageHeight];
    }, null);
    assert.deepEqual(fitted, [640, 300]);
    // 後から頼んだ設定が届いたときも、相手の寸法とモニターは元のまま
    await inPage(b1, api => { api.instance('main').vm.setFramerate(50); }, null);
    await poll(() => inPage(a1, api => api.summary('main').settings.framerate, null), rate => rate === 50, 5000, 'the later setting');
    assert.deepEqual(await look(a1), before);
    assert.deepEqual((await look(b1)).slice(0, 2), [640, 300]);
});

test('CO-25 stage settings the guest applies are in all four tabs, and in what each of them saves', options('CO-25', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co25', 250);
    const settings = {width: 640, height: 360, mode: 'short', fit: 'contain', backdrop: 'cover'};
    const undo = () => inPage(pair.b1, api => api.coUndo('__project__'), null);
    const stage = async () => {
        const {stage: saved, stageWidth, stageHeight} = (await allSame(pair)).summary.settings;
        return [saved, stageWidth, stageHeight];
    };
    await inPage(pair.b1, (api, arg) => { api.instance('main').vm.setStageSettings(arg); }, settings);
    await poll(() => inPage(pair.a2, api => api.summary('main').settings.stage, null), Boolean, 5000, 'the settings at the host');
    assert.deepEqual(await stage(), [settings, 640, 360]);
    assert.equal(await undo(), true);
    assert.deepEqual(await stage(), [null, 480, 360]);
});

test('CO-26 a stage size a block of one person sets stays in their window, and a person can set the size of the project again', options('CO-26', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'co26', 250);
    const size = (page: Page) => inPage(page, api => {
        const {stageWidth, stageHeight} = api.summary('main').settings;
        return [stageWidth, stageHeight];
    }, null);
    const shown = await inPage(pair.b1, api => {
        const {vm, target} = api.instance('main');
        const sprite = target('Sprite1');
        sprite.setXY = () => { vm.setStageSize(800, 600); };
        vm.runtime._pushThread('move', sprite);
        vm.runtime._step();
        return [vm.runtime.stageWidth, vm.runtime.stageHeight];
    }, null);
    assert.deepEqual(shown, [800, 600]);
    // 待ってから変えるブロック：スクリプトの処理の外で呼ぶ
    assert.deepEqual(await inPage(pair.b1, async api => {
        const {vm} = api.instance('main');
        await new Promise(resolve => setTimeout(resolve, 20));
        vm.setStageSize(820, 600);
        return [vm.runtime.stageWidth, vm.runtime.stageHeight];
    }, null), [820, 600]);
    // 後から頼んだ設定が届いたときも、ほかの3枚は元のまま
    await inPage(pair.b1, api => { api.instance('main').vm.setFramerate(50); }, null);
    for (const page of [pair.a1, pair.a2, pair.b2]) {
        await poll(() => inPage(page, api => api.summary('main').settings.framerate, null), rate => rate === 50, 5000, 'the later setting');
        assert.deepEqual(await size(page), [480, 360]);
    }
    assert.deepEqual(await size(pair.b1), [820, 600]);
    await inPage(pair.b1, api => { api.instance('main').vm.setStageSize(480, 360, {project: {width: 480, height: 360}}); }, null);
    const {settings} = (await allSame(pair)).summary;
    assert.deepEqual([settings.stageWidth, settings.stageHeight], [480, 360]);
});

test('CO-22 pasted blocks with a variable that is not here: made by the host once, for both', options('CO-22', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'rt06', 40, TOOLBOX);
    const {a1, b1} = pair;
    await own(a1, 'Sprite1');
    await own(b1, 'Sprite2');
    await show(b1, 'Sprite2');
    await Promise.all([pasted(a1, 'far-1', 'points'), pasted(b1, 'far-2', 'points')]);
    const {summary: {targets: [stage, one, two]}} = await allSame(pair);
    assert.equal(Object.values(stage.variables).filter(([name]) => name === 'points').length, 1);
    for (const target of [one, two]) assert.ok(Object.values(target.blocks).some(each => each.fields.VARIABLE === 'points'));
});

test('CO-23 variables made without asking, at the same time and with the same name: the host gives one another name', options('CO-23', 90_000), async t => {
    const pair = await twoPeople(environment(), t, 'rt07', 40, TOOLBOX);
    const {a1, b1} = pair;
    await own(a1, 'Sprite1');
    await own(b1, 'Sprite2');
    await show(b1, 'Sprite2');
    const bring = (page: Page, id: string) => inPage(page, async (api, arg) => {
        const {ws} = api.instance('main');
        ws.createVariable('same', '', arg);
        const Blockly = (globalThis as any).Blockly;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom(`<xml><block type="data_setvariableto" id="${arg}-b" x="20" y="500"><field name="VARIABLE" id="${arg}" variabletype="">same</field></block></xml>`), ws);
        await new Promise(resolve => setTimeout(resolve, 300));
    }, id);
    await Promise.all([bring(a1, 'v-a'), bring(b1, 'v-b')]);
    const {summary: {targets: [stage, one, two]}} = await allSame(pair);
    const names = [stage.variables['v-a'][0], stage.variables['v-b'][0]];
    assert.notEqual(names[0], names[1]);
    assert.deepEqual([one.blocks['v-a-b'].fields.VARIABLE, two.blocks['v-b-b'].fields.VARIABLE], names);
});
});
