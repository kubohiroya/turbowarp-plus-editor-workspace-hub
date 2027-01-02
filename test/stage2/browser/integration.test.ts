// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.12 ブラウザーでの統合（BR-11〜26、ヘッドレス）。本物の SharedWorker（dist/hub-worker.js）に、1つの
// ブラウザーのコンテキストの2つのタブ（ページ）でつなぐ。各タブは固定版の scratch-vm と scratch-blocks の VM を1つ持つ
// （page2-entry の `main`）。前面の切り替えは `visibilityState`・`hasFocus()`・`focus`・`blur`・`visibilitychange` を
// ページの中で模す（`setPageFront`、画面は使わない）。BR-16・23〜25 は Chromium だけ（applicability.ts）。
// 実装の前は、どの試験も `attachSync` の骨組みの NotImplementedError で止まる。

import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import type {BrowserContext, Page} from 'playwright';
import {hubPage, inPage, options, poll, useStage2Browser} from './harness2.ts';

const environment = useStage2Browser();

const gateOf = (page: Page) => inPage(page, api => api.instance('main').sync!.gateState(), null);
async function frontTo(from: Page | null, to: Page): Promise<void> {
    if (from) await inPage(from, api => api.setPageFront(false), null);
    await inPage(to, api => api.setPageFront(true), null);
    await poll(() => gateOf(to), state => state === 'editable', 5000, 'the front tab editable');
}
const summaryOf = (page: Page) => inPage(page, api => api.summary('main'), null);
/** Polls until both tabs' VMs are the same; returns the last pair. */
async function same(a: Page, b: Page, timeoutMs = 5000) {
    const [sa, sb] = await poll(() => Promise.all([summaryOf(a), summaryOf(b)]),
        ([x, y]) => JSON.stringify(x) === JSON.stringify(y), timeoutMs, 'both VMs the same');
    assert.deepEqual(sb, sa);
    return sa;
}

/** Two tabs on the same url project id; A (opened first) in front with the right to edit. */
async function twoTabs(t: TestContext, id: string, extra: {opfsFile?: string} = {}): Promise<{context: BrowserContext; a: Page; b: Page}> {
    const env = environment();
    const context = await env.newContext(t);
    const a = await hubPage(env, context, {urlProjectId: extra.opfsFile ? undefined : id, opfsFile: extra.opfsFile});
    const b = await hubPage(env, context, {urlProjectId: extra.opfsFile ? undefined : id, opfsFile: extra.opfsFile});
    await frontTo(null, a);
    return {context, a, b};
}

/** In A: a block (`u1` with its number `u1-n` = 15) on Sprite1, created, changed to 30, then moved. */
async function threeBlockEdits(page: Page): Promise<void> {
    await inPage(page, async api => {
        const {ws, sync} = api.instance('main');
        const Blockly = (globalThis as any).Blockly;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="u1" x="40" y="200">' +
            '<value name="DEGREES"><shadow type="math_number" id="u1-n"><field name="NUM">15</field></shadow></value></block></xml>'), ws);
        await api.settle();
        await sync!.idle();
        ws.getBlockById('u1-n').setFieldValue('30', 'NUM');
        await api.settle();
        await sync!.idle();
        ws.getBlockById('u1').moveBy(20, 10);
        await api.settle();
        await sync!.idle();
    }, null);
}

test('BR-11 two tabs of the same url id: blocks, a variable, a costume and a sprite changed in A make B\'s VM the same as A\'s', options('BR-11'), async t => {
    const {a, b} = await twoTabs(t, 'br11');
    await inPage(a, async api => {
        const {vm, ws, sync, target} = api.instance('main');
        const Blockly = (globalThis as any).Blockly;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="br11" x="40" y="200"></block></xml>'), ws);
        ws.createVariable('br11 var', '', 'br11-v', true, false);
        await api.settle();
        const costume = api.svgCostume('main', 'br11 costume', 'navy');
        await vm.addCostume(costume.md5ext, costume.costume, target('Sprite1').id);
        await vm.addSprite(api.spriteJson('main', 'BR11'));
        await api.settle();
        await sync!.idle();
    }, null);
    const result = await same(a, b);
    assert.ok(result.targets[1].blocks.br11);
    assert.ok(result.targets[1].variables['br11-v']);
    assert.ok(result.targets[1].costumes.some(c => c.name === 'br11 costume'));
    assert.ok(result.targets.some(target => target.name === 'BR11'));
});

