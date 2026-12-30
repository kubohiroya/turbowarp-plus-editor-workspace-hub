// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.1 hub-core（HC-01〜HC-39）。hub-core を偽物の時計・ロック・保存で Node 上で動かす。
// タブはポートの API を直接呼ぶ（comlink を通したときの聞き手の形は fake-listener が模す）。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {IDBFactory} from 'fake-indexeddb';
import {HUB_PROTOCOL, lockNames, type ProjectEvent, type ProjectKey, type TransferEntry} from '../../src/types.ts';
import {createPortApi, MAX_TRANSFER_BYTES} from '../../src/worker/hub-core.ts';
import {createMemoryStorage, openHubStorage, type HubStorage} from '../../src/worker/storage.ts';
import type {FakeClock} from '../support/fake-clock.ts';
import {downloadTarget, failed, handleTarget, ok, startHub, transferListener} from '../support/hub-harness.ts';
import {fakeFileHandle, fakeFolderHandle} from '../support/fake-handles.ts';
import {fakeListener} from '../support/fake-listener.ts';
import {within} from '../support/flush.ts';

const F = '/projects/F.sb3';
const G = '/projects/G.sb3';
const eventsOf = (calls: ProjectEvent[][], type: ProjectEvent['type']) => calls.flat().filter(e => e.type === type);
const entry = (time: number, script: unknown = {format: 'turbowarp-script', time}): TransferEntry => ({time, script});

test('HC-01 hello from a new tab returns the epoch, registers the tab and waits for its tab lock once', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const hello = ok(a.hello);
    assert.equal(hello.protocol, HUB_PROTOCOL);
    assert.equal(hello.epoch, h.core.epoch);
    assert.ok(h.core.diagnostics().tabs.some(tab => tab.tabId === a.tabId));
    assert.equal(h.locks.requests.filter(name => name === lockNames.tab(a.tabId)).length, 1);
    assert.equal(h.locks.waiting(lockNames.tab(a.tabId)), 1);
});

test('HC-02 a second hello of a registered tab to the same worker does not wait for the lock again', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const again = await a.reconnect();
    assert.equal(ok(again.hello).epoch, h.core.epoch);
    assert.equal(h.locks.requests.filter(name => name === lockNames.tab(a.tabId)).length, 1);
    assert.equal(h.core.diagnostics().tabs.filter(tab => tab.tabId === a.tabId).length, 1);
    assert.deepEqual(h.core.diagnostics().tabSignals, []);
});

test('HC-03 hello with another protocol answers protocol-mismatch', async t => {
    const h = await startHub(t);
    const a = await h.tab({protocol: HUB_PROTOCOL + 1});
    failed(a.hello, 'protocol-mismatch');
    assert.ok(!h.core.diagnostics().tabs.some(tab => tab.tabId === a.tabId));
});

test('HC-04 openProject on a port that has not said hello answers not-registered', async t => {
    const h = await startHub(t);
    const api = createPortApi(h.core);
    failed(await api.openProject({identity: {urlProjectId: '123'}, loadSeq: 1}), 'not-registered');
});

test('HC-05 heartbeat updates the last beat time and answers {epoch, known: true}', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    await h.clock.advance(500);
    const answer = a.api.heartbeat({tabId: a.tabId, visible: true});
    assert.deepEqual(answer, {epoch: h.core.epoch, known: true});
    assert.equal(h.core.diagnostics().tabs.find(tab => tab.tabId === a.tabId)?.lastBeatAt, h.clock.now());
});

test('HC-06 bye drops the tab, releases its subscription and sends tabs to the remaining tab', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({urlProjectId: '6'});
    await b.open({urlProjectId: '6'});
    const la = await a.subscribe(key);
    const lb = await b.subscribe(key);
    a.api.bye();
    await h.clock.flush();
    const signals = h.core.diagnostics().tabSignals.filter(s => s.tabId === a.tabId);
    assert.deepEqual(signals.map(s => [s.via, s.dropped]), [['bye', true]]);
    assert.equal(la.released(), 1);
    assert.equal(lb.released(), 0);
    assert.deepEqual(eventsOf(lb.calls, 'tabs').at(-1), {type: 'tabs', key, openTabs: 1});
});

