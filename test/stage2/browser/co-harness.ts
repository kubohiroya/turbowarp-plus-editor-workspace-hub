// SPDX-License-Identifier: MPL-2.0
//
// 共同編集の試験（CO・LK）の補助。人ごとにブラウザーのコンテキストを分け（SharedWorker と IndexedDB が別になる）、
// それぞれ2枚のタブを開く。どのタブも固定版の scratch-vm と scratch-blocks の実物を持つ。
// WebRTC の代わりに、接続役のタブの間で文字列を順番どおりに、遅れを付けて運ぶ（`Relay`）。

import type {TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import type {Page} from 'playwright';
import {hubPage, inPage, poll, type Stage2Environment} from './harness2.ts';

export const TOOLBOX = '<xml><category name="Motion" id="motion" colour="#4C97FF" secondaryColour="#3373CC">' +
    '<block type="motion_ifonedgebounce" id="flyout-bounce"></block></category></xml>';

/** Carries texts between the bridge tabs, in order, each `latency` ms late. Cut: they are lost. */
export class Relay {
    latency: number;
    connected = true;
    texts = 0;
    private tails = new Map<Page, Promise<void>>();
    private from = new Map<Page, Page>();
    constructor(latency: number) { this.latency = latency; }
    /** Which bridge tab a text of `page` goes to now. */
    pair(a: Page, b: Page): void {
        this.from.set(a, b);
        this.from.set(b, a);
    }
    carry(page: Page, text: string): void {
        const to = this.from.get(page);
        if (!to || !this.connected) return;
        this.texts++;
        const due = Date.now() + this.latency;
        this.tails.set(page, (this.tails.get(page) ?? Promise.resolve()).then(async () => {
            await new Promise(resolve => setTimeout(resolve, Math.max(0, due - Date.now())));
            if (this.connected) await to.evaluate(value => (globalThis as any).hub2Test.coReceive(value), text).catch(() => {});
        }));
    }
}

export interface Pair {
    /** The host's tabs and the guest's; the first of each is the bridge and is in front. */
    a1: Page; a2: Page; b1: Page; b2: Page;
    /** Those still open, when some were closed. */
    open?: Page[];
    relay: Relay;
}
export const gateOf = (page: Page) => inPage(page, api => api.instance('main').sync!.gateState(), null);
export async function toFront(page: Page, from?: Page): Promise<void> {
    if (from) await inPage(from, api => api.setPageFront(false), null);
    await inPage(page, api => api.setPageFront(true), null);
    await poll(() => gateOf(page), state => state === 'editable', 5000, 'the front tab editable');
}

export async function twoPeople(env: Stage2Environment, t: TestContext, id: string, latency = 40, toolbox?: string): Promise<Pair> {
    const relay = new Relay(latency);
    const [[a1, a2], [b1, b2]] = await Promise.all((['host', 'guest'] as const).map(async side => {
        const context = await env.newContext(t);
        const tabs = [await hubPage(env, context, {urlProjectId: id, toolbox}), await hubPage(env, context, {urlProjectId: id, toolbox})];
        for (const tab of tabs) {
            await tab.exposeFunction('coRelay', (text: string) => relay.carry(tab, text));
            await inPage(tab, (api, arg) => api.coJoin(arg), side);
        }
        await toFront(tabs[0]);
        return tabs;
    }));
    await connect(relay, a1, b1);
    return {a1, a2, b1, b2, relay};
}
export async function connect(relay: Relay, a: Page, b: Page): Promise<void> {
    relay.pair(a, b);
    relay.connected = true;
    // 両方が受けられるようになってから話し始める：hello を落とさない
    await inPage(a, api => api.coBridge(), null);
    await inPage(b, api => api.coBridge(), null);
    await inPage(a, api => { api.coUnbridge(); api.coBridge(); }, null);
    for (const page of [a, b]) await poll(() => inPage(page, api => !!api.coState()?.linked, null), Boolean, 5000, 'the other side answers');
}
export async function own(page: Page, targetName: string): Promise<void> {
    await inPage(page, (api, arg) => api.coTake(arg), targetName);
    await poll(() => inPage(page, (api, arg) => {
        const {sync, target} = api.instance('main');
        const room = api.coState()!;
        return room.owners[sync!.targetKey(target(arg).id)!] === room.side;
    }, targetName), Boolean, 5000, `${targetName} taken`);
}

/** All that should be equal in every tab: the VM's summary and block positions, the drawing order. */
export const everything = (page: Page) => inPage(page, api => {
    const {vm} = api.instance('main');
    const originals = (list: any[]) => list.filter(t => t.isOriginal);
    return {
        summary: api.summary('main'),
        positions: Object.fromEntries(originals(vm.runtime.targets).map(t => [t.getName(), Object.values(t.blocks._blocks as Record<string, any>)
            .filter(b => b.topLevel).map(b => [b.id, Math.round(b.x), Math.round(b.y)]).sort()])),
        layers: originals(vm.runtime.executableTargets).map(t => t.getName())
    };
}, null);
/** The shown workspace has the blocks its VM has. */
export const shownIsVm = (page: Page) => inPage(page, api => {
    const {vm, ws} = api.instance('main');
    return JSON.stringify(ws.getAllBlocks().map((b: any) => b.id).sort()) === JSON.stringify(Object.keys(vm.editingTarget.blocks._blocks).sort());
}, null);

export async function allSame(pair: Pair, timeoutMs = 8000) {
    const pages = pair.open ?? [pair.a1, pair.a2, pair.b1, pair.b2];
    for (const page of pages) await inPage(page, api => api.instance('main').sync!.idle(), null);
    let all: Awaited<ReturnType<typeof everything>>[] = [];
    let since = 0;
    // 一致した後も、遅れて届くものがないか少し見る
    await poll(async () => {
        const rooms = await Promise.all(pages.map(page => inPage(page, api => api.coState()!.waiting, null)));
        all = await Promise.all(pages.map(everything));
        const same = rooms.every(n => n === 0) && all.every(each => isDeepStrictEqual(each, all[0]));
        since = same ? since || Date.now() : 0;
        return since > 0 && Date.now() - since > 200;
    }, Boolean, timeoutMs, 'the tabs the same').catch(error => {
        all.forEach((each, i) => assert.deepEqual(each, all[0], `tab ${i + 1} differs from the first`));
        throw error;
    });
    for (const page of pages) assert.ok(await shownIsVm(page), 'the shown blocks are the VM\'s');
    return all[0];
}

/** Types blocks and values into the shown target for a while: `count` new blocks, each changed and moved. */
export const busy = (page: Page, prefix: string, count: number) => inPage(page, async (api, arg) => {
    const {ws} = api.instance('main');
    const Blockly = (globalThis as any).Blockly;
    for (let i = 0; i < arg.count; i++) {
        const id = `${arg.prefix}${i}`;
        Blockly.Xml.domToWorkspace(Blockly.Xml.textToDom(`<xml><block type="motion_turnright" id="${id}" x="40" y="${200 + i * 60}">` +
            `<value name="DEGREES"><shadow type="math_number" id="${id}-n"><field name="NUM">15</field></shadow></value></block></xml>`), ws);
        await new Promise(resolve => setTimeout(resolve, 7));
        ws.getBlockById(`${id}-n`).setFieldValue(String(100 + i), 'NUM');
        if (i % 3 === 0) ws.getBlockById(id).moveBy(20, 10);
        if (i % 4 === 3) ws.getBlockById(`${arg.prefix}${i - 1}`).dispose();
        await new Promise(resolve => setTimeout(resolve, 7));
    }
}, {prefix, count});
export const show = (page: Page, name: string) => inPage(page, async (api, arg) => {
    const {vm, target} = api.instance('main');
    vm.setEditingTarget(target(arg).id);
    await api.settle();
}, name);