test('BR-12 B in front undoes three times, then A redoes once: both the same and as expected', options('BR-12'), async t => {
    const {a, b} = await twoTabs(t, 'br12');
    await threeBlockEdits(a);
    await same(a, b);
    await frontTo(a, b);
    await inPage(b, async api => {
        const {sync, target} = api.instance('main');
        for (let i = 0; i < 3; i++) {
            if (!await sync!.undo(target('Sprite1').id, false)) throw new Error(`undo ${i + 1} was not applied`);
        }
        await sync!.idle();
    }, null);
    const undone = await same(a, b);
    assert.equal(undone.targets[1].blocks.u1, undefined, 'the block is gone after three undos');
    await frontTo(b, a);
    await inPage(a, async api => {
        const {sync, target} = api.instance('main');
        if (!await sync!.undo(target('Sprite1').id, true)) throw new Error('the redo was not applied');
        await sync!.idle();
    }, null);
    const redone = await same(a, b);
    assert.ok(redone.targets[1].blocks.u1, 'the redo brings the block back');
    assert.equal(redone.targets[1].blocks['u1-n'].fields.NUM, '15', 'as it was created');
});

test('BR-13 while A sends a large costume, B comes to the front: when B takes input, the costume is there', options('BR-13'), async t => {
    const {a, b} = await twoTabs(t, 'br13');
    await inPage(a, async api => {
        const {vm, target} = api.instance('main');
        const big = api.svgCostume('main', 'big', 'maroon', 3 * 1024 * 1024);
        void vm.addCostume(big.md5ext, big.costume, target('Sprite1').id);
        await Promise.resolve();
        api.setPageFront(false);
    }, null);
    await inPage(b, api => api.setPageFront(true), null);
    const gate = await poll(() => inPage(b, api => api.instance('main').gate, null),
        records => records.some(r => r.state === 'editable'), 10_000, 'B editable');
    const first = gate.find(r => r.state === 'editable')!;
    assert.ok(first.costumes.includes('big'), `B had the costume when it took input: ${JSON.stringify(first.costumes)}`);
});

test('BR-14 the worker stops: both tabs reconnect within 3 s, and later edits and undo are the same in both', options('BR-14'), async t => {
    const {a, b} = await twoTabs(t, 'br14');
    await threeBlockEdits(a);
    await same(a, b);
    const epoch = await inPage(a, api => (api.linkState() as {epoch?: string}).epoch, null);
    const stoppedAt = Date.now();
    await inPage(b, api => api.stopWorker(), null);
    for (const page of [a, b]) {
        await poll(() => inPage(page, api => api.linkState(), null),
            state => state?.kind === 'connected' && state.epoch !== epoch, 3000 - (Date.now() - stoppedAt), 'reconnected to a new worker');
    }
    await poll(() => gateOf(a), state => state === 'editable', 3000, 'A editable again');
    await inPage(a, async api => {
        const {ws, sync, target} = api.instance('main');
        const Blockly = (globalThis as any).Blockly;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnleft" id="br14" x="40" y="400"></block></xml>'), ws);
        await api.settle();
        await sync!.idle();
        if (!await sync!.undo(target('Sprite1').id, false)) throw new Error('the undo was not applied');
        await sync!.idle();
    }, null);
    const result = await same(a, b);
    assert.equal(result.targets[1].blocks.br14, undefined, 'the undo took the new block away');
    assert.ok(result.targets[1].blocks.u1, 'the edits before the stop are kept');
});

