// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.1 正本（CN-01〜CN-15）。hub-core を段階2の保存で動かし、タブはポートの API を直接呼ぶ。
// 実装の前に書いた試験で、今は段階2の骨組みの NotImplementedError で失敗する（#991）。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {IDBFactory} from 'fake-indexeddb';
import {PROJECT_UNDO_KEY, type TargetKey} from '../../../src/types.ts';
import {openHubStorageV2} from '../../../src/worker/storage-v2.ts';
import {applyBatchesToKeys} from '../../../src/worker/canon.ts';
import {FakeClock} from '../../support/fake-clock.ts';
import {failed, ok} from '../../support/hub-harness.ts';
import {
    MB, api2, applyBatch, changeField, createBlock, makeProject, op, opsBatches, startEditing, startStage2Hub, tKey,
    urlIdentity
} from '../../support/stage2-hub.ts';

const A = tKey(1);

/**
 * The key table a later tab ends with: `shareProject` gives the snapshot's keys at `snapshotVersion`, and the tab
 * applies the log after it (10.4, 10.7).
 */
async function laterTabKeys(tab: Parameters<typeof api2>[0], key: Parameters<ReturnType<typeof api2>['catchUp']>[0],
    answer: {snapshotVersion: number; targetKeys: TargetKey[]}): Promise<TargetKey[]> {
    const log = ok(await api2(tab).catchUp(key, answer.snapshotVersion));
    assert.equal(log.how, 'log');
    return applyBatchesToKeys(answer.targetKeys, log.batches);
}

test('CN-01 shareProject on a project without a canon makes it the canon at version 0 with keys in target order', async t => {
    const {h} = await startStage2Hub(t);
    const a = await h.tab();
    const opened = await a.open(urlIdentity());
    const share = ok(await api2(a).shareProject({key: opened.key, projectJson: makeProject({sprites: ['A', 'B']}), reqId: a.reqId()}));
    assert.equal(share.created, true);
    assert.equal(share.version, 0);
    // 10.4：並び順で `t:0`、`t:1`…（types.ts の TargetKey の注記は `t<index>` だが、詳細設計の表記に従う）。
    assert.deepEqual(share.targetKeys, [tKey(0), tKey(1), tKey(2)]);
    assert.equal(share.projectJson, undefined);
});

test('CN-02 shareProject from another tab keeps the canon and returns the current canon, version and keys', async t => {
    const {h, storage} = await startStage2Hub(t);
    const a = await h.tab();
    const b = await h.tab();
    const first = makeProject({sprites: ['A', 'B']});
    const identity = urlIdentity();
    const {key} = await a.open(identity);
    await b.open(identity);
    const created = ok(await api2(a).shareProject({key, projectJson: first, reqId: a.reqId()}));
    const later = ok(await api2(b).shareProject({key, projectJson: makeProject({sprites: ['Other']}), reqId: b.reqId()}));
    assert.equal(later.created, false);
    assert.equal(later.projectJson, first);
    assert.equal(later.version, created.version);
    assert.deepEqual(later.targetKeys, created.targetKeys);
    assert.equal((await storage.getSnapshot(key))?.projectJson, first);
});

test('CN-03 applyOps at base n gives n+1, is stored before the answer, and goes to the other subscribers only', async t => {
    const {h, storage, tabs: [a], key, listeners: [la, lb]} = await startEditing(t);
    assert.equal(await applyBatch(a, key, 0, [createBlock(A, 'b1', 'g1')]), 1);
    const ops = [changeField(A, 'b1', 10, 20, 'g2')];
    const answer = ok(await api2(a).applyOps({key, reqId: a.reqId(), baseVersion: 1, ops}));
    assert.equal(answer.version, 2);
    // 保存してから答える（R6）：答えが来た時点で記録にある。
    const stored = await storage.listOps(key);
    assert.deepEqual(stored.map(record => record.version), [1, 2]);
    assert.deepEqual(stored[1].batch.ops, ops);
    await h.clock.flush();
    const received = opsBatches(lb);
    assert.deepEqual(received.map(batch => batch.version), [1, 2]);
    assert.equal(received[1].from, a.tabId);
    assert.deepEqual(received[1].ops, ops);
    assert.deepEqual(opsBatches(la), []);
});

test('CN-04 applyOps sent twice with the same reqId is applied once and the second answer has the same version', async t => {
    const {h, storage, tabs: [a], key, listeners: [, lb]} = await startEditing(t);
    const batch = {key, reqId: a.reqId(), baseVersion: 0, ops: [createBlock(A, 'b1', 'g1')]};
    assert.equal(ok(await api2(a).applyOps(batch)).version, 1);
    assert.equal(ok(await api2(a).applyOps(batch)).version, 1);
    assert.equal((await storage.listOps(key)).length, 1);
    await h.clock.flush();
    assert.equal(opsBatches(lb).length, 1);
    assert.equal(await applyBatch(a, key, 1, [createBlock(A, 'b2', 'g2')]), 2);
});

