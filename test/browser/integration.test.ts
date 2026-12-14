// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.9 ブラウザーでの統合（BR-01〜BR-10、ヘッドレス）。本物の SharedWorker（dist/hub-worker.js）と
// comlink を使い、2つ以上のタブで確かめる。ブラウザーは環境変数 BROWSER（chromium・firefox・webkit）。
// 環境の限られる ID は applicability.ts（BR-03・BR-05・BR-06・BR-10）。Electron の分は Q16 で段階1の対象外
// （test/external/electron.todo.test.ts）。

import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import type {TransferEntry} from '../../src/types.ts';
import {call, context, newTabId, poll, useBrowser} from './harness.ts';
import {skipReason} from './applicability.ts';

const environment = useBrowser();
const options = (id: string) => ({skip: skipReason(id, context)});

async function twoTabs(t: TestContext, query?: string) {
    const env = environment();
    const browserContext = await env.newContext(t);
    const a = await env.tab(browserContext, {query});
    const b = await env.tab(browserContext, {query});
    return {env, browserContext, a, b};
}

const connected = (state: unknown): state is {kind: 'connected'; epoch: string} =>
    !!state && (state as {kind: string}).kind === 'connected';

test('BR-01 two tabs of the same origin get the same epoch', options('BR-01'), async t => {
    const {a, b} = await twoTabs(t);
    const sa = await call(a, 'start');
    const sb = await call(b, 'start');
    assert.ok(connected(sa) && connected(sb), JSON.stringify([sa, sb]));
    assert.equal(sa.epoch, sb.epoch);
});

test('BR-02 closing one of two tabs is detected by whichever of bye and the lock comes first, and also by the lock in Chromium and Firefox', options('BR-02'), async t => {
    const {a, b} = await twoTabs(t);
    await call(a, 'start');
    await call(a, 'observe');
    const known = new Set((await call(a, 'diagnostics')).tabs.map(tab => tab.tabId));
    await call(b, 'start');
    const bId = newTabId((await call(a, 'diagnostics')).tabs, known);
    assert.ok(bId);
    await b.close();
    // The first of the signals drops the tab (design 5.3). Which comes first is a race: Firefox sometimes drops the
    // bye a closing page posts on pagehide, and in WebKit the lock can arrive before the bye.
    const first = ['bye', 'lock'];
    const signals = await poll(() => call(a, 'diagnostics').then(d => d.tabSignals.filter(s => s.tabId === bId)),
        list => list.some(s => first.includes(s.via) && s.dropped), 5000, 'bye or the lock dropping the closed tab');
    assert.ok(signals.some(s => first.includes(s.via) && s.dropped));
    if (context.browser !== 'webkit') {
        // The lock arrives after the bye and finds the tab gone (dropped: false), or, when Firefox lost the bye,
        // it is the signal that dropped the tab (dropped: true). Either way the lock saw the close.
        await poll(() => call(a, 'diagnostics').then(d => d.tabSignals.filter(s => s.tabId === bId)),
            list => list.some(s => s.via === 'lock'), 5000, 'the lock signal of the closed tab');
    }
});

test('BR-03 a crashed tab is detected by its lock', options('BR-03'), async t => {
    const {browserContext, a, b} = await twoTabs(t);
    await call(a, 'start');
    await call(a, 'observe');
    const known = new Set((await call(a, 'diagnostics')).tabs.map(tab => tab.tabId));
    await call(b, 'start');
    const bId = newTabId((await call(a, 'diagnostics')).tabs, known);
    assert.ok(bId);
    const cdp = await browserContext.newCDPSession(b);
    // Not awaited: the renderer dies before it answers, and Chromium settles the call only when the page is closed.
    void cdp.send('Page.crash').catch(() => undefined);
    const signals = await poll(() => call(a, 'diagnostics').then(d => d.tabSignals.filter(s => s.tabId === bId)),
        list => list.length > 0, 5000, 'a signal for the crashed tab');
    assert.equal(signals[0].via, 'lock');
});

test('BR-04 the worker stopped through the test hook: both tabs reconnect within 3 s and keep the key and the base', options('BR-04'), async t => {
    const {a, b} = await twoTabs(t);
    const sa = await call(a, 'start');
    await call(b, 'start');
    assert.ok(connected(sa));
    const before = [await call(a, 'load', {urlProjectId: 'br04'}), await call(b, 'load', {urlProjectId: 'br04'})];
    assert.ok(before[0] && before[1] && before[0].key === before[1].key);
    await call(a, 'observe');
    const stoppedAt = Date.now();
    await call(a, 'stopWorker');
    for (const page of [a, b]) {
        await poll(() => call(page, 'state'), state => connected(state) && state.epoch !== sa.epoch,
            3000 - (Date.now() - stoppedAt), 'reconnecting to a new worker');
    }
    assert.deepEqual([await call(a, 'session'), await call(b, 'session')], before);
});

