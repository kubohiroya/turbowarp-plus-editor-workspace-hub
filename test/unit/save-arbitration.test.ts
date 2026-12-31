// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.5 保存の調停（SA-01〜SA-14）。`withSaveArbitration` を、FakeHub につないだタブで呼ぶ。
// GUI の保存の手順（準備 → assertCurrent → serialize → 書き込み → commit）を試験の中で行う。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {
    BeginSaveRequest, CommitSaveRequest, PreparedSave, PrepareProjectSb3Save, ProjectKey, SaveTarget, Serialize
} from '../../src/types.ts';
import {withSaveArbitration} from '../../src/link/save-arbitration.ts';
import {projectSessionFor} from '../../src/link/project-session.ts';
import {cloneableFileHandle, pathOf} from '../support/fake-handles.ts';
import {FakeGui, fakeVm, startTab, type Tab} from '../support/tab-harness.ts';

const F = '/F.sb3';
const G = '/G.sb3';
const handleTarget = (path: string): SaveTarget => ({kind: 'handle', handle: cloneableFileHandle(path)});

/** The workbench's preparation, as a spy. `undefined` makes it answer undefined (nothing to prepare). */
function fakeInner(answer: 'prepared' | 'undefined' = 'prepared') {
    const calls: string[] = [];
    const prepared: PreparedSave = {
        assertCurrent: () => { calls.push('assertCurrent'); },
        serialize: <T>(run: () => T) => { calls.push('serialize'); return run(); },
        commit: () => { calls.push('commit'); }
    };
    const inner: PrepareProjectSb3Save = async () => {
        calls.push('prepare');
        return answer === 'prepared' ? prepared : undefined;
    };
    return {inner, prepared, calls};
}

/** The GUI's serialize, as a spy. */
function guiSerialize() {
    let calls = 0;
    const serialize: Serialize = <T>(run: () => T) => { calls++; return run(); };
    return {serialize, calls: () => calls};
}

async function tabWithFile(t: Parameters<typeof startTab>[0], path = F, setup: Parameters<typeof startTab>[1] = {}): Promise<Tab & {key: ProjectKey}> {
    const gui = setup.gui ?? new FakeGui();
    gui.set({fileHandle: cloneableFileHandle(path), title: 'This tab'});
    const tab = await startTab(t, {...setup, gui});
    tab.vm.loadProject();
    await tab.clock.flush();
    const key = projectSessionFor(tab.vm)!.current()!.key;
    return Object.assign(tab, {key});
}

const begins = (tab: Tab) => tab.hub.callsOf('beginSave').map(call => call.args[0] as BeginSaveRequest);
const commits = (tab: Tab) => tab.hub.callsOf('commitSave').map(call => call.args[0] as CommitSaveRequest);
const isAbort = (error: unknown) => error instanceof Error && error.name === 'AbortError';

test('SA-01 a tab that works alone gets exactly what inner gives, undefined included', async t => {
    const tab = await startTab(t, {noSharedWorker: true});
    tab.vm.loadProject();
    const {inner, prepared} = fakeInner();
    const gui = guiSerialize();
    assert.equal(await withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(F)), prepared);
    const none = fakeInner('undefined');
    assert.equal(await withSaveArbitration(none.inner)(tab.vm, gui.serialize, () => true, handleTarget(F)), undefined);
    const neverInstalled = fakeVm();
    assert.equal(await withSaveArbitration(inner)(neverInstalled, gui.serialize, () => true, handleTarget(F)), prepared);
});

test('SA-02 connected and inner answers undefined: the returned serialize calls the GUI\'s serialize', async t => {
    const tab = await tabWithFile(t);
    const {inner} = fakeInner('undefined');
    const gui = guiSerialize();
    const prepared = await withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(F));
    assert.ok(prepared);
    assert.equal(prepared.serialize(() => 'json'), 'json');
    assert.equal(gui.calls(), 1);
});

test('SA-03 connected with inner: each method calls inner\'s, and commit sends commitSave', async t => {
    const tab = await tabWithFile(t);
    const {inner, calls} = fakeInner();
    const gui = guiSerialize();
    const prepared = await withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(F));
    assert.ok(prepared);
    prepared.assertCurrent();
    assert.equal(prepared.serialize(() => 42), 42);
    prepared.commit();
    await tab.clock.flush();
    assert.deepEqual(calls, ['prepare', 'assertCurrent', 'serialize', 'commit']);
    const [begin] = begins(tab);
    const [commit] = commits(tab);
    assert.equal(begin.key, tab.key);
    assert.equal(commit.ticket, `ticket-${begin.reqId}`);
    assert.equal(commit.key, tab.key);
    assert.ok(commit.reqId > begin.reqId);
});