test('HC-07 the tab lock being granted (the tab ended) drops the tab via lock', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    a.releaseLock();
    await h.clock.flush();
    const signals = h.core.diagnostics().tabSignals.filter(s => s.tabId === a.tabId);
    assert.deepEqual(signals.map(s => [s.via, s.dropped]), [['lock', true]]);
    assert.ok(!h.core.diagnostics().tabs.some(tab => tab.tabId === a.tabId));
});

test('HC-08 30 seconds without a heartbeat drops the tab via silence; a later heartbeat answers known: false', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    await h.clock.advance(31_000);
    const signals = h.core.diagnostics().tabSignals.filter(s => s.tabId === a.tabId);
    assert.deepEqual(signals.map(s => [s.via, s.dropped]), [['silence', true]]);
    assert.deepEqual(a.api.heartbeat({tabId: a.tabId, visible: true}), {epoch: h.core.epoch, known: false});
});

test('HC-09 a lock signal after bye is recorded but does not drop the tab twice', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({urlProjectId: '9'});
    await b.open({urlProjectId: '9'});
    const lb = await b.subscribe(key);
    a.api.bye();
    await h.clock.flush();
    a.releaseLock();
    await h.clock.flush();
    const signals = h.core.diagnostics().tabSignals.filter(s => s.tabId === a.tabId);
    assert.deepEqual(signals.map(s => [s.via, s.dropped]), [['bye', true], ['lock', false]]);
    assert.equal(eventsOf(lb.calls, 'tabs').length, 1);
});

test('HC-10 dropping a tab removes its save ticket so another tab can begin a save', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key: ka} = await a.open({fileHandle: fakeFileHandle(F)});
    const {key: kb} = await b.open({fileHandle: fakeFileHandle(F)});
    ok(await a.api.beginSave({key: ka, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: a.reqId()}));
    a.api.bye();
    await h.clock.flush();
    const begun = ok(await b.api.beginSave({key: kb, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: b.reqId()}));
    assert.equal(typeof begun.ticket, 'string');
});

test('HC-11 an identity without material makes a new project every time', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const first = await a.open({});
    const second = await a.open({});
    assert.equal(first.created, true);
    assert.equal(second.created, true);
    assert.equal(first.kind, 'none');
    assert.equal(second.kind, 'none');
    assert.notEqual(first.key, second.key);
    assert.match(first.key, /^p:/);
});

test('HC-12 another handle of the same file (isSameEntry) opens the same project at the current version', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const opened = await a.open({fileHandle: fakeFileHandle(F)}, {title: 'A'});
    await a.save(opened.key, 0, handleTarget(fakeFileHandle(F)), 'A');
    const other = await b.open({fileHandle: fakeFileHandle(F)});
    assert.equal(other.key, opened.key);
    assert.equal(other.kind, 'file');
    assert.equal(other.created, false);
    assert.equal(other.baseSaveSeq, 1);
    assert.equal(other.otherTabs, 1);
});

test('HC-13 an identity with a file and a folder matches by the file, not a record that only shares the folder', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const folderOnly = await a.open({folderHandle: fakeFolderHandle('/work')});
    const both = await b.open({fileHandle: fakeFileHandle('/work/F.sb3'), folderHandle: fakeFolderHandle('/work')});
    assert.notEqual(both.key, folderOnly.key);
    assert.equal(both.kind, 'file');
    assert.equal(both.created, true);
});

test('HC-14 two identities with only the same URL project id open the same project', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const first = await a.open({urlProjectId: '1234'});
    const second = await b.open({urlProjectId: '1234'});
    assert.equal(first.kind, 'url');
    assert.equal(second.key, first.key);
});