test('BR-15 every tab closed and the url id opened again: the hub asks to restore the working copy, and restoring gives the state before closing', options('BR-15'), async t => {
    const {context, a, b} = await twoTabs(t, 'br15');
    await threeBlockEdits(a);
    const before = await same(a, b);
    await a.close();
    await b.close();
    await new Promise(resolve => setTimeout(resolve, 500));
    // 戻すのは既定の答え（ダイアログの cancel、10.14）。confirm は「ファイルの内容で開く」
    const c = await hubPage(environment(), context, {urlProjectId: 'br15', confirm: false});
    const after = await poll(() => summaryOf(c), summary => !!summary.targets[1].blocks.u1, 5000, 'the working copy restored');
    assert.deepEqual(after, before);
    const shown = await inPage(c, api => api.dialogs(), null);
    assert.equal(shown.filter(entry => entry.startsWith('confirm:')).length, 1, JSON.stringify(shown));
});

test('BR-16 Chromium: two tabs on the same file (an OPFS handle): A edits and saves, B saves: no conflict, the same content', options('BR-16'), async t => {
    const {a, b} = await twoTabs(t, 'br16', {opfsFile: 'br16.sb3'});
    await threeBlockEdits(a);
    await same(a, b);
    const savedA = await inPage(a, api => api.save(), null);
    assert.equal(savedA.ok, true, JSON.stringify(savedA));
    await frontTo(a, b);
    const savedB = await inPage(b, api => api.save(), null);
    assert.equal(savedB.ok, true, JSON.stringify(savedB));
    assert.deepEqual(await inPage(b, api => api.dialogs(), null), []);
    assert.deepEqual(savedB.written, savedA.written);
});

test('BR-17 a page without SharedWorker opens, edits and saves alone, as today', options('BR-17'), async t => {
    const env = environment();
    const page = await hubPage(env, await env.newContext(t), {urlProjectId: 'br17', noSharedWorker: true, front: true});
    const result = await inPage(page, async api => {
        const {ws, sync, target} = api.instance('main');
        const Blockly = (globalThis as any).Blockly;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="br17" x="40" y="200"></block></xml>'), ws);
        await api.settle();
        return {state: api.linkState(), shared: sync!.shared(), inVm: !!target('Sprite1').blocks.getBlock('br17'),
            saved: await api.save(), dialogs: api.dialogs()};
    }, null);
    assert.deepEqual(result.state, {kind: 'alone', reason: 'no-shared-worker'});
    assert.equal(result.shared, false);
    assert.ok(result.inVm);
    assert.equal(result.saved.ok, true);
    assert.deepEqual(result.dialogs, []);
});

test('BR-18 a tab without the right: clicks and keys do not reach the page (the front switch imitated)', options('BR-18'), async t => {
    const {b} = await twoTabs(t, 'br18');
    assert.notEqual(await gateOf(b), 'editable');
    await inPage(b, api => api.countInput(), null);
    await b.locator('#blocks-main').scrollIntoViewIfNeeded();
    const box = await b.locator('#blocks-main').boundingBox();
    assert.ok(box);
    await b.mouse.click(box.x + 100, box.y + 100);
    await b.mouse.wheel(0, 50);
    await b.keyboard.press('a');
    await b.keyboard.press('Delete');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(await inPage(b, api => api.inputCounts(), null), {});
});

