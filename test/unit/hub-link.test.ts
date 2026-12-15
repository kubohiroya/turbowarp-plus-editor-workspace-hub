// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.3 hub-link（HL-01〜HL-17。HL-18 は hub-link-transpiled.test.ts）。SharedWorker を MessageChannel の FakeHub に、
// 時計・ロック・文書・window を偽物に替え、Node 上で hub-link を動かす。

import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {lockNames, type LinkState, type ProjectEvent, type TabId} from '../../src/types.ts';
import {createHubLink, type HubLink, type HubLinkEnvironment} from '../../src/link/hub-link.ts';
import {createTransferChannel} from '../../src/link/transfer-channel.ts';
import {FakeClock} from '../support/fake-clock.ts';
import {FakeHub} from '../support/fake-hub.ts';
import {FakeLocks} from '../support/fake-locks.ts';
import {fakePage} from '../support/tab-harness.ts';

interface LinkSetup {
    noSharedWorker?: boolean;
    noLocks?: boolean;
    /** Hold every call from the first connection on (a worker that never answers). */
    silentWorker?: boolean;
    log?: string[];
}

function startLink(t: TestContext, setup: LinkSetup = {}) {
    const clock = new FakeClock();
    const hub = new FakeHub({now: () => clock.now(), log: setup.log});
    hub.holdNewConnections = !!setup.silentWorker;
    const locks = new FakeLocks(setup.log);
    const page = fakePage();
    const env: HubLinkEnvironment = {
        SharedWorker: setup.noSharedWorker ? undefined : hub.SharedWorker,
        locks: setup.noLocks ? undefined : locks,
        window: page.window, document: page.document as unknown as HubLinkEnvironment['document'],
        clock, newTabId: () => 'tab-hl' as TabId
    };
    t.after(() => hub.close());
    const link = createHubLink({workerUrl: 'http://editor.test/hub-worker.js', clientVersion: 'test', env});
    t.after(() => link.dispose());
    const states: LinkState[] = [];
    link.onState(state => { states.push(state); });
    return {clock, hub, locks, page, link, states};
}

async function connected(link: HubLink, clock: FakeClock) {
    const state = await link.ready();
    await clock.flush();
    assert.equal(state.kind, 'connected', JSON.stringify(state));
}

const reconnects = (states: LinkState[]) =>
    states.filter((state): state is Extract<LinkState, {kind: 'reconnecting'}> => state.kind === 'reconnecting').map(state => state.reason);

test('HL-01 without SharedWorker the tab works alone (no-shared-worker) and takes no lock', async t => {
    const {link, locks} = startLink(t, {noSharedWorker: true});
    assert.deepEqual(await link.ready(), {kind: 'alone', reason: 'no-shared-worker'});
    assert.deepEqual(locks.requests, []);
});

test('HL-02 without navigator.locks the tab works alone (no-web-locks)', async t => {
    const {link} = startLink(t, {noLocks: true});
    assert.deepEqual(await link.ready(), {kind: 'alone', reason: 'no-web-locks'});
});

test('HL-03 a worker that does not answer: alone (first-connect-timeout) after 5 s, without retrying', async t => {
    const {link, clock, hub} = startLink(t, {silentWorker: true});
    let state: LinkState | undefined;
    void link.ready().then(s => { state = s; });
    await clock.advance(4900);
    assert.equal(state, undefined);
    await clock.advance(200);
    assert.deepEqual(state, {kind: 'alone', reason: 'first-connect-timeout'});
    await clock.advance(30_000);
    assert.equal(hub.connections.length, 1);
    assert.equal(hub.callsOf('hello').length, 1);
});

test('HL-04 another protocol: alone (protocol-mismatch)', async t => {
    const {link, hub} = startLink(t);
    hub.answer('hello', () => ({ok: false, error: {code: 'protocol-mismatch', message: 'protocol mismatch'}}));
    assert.deepEqual(await link.ready(), {kind: 'alone', reason: 'protocol-mismatch'});
});

test('HL-05 the tab lock is requested before hello', async t => {
    const log: string[] = [];
    const {link, clock} = startLink(t, {log});
    await connected(link, clock);
    const lock = log.indexOf(`lock:${lockNames.tab(link.tabId)}`);
    assert.ok(lock >= 0, log.join(' '));
    assert.ok(lock < log.indexOf('call:hello'), log.join(' '));
});

test('HL-06 heartbeats go every second, one at a time', async t => {
    const {link, clock, hub} = startLink(t);
    await connected(link, clock);
    const before = hub.callsOf('heartbeat').length;
    await clock.advance(3000);
    const beats = hub.callsOf('heartbeat').slice(before);
    assert.ok(beats.length >= 3, `${beats.length} heartbeats in 3 s`);
    for (let i = 1; i < beats.length; i++) assert.equal(beats[i].at - beats[i - 1].at, 1000);

    hub.hold(0, 'heartbeat');
    const held = hub.callsOf('heartbeat').length;
    await clock.advance(1000);
    await clock.advance(900);
    assert.equal(hub.callsOf('heartbeat').length - held, 1);
});