test('HC-15 after the worker is replaced, openProject with resume keeps the key and the resumed base', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const opened = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    await b.save(opened.key, 0, handleTarget(fakeFileHandle(F)));
    const h2 = await h.restart();
    const a2 = await a.reconnect(h2);
    const resumed = await a2.open({fileHandle: fakeFileHandle(F)}, {resume: {key: opened.key, baseSaveSeq: 0}});
    assert.equal(resumed.key, opened.key);
    assert.equal(resumed.baseSaveSeq, 0);
    assert.equal(resumed.created, false);
});

test('HC-16 updateIdentity late moves a provisional key to the matching file, deletes it and sends rekeyed', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const file = await a.open({fileHandle: fakeFileHandle(F)});
    await a.save(file.key, 0, handleTarget(fakeFileHandle(F)));
    const provisional = await b.open({});
    const lb = await b.subscribe(provisional.key);
    const moved = ok(await b.api.updateIdentity(provisional.key, {fileHandle: fakeFileHandle(F)}, 'late'));
    assert.equal(moved.key, file.key);
    assert.equal(moved.baseSaveSeq, 1);
    assert.deepEqual(eventsOf(lb.calls, 'rekeyed'), [{type: 'rekeyed', key: provisional.key, to: file.key}]);
    assert.ok(!h.core.diagnostics().projects.some(p => p.key === provisional.key));
    assert.equal(await h.storage.getProject(provisional.key), undefined);
});

test('HC-17 closeProject by the last tab stores lastClosedAt', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const {key} = await a.open({urlProjectId: '17'});
    await h.clock.advance(1000);
    a.api.heartbeat({tabId: a.tabId, visible: true});
    await a.api.closeProject(key);
    assert.equal((await h.storage.getProject(key))?.lastClosedAt, h.clock.now());
});

test('HC-18 beginSave to the current file with base equal to the version returns a ticket', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    const begun = ok(await a.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: a.reqId()}));
    assert.equal(typeof begun.ticket, 'string');
    assert.equal(begun.recordKey, key);
});

test('HC-19 beginSave with a base older than another tab\'s save answers save-conflict with who, when and title', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)}, {title: 'A'});
    await b.open({fileHandle: fakeFileHandle(F)}, {title: 'B title'});
    await h.clock.advance(250);
    const savedAt = h.clock.now();
    await b.save(key, 0, handleTarget(fakeFileHandle(F)), 'B title');
    const error = failed(await a.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: a.reqId()}), 'save-conflict');
    assert.deepEqual(error.detail, {savedBy: b.tabId, savedAt, savedTitle: 'B title', savedByOpen: true});
});

test('HC-20 in the HC-19 state, beginSave with force returns a ticket', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    await b.save(key, 0, handleTarget(fakeFileHandle(F)));
    const begun = ok(await a.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: a.reqId(), force: true}));
    assert.equal(typeof begun.ticket, 'string');
});

test('HC-21 while another live tab holds a ticket beginSave answers save-busy; after that tab is gone it returns a ticket', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    ok(await a.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: a.reqId()}));
    failed(await b.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: b.reqId()}), 'save-busy');
    a.releaseLock();
    await h.clock.flush();
    const begun = ok(await b.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: b.reqId()}));
    assert.equal(typeof begun.ticket, 'string');
});

test('HC-22 two minutes after a ticket was issued, another tab\'s beginSave returns a ticket', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    ok(await a.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: a.reqId()}));
    await h.advanceWithBeats(120_000 + 1000, [a, b]);
    const begun = ok(await b.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: b.reqId()}));
    assert.equal(typeof begun.ticket, 'string');
});

