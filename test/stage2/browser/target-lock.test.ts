// SPDX-License-Identifier: MPL-2.0
//
// 担当でないスプライトの編集だけを止める試験（LK、turbowarp-plus-editor#1073）。ヘッドレスのページの中で、
// Playwright の模擬のマウスとキーを使う（OS のカーソルは動かない）。

import {describe, test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import type {Page} from 'playwright';
import {TOOLBOX, allSame, own, show, twoPeople, type Pair} from './co-harness.ts';
import {inPage, options, poll, useStage2Browser} from './harness2.ts';

const environment = useStage2Browser();

/** The host has Sprite1, the guest Sprite2. Everybody looks at Sprite1 first. */
async function owners(t: TestContext, id: string): Promise<Pair> {
    const pair = await twoPeople(environment(), t, id, 20, TOOLBOX);
    await own(pair.a1, 'Sprite1');
    await own(pair.b1, 'Sprite2');
    await poll(() => inPage(pair.b1, api => {
        const {sync, target} = api.instance('main');
        return api.coState()!.owners[sync!.targetKey(target('Sprite1').id)!];
    }, null), owner => owner === 'host', 5000, 'the guest knows the owner');
    return pair;
}

/** The middle of a block's left end (its label, not a field), or of a field, in the page. */
const at = (page: Page, blockId: string, field = false) => inPage(page, (api, arg) => {
    const {ws} = api.instance('main');
    const block = ws.getBlockById(arg.blockId) ?? ws.getFlyout().getWorkspace().getBlockById(arg.blockId);
    if (!block) throw new Error(`no block ${arg.blockId} on the page`);
    const path = arg.field ? block.getSvgRoot() : block.svgPath_;
    const box = path.getBoundingClientRect();
    return arg.field ? {x: box.x + box.width / 2, y: box.y + box.height / 2} : {x: box.x + 6, y: box.y + box.height / 2};
}, {blockId, field});
async function drag(page: Page, from: {x: number; y: number}, dx: number, dy: number): Promise<void> {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + dx / 2, from.y + dy / 2, {steps: 4});
    await page.mouse.move(from.x + dx, from.y + dy, {steps: 4});
    await page.mouse.up();
    await inPage(page, api => api.settle(), null);
}
async function click(page: Page, point: {x: number; y: number}, button: 'left' | 'right' = 'left'): Promise<void> {
    await page.mouse.move(point.x, point.y);
    await page.mouse.down({button});
    await page.mouse.up({button});
    await inPage(page, api => api.settle(), null);
}
const look = (page: Page) => inPage(page, api => {
    const {vm, ws} = api.instance('main');
    const Blockly = (globalThis as any).Blockly;
    return {
        project: JSON.stringify(vm.runtime.targets.filter((t: any) => t.isOriginal).map((t: any) => t.blocks._blocks)),
        blocks: ws.getAllBlocks().length, scroll: [ws.scrollX, ws.scrollY],
        editing: Blockly.WidgetDiv.isVisible() || Blockly.DropDownDiv.isVisible(),
        menu: !!document.querySelector('.blocklyContextMenu')
    };
}, null);