test('SA-04 save-conflict: the dialog; "don\'t save" rejects with AbortError and inner is not called', async t => {
    const tab = await tabWithFile(t);
    tab.hub.answer('beginSave', () => ({ok: false, error: {
        code: 'save-conflict', message: 'conflict',
        detail: {savedBy: 'tab-b' as never, savedAt: tab.clock.now(), savedTitle: 'Tab B', savedByOpen: true}
    }}));
    tab.dialog.confirmAnswers.push(false);
    const {inner, calls} = fakeInner();
    const gui = guiSerialize();
    await assert.rejects(withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(F)), isAbort);
    assert.equal(tab.dialog.confirms.length, 1);
    assert.deepEqual(calls, []);
});

test('SA-05 save-conflict and "overwrite": beginSave again with force, and the save goes on', async t => {
    const tab = await tabWithFile(t);
    tab.hub.answer('beginSave', (_call, request) => request.force
        ? {ok: true, ticket: 'ticket-forced', recordKey: request.key}
        : {ok: false, error: {code: 'save-conflict', message: 'conflict',
            detail: {savedBy: 'tab-b' as never, savedAt: tab.clock.now(), savedByOpen: false}}});
    tab.dialog.confirmAnswers.push(true);
    const {inner, calls} = fakeInner();
    const gui = guiSerialize();
    const prepared = await withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(F));
    assert.ok(prepared);
    assert.deepEqual(begins(tab).map(request => request.force ?? false), [false, true]);
    assert.deepEqual(calls, ['prepare']);
    prepared.commit();
    await tab.clock.flush();
    assert.equal(commits(tab)[0]?.ticket, 'ticket-forced');
});

test('SA-06 save-busy: tell the user and reject with AbortError', async t => {
    const tab = await tabWithFile(t);
    tab.hub.answer('beginSave', () => ({ok: false, error: {code: 'save-busy', message: 'busy'}}));
    const {inner, calls} = fakeInner();
    const gui = guiSerialize();
    await assert.rejects(withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(F)), isAbort);
    assert.equal(tab.dialog.notices.length, 1);
    assert.equal(tab.dialog.confirms.length, 0);
    assert.deepEqual(calls, []);
});

test('SA-07 another tab commits after the preparation: assertCurrent throws AbortError and says the save stopped', async t => {
    const tab = await tabWithFile(t);
    const {inner, calls} = fakeInner();
    const gui = guiSerialize();
    const prepared = await withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(F));
    assert.ok(prepared);
    tab.hub.savedByOther(tab.key);
    await tab.clock.flush();
    assert.throws(() => prepared.assertCurrent(), isAbort);
    await tab.clock.flush();
    assert.equal(tab.dialog.notices.length, 1);
    assert.ok(!calls.includes('commit'));
    assert.equal(commits(tab).length, 0);
});

test('SA-08 a reconnect longer than 3 s: the save goes ahead with inner\'s result, without arbitration', async t => {
    const tab = await tabWithFile(t);
    tab.hub.holdNewConnections = true;
    tab.hub.hold(0);
    tab.hub.workerError(0);
    await tab.clock.flush();
    const {inner, prepared: innerPrepared} = fakeInner();
    const gui = guiSerialize();
    let result: PreparedSave | undefined | 'pending' = 'pending';
    void withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(F)).then(value => { result = value; });
    await tab.clock.advance(2900);
    assert.equal(result, 'pending');
    await tab.clock.advance(200);
    assert.equal(result, innerPrepared);
    assert.equal(tab.dialog.confirms.length + tab.dialog.notices.length, 0);
});

test('SA-09 without the fourth argument: the GUI\'s handle means the current file, no handle means a download', async t => {
    const tab = await tabWithFile(t);
    const {inner} = fakeInner();
    const gui = guiSerialize();
    await withSaveArbitration(inner)(tab.vm, gui.serialize, () => true);
    const [withHandle] = begins(tab);
    assert.equal(withHandle.target.kind, 'handle');
    assert.equal(pathOf(withHandle.target.kind === 'handle' ? withHandle.target.handle : null), F);

    const other = await startTab(t);
    other.vm.loadProject();
    await other.clock.flush();
    await withSaveArbitration(inner)(other.vm, gui.serialize, () => true);
    assert.ok(begins(other).every(request => request.target.kind === 'download'));
    assert.ok(commits(other).every(request => request.recordKey === null));
});