test('BR-19 stage 1 wiring keeps the hub connected and leaves the stage 2 working copy intact', options('BR-19'), async t => {
    const env = environment();
    const context = await env.newContext(t);
    const urlProjectId = 'br19';
    const original = await hubPage(env, context, {urlProjectId});
    await frontTo(null, original);
    await threeBlockEdits(original);
    const before = await summaryOf(original);
    assert.ok(before.targets[1].blocks.u1);
    const key = await inPage(original, api => api.key(), null);
    assert.ok(key);
    await original.close();

    // Keep the same package and origin. Omit both the stage 2 installation options and the workspace attachment.
    const rolledBack = await env.tab(context);
    const link = await inPage(rolledBack, async (api, id) => {
        await api.createInstance('main');
        const state = await api.start({urlProjectId: id, stage1Only: true});
        await api.loadProject('main');
        return state;
    }, urlProjectId);
    assert.equal(link?.kind, 'connected');
    const outcome = await poll(() => inPage(rolledBack, api => api.shareOutcome(), null),
        value => value !== null, 5000, 'the stage 1 tab registered');
    assert.deepEqual(outcome, {kind: 'alone', key, reason: 'no-replace-project'});
    assert.deepEqual(await inPage(rolledBack, api => api.dialogs(), null), []);
    assert.equal((await summaryOf(rolledBack)).targets[1].blocks.u1, undefined);
    await inPage(rolledBack, async api => {
        const {vm, target} = api.instance('main');
        vm.renameSprite(target('Sprite1').id, 'Local');
        await api.settle();
    }, null);
    assert.equal((await summaryOf(rolledBack)).targets[1].name, 'Local');
    await rolledBack.close();

    const restored = await hubPage(env, context, {urlProjectId, confirm: false});
    await frontTo(null, restored);
    assert.deepEqual(await summaryOf(restored), before);
    const dialogs = await inPage(restored, api => api.dialogs(), null);
    assert.equal(dialogs.filter(entry => entry.startsWith('confirm:')).length, 1);
});

test('BR-20 in sight without the focus: a single tab edits with no band; beside another tab only the one without the right shows it', options('BR-20'), async t => {
    const env = environment();
    const context = await env.newContext(t);
    const beside = (page: Page) => inPage(page, api => api.setPageFront(false, true), null);
    const bandOf = (page: Page) => page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('.tw-plus-workspace-hub-band')].some(band => !band.hidden));
    const a = await hubPage(env, context, {urlProjectId: 'br20'});
    await beside(a);
    await poll(() => gateOf(a), state => state === 'editable', 5000, 'the only tab editable without the focus');
    assert.equal(await bandOf(a), false);

    const b = await hubPage(env, context, {urlProjectId: 'br20'});
    await beside(b);
    await poll(() => bandOf(b), shown => shown, 5000, 'the band of the tab without the right');
    assert.equal(await gateOf(a), 'editable');

    await inPage(b, api => api.setPageFront(true), null);
    await poll(() => gateOf(b), state => state === 'editable', 5000, 'the focused tab editable');
    await poll(() => bandOf(a), shown => shown, 5000, 'the band of the tab that gave way');
    assert.equal(await bandOf(b), false);

    await inPage(b, api => api.setPageFront(false), null);
    await poll(() => gateOf(a), state => state === 'editable', 5000, 'the tab in sight editable again');
    assert.equal(await bandOf(a), false);
});

test('BR-21 a sprite added before the tab may edit: the other tab gets it, and an edit in it is undone in both', options('BR-21'), async t => {
    const env = environment();
    const context = await env.newContext(t);
    const a = await hubPage(env, context, {urlProjectId: 'br21'});
    const b = await hubPage(env, context, {urlProjectId: 'br21'});
    assert.notEqual(await gateOf(a), 'editable');
    const id = await inPage(a, async api => {
        const {vm, target} = api.instance('main');
        const known = new Set(vm.runtime.targets.map((t: any) => t.id));
        await vm.duplicateSprite(target('Sprite1').id);
        await api.settle();
        return vm.runtime.targets.find((t: any) => t.isOriginal && !known.has(t.id)).id as string;
    }, null);
    await frontTo(null, a);
    await inPage(a, async (api, id: string) => {
        const {vm, ws, sync} = api.instance('main');
        const Blockly = (globalThis as any).Blockly;
        vm.setEditingTarget(id);
        await api.settle();
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="br21" x="40" y="200"></block></xml>'), ws);
        await api.settle();
        await sync!.idle();
    }, id);
    const edited = await same(a, b);
    assert.ok(edited.targets.at(-1)!.blocks.br21, 'the edit in the new sprite reached both');
    await inPage(a, async (api, id: string) => {
        const {sync} = api.instance('main');
        if (!await sync!.undo(id, false)) throw new Error('the undo was not applied');
        await sync!.idle();
    }, id);
    const undone = await same(a, b);
    assert.equal(undone.targets.length, edited.targets.length, 'the sprite stays');
    assert.equal(undone.targets.at(-1)!.blocks.br21, undefined, 'the edit is undone in both');
});