test('BR-05 two tabs on the same file (an OPFS handle): A saves, then B\'s save is a conflict', options('BR-05'), async t => {
    const {a, b} = await twoTabs(t);
    await call(a, 'start');
    await call(b, 'start');
    const [sa, sb] = [await call(a, 'load', {opfsFile: 'br05.sb3'}), await call(b, 'load', {opfsFile: 'br05.sb3'})];
    assert.equal(sa?.key, sb?.key);
    assert.deepEqual(await call(a, 'save'), {ok: true});
    assert.deepEqual(await call(b, 'save'), {ok: false, error: 'AbortError'});
    const shown = await call(b, 'dialogs');
    assert.equal(shown.length, 1);
    assert.match(shown[0], /^confirm:/);
});

test('BR-06 WebKit: closing one of two tabs leaves the other connected and consistent with the worker', options('BR-06'), async t => {
    const {a, b} = await twoTabs(t);
    await call(a, 'start');
    await call(b, 'start');
    const session = await call(a, 'load', {urlProjectId: 'br06'});
    await call(b, 'load', {urlProjectId: 'br06'});
    await b.close();
    await new Promise(resolve => setTimeout(resolve, 3000));
    await poll(() => call(a, 'state'), connected, 3000, 'the remaining tab connected');
    assert.deepEqual(await call(a, 'session'), session);
    await call(a, 'observe');
    const project = (await call(a, 'diagnostics')).projects.find(p => p.key === session?.key);
    assert.ok(project, 'the worker knows the remaining tab\'s project');
    assert.equal(project.openTabs, 1);
});

test('BR-07 a page without SharedWorker opens, saves and transfers alone, as today', options('BR-07'), async t => {
    const env = environment();
    const browserContext = await env.newContext(t);
    const page = await env.tab(browserContext, {noSharedWorker: true});
    assert.deepEqual(await call(page, 'start'), {kind: 'alone', reason: 'no-shared-worker'});
    await call(page, 'load', {urlProjectId: 'br07'});
    assert.deepEqual(await call(page, 'save', 'download'), {ok: true});
    assert.deepEqual(await call(page, 'dialogs'), []);
    assert.equal(await call(page, 'clipboardAvailable'), false);
});

test('BR-08 a script copied in A arrives in B; without SharedWorker the shared clipboard steps aside for the current route', options('BR-08'), async t => {
    const {env, browserContext, a, b} = await twoTabs(t);
    await call(a, 'start');
    await call(b, 'start');
    const entry: TransferEntry = {time: Date.now(), script: {format: 'turbowarp-script', version: 1, blocks: [], variables: [], extensionURLs: {}}};
    await call(a, 'clipboardPut', entry);
    await poll(() => call(b, 'clipboardLatest'), latest => JSON.stringify(latest) === JSON.stringify(entry), 2000, 'the entry in B');
    // Without SharedWorker there is no shared clipboard: script-transfer keeps its current route (TR-07 there).
    const alone = await env.tab(browserContext, {noSharedWorker: true});
    await call(alone, 'start');
    assert.equal(await call(alone, 'clipboardAvailable'), false);
});

test('BR-09 a background tab whose heartbeats stop (imitated) is dropped, then reconnects as forgotten and is back', options('BR-09'), async t => {
    const {a, b} = await twoTabs(t, 'tabTimeoutMs=3000&sweepMs=200');
    await call(a, 'start');
    await call(a, 'observe');
    const known = new Set((await call(a, 'diagnostics')).tabs.map(tab => tab.tabId));
    await call(b, 'start');
    const bId = newTabId((await call(a, 'diagnostics')).tabs, known);
    assert.ok(bId);
    const session = await call(b, 'load', {urlProjectId: 'br09'});
    await call(b, 'pauseHeartbeats');
    await poll(() => call(a, 'diagnostics'), d => d.tabSignals.some(s => s.tabId === bId && s.via === 'silence' && s.dropped),
        8000, 'the silent tab dropped');
    await call(b, 'resumeHeartbeats');
    // The tab registers again (hello) and then reopens its project (openProject with resume): wait for both.
    const back = await poll(() => call(a, 'diagnostics'),
        d => d.tabs.some(tab => tab.tabId === bId) && d.projects.some(p => p.key === session?.key && p.openTabs >= 1),
        5000, 'the tab registered again with its project');
    assert.ok(back.projects.some(p => p.key === session?.key && p.openTabs >= 1));
    assert.deepEqual(await call(b, 'session'), session);
});

test('BR-10 the worker keeps handles in memory: after a restart the reconnected tabs bring them back, so a third tab on the same file gets the same key', options('BR-10'), async t => {
    const {env, browserContext, a, b} = await twoTabs(t);
    const sa0 = await call(a, 'start');
    await call(b, 'start');
    assert.ok(connected(sa0));
    const sa = await call(a, 'load', {opfsFile: 'br10.sb3'});
    const sb = await call(b, 'load', {opfsFile: 'br10.sb3'});
    assert.ok(sa && sb);
    assert.equal(sb.key, sa.key);
    assert.equal(sa.kind, 'file');
    await call(a, 'observe');
    await call(a, 'stopWorker');
    for (const page of [a, b]) {
        await poll(() => call(page, 'state'), state => connected(state) && state.epoch !== sa0.epoch, 3000, 'reconnecting to a new worker');
    }
    const c = await env.tab(browserContext);
    await call(c, 'start');
    const sc = await call(c, 'load', {opfsFile: 'br10.sb3'});
    assert.equal(sc?.key, sa.key);
});