test('HL-07 no answer within 2 s: reconnecting (no-answer)', async t => {
    const {link, clock, hub, states} = startLink(t);
    await connected(link, clock);
    hub.hold(0);
    await clock.advance(1000 + 2000 + 100);
    assert.deepEqual(reconnects(states), ['no-answer']);
});

test('HL-08 an answer with another epoch: reconnecting (new-worker)', async t => {
    const {link, clock, hub, states} = startLink(t);
    await connected(link, clock);
    hub.epoch = 'epoch-2' as typeof hub.epoch;
    await clock.advance(1000);
    assert.equal(reconnects(states)[0], 'new-worker');
});

test('HL-09 an answer with known: false: reconnecting (forgotten)', async t => {
    const {link, clock, hub, states} = startLink(t);
    await connected(link, clock);
    hub.forgetOnce();
    await clock.advance(1000);
    assert.equal(reconnects(states)[0], 'forgotten');
});

test('HL-10 the worker\'s error event: reconnecting (worker-error) at once', async t => {
    const {link, clock, hub, states} = startLink(t);
    await connected(link, clock);
    hub.workerError(0);
    await clock.flush();
    assert.equal(reconnects(states)[0], 'worker-error');
});

test('HL-19 a worker that holds its lock: the tab reconnects (worker-gone) as soon as the lock is let go, before any heartbeat fails', async t => {
    const {link, clock, hub, locks, states} = startLink(t);
    let releaseWorker = () => {};
    hub.answer('hello', (call, request) => {
        hub.connections[call.conn].tabId = request.tabId;
        if (call.conn === 0) releaseWorker = locks.hold(lockNames.worker(hub.epoch));
        return {ok: true, protocol: request.protocol, epoch: hub.epoch, workerVersion: 'fake', persistent: true, workerLock: call.conn === 0};
    });
    await connected(link, clock);
    assert.equal(locks.waiting(lockNames.worker(hub.epoch)), 1);
    releaseWorker();
    await clock.flush();
    assert.deepEqual(reconnects(states), ['worker-gone']);
    await clock.flush();
    assert.equal(link.state().kind, 'connected');
    assert.equal(hub.connections.length, 2, 'one new connection, made without waiting for a heartbeat');
});

test('HL-20 after worker-gone a new port that does not answer hello is given up after 250 ms, not the answer timeout', async t => {
    const {link, clock, hub, locks, states} = startLink(t);
    let releaseWorker = () => {};
    hub.answer('hello', (call, request) => {
        // The port made right after the close reaches the closing worker (Firefox): it never answers.
        if (call.conn === 1) return new Promise(() => {});
        hub.connections[call.conn].tabId = request.tabId;
        if (call.conn === 0) releaseWorker = locks.hold(lockNames.worker(hub.epoch));
        return {ok: true, protocol: request.protocol, epoch: hub.epoch, workerVersion: 'fake', persistent: true, workerLock: call.conn === 0};
    });
    await connected(link, clock);
    releaseWorker();
    await clock.flush();
    assert.deepEqual(reconnects(states), ['worker-gone']);
    await clock.advance(249);
    assert.equal(hub.connections.length, 2);
    assert.equal(link.state().kind, 'reconnecting');
    await clock.advance(1);
    await clock.flush();
    assert.equal(hub.connections.length, 3);
    assert.equal(link.state().kind, 'connected');
});

test('HL-11 a late answer from the replaced port is ignored and does not reconnect again', async t => {
    const {link, clock, hub, states} = startLink(t);
    await connected(link, clock);
    hub.hold(0, 'heartbeat');
    await clock.advance(1000 + 2000 + 100);
    await clock.advance(500);
    assert.equal(link.state().kind, 'connected');
    hub.releaseHeld(() => ({epoch: 'epoch-of-nobody', known: false}));
    await clock.advance(3000);
    assert.deepEqual(reconnects(states), ['no-answer']);
    assert.equal(hub.connections.length, 2);
});

test('HL-12 becoming visible sends a heartbeat at once', async t => {
    const {link, clock, hub, page} = startLink(t);
    page.setVisibility('hidden');
    await connected(link, clock);
    await clock.advance(1000);
    await clock.advance(400);
    const before = hub.callsOf('heartbeat').length;
    page.setVisibility('visible');
    await clock.flush();
    const beats = hub.callsOf('heartbeat').slice(before);
    assert.equal(beats.length, 1);
    assert.equal(beats[0].at, clock.now());
    assert.equal((beats[0].args[0] as {visible: boolean}).visible, true);
});