test('BR-22 a tab opened after a snapshot has the settings of the project, not the defaults', options('BR-22'), async t => {
    const env = environment();
    const context = await env.newContext(t);
    const a = await hubPage(env, context, {urlProjectId: 'br22'});
    await frontTo(null, a);
    await inPage(a, async api => {
        const {vm, sync} = api.instance('main');
        vm.setFramerate(47);
        vm.setRuntimeOptions({maxClones: Infinity});
        await api.settle();
        await sync!.idle();
    }, null);
    assert.ok(await inPage(a, api => api.instance('main').sync!.version(), null) > 0, 'the change is recorded');
    // 静かになって 100ms 後のスナップショットを待つ
    await new Promise(resolve => setTimeout(resolve, 1000));
    const b = await hubPage(env, context, {urlProjectId: 'br22'});
    await poll(() => inPage(b, api => {
        const {runtime} = api.instance('main').vm;
        return [runtime.frameLoop.framerate, runtime.runtimeOptions.maxClones === Infinity];
    }, null), ([framerate, unlimited]) => framerate === 47 && unlimited === true, 5000, 'the settings in the later tab');
});

/** Adds a block with this id on Sprite1 in the tab in front. */
const addBlock = (page: Page, id: string) => inPage(page, async (api, id) => {
    const {ws, sync} = api.instance('main');
    const Blockly = (globalThis as any).Blockly;
    Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom(`<xml><block type="looks_show" id="${id}" x="40" y="260"></block></xml>`), ws);
    await api.settle();
    await sync!.idle();
}, id);
const blocksOf = async (page: Page) => Object.keys((await summaryOf(page)).targets[1].blocks);
const keyOf = (page: Page) => inPage(page, api => api.key(), null);
const saveAs = async (page: Page, file: string, overwrite = false) => {
    const saved = await inPage(page, (api, arg) => api.saveAs(arg.file, arg.overwrite), {file, overwrite});
    assert.equal(saved.ok, true, JSON.stringify(saved));
};

test('BR-23 the first save to a file: the tabs of the project and a tab that opens the file later stay in step', options('BR-23'), async t => {
    const {context, a, b} = await twoTabs(t, 'br23');
    const key = await keyOf(a);
    await saveAs(a, 'br23.sb3');
    const c = await hubPage(environment(), context, {opfsFile: 'br23.sb3'});
    await poll(() => Promise.all([a, b, c].map(keyOf)), keys => keys.every(other => other === key), 5000, 'one key');
    await addBlock(a, 'br23a');
    await frontTo(a, b);
    await addBlock(b, 'br23b');
    await frontTo(b, c);
    await addBlock(c, 'br23c');
    await same(a, b);
    const all = await same(a, c);
    for (const id of ['br23a', 'br23b', 'br23c']) assert.ok(all.targets[1].blocks[id], id);
});

