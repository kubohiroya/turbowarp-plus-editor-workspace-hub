// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.9 保存（SV-01〜SV-05、10.11）。段階2の口（`replaceProject`・`setProjectChanged`・`limits`、10.13）で
// 入れた2つのタブを、段階1と段階2の両方に答える hub の偽物（Stage2FakeHub）につなぎ、`withSaveArbitration`・
// `withFolderSaveArbitration` で保存する。hub の偽物は段階1の規則（古い保存の世代を基点にした保存は `save-conflict`）
// だけを持つ。共有中のタブどうしで競合にしないのは、段階2のタブ側の働き（10.11）。
// op の反映（replay）はブラウザーの試験（RP）なので、ここでは受け側の適用を `noteApplied` で模す。

import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import type {Op, PreparedSave, PrepareProjectSb3Save, ProjectKey, SaveTarget, Serialize, TargetKey} from '../../../src/types.ts';
import {withSaveArbitration} from '../../../src/link/save-arbitration.ts';
import {withFolderSaveArbitration} from '../../../src/link/folder-save.ts';
import {shareSessionOf, stage2Calls, type ShareSession} from '../../../src/link/share.ts';
import {cloneableFileHandle, cloneableFolderHandle} from '../../support/fake-handles.ts';
import {FakeClock} from '../../support/fake-clock.ts';
import {until} from '../../support/flush.ts';
import {FakeGui} from '../../support/tab-harness.ts';
import {Stage2FakeHub, startStage2Tab, type Stage2Tab} from '../../support/stage2-tab.ts';

const F = (): SaveTarget => ({kind: 'handle', handle: cloneableFileHandle('/F.sb3')});
const isAbort = (error: unknown) => error instanceof Error && error.name === 'AbortError';

interface Pair {
    hub: Stage2FakeHub;
    clock: FakeClock;
    a: Stage2Tab;
    b: Stage2Tab;
}

/** Two tabs that open the same project (the same URL id, or the same project folder), A first. */
async function twoTabs(t: TestContext, options: {folder?: boolean; bLimits?: {projectJsonBytes: number}} = {}): Promise<Pair> {
    const clock = new FakeClock();
    const hub = new Stage2FakeHub({now: () => clock.now()});
    t.after(() => hub.close());
    const gui = () => {
        const state = new FakeGui();
        if (options.folder) state.set({folderHandle: cloneableFolderHandle('/works/maze')});
        else state.set({urlProjectId: '4242'});
        return state;
    };
    const a = await startStage2Tab(t, {hub, clock, gui: gui()});
    a.vm.loadProject();
    await clock.flush();
    const b = await startStage2Tab(t, {hub, clock, gui: gui(), ...(options.bLimits ? {limits: options.bLimits} : {})});
    b.vm.loadProject();
    await clock.flush();
    return {hub, clock, a, b};
}

/** The tab's share session once its project is shared (the first stage 2 call of each test). */
async function shared(tab: Stage2Tab): Promise<ShareSession> {
    await until(() => shareSessionOf(tab.vm)?.current()?.kind === 'shared', 'the project to be shared');
    return shareSessionOf(tab.vm)!;
}

const keyOf = (session: ShareSession): ProjectKey => {
    const current = session.current();
    assert.ok(current && current.key, 'shared');
    return current.key!;
};

/**
 * `editor` edits once: it claims the right, sends one op and lets the right go. The other tabs apply the batch
 * (their replay is the browser's part, so it is modeled with `noteApplied`).
 */
async function edit(editor: Stage2Tab, session: ShareSession, others: ShareSession[]): Promise<number> {
    const calls = stage2Calls(editor.link());
    const key = keyOf(session);
    assert.ok((await calls.claimEdit(key)).ok);
    const op: Op = {target: 't:1' as TargetKey, event: {type: 'state', before: {x: 0}, after: {x: session.appliedVersion() + 1}}};
    const answer = await calls.applyOps({key, reqId: editor.link().nextReqId(), baseVersion: session.appliedVersion(), ops: [op]});
    assert.ok(answer.ok, JSON.stringify(answer));
    session.noteApplied(answer.version);
    for (const other of others) other.noteApplied(answer.version);
    await calls.releaseEdit(key);
    await editor.clock.flush();
    return answer.version;
}