test('CN-05 applyOps from a tab the hub has not recorded as the editor fails with not-editor and applies nothing', async t => {
    const {h, storage, tabs: [, b], key, listeners: [la]} = await startEditing(t);
    failed(await api2(b).applyOps({key, reqId: b.reqId(), baseVersion: 0, ops: [createBlock(A, 'b1')]}), 'not-editor');
    assert.deepEqual(await storage.listOps(key), []);
    await h.clock.flush();
    assert.deepEqual(opsBatches(la), []);
});

test('CN-06 catchUp(n-2) at version n with records from n-3 answers log with the batches of n-1 and n', async t => {
    const {tabs: [a], key, share} = await startEditing(t);
    let version = 0;
    for (let i = 1; i <= 2; i++) version = await applyBatch(a, key, version, [createBlock(A, `b${i}`, `g${i}`)]);
    assert.equal(ok(await api2(a).snapshot(key, makeProject({sprites: ['A', 'B']}), share.targetKeys, 2)).taken, true);
    for (let i = 3; i <= 5; i++) version = await applyBatch(a, key, version, [createBlock(A, `b${i}`, `g${i}`)]);
    const n = version;
    assert.equal(n, 5);
    const answer = ok(await api2(a).catchUp(key, n - 2));
    assert.equal(answer.how, 'log');
    assert.equal(answer.version, n);
    assert.deepEqual(answer.batches.map(batch => batch.version), [n - 1, n]);
    assert.deepEqual(answer.batches[1].ops, [createBlock(A, 'b5', 'g5')]);
});

test('CN-07 catchUp from before a snapshot answers reload with the canon, keys and the batches after it', async t => {
    const {tabs: [a], key, share} = await startEditing(t);
    let version = 0;
    for (let i = 1; i <= 3; i++) version = await applyBatch(a, key, version, [createBlock(A, `b${i}`, `g${i}`)]);
    const snapshotJson = makeProject({sprites: ['A', 'B'], blocks: {b1: {opcode: 'motion_movesteps'}}});
    assert.equal(ok(await api2(a).snapshot(key, snapshotJson, share.targetKeys, 3)).taken, true);
    version = await applyBatch(a, key, version, [createBlock(A, 'b4', 'g4')]);
    const answer = ok(await api2(a).catchUp(key, 1));
    assert.equal(answer.how, 'reload');
    // reload の版はスナップショットの版。その後のまとまりを続けて適用する（10.7）
    assert.equal(answer.version, 3);
    if (answer.how !== 'reload') return;
    assert.equal(answer.projectJson, snapshotJson);
    assert.deepEqual(answer.targetKeys, share.targetKeys);
    assert.deepEqual(answer.batches.map(batch => batch.version), [4]);
});

test('CN-08 snapshot at version n is taken and the records up to n are dropped', async t => {
    const {storage, tabs: [a], key, share} = await startEditing(t);
    let version = 0;
    for (let i = 1; i <= 3; i++) version = await applyBatch(a, key, version, [createBlock(A, `b${i}`, `g${i}`)]);
    const json = makeProject({sprites: ['A', 'B'], blocks: {b1: {}, b2: {}, b3: {}}});
    assert.equal(ok(await api2(a).snapshot(key, json, share.targetKeys, 3)).taken, true);
    assert.deepEqual(await storage.listOps(key), []);
    const snapshot = await storage.getSnapshot(key);
    assert.equal(snapshot?.version, 3);
    assert.equal(snapshot?.projectJson, json);
});

test('CN-09 a late snapshot of version n at version n+1 is not taken', async t => {
    const {storage, tabs: [a], key, share} = await startEditing(t);
    let version = 0;
    for (let i = 1; i <= 4; i++) version = await applyBatch(a, key, version, [createBlock(A, `b${i}`, `g${i}`)]);
    assert.equal(ok(await api2(a).snapshot(key, makeProject({sprites: ['A', 'B']}), share.targetKeys, 3)).taken, false);
    assert.notEqual((await storage.getSnapshot(key))?.version, 3);
    assert.deepEqual((await storage.listOps(key)).map(record => record.version), [1, 2, 3, 4]);
});

test('CN-10 spriteAdd with key s:<tab>:1 joins the canon order and key table, and spriteDelete takes it out', async t => {
    const {h, tabs: [a], key, identity, share} = await startEditing(t);
    const added = `s:${a.tabId}:1` as TargetKey;
    const sprite = JSON.parse(makeProject({sprites: ['C']})).targets[1];
    await applyBatch(a, key, 0, [op(added, {type: 'spriteAdd', key: added, sprite, assets: []}, PROJECT_UNDO_KEY)]);
    // 正本の並びとキーの表は、後から共有に入ったタブが得るもの（スナップショットのキーとその後の記録、10.4・10.7）で見る。
    const c = await h.tab();
    await c.open(identity);
    const afterAdd = ok(await api2(c).shareProject({key, projectJson: makeProject(), reqId: c.reqId()}));
    assert.equal(afterAdd.version, 1);
    assert.deepEqual(await laterTabKeys(c, key, afterAdd), [...share.targetKeys, added]);
    await applyBatch(a, key, 1, [op(added, {type: 'spriteDelete', key: added, sprite, assets: []}, PROJECT_UNDO_KEY)]);
    const d = await h.tab();
    await d.open(identity);
    const afterDelete = ok(await api2(d).shareProject({key, projectJson: makeProject(), reqId: d.reqId()}));
    assert.equal(afterDelete.version, 2);
    assert.deepEqual(await laterTabKeys(d, key, afterDelete), share.targetKeys);
});