test('BR-24 Save As while another tab has the previous file: the two go apart, and each is in step with the tabs of its file', options('BR-24'), async t => {
    const {context, a, b} = await twoTabs(t, 'br24', {opfsFile: 'br24-f.sb3'});
    await saveAs(a, 'br24-g.sb3');
    await poll(async () => await keyOf(a) !== await keyOf(b) &&
        await inPage(a, api => api.shareOutcome()?.key === api.key() && api.shareOutcome()?.kind === 'shared', null), Boolean, 5000, 'A shares G');
    await frontTo(null, a);
    const c = await hubPage(environment(), context, {opfsFile: 'br24-g.sb3'});
    await addBlock(a, 'br24a');
    await same(a, c);
    await frontTo(a, b);
    await addBlock(b, 'br24b');
    await frontTo(b, c);
    await addBlock(c, 'br24c');
    const g = Object.keys((await same(a, c)).targets[1].blocks);
    assert.deepEqual([g.includes('br24a'), g.includes('br24b'), g.includes('br24c')], [true, false, true]);
    const f = await blocksOf(b);
    assert.deepEqual([f.includes('br24a'), f.includes('br24b'), f.includes('br24c')], [false, true, false]);
});

test('BR-25 a save over a file another tab has open: that tab is asked before it overwrites the save', options('BR-25'), async t => {
    const env = environment();
    const context = await env.newContext(t);
    const a = await hubPage(env, context, {opfsFile: 'br25-f.sb3'});
    const b = await hubPage(env, context, {opfsFile: 'br25-g.sb3'});
    await frontTo(null, a);
    await addBlock(a, 'br25a');
    await saveAs(a, 'br25-g.sb3', true);
    await poll(() => inPage(a, api => api.shareOutcome(), null), outcome => outcome?.kind === 'alone', 5000, 'A alone');
    assert.ok((await blocksOf(a)).includes('br25a'), 'A keeps what it has');
    await frontTo(null, b);
    await addBlock(b, 'br25b');
    const saved = await inPage(b, api => api.save(), null);
    assert.deepEqual([saved.ok, saved.error], [false, 'AbortError']);
    const dialogs = await inPage(b, api => api.dialogs(), null);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0], /br25-g/, 'the dialog names the project as it was saved, not "Project"');
});

test('BR-26 the tab that shares first: a click and an edit before the right is here are not lost, and reach the other tab', options('BR-26'), async t => {
    const env = environment();
    const context = await env.newContext(t);
    const a = await env.tab(context);
    // The lock of the right to edit is asked for only when the test lets it.
    await inPage(a, async api => {
        const go = new Promise<void>(resolve => { (globalThis as any).letLock = resolve; });
        const request = navigator.locks.request.bind(navigator.locks) as (...args: unknown[]) => Promise<unknown>;
        (navigator.locks as any).request = async (name: string, ...rest: unknown[]) => {
            if (name.includes(':edit:')) await go;
            return request(name, ...rest);
        };
        await api.createInstance('main');
        await api.start({urlProjectId: 'br26'});
        await api.attach();
        api.setPageFront(true);
        await api.loadProject('main');
    }, null);
    await poll(() => gateOf(a), state => state === 'waiting', 5000, 'the gate waiting');
    await inPage(a, async api => {
        const {ws} = api.instance('main');
        api.countInput();
        document.getElementById('blocks-main')!.dispatchEvent(new MouseEvent('click', {bubbles: true}));
        const Blockly = (globalThis as any).Blockly;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom('<xml><block type="motion_turnright" id="br26" x="40" y="200"></block></xml>'), ws);
        await api.settle();
    }, null);
    assert.equal(await gateOf(a), 'waiting', 'the right is not here yet');
    assert.equal((await inPage(a, api => api.inputCounts(), null)).click, 1, 'the click reached the page');

    await inPage(a, () => { (globalThis as any).letLock(); }, null);
    await poll(() => gateOf(a), state => state === 'editable', 5000, 'editable');
    await inPage(a, api => api.instance('main').sync!.idle(), null);
    const b = await hubPage(env, context, {urlProjectId: 'br26'});
    const result = await same(a, b);
    assert.ok(result.targets[1].blocks.br26, 'the edit reached the other tab');
});