test('HC-23 commitSave advances the version by one, answers after storing, sends saved to other subscribers, and still answers ok when IndexedDB fails', async t => {
    const order: string[] = [];
    let failing = false;
    const logs: string[] = [];
    const h = await startHub(t, {storage: clock => spyStorage(failingStorage(clockStorage(clock), () => failing), order),
        log: entry => { if (entry.level === 'warn') logs.push(entry.message); }});
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    const lb = await b.subscribe(key);
    const begun = ok(await a.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: a.reqId()}));
    const committed = ok(await a.api.commitSave({
        ticket: begun.ticket, key, recordKey: begun.recordKey, target: handleTarget(fakeFileHandle(F)), baseSaveSeq: 0, reqId: a.reqId(), title: 'A'
    }));
    order.push('answer');
    assert.equal(committed.mark?.saveSeq, 1);
    assert.equal(committed.mark?.tabId, a.tabId);
    assert.ok(order.indexOf(`stored:${key}:1`) >= 0 && order.indexOf(`stored:${key}:1`) < order.indexOf('answer'), order.join(' '));
    await h.clock.flush();
    assert.deepEqual(eventsOf(lb.calls, 'saved'), [{type: 'saved', key, mark: committed.mark}]);
    assert.equal(h.core.diagnostics().projects.find(p => p.key === key)?.saveSeq, 1);
    // IndexedDB fails: the file is already written, so the hub still advances, answers ok and logs it (4.4).
    failing = true;
    const target = handleTarget(fakeFileHandle(F));
    const again = ok(await a.api.beginSave({key, baseSaveSeq: 1, target, reqId: a.reqId()}));
    const kept = ok(await a.api.commitSave({ticket: again.ticket, key, recordKey: again.recordKey, target, baseSaveSeq: 1, reqId: a.reqId()}));
    assert.equal(kept.mark?.saveSeq, 2);
    assert.equal(h.core.diagnostics().projects.find(p => p.key === key)?.saveSeq, 2);
    assert.ok(logs.some(message => /storing project/.test(message)), logs.join(' | '));
});

test('HC-24 commitSave sent again with the same reqId advances the version once and returns the first answer', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    const target = handleTarget(fakeFileHandle(F));
    const begun = ok(await a.api.beginSave({key, baseSaveSeq: 0, target, reqId: a.reqId()}));
    const request = {ticket: begun.ticket, key, recordKey: begun.recordKey, target, baseSaveSeq: 0, reqId: a.reqId()};
    const first = await a.api.commitSave(request);
    const second = await a.api.commitSave(request);
    assert.deepEqual(second, first);
    assert.equal(h.core.diagnostics().projects.find(p => p.key === key)?.saveSeq, 1);
});

test('HC-25 commitSave without a ticket (the worker was replaced) at the current base is recorded', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    const target = handleTarget(fakeFileHandle(F));
    const begun = ok(await a.api.beginSave({key, baseSaveSeq: 0, target, reqId: a.reqId()}));
    const h2 = await h.restart();
    const a2 = await a.reconnect(h2);
    await a2.open({fileHandle: fakeFileHandle(F)}, {resume: {key, baseSaveSeq: 0}});
    const committed = ok(await a2.api.commitSave({ticket: begun.ticket, key, recordKey: key, target, baseSaveSeq: 0, reqId: a2.reqId()}));
    assert.equal(committed.mark?.saveSeq, 1);
    assert.ok(!committed.mark?.overwroteNewer);
    assert.equal(h2.core.diagnostics().projects.find(p => p.key === key)?.saveSeq, 1);
});

test('HC-26 commitSave without a ticket and with an old base is recorded with overwroteNewer and sends saved', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    const lb = await b.subscribe(key);
    await b.save(key, 0, handleTarget(fakeFileHandle(F)));
    const committed = ok(await a.api.commitSave({
        ticket: 'ticket-of-a-lost-worker', key, recordKey: key, target: handleTarget(fakeFileHandle(F)), baseSaveSeq: 0, reqId: a.reqId()
    }));
    assert.equal(committed.mark?.saveSeq, 2);
    assert.equal(committed.mark?.overwroteNewer, true);
    await h.clock.flush();
    assert.ok(eventsOf(lb.calls, 'saved').some(e => e.type === 'saved' && e.mark.saveSeq === 2 && e.mark.overwroteNewer === true));
});

