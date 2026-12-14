// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.6 作品フォルダの保存（FS-01〜FS-06）。project-folder の `saveWithLock` を包む
// `withFolderSaveArbitration` を、FakeHub につないだタブで呼ぶ。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {BeginSaveRequest, CommitSaveRequest, SaveWithLock} from '../../src/types.ts';
import {withFolderSaveArbitration} from '../../src/link/folder-save.ts';
import {projectSessionFor} from '../../src/link/project-session.ts';
import {cloneableFolderHandle, pathOf} from '../support/fake-handles.ts';
import {FakeGui, startTab, type Tab} from '../support/tab-harness.ts';

/** Plus Editor's `withGitMutationLock` as a spy: records whether a save runs inside it. */
function gitLock() {
    let inside = false;
    const lock: SaveWithLock = async save => {
        inside = true;
        try {
            return await save();
        } finally {
            inside = false;
        }
    };
    return {lock, inside: () => inside};
}

async function folderTab(t: Parameters<typeof startTab>[0]): Promise<Tab> {
    const gui = new FakeGui();
    gui.set({folderHandle: cloneableFolderHandle('/work/project'), title: 'Folder project'});
    const tab = await startTab(t, {gui});
    tab.vm.loadProject();
    await tab.clock.flush();
    assert.equal(projectSessionFor(tab.vm)?.current()?.kind, 'folder');
    return tab;
}

const begins = (tab: Tab) => tab.hub.callsOf('beginSave').map(call => call.args[0] as BeginSaveRequest);
const commits = (tab: Tab) => tab.hub.callsOf('commitSave').map(call => call.args[0] as CommitSaveRequest);

test('FS-01 without a folder identity, saveWithLock is inner(save) as it is', async t => {
    const gui = new FakeGui();
    gui.set({urlProjectId: '42'});
    const tab = await startTab(t, {gui});
    tab.vm.loadProject();
    await tab.clock.flush();
    const saves: unknown[] = [];
    const inner: SaveWithLock = async save => { saves.push(save); return save(); };
    const save = async () => ({status: 'saved'});
    const result = await withFolderSaveArbitration(inner, {document: tab.page.document})(save);
    assert.deepEqual(result, {status: 'saved'});
    assert.deepEqual(saves, [save]);
    assert.equal(begins(tab).length, 0);
});

test('FS-02 another tab saved the same folder: the dialog; "don\'t save" does not call save', async t => {
    const tab = await folderTab(t);
    tab.hub.answer('beginSave', () => ({ok: false, error: {
        code: 'save-conflict', message: 'conflict',
        detail: {savedBy: 'tab-b' as never, savedAt: tab.clock.now(), savedTitle: 'Tab B', savedByOpen: true}
    }}));
    tab.dialog.confirmAnswers.push(false);
    let saved = 0;
    const {lock} = gitLock();
    // How project-folder shows a stopped save is checked before the implementation (S5): only "save not called" is fixed here.
    await withFolderSaveArbitration(lock, {document: tab.page.document})(async () => { saved++; return {status: 'saved'}; })
        .catch(() => undefined);
    assert.equal(saved, 0);
    assert.equal(tab.dialog.confirms.length, 1);
    // The dialog names the project folder (UI-04).
    assert.match(tab.dialog.confirms[0].message, /project folder|作品フォルダ/u);
    const target = begins(tab)[0]?.target;
    assert.equal(target?.kind, 'folder');
    assert.equal(pathOf(target?.kind === 'folder' ? target.folderHandle : null), '/work/project');
});

test('FS-03 a save that resolves status saved is committed', async t => {
    const tab = await folderTab(t);
    const {lock} = gitLock();
    await withFolderSaveArbitration(lock, {document: tab.page.document})(async () => ({status: 'saved'}));
    await tab.clock.flush();
    assert.equal(commits(tab).length, 1);
    assert.equal(commits(tab)[0].target.kind, 'folder');
    assert.equal(commits(tab)[0].ticket, `ticket-${begins(tab)[0].reqId}`);
    assert.equal(tab.hub.callsOf('abortSave').length, 0);
});

test('FS-04 a save that resolves status unchanged is aborted and the version stays', async t => {
    const tab = await folderTab(t);
    const {lock} = gitLock();
    await withFolderSaveArbitration(lock, {document: tab.page.document})(async () => ({status: 'unchanged'}));
    await tab.clock.flush();
    assert.equal(commits(tab).length, 0);
    assert.deepEqual(tab.hub.callsOf('abortSave').map(call => call.args[0]), [`ticket-${begins(tab)[0].reqId}`]);
    assert.equal(projectSessionFor(tab.vm)?.current()?.baseSaveSeq, 0);
});

test('FS-05 save runs inside inner (the Git lock)', async t => {
    const tab = await folderTab(t);
    const git = gitLock();
    let ranInside: boolean | undefined;
    await withFolderSaveArbitration(git.lock, {document: tab.page.document})(async () => {
        ranInside = git.inside();
        return {status: 'saved'};
    });
    assert.equal(ranInside, true);
});

test('FS-06 a save that throws is aborted and the same error is thrown', async t => {
    const tab = await folderTab(t);
    const {lock} = gitLock();
    const failure = new Error('disk full');
    await assert.rejects(
        withFolderSaveArbitration(lock, {document: tab.page.document})(async () => { throw failure; }),
        error => error === failure);
    await tab.clock.flush();
    assert.equal(tab.hub.callsOf('abortSave').length, 1);
    assert.equal(commits(tab).length, 0);
});