test('CN-11 an order op changes the order of the keys but not the keys themselves', async t => {
    const {h, tabs: [a], key, identity, share} = await startEditing(t);
    assert.deepEqual(share.targetKeys, [tKey(0), tKey(1), tKey(2)]);
    // order はスプライトのキーの並び（reorderTarget、10.5）。ステージは先頭のまま。
    await applyBatch(a, key, 0, [op(tKey(0), {type: 'order', before: [tKey(1), tKey(2)], after: [tKey(2), tKey(1)]}, PROJECT_UNDO_KEY)]);
    const c = await h.tab();
    await c.open(identity);
    const answer = ok(await api2(c).shareProject({key, projectJson: makeProject(), reqId: c.reqId()}));
    assert.deepEqual(await laterTabKeys(c, key, answer), [tKey(0), tKey(2), tKey(1)]);
});

test('CN-12 shareProject keeps the ids the tab gave the blocks that replace short-form input values', async t => {
    const blocks = {
        move: {opcode: 'motion_movesteps', next: null, parent: null, inputs: {STEPS: [1, 'prim-steps']}, fields: {},
            shadow: false, topLevel: true, x: 0, y: 0},
        'prim-steps': {opcode: 'math_number', next: null, parent: 'move', inputs: {}, fields: {NUM: ['10', null]},
            shadow: true, topLevel: false}
    };
    const json = makeProject({sprites: ['A'], blocks});
    const {h, storage} = await startStage2Hub(t);
    const a = await h.tab();
    const b = await h.tab();
    const identity = urlIdentity();
    const {key} = await a.open(identity);
    await b.open(identity);
    ok(await api2(a).shareProject({key, projectJson: json, reqId: a.reqId()}));
    const later = ok(await api2(b).shareProject({key, projectJson: makeProject({sprites: ['A']}), reqId: b.reqId()}));
    const canon = JSON.parse(later.projectJson!);
    assert.deepEqual(canon.targets[1].blocks, blocks);
    assert.deepEqual(JSON.parse((await storage.getSnapshot(key))!.projectJson).targets[1].blocks, blocks);
});

test('CN-13 when the last tab closes, the project leaves memory, stays in IndexedDB, and the next openProject reads it back', async t => {
    const clock = new FakeClock();
    const storage = await openHubStorageV2({indexedDB: new IDBFactory(), now: () => clock.now(), workerVersion: 'test'});
    const {tabs: [a], h, key, identity} = await startEditing(t, 1, {storage, clock});
    await applyBatch(a, key, 0, [createBlock(A, 'b1', 'g1')]);
    a.api.bye();
    await clock.flush();
    assert.equal(h.core.diagnostics().projects.some(project => project.key === key), false);
    assert.ok(await storage.getSnapshot(key));
    assert.equal((await storage.listOps(key)).length, 1);
    const b = await h.tab();
    const reopened = await b.open(identity);
    assert.equal(reopened.key, key);
    assert.equal(reopened.created, false);
    const share = ok(await api2(b).shareProject({key, projectJson: makeProject(), reqId: b.reqId()}));
    assert.equal(share.created, false);
    assert.equal(share.version, 1);
    assert.equal(share.workingCopyOnly, true);
});

test('CN-14 shareProject of a project.json over the limit fails with too-large and makes no canon', async t => {
    const {h, storage} = await startStage2Hub(t);
    const a = await h.tab();
    const b = await h.tab();
    const identity = urlIdentity();
    const {key} = await a.open(identity);
    await b.open(identity);
    failed(await api2(a).shareProject({key, projectJson: makeProject({padTo: 5 * MB + 1}), reqId: a.reqId()}), 'too-large');
    assert.equal(await storage.getSnapshot(key), undefined);
    const next = ok(await api2(b).shareProject({key, projectJson: makeProject(), reqId: b.reqId()}));
    assert.equal(next.created, true);
});

test('CN-15 a 2MB shareProject is too-large with a 1MB limit and accepted with 80MB (taken as the 50MB ceiling)', async t => {
    const {h} = await startStage2Hub(t);
    const a = await h.tab();
    const {key} = await a.open(urlIdentity());
    const projectJson = makeProject({padTo: 2 * MB});
    failed(await api2(a).shareProject({key, projectJson, reqId: a.reqId(), limits: {projectJsonBytes: 1 * MB}}), 'too-large');
    const accepted = ok(await api2(a).shareProject({key, projectJson, reqId: a.reqId(), limits: {projectJsonBytes: 80 * MB}}));
    assert.equal(accepted.created, true);
});