test('HC-27 a save to a download is not checked or recorded: the ticket is null', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    await b.save(key, 0, handleTarget(fakeFileHandle(F)));
    const projects = h.core.diagnostics().projects.length;
    const begun = ok(await a.api.beginSave({key, baseSaveSeq: 0, target: downloadTarget(), reqId: a.reqId()}));
    assert.equal(begun.ticket, null);
    assert.equal(begun.recordKey, null);
    const committed = ok(await a.api.commitSave({ticket: null, key, recordKey: null, target: downloadTarget(), baseSaveSeq: 0, reqId: a.reqId()}));
    assert.equal(committed.mark, null);
    assert.equal(h.core.diagnostics().projects.find(p => p.key === key)?.saveSeq, 1);
    assert.equal(h.core.diagnostics().projects.length, projects);
});

test('HC-28 a save to another file no tab has open is not checked; it records on that file\'s project only', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    await b.save(key, 0, handleTarget(fakeFileHandle(F)));
    const target = handleTarget(fakeFileHandle(G));
    const begun = ok(await a.api.beginSave({key, baseSaveSeq: 0, target, reqId: a.reqId()}));
    assert.ok(begun.recordKey && begun.recordKey !== key);
    const committed = ok(await a.api.commitSave({ticket: begun.ticket, key, recordKey: begun.recordKey, target, baseSaveSeq: 0, reqId: a.reqId()}));
    assert.equal(committed.mark?.saveSeq, 1);
    const projects = h.core.diagnostics().projects;
    assert.equal(projects.find(p => p.key === begun.recordKey)?.saveSeq, 1);
    assert.equal(projects.find(p => p.key === key)?.saveSeq, 1);
});

test('HC-29 a save to a file another tab has open answers target-open-elsewhere', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(G)});
    failed(await a.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(G)), reqId: a.reqId()}), 'target-open-elsewhere');
});

test('HC-30 abortSave removes the ticket and leaves the version as it was', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    const begun = ok(await a.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: a.reqId()}));
    await a.api.abortSave(begun.ticket!);
    assert.equal(h.core.diagnostics().projects.find(p => p.key === key)?.saveSeq, 0);
    ok(await b.api.beginSave({key, baseSaveSeq: 0, target: handleTarget(fakeFileHandle(F)), reqId: b.reqId()}));
});

test('HC-31 subscribing to the same project again releases the first listener and sends only to the new one', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    const first = await a.subscribe(key);
    const second = await a.subscribe(key);
    assert.equal(first.released(), 1);
    await b.save(key, 0, handleTarget(fakeFileHandle(F)));
    await h.clock.flush();
    assert.equal(eventsOf(first.calls, 'saved').length, 0);
    assert.equal(eventsOf(second.calls, 'saved').length, 1);
});

test('HC-32 unsubscribe releases the listener and nothing is sent to it afterwards', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    const listener = fakeListener<ProjectEvent[]>();
    const {id} = ok(await a.api.subscribe(key, listener.fn as never));
    await a.api.unsubscribe(id);
    assert.equal(listener.released(), 1);
    await b.save(key, 0, handleTarget(fakeFileHandle(F)));
    await h.clock.flush();
    assert.equal(listener.calls.length, 0);
});

test('HC-33 a listener that rejects does not stop the others or the answer', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const c = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    await c.open({fileHandle: fakeFileHandle(F)});
    await b.subscribe(key, fakeListener<ProjectEvent[]>('reject'));
    const lc = await c.subscribe(key);
    const saved = await a.save(key, 0, handleTarget(fakeFileHandle(F)));
    assert.equal(saved.saveSeq, 1);
    await h.clock.flush();
    assert.equal(eventsOf(lc.calls, 'saved').length, 1);
});