/** The GUI's save of `tab` through the arbitration: prepare, assertCurrent, serialize, write, commit. */
async function save(tab: Stage2Tab, target: SaveTarget = F()): Promise<void> {
    const prepared: PreparedSave = {assertCurrent: () => {}, serialize: run => run(), commit: () => {}};
    const inner: PrepareProjectSb3Save = async () => prepared;
    const serialize: Serialize = run => run();
    const arbitrated = await withSaveArbitration(inner)(tab.vm, serialize, () => true, target);
    assert.ok(arbitrated);
    arbitrated.assertCurrent();
    arbitrated.serialize(() => tab.vm.toJSON());
    arbitrated.commit();
    await tab.clock.flush();
}

/** project-folder's save of `tab`'s folder through the arbitration. */
async function folderSave(tab: Stage2Tab): Promise<void> {
    const result = await withFolderSaveArbitration(undefined, {document: tab.page.document})(async () => ({status: 'saved'}));
    assert.equal(result.status, 'saved');
    await tab.clock.flush();
}

test('SV-01 two tabs share and A saves: the mark carries the version, and B at that version clears its unsaved mark', async t => {
    const {hub, clock, a, b} = await twoTabs(t);
    const sa = await shared(a);
    const sb = await shared(b);
    const version = await edit(a, sa, [sb]);
    const before = b.changed.length;

    await save(a);
    await clock.flush();
    assert.equal(hub.marks.length, 1);
    assert.equal(hub.marks[0].version, version, 'the mark has the canon version of the saved content');
    assert.equal(sb.appliedVersion(), version);
    assert.deepEqual(b.changed.slice(before), [false], 'B cleared its unsaved mark');
    assert.equal(a.dialog.confirms.length + a.dialog.notices.length, 0);
});

test('SV-02 after SV-01, A edits, B comes to the front and saves: no conflict', async t => {
    const {hub, clock, a, b} = await twoTabs(t);
    const sa = await shared(a);
    const sb = await shared(b);
    await edit(a, sa, [sb]);
    await save(a);
    await edit(a, sa, [sb]);

    await save(b);
    await clock.flush();
    assert.equal(b.dialog.confirms.length, 0, 'no conflict dialog');
    assert.equal(b.dialog.notices.length, 0);
    assert.equal(hub.marks.length, 2, 'B\'s save was recorded');
    assert.equal(hub.marks[1].version, sb.appliedVersion());
    assert.equal(hub.callsOf('beginSave').filter(call => (call.args[0] as {force?: boolean}).force).length, 0, 'not forced');
});

test('SV-03 a tab that does not share (too large) saves: stage 1 arbitration, with the conflict', async t => {
    const {a, b} = await twoTabs(t, {bLimits: {projectJsonBytes: 64}});
    await shared(a);
    await until(() => shareSessionOf(b.vm)?.current()?.kind === 'alone', 'B to work alone');
    assert.deepEqual(shareSessionOf(b.vm)!.current(), {kind: 'alone', key: shareSessionOf(a.vm)!.current()!.key, reason: 'too-large'});

    await save(a);
    b.dialog.confirmAnswers.push(false);
    await assert.rejects(save(b), isAbort);
    assert.equal(b.dialog.confirms.length, 1, 'the stage 1 conflict dialog');
});

test('SV-04 an op that reaches B after A\'s save: B keeps its unsaved mark (its version is newer than the save)', async t => {
    const {hub, clock, a, b} = await twoTabs(t);
    const sa = await shared(a);
    const sb = await shared(b);
    await edit(a, sa, [sb]);
    // A's `saved` reaches B late: B has applied the next op first.
    hub.holdEvents(b.conn);
    await save(a);
    const savedVersion = hub.marks[0].version!;
    await edit(a, sa, [sb]);
    assert.ok(sb.appliedVersion() > savedVersion);
    const before = b.changed.length;

    hub.releaseEvents(b.conn);
    await clock.flush();
    assert.ok(!b.changed.slice(before).includes(false), `B keeps the mark: ${b.changed.slice(before).join(' ')}`);
});

test('SV-05 a project folder save while shared: as SV-01 and SV-02', async t => {
    const {hub, clock, a, b} = await twoTabs(t, {folder: true});
    const sa = await shared(a);
    const sb = await shared(b);
    const version = await edit(a, sa, [sb]);
    const before = b.changed.length;

    await folderSave(a);
    await clock.flush();
    assert.equal(hub.marks[0]?.version, version);
    assert.deepEqual(b.changed.slice(before), [false]);

    await edit(a, sa, [sb]);
    await folderSave(b);
    assert.equal(b.dialog.confirms.length, 0, 'no conflict');
    assert.equal(hub.marks.length, 2);
});
