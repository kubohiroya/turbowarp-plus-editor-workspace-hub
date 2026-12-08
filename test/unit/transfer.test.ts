// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.7 転送（TR-01〜TR-04、workspace-hub の分）。TR-05〜TR-09 は script-transfer の試験で、
// ここでは test/external/script-transfer.todo.test.ts に todo として記録する。
// 今は骨組みの NotImplementedError で失敗する（#990）。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {TransferEntry} from '../../src/types.ts';
import {sharedScriptClipboard} from '../../src/index.ts';
import {CURRENT_ROUTE_KEY} from '../../src/link/transfer-channel.ts';
import {startTab} from '../support/tab-harness.ts';

const entry = (time: number): TransferEntry => ({time, script: {format: 'turbowarp-script', version: 1, blocks: [], variables: [], extensionURLs: {}}});

test('TR-01 a tab that works alone has no shared clipboard', async t => {
    const tab = await startTab(t, {noSharedWorker: true});
    assert.equal(sharedScriptClipboard(tab.page.document), undefined);
});

test('TR-02 put sends transferPut and latest() has the new value at once', async t => {
    const tab = await startTab(t);
    const clipboard = sharedScriptClipboard(tab.page.document);
    assert.ok(clipboard);
    assert.equal(clipboard.available(), true);
    const put = clipboard.put(entry(100));
    assert.deepEqual(clipboard.latest(), entry(100));
    await put;
    const [call] = tab.hub.callsOf('transferPut');
    assert.deepEqual(call.args[0], entry(100));
    assert.equal(typeof call.args[1], 'number');
});

test('TR-03 another tab\'s put arrives through the subscription and becomes latest()', async t => {
    const tab = await startTab(t);
    const clipboard = sharedScriptClipboard(tab.page.document);
    assert.ok(clipboard);
    await tab.clock.flush();
    const heard: TransferEntry[] = [];
    clipboard.subscribe(value => { heard.push(value); });
    tab.hub.emitTransfer(entry(200));
    await tab.clock.flush();
    assert.deepEqual(clipboard.latest(), entry(200));
    assert.deepEqual(heard, [entry(200)]);
});

test('TR-04 on reconnect the newer of the current route and the hub wins: route newer is sent, hub newer replaces the copy', async t => {
    // The current route (localStorage) got a newer entry while the hub did not.
    const tab = await startTab(t);
    tab.hub.setTransfer(entry(100));
    const clipboard = sharedScriptClipboard(tab.page.document);
    assert.ok(clipboard);
    await tab.clock.flush();
    tab.page.window.localStorage.setItem(CURRENT_ROUTE_KEY, JSON.stringify(entry(300)));
    const putsBefore = tab.hub.callsOf('transferPut').length;
    tab.hub.workerError(0);
    await tab.clock.advance(3000);
    const sent = tab.hub.callsOf('transferPut').slice(putsBefore).map(call => (call.args[0] as TransferEntry).time);
    assert.deepEqual(sent, [300]);
    assert.equal(clipboard.latest()?.time, 300);

    // The hub got a newer entry the copy missed.
    const other = await startTab(t);
    const otherClipboard = sharedScriptClipboard(other.page.document);
    assert.ok(otherClipboard);
    await other.clock.flush();
    other.page.window.localStorage.setItem(CURRENT_ROUTE_KEY, JSON.stringify(entry(100)));
    other.hub.setTransfer(entry(500));
    other.hub.workerError(0);
    await other.clock.advance(3000);
    assert.equal(otherClipboard.latest()?.time, 500);
    assert.ok(other.hub.callsOf('transferPut').every(call => (call.args[0] as TransferEntry).time !== 100));
});