test('HC-34 commitSave answers without waiting for a listener that never answers', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    const lb = await b.subscribe(key, fakeListener<ProjectEvent[]>('never'));
    const saved = await within(a.save(key, 0, handleTarget(fakeFileHandle(F))), 1000, 'commitSave');
    assert.equal(saved.saveSeq, 1);
    assert.equal(eventsOf(lb.calls, 'saved').length, 1);
});

test('HC-35 a newer transferPut is stored and sent to the other tabs\' listeners', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    ok(await a.api.transferPut(entry(100), a.reqId()));
    const la = transferListener();
    const lb = transferListener();
    ok(await a.api.transferSubscribe(la.remote));
    ok(await b.api.transferSubscribe(lb.remote));
    const put = ok(await a.api.transferPut(entry(200), a.reqId()));
    assert.equal(put.persisted, true);
    assert.deepEqual(await b.api.transferGet(), entry(200));
    await h.clock.flush();
    assert.deepEqual(lb.calls, [entry(200)]);
    assert.deepEqual(la.calls, []);
});

test('HC-36 a transferPut with an older time does not replace the record', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    ok(await a.api.transferPut(entry(200), a.reqId()));
    await a.api.transferPut(entry(100), a.reqId());
    assert.deepEqual(await a.api.transferGet(), entry(200));
});

test('HC-37 a transferPut over the size limit answers too-large', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    failed(await a.api.transferPut(entry(1, 'x'.repeat(MAX_TRANSFER_BYTES + 1)), a.reqId()), 'too-large');
    assert.equal(await a.api.transferGet(), null);
});

test('HC-38 after the worker is replaced, transferGet returns the stored transfer from IndexedDB', async t => {
    const factory = new IDBFactory();
    const open = (now: () => number) => openHubStorage({indexedDB: factory, now, workerVersion: 'test'});
    const h = await startHub(t, {storage: clock => open(() => clock.now())});
    const a = await h.tab();
    ok(await a.api.transferPut(entry(300), a.reqId()));
    h.storage.close();
    const h2 = await h.restart({storage: await open(() => h.clock.now())});
    const a2 = await a.reconnect(h2);
    assert.deepEqual(await a2.api.transferGet(), entry(300));
});

test('HC-40 the worker holds its own lock from start until it stops and says so in hello', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    assert.equal(ok(a.hello).workerLock, true);
    assert.ok(h.locks.held(lockNames.worker(h.core.epoch)));
    h.core.stop();
    await h.clock.flush();
    assert.equal(h.locks.held(lockNames.worker(h.core.epoch)), false);
});

test('HC-39 a transferPut sent again with the same reqId is not sent twice', async t => {
    const h = await startHub(t);
    const a = await h.tab();
    const b = await h.tab();
    const lb = transferListener();
    ok(await b.api.transferSubscribe(lb.remote));
    const reqId = a.reqId();
    const first = await a.api.transferPut(entry(400), reqId);
    const second = await a.api.transferPut(entry(400), reqId);
    assert.deepEqual(second, first);
    await h.clock.flush();
    assert.equal(lb.calls.length, 1);
});

/* ------------------------------------------------------------------------------------------------ */

function clockStorage(clock: FakeClock): HubStorage {
    return createMemoryStorage({now: () => clock.now()});
}