test('SA-10 Save As to a new file G: recorded on G, then updateIdentity saved-as moves the tab to G at that version', async t => {
    const tab = await tabWithFile(t);
    const gKey = 'p:G' as ProjectKey;
    tab.hub.answer('beginSave', (_call, request) => ({ok: true, ticket: 'ticket-g', recordKey: gKey}));
    tab.hub.answer('commitSave', () => ({ok: true, mark: {saveSeq: 1, tabId: 'tab-1' as never, at: tab.clock.now()}}));
    tab.hub.answer('updateIdentity', (_call, _key, _identity, reason) => ({
        ok: true, key: gKey, kind: 'file', baseSaveSeq: reason === 'saved-as' ? 1 : 0, lastSave: null, otherTabs: 0, created: false
    }));
    const {inner} = fakeInner();
    const gui = guiSerialize();
    const prepared = await withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(G));
    assert.ok(prepared);
    prepared.commit();
    await tab.clock.flush();
    assert.equal(commits(tab)[0]?.recordKey, gKey);
    tab.gui.set({fileHandle: cloneableFileHandle(G)});
    await tab.clock.flush();
    const [update] = tab.hub.callsOf('updateIdentity');
    assert.equal(update.args[2], 'saved-as');
    assert.equal(pathOf((update.args[1] as {fileHandle?: unknown}).fileHandle), G);
    const record = projectSessionFor(tab.vm)?.current();
    assert.equal(record?.key, gKey);
    assert.equal(record?.baseSaveSeq, 1);
});

test('SA-11 after a failed write (no commit), the next save starts and replaces the earlier ticket', async t => {
    const tab = await tabWithFile(t);
    const {inner, calls} = fakeInner();
    const gui = guiSerialize();
    const first = await withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(F));
    assert.ok(first);
    // The write failed: the GUI never calls commit.
    const second = await withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(F));
    assert.ok(second);
    assert.equal(begins(tab).length, 2);
    assert.deepEqual(calls, ['prepare', 'prepare']);
    second.commit();
    await tab.clock.flush();
    assert.equal(commits(tab)[0]?.ticket, `ticket-${begins(tab)[1].reqId}`);
});

test('SA-12 the hub answers storage-failed: the save goes ahead without arbitration', async t => {
    const tab = await tabWithFile(t);
    tab.hub.answer('beginSave', () => ({ok: false, error: {code: 'storage-failed', message: 'IndexedDB failed'}}));
    const {inner, prepared: innerPrepared} = fakeInner();
    const gui = guiSerialize();
    const prepared = await withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, handleTarget(F));
    assert.equal(prepared, innerPrepared);
    assert.equal(tab.dialog.confirms.length + tab.dialog.notices.length, 0);
});

test('SA-13 a download is neither checked for conflicts nor recorded', async t => {
    const tab = await tabWithFile(t);
    tab.hub.savedByOther(tab.key);
    await tab.clock.flush();
    tab.hub.answer('beginSave', (_call, request) => request.target.kind === 'download'
        ? {ok: true, ticket: null, recordKey: null}
        : {ok: false, error: {code: 'save-conflict', message: 'conflict'}});
    const {inner} = fakeInner();
    const gui = guiSerialize();
    const prepared = await withSaveArbitration(inner)(tab.vm, gui.serialize, () => true, {kind: 'download', filename: 'Project.sb3'});
    assert.ok(prepared);
    prepared.assertCurrent();
    prepared.commit();
    await tab.clock.flush();
    assert.equal(tab.dialog.confirms.length + tab.dialog.notices.length, 0);
    assert.ok(commits(tab).every(request => request.recordKey === null));
    assert.equal(projectSessionFor(tab.vm)?.current()?.baseSaveSeq, 0);
});

test('SA-14 the title recorded with a save: the one the GUI gives the project after it, taken from a new file\'s name', async t => {
    const titleOf = async (target: SaveTarget | undefined, setUp: (tab: Tab) => void = () => undefined) => {
        const tab = await tabWithFile(t);
        setUp(tab);
        const prepared = await withSaveArbitration()(tab.vm, guiSerialize().serialize, () => true,
            target ?? {kind: 'handle', handle: tab.gui.fileHandle!});
        assert.ok(prepared);
        // The GUI records the save first, and changes the title only after that.
        prepared.commit();
        await tab.clock.flush();
        return commits(tab)[0]?.title;
    };
    assert.equal(await titleOf(handleTarget('/Maze.sb3')), 'Maze', 'Save As');
    assert.equal(await titleOf(handleTarget('/Maze.sb3'), tab => tab.gui.set({fileHandle: null, title: 'Project'})), 'Maze', 'the first save');
    assert.equal(await titleOf(undefined), 'This tab', 'a save to the current file keeps the title');
    assert.equal(await titleOf(handleTarget('/Maze.zip')), 'This tab', 'a name the GUI takes no title from');
    assert.equal(await titleOf(handleTarget(`/${'x'.repeat(120)}.sb3`)), 'x'.repeat(100), 'as long as the GUI allows');
});