test('HL-13 a commitSave left unanswered by a lost worker is sent once more with the same reqId', async t => {
    const {link, clock, hub} = startLink(t);
    await connected(link, clock);
    hub.hold(0);
    const reqId = link.nextReqId();
    const request = {
        ticket: 'ticket-1', key: 'p:13' as never, recordKey: 'p:13' as never,
        target: {kind: 'download' as const, filename: 'x.sb3'}, baseSaveSeq: 0, reqId
    };
    const answer = link.call('commitSave', request);
    await clock.advance(1000 + 2000 + 1000);
    await clock.advance(2000);
    const resent = hub.callsOf('commitSave', 1);
    assert.equal(resent.length, 1);
    assert.equal((resent[0].args[0] as {reqId: number}).reqId, reqId);
    assert.equal(hub.callsOf('commitSave').length, 2);
    assert.equal((await answer).ok, true);
});

test('HL-14 reconnecting runs hello, openProject with resume, subscribe, then the transfer copy, in that order', async t => {
    const {link, clock, hub} = startLink(t);
    await connected(link, clock);
    const opened = await link.openProject({identity: {urlProjectId: '14'}, loadSeq: 1}, (_events: ProjectEvent[]) => {});
    assert.equal(opened.ok, true);
    const key = opened.ok ? opened.project.key : undefined;
    const channel = createTransferChannel(link, {readCurrentRoute: () => null});
    t.after(() => channel.dispose());
    await clock.flush();
    hub.workerError(0);
    await clock.advance(3000);
    const order = hub.calls.filter(call => call.conn === 1).map(call => call.method);
    const at = (method: string) => order.indexOf(method as never);
    assert.equal(order[0], 'hello', order.join(' '));
    assert.ok(at('openProject') > 0 && at('subscribe') > at('openProject'), order.join(' '));
    const transfer = Math.min(...['transferGet', 'transferSubscribe'].map(at).filter(i => i >= 0));
    assert.ok(Number.isFinite(transfer) && transfer > at('subscribe'), order.join(' '));
    const reopened = hub.callsOf('openProject', 1)[0].args[0] as {resume?: {key: string; baseSaveSeq: number}};
    assert.deepEqual(reopened.resume, {key, baseSaveSeq: 0});
});

test('HL-15 pagehide sends bye without waiting for it', async t => {
    const {link, clock, hub, page} = startLink(t);
    await connected(link, clock);
    hub.hold(0, 'bye');
    page.window.dispatchEvent(new Event('pagehide'));
    await clock.flush();
    // bye is held (never answered): it was still sent, and dispatching pagehide did not wait for it.
    assert.equal(hub.callsOf('bye').length, 1);
});

test('HL-16 pageshow with persisted (back from bfcache) reconnects (pageshow)', async t => {
    const {link, clock, hub, page, states} = startLink(t);
    await connected(link, clock);
    page.window.dispatchEvent(Object.assign(new Event('pageshow'), {persisted: true}));
    await clock.advance(500);
    assert.equal(reconnects(states)[0], 'pageshow');
    assert.equal(hub.callsOf('hello', 1).length, 1);
    assert.equal(link.state().kind, 'connected');
});

test('HL-17 dispose unsubscribes, closes the projects, stops the timers and lets the tab lock go', async t => {
    const {link, clock, hub, locks} = startLink(t);
    await connected(link, clock);
    const opened = await link.openProject({identity: {urlProjectId: '17'}, loadSeq: 1}, () => {});
    assert.equal(opened.ok, true);
    link.dispose();
    await clock.flush();
    assert.equal(hub.callsOf('unsubscribe').length, 1);
    assert.equal(hub.callsOf('closeProject').length, 1);
    assert.equal(clock.pending(), 0);
    assert.equal(locks.held(lockNames.tab(link.tabId)), false);
    assert.deepEqual(link.state(), {kind: 'alone', reason: 'disposed'});
});

test('HL-21 a late identity that moves the project takes the base of where it moved, even when rekeyed arrives before the answer', async t => {
    const {link, clock, hub} = startLink(t);
    await connected(link, clock);
    const opened = await link.openProject({identity: {}, loadSeq: 1}, (_events: ProjectEvent[]) => {});
    assert.equal(opened.ok, true);
    if (!opened.ok) return;
    const provisional = opened.project.key;
    assert.equal(opened.project.baseSaveSeq, 0);
    const target = 'p:known-folder' as typeof provisional;
    // Like the hub: `rekeyed` is sent to every subscriber, this tab included, before the answer comes back.
    hub.answer('updateIdentity', async (_call, key) => {
        hub.emit(key, [{type: 'rekeyed', key, to: target}]);
        await clock.flush();
        return {ok: true, key: target, kind: 'folder', baseSaveSeq: 3, lastSave: null, otherTabs: 0, created: false};
    });
    await clock.flush();
    const moved = await opened.project.updateIdentity({folderHandle: {} as FileSystemDirectoryHandle}, 'late');
    assert.equal(moved.ok, true);
    assert.equal(opened.project.key, target);
    assert.equal(opened.project.baseSaveSeq, 3, 'the base is the moved-to project\'s version, not the provisional 0');
});
