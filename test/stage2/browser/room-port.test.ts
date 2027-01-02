// SPDX-License-Identifier: MPL-2.0
//
// 共同編集のつなぐ側に渡す口の試験（RO、詳細設計 16章）。線は中継で代える。WebRTC・QR コード・画面での
// 試験は turbowarp-plus-editor-co-creation にある。

import {describe, test} from 'node:test';
import assert from 'node:assert/strict';
import type {Page} from 'playwright';
import {Relay, allSame, busy, connect, toFront, type Pair} from './co-harness.ts';
import {hubPage, inPage, options, poll, useStage2Browser} from './harness2.ts';

const environment = useStage2Browser();

describe('the room port', {concurrency: 2}, () => {
test('RO-01 a guest receives the host\'s project over any line, then both edit; a room that ended says so', options('RO-01', 60_000), async t => {
    const relay = new Relay(10);
    const [a, b] = await Promise.all(['ro1', 'ro1b'].map(async id => {
        const page = await hubPage(environment(), await environment().newContext(t), {urlProjectId: id});
        await page.exposeFunction('coRelay', (text: string) => relay.carry(page, text));
        await toFront(page);
        return page;
    }));
    relay.pair(a, b);
    assert.deepEqual(await inPage(b, async api => { const port = api.coPort()!; return [port === api.coPort(), port.state(), await port.replaceable()]; }, null), [true, null, true]);
    await busy(a, 'w', 4);
    await inPage(a, async api => {
        const {vm, target} = api.instance('main');
        await vm.addSprite(api.spriteJson('main', 'Third'));
        vm.renameSprite(target('Third').id, 'Moon');
        await api.settle();
        vm.setEditingTarget(target('Sprite1').id);
        await api.settle();
        await api.coPort()!.idle();
        await api.coHost();
        api.coHandover(false);
    }, null);
    assert.equal(await inPage(a, api => { const {owners} = api.coState()!; return api.coPort()!.targets().every(({key}) => owners[key] === 'host'); }, null), true);
    await inPage(b, api => api.coHandover(true), null);
    await poll(() => inPage(b, api => api.coState()?.side, null), side => side === 'guest', 10_000, 'the guest is in the room');
    await connect(relay, a, b);
    await inPage(a, async api => { const port = api.coPort()!; await port.give(port.targets().find(({name}) => name === 'Moon')!.key, 'guest'); }, null);
    await poll(() => inPage(b, api => { const port = api.coPort()!; return port.state()!.owners[port.targets().find(({name}) => name === 'Moon')!.key]; }, null), owner => owner === 'guest', 5000, 'handed over');
    await inPage(b, async api => { const {vm, target} = api.instance('main'); vm.setEditingTarget(target('Moon').id); await api.settle(); }, null);
    await Promise.all([busy(a, 'x', 4), busy(b, 'y', 4)]);
    const {summary} = await allSame({a1: a, b1: b, open: [a, b], relay} as unknown as Pair);
    assert.ok('w0' in summary.targets[1].blocks && 'x0' in summary.targets[1].blocks && 'y0' in summary.targets[3].blocks);
    assert.equal(await inPage(b, api => api.coPort()!.end(), null), true);
    for (const page of [a, b]) await poll(() => inPage(page, api => api.coState(), null), state => !state, 5000, 'alone again');
    const said = await inPage(a, api => {
        const port = api.coPort()!;
        const hello = JSON.stringify({t: 'hello', received: 0, room: 'gone/1'}), anew = JSON.stringify({t: 'hello', received: 0, room: null});
        return [port.greets(hello), port.greets(JSON.stringify({t: 'ack'})), port.ended(hello), port.ended(anew)];
    }, null);
    assert.deepEqual(said, [true, false, JSON.stringify({t: 'over'}), null]);
});
});
