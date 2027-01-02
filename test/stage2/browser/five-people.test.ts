// SPDX-License-Identifier: MPL-2.0
//
// 5人での共同編集の試験（CO-27、詳細設計 16章）。全員がホストとだけ、別々の線でつながる。線は遅れのある中継で代える。

import {describe, test} from 'node:test';
import assert from 'node:assert/strict';
import type {Page} from 'playwright';
import {allSame, busy, show, toFront, type Pair} from './co-harness.ts';
import {hubPage, inPage, options, poll, useStage2Browser} from './harness2.ts';

const environment = useStage2Browser();
const PEOPLE = ['host', 'guest', 'guest2', 'guest3', 'guest4'] as const;
const LATENCY = 20;

describe('five people', () => {
test('CO-27 five people, each on a sprite of their own, edit at once and have the same project; one leaves and the others go on', options('CO-27', 120_000), async t => {
    const env = environment();
    const pages = await Promise.all(PEOPLE.map(async (_, i) => {
        const page = await hubPage(env, await env.newContext(t), {urlProjectId: `five${i}`});
        await toFront(page);
        return page;
    }));
    const [host, ...guests] = pages;
    // 線ごとに、順番どおりに遅れて届ける
    const tails = new Map<string, Promise<void>>();
    const carry = (to: Page, text: string, line: number, way: string) => {
        tails.set(way, (tails.get(way) ?? Promise.resolve()).then(async () => {
            await new Promise(resolve => setTimeout(resolve, LATENCY));
            await to.evaluate(([value, each]) => (globalThis as any).hub2Test.coLineReceive(value, each), [text, line] as const).catch(() => {});
        }));
    };
    await host.exposeFunction('coRelay', (text: string, line: number) => carry(guests[line], text, line, `to${line}`));
    await Promise.all(guests.map((guest, line) => guest.exposeFunction('coRelay', (text: string) => carry(host, text, line, `from${line}`))));
    await inPage(host, api => api.coHost(), null);
    for (const [line, guest] of guests.entries()) {
        await inPage(host, (api, arg) => api.coLine(arg), line);
        await inPage(guest, (api, arg) => api.coLine(arg), line);
        await poll(() => inPage(guest, api => api.coState()?.linked, null), Boolean, 10_000, `guest ${line + 1} is in the room`);
        // 先に来た人は、後の人が来る間も編集している
        assert.equal(await inPage(guest, api => api.coState()!.me, null), PEOPLE[line + 1]);
    }
    for (const page of pages) await poll(() => inPage(page, api => api.coState()!.people.filter(each => each.linked).length, null), count => count === 4, 5000, 'everybody sees the four others');

    // 全員が同時に、同じ名前のスプライトを足す
    await Promise.all(pages.map(page => inPage(page, async api => { await api.instance('main').vm.addSprite(api.spriteJson('main', 'Cat')); await api.settle(); }, null)));
    const names = ['Cat', 'Cat2', 'Cat3', 'Cat4', 'Cat5'];
    await poll(() => inPage(host, api => api.coPort()!.targets().length, null), count => count === 8, 10_000, 'five sprites more');
    const mine = (page: Page) => inPage(page, api => {
        const {owners, me} = api.coState()!;
        return api.coPort()!.targets().filter(({key, name}) => owners[key] === me && name.startsWith('Cat')).map(({name}) => name);
    }, null);
    const own = await Promise.all(pages.map(mine));
    assert.deepEqual(own.flat().sort(), names);
    await Promise.all(pages.map(async (page, i) => {
        await show(page, own[i][0]);
        await busy(page, `p${i}-`, 8);
    }));
    const all = {open: pages} as unknown as Pair;
    const {summary} = await allSame(all, 20_000);
    for (const i of PEOPLE.keys()) assert.ok(summary.targets.some((target: {blocks: object}) => `p${i}-0` in target.blocks), `the blocks of person ${i + 1}`);

    // 参加者から参加者へ渡す
    await inPage(guests[0], async (api, name) => { const port = api.coPort()!; await port.give(port.targets().find(each => each.name === name)!.key, 'guest4'); }, own[1][0]);
    await poll(() => mine(guests[3]), list => list.length === 2, 5000, 'handed from a guest to a guest');
    await show(guests[3], own[1][0]);
    await busy(guests[3], 'given-', 4);
    await allSame(all, 20_000);

    // 1人が抜けても、残りは続く
    assert.equal(await inPage(guests[1], api => api.coPort()!.end(), null), true);
    await poll(() => inPage(guests[1], api => api.coState(), null), state => !state, 5000, 'alone again');
    const rest = pages.filter(page => page !== guests[1]);
    for (const page of rest) await poll(() => inPage(page, api => api.coState()!.people.length, null), count => count === 3, 5000, 'four are left');
    await Promise.all([busy(host, 'after-h', 3), busy(guests[2], 'after-g', 3)]);
    await allSame({open: rest} as unknown as Pair, 20_000);
});
});
