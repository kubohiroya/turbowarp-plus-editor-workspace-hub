// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.4 project-session（PS-01〜PS-07）。`installWorkspaceHub` を FakeHub につなぎ、
// GUI の状態と VM の PROJECT_LOADED を偽物で起こす。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {OpenProjectRequest, ProjectKey} from '../../src/types.ts';
import {projectSessionFor} from '../../src/link/project-session.ts';
import {cloneableFolderHandle, cloneableFileHandle, pathOf} from '../support/fake-handles.ts';
import {FakeGui, startTab, type Tab} from '../support/tab-harness.ts';

const opens = (tab: Tab) => tab.hub.callsOf('openProject').map(call => call.args[0] as OpenProjectRequest);

async function load(tab: Tab) {
    tab.vm.loadProject();
    await tab.clock.flush();
}

test('PS-01 PROJECT_LOADED of a file builds the identity from the reads and opens it with loadSeq + 1', async t => {
    const gui = new FakeGui();
    gui.set({fileHandle: cloneableFileHandle('/F.sb3'), title: 'My project'});
    const tab = await startTab(t, {gui});
    await load(tab);
    const [request] = opens(tab);
    assert.equal(pathOf(request.identity.fileHandle), '/F.sb3');
    assert.equal(request.title, 'My project');
    assert.equal(request.loadSeq, 1);
    assert.equal(projectSessionFor(tab.vm)?.current()?.kind, 'file');
});

test('PS-02 the project id \'0\' or null is not sent as the URL id', async t => {
    const gui = new FakeGui();
    const tab = await startTab(t, {gui});
    gui.set({urlProjectId: '0'});
    await load(tab);
    gui.set({urlProjectId: null});
    await load(tab);
    gui.set({urlProjectId: '1234'});
    await load(tab);
    const ids = opens(tab).map(request => request.identity.urlProjectId ?? null);
    assert.deepEqual(ids, [null, null, '1234']);
});

test('PS-03 a handle set after the load (GUI state change) sends updateIdentity late', async t => {
    const gui = new FakeGui();
    const tab = await startTab(t, {gui});
    await load(tab);
    const key = projectSessionFor(tab.vm)?.current()?.key;
    gui.set({fileHandle: cloneableFileHandle('/F.sb3')});
    await tab.clock.flush();
    const [call] = tab.hub.callsOf('updateIdentity');
    assert.ok(call, 'updateIdentity was called');
    assert.equal(call.args[0], key);
    assert.equal(pathOf((call.args[1] as {fileHandle?: unknown}).fileHandle), '/F.sb3');
    assert.equal(call.args[2], 'late');
});

test('PS-08 a handle set while the project is being opened is sent late, without another GUI change', async t => {
    const gui = new FakeGui();
    const tab = await startTab(t, {gui});
    tab.vm.loadProject();
    gui.set({folderHandle: cloneableFolderHandle('/Folder')});
    assert.equal(projectSessionFor(tab.vm)?.current(), null);
    await tab.clock.flush();
    const calls = tab.hub.callsOf('updateIdentity');
    assert.equal(calls.length, 1);
    assert.equal(pathOf((calls[0].args[1] as {folderHandle?: unknown}).folderHandle), '/Folder');
    assert.equal(calls[0].args[2], 'late');
});

test('PS-04 a language switch (the hook removed and attached again) neither closes nor reopens, and keeps the base', async t => {
    const gui = new FakeGui();
    gui.set({fileHandle: cloneableFileHandle('/F.sb3')});
    const tab = await startTab(t, {gui});
    await load(tab);
    const before = projectSessionFor(tab.vm)?.current();
    tab.hub.savedByOther(before!.key);
    await tab.clock.flush();
    tab.installation.dispose();
    const again = tab.reinstall();
    t.after(() => again.dispose());
    await tab.clock.flush();
    assert.equal(tab.hub.callsOf('closeProject').length, 0);
    assert.equal(tab.hub.callsOf('openProject').length, 1);
    const after = projectSessionFor(tab.vm)?.current();
    assert.equal(after?.key, before?.key);
    assert.equal(after?.baseSaveSeq, before?.baseSaveSeq);
    assert.equal(after?.stale, true);
});

test('PS-05 loading another project closes the previous one, then opens the new one', async t => {
    const gui = new FakeGui();
    gui.set({fileHandle: cloneableFileHandle('/F.sb3')});
    const tab = await startTab(t, {gui});
    await load(tab);
    const first = projectSessionFor(tab.vm)?.current()?.key;
    gui.set({fileHandle: cloneableFileHandle('/G.sb3')});
    await load(tab);
    const order = tab.hub.calls.filter(call => call.method === 'closeProject' || call.method === 'openProject');
    assert.deepEqual(order.map(call => call.method), ['openProject', 'closeProject', 'openProject']);
    assert.equal(order[1].args[0], first);
    const second = order[2].args[0] as OpenProjectRequest;
    assert.equal(pathOf(second.identity.fileHandle), '/G.sb3');
    assert.equal(second.loadSeq, 2);
});

test('PS-06 another tab\'s save of the same file advances the copy: this tab knows it is behind', async t => {
    const gui = new FakeGui();
    gui.set({fileHandle: cloneableFileHandle('/F.sb3')});
    const tab = await startTab(t, {gui});
    await load(tab);
    const key = projectSessionFor(tab.vm)!.current()!.key;
    const mark = tab.hub.savedByOther(key, 'Tab B');
    await tab.clock.flush();
    const record = projectSessionFor(tab.vm)?.current();
    assert.equal(record?.knownSaveSeq, 1);
    assert.equal(record?.baseSaveSeq, 0);
    assert.deepEqual(record?.lastSave, mark);
    assert.equal(record?.stale, true);
});

test('PS-07 rekeyed changes the key of the record', async t => {
    const tab = await startTab(t);
    await load(tab);
    const key = projectSessionFor(tab.vm)!.current()!.key;
    const to = 'p:merged' as ProjectKey;
    tab.hub.emit(key, [{type: 'rekeyed', key, to}]);
    await tab.clock.flush();
    assert.equal(projectSessionFor(tab.vm)?.current()?.key, to);
});