/** Records when each project write has landed, as `stored:<key>:<saveSeq>`. */
function spyStorage(inner: HubStorage, order: string[]): HubStorage {
    const putProject: HubStorage['putProject'] = async record => {
        const result = await inner.putProject(record);
        order.push(`stored:${record.key as ProjectKey}:${record.saveSeq}`);
        return result;
    };
    return new Proxy(inner, {
        get(target, property) {
            if (property === 'putProject') return putProject;
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
}

function failingStorage(inner: HubStorage, failing: () => boolean): HubStorage {
    const putProject: HubStorage['putProject'] = async record =>
        failing() ? {ok: false, error: {code: 'storage-failed', message: 'IndexedDB failed'}} : inner.putProject(record);
    return new Proxy(inner, {
        get(target, property) {
            if (property === 'putProject') return putProject;
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
}

/** Saves as the GUI does: the save, then the new handle (4.2, 4.4). */
async function saveAs(tab: Awaited<ReturnType<Awaited<ReturnType<typeof startHub>>['tab']>>, key: ProjectKey, path: string, extra: {force?: boolean; appliedVersion?: number} = {}) {
    const target = handleTarget(fakeFileHandle(path));
    const begun = ok(await tab.api.beginSave({key, baseSaveSeq: 0, target, reqId: tab.reqId(), ...extra}));
    const {mark} = ok(await tab.api.commitSave({ticket: begun.ticket, key, recordKey: begun.recordKey, target, baseSaveSeq: 0, reqId: tab.reqId()}));
    const moved = ok(await tab.api.updateIdentity(key, {fileHandle: fakeFileHandle(path)}, begun.recordKey === key ? 'late' : 'saved-as'));
    return {mark, moved};
}

test('HC-41 the first save to a file keeps the key for every tab of the project, and a tab that opens the file joins it', async t => {
    const h = await startHub(t);
    const [a, b, c] = [await h.tab(), await h.tab(), await h.tab()];
    const {key} = await a.open({urlProjectId: '4242'});
    await b.open({urlProjectId: '4242'});
    const {mark, moved} = await saveAs(a, key, F);
    assert.equal(moved.key, key);
    assert.equal(mark?.saveSeq, 1);
    assert.equal((await c.open({fileHandle: fakeFileHandle(F)})).key, key);
    assert.equal(h.core.diagnostics().projects.length, 1);
    // B saves to the same file later, and learns it as well
    ok(await b.api.beginSave({key, baseSaveSeq: 1, target: handleTarget(fakeFileHandle(F)), reqId: b.reqId()}));
    assert.equal(ok(await b.api.updateIdentity(key, {fileHandle: fakeFileHandle(F)}, 'late')).key, key);
});

test('HC-42 Save As keeps the key when no other tab has the project open; the previous file is another project then', async t => {
    const h = await startHub(t);
    const [a, b, c] = [await h.tab(), await h.tab(), await h.tab()];
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    assert.equal((await saveAs(a, key, G)).moved.key, key);
    assert.equal((await b.open({fileHandle: fakeFileHandle(G)})).key, key);
    assert.notEqual((await c.open({fileHandle: fakeFileHandle(F)})).key, key);
});

test('HC-43 Save As while another tab has the previous file: only the saving tab moves', async t => {
    const h = await startHub(t);
    const [a, b, c] = [await h.tab(), await h.tab(), await h.tab()];
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    await b.open({fileHandle: fakeFileHandle(F)});
    const {moved} = await saveAs(a, key, G);
    assert.notEqual(moved.key, key);
    assert.equal((await c.open({fileHandle: fakeFileHandle(F)})).key, key);
});

test('HC-44 another tab opens the previous file while Save As is written: the save is recorded on the new file', async t => {
    const h = await startHub(t);
    const [a, b] = [await h.tab(), await h.tab()];
    const {key} = await a.open({fileHandle: fakeFileHandle(F)});
    const target = handleTarget(fakeFileHandle(G));
    const begun = ok(await a.api.beginSave({key, baseSaveSeq: 0, target, reqId: a.reqId()}));
    assert.equal(begun.recordKey, key);
    await b.open({fileHandle: fakeFileHandle(F)});
    ok(await a.api.commitSave({ticket: begun.ticket, key, recordKey: key, target, baseSaveSeq: 0, reqId: a.reqId()}));
    const moved = ok(await a.api.updateIdentity(key, {fileHandle: fakeFileHandle(G)}, 'late'));
    assert.notEqual(moved.key, key);
    assert.equal(moved.baseSaveSeq, 1);
    const projects = h.core.diagnostics().projects;
    assert.equal(projects.find(p => p.key === key)?.saveSeq, 0, 'nothing was saved to the previous file');
    assert.equal(projects.find(p => p.key === moved.key)?.saveSeq, 1);
});