// 試験ごとに別のコンテキストなので、並べて走らせてよい
describe('target lock', {concurrency: 3}, () => {
    test('LK-01 on a sprite of the other person nothing can be edited: drag, field, keys, menu, palette', options('LK-01', 90_000), async t => {
        const pair = await owners(t, 'lk01');
        const page = pair.b1;
        // まず自分のスプライトで、同じ操作が効くことを確かめる（操作そのものが空振りしていない）
        await show(page, 'Sprite2');
        const bounce = await at(page, 'flyout-bounce');
        await drag(page, bounce, 260, 120);
        const mine = await look(page);
        assert.equal(mine.blocks, 1, 'the palette works on an own sprite');
        await page.keyboard.press('ControlOrMeta+c');

        await show(page, 'Sprite1');
        const before = await look(page);
        await drag(page, await at(page, 'move'), 60, 80);
        const panned = await look(page);
        assert.equal(panned.project, before.project, 'dragging a block moves none');
        assert.notDeepEqual(panned.scroll, before.scroll, 'it moves the view instead');
        await click(page, await at(page, 'move-n', true));
        assert.equal((await look(page)).editing, false, 'no field opens');
        await click(page, await at(page, 'move'), 'right');
        assert.equal((await look(page)).menu, false, 'no menu');
        for (const key of ['Delete', 'Backspace', 'ControlOrMeta+x', 'ControlOrMeta+v', 'ControlOrMeta+z']) await page.keyboard.press(key);
        await drag(page, await at(page, 'flyout-bounce'), 260, 120);
        await inPage(page, api => api.settle(), null);
        const after = await look(page);
        assert.equal(after.project, before.project);
        assert.equal(after.blocks, before.blocks);
        // 相手には何も届かない（右クリックでない押し方は実行になるので、このタブの位置は変わってよい）
        await inPage(pair.a1, api => api.instance('main').vm.setEditingTarget(api.instance('main').target('Sprite1').id), null);
        assert.equal((await look(pair.a1)).blocks, before.blocks);
    });

    test('LK-02 it can be run: a click on a block, and the result stays in this tab', options('LK-02', 90_000), async t => {
        const pair = await owners(t, 'lk02');
        const page = pair.b1;
        const x = () => inPage(page, api => api.instance('main').target('Sprite1').x, null);
        assert.equal(await x(), 0);
        await click(page, await at(page, 'move'));
        await poll(x, value => value === 10, 3000, 'the clicked block ran');
        assert.equal(await inPage(pair.a1, api => api.instance('main').target('Sprite1').x, null), 0);
        // 緑の旗
        await inPage(page, api => api.instance('main').vm.greenFlag(), null);
        await poll(() => inPage(page, api => api.instance('main').target('Sprite1').currentCostume, null), value => value === 1, 3000, 'the script ran');
        await inPage(page, api => api.instance('main').vm.stopAll(), null);
    });

    test('LK-03 blocks the other person makes while I watch can be run, and edited once the sprite is mine', options('LK-03', 90_000), async t => {
        const pair = await owners(t, 'lk03');
        const {a1, b1} = pair;
        await inPage(a1, async api => {
            const Blockly = (globalThis as any).Blockly;
            Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_changexby" id="late" x="250" y="150">' +
                '<value name="DX"><shadow type="math_number" id="late-n"><field name="NUM">7</field></shadow></value></block></xml>'), api.instance('main').ws);
            await api.settle();
        }, null);
        await poll(() => inPage(b1, api => !!api.instance('main').ws.getBlockById('late'), null), Boolean, 3000, 'the block arrives');
        await click(b1, await at(b1, 'late'));
        await poll(() => inPage(b1, api => api.instance('main').target('Sprite1').x, null), value => value === 7, 3000, 'the late block ran');
        await inPage(a1, api => api.coGive('Sprite1', true), null);
        await poll(() => inPage(b1, api => !api.instance('main').ws.options.readOnly, null), Boolean, 3000, 'unlocked');
        assert.equal(await inPage(a1, api => api.instance('main').ws.options.readOnly, null), true, 'and locked for the one who gave it');
        await drag(b1, await at(b1, 'late'), 40, 60);
        await click(b1, await at(b1, 'late-n', true));
        assert.equal((await look(b1)).editing, true);
        await b1.keyboard.type('33');
        await b1.keyboard.press('Enter');
        await inPage(b1, api => api.settle(), null);
        await inPage(b1, api => { api.instance('main').vm.postSpriteInfo({x: 5}); }, null);
        // 実行の結果（x）はタブごとに違う。編集して、そろえてから比べる
        const end = await allSame(pair);
        assert.equal(end.summary.targets[1].blocks['late-n'].fields.NUM, '33');
    });

    test('LK-04 a value being typed when the sprite is given is kept', options('LK-04', 90_000), async t => {
        const pair = await owners(t, 'lk04');
        const {a1} = pair;
        await click(a1, await at(a1, 'move-n', true));
        await a1.keyboard.type('55');
        assert.equal((await inPage(a1, api => api.coGive('Sprite1', true), null)).ok, true);
        const end = await allSame(pair);
        assert.equal(String(end.summary.targets[1].blocks['move-n'].fields.NUM), '55');
        assert.equal((await look(a1)).editing, false);
    });

    test('LK-05 outside the code area too: name, place, costumes, deleting, dragging on the stage', options('LK-05', 90_000), async t => {
        const pair = await owners(t, 'lk05');
        const before = await inPage(pair.b1, api => api.summary('main'), null);
        await inPage(pair.b1, async api => {
            const {vm, target} = api.instance('main');
            const {id} = target('Sprite1');
            const costume = api.svgCostume('main', 'no', 'pink');
            vm.renameSprite(id, 'Taken');
            vm.postSpriteInfo({x: 99});
            await vm.addCostume(costume.md5ext, costume.costume, id);
            vm.renameCostume(0, 'no');
            vm.deleteCostume(0);
            vm.setVariableValue(id, 'lv', 5);
            await vm.shareBlocksToTarget([{id: 'x1', opcode: 'motion_ifonedgebounce', next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: true, x: 0, y: 0}], id);
            vm.startDrag(id);
            vm.postSpriteInfo({x: 44});
            vm.stopDrag(id);
            vm.deleteSprite(id);
        }, null);
        assert.deepEqual(await inPage(pair.b1, api => api.summary('main'), null), before);
        await allSame(pair);
    });

    test('LK-06 a code window is locked by its own sprite, not by the one shown in the code area', options('LK-06', 90_000), async t => {
        const pair = await owners(t, 'lk06');
        const page = pair.b1;
        const readOnly = () => inPage(page, api => {
            const {ws, codeWindow} = api.instance('main');
            return [ws.options.readOnly, codeWindow!.ws.options.readOnly];
        }, null);
        await inPage(page, api => { api.openCodeWindow('main', 'Sprite1'); api.coLockCodeWindow(); }, null);
        assert.deepEqual(await readOnly(), [true, true]);
        await show(page, 'Sprite2');
        assert.deepEqual(await readOnly(), [false, true]);
    });

    test('LK-07 an edit that gets past the lock is not sent, and the tab goes back to what everybody has', options('LK-07', 90_000), async t => {
        const pair = await owners(t, 'lk07');
        await inPage(pair.b1, async api => {
            const {ws, sync} = api.instance('main');
            const Blockly = (globalThis as any).Blockly;
            // 入力の止め方をすり抜けた編集（ブロック画面を直接書き換える）
            Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_ifonedgebounce" id="stray" x="10" y="300"></block></xml>'), ws);
            await api.settle();
            await sync!.idle();
        }, null);
        const end = await allSame(pair);
        assert.equal('stray' in end.summary.targets[1].blocks, false);
    });

    test('LK-08 a sprite chosen while the tab goes back to what everybody has stays shown', options('LK-08', 90_000), async t => {
        const pair = await owners(t, 'lk08');
        const page = pair.b1;
        const replaced = await inPage(page, api => api.replaced(), null);
        // Sprite1 の画面に止め方をすり抜けた編集を作り、正本の読み直しが始まる時には Sprite2 を選んでいる
        await inPage(page, async api => {
            const {vm, ws, target} = api.instance('main');
            const Blockly = (globalThis as any).Blockly;
            await new Promise<void>(resolve => {
                ws.addChangeListener((event: any) => { if (event.type === 'create' && event.blockId === 'stray') resolve(); });
                Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_ifonedgebounce" id="stray" x="10" y="300"></block></xml>'), ws);
            });
            vm.setEditingTarget(target('Sprite2').id);
        }, null);
        await poll(() => inPage(page, api => api.replaced(), null), count => count > replaced, 5000, 'the project is loaded again');
        const end = await allSame(pair);
        assert.equal('stray' in end.summary.targets[1].blocks, false);
        assert.deepEqual(await inPage(page, api => {
            const {vm, ws} = api.instance('main');
            return [vm.editingTarget.getName(), ws.options.readOnly];
        }, null), ['Sprite2', false]);
    });
});
