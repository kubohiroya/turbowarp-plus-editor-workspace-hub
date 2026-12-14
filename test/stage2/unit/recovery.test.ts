// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.10 復旧（RC-01〜RC-06）。Worker の作り直しは、同じ保存で新しい hub-core を作ることで模す。
// 「保存の前に止まる」は、書き込みが返らない保存（hangingWrites）で模し、作り直した後は元の保存を使う。
// 実装の前に書いた試験で、今は段階2の骨組みの NotImplementedError で失敗する（#991）。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createMemoryStorageV2} from '../../../src/worker/storage-v2.ts';
import {FakeClock} from '../../support/fake-clock.ts';
import {ok} from '../../support/hub-harness.ts';
import {
    api2, applyBatch, createBlock, hangingWrites, makeAsset, makeProject, opsBatches, startEditing, tKey
} from '../../support/stage2-hub.ts';

const A = tKey(1);

/** Memory storage whose writes can be made to stop answering (the worker stops before they land). */
function stoppableStorage() {
    const clock = new FakeClock();
    const inner = createMemoryStorageV2({now: () => clock.now()});
    return {clock, inner, ...hangingWrites(inner)};
}

test('RC-01 after the worker is replaced both sharing tabs catch up and the editing tab claims the edit again', async t => {
    const {h, tabs: [a, b], key, identity} = await startEditing(t);
    await applyBatch(a, key, 0, [createBlock(A, 'b1', 'g1')]);
    await applyBatch(a, key, 1, [createBlock(A, 'b2', 'g2')]);
    // b は版 1 まで反映したところで Worker を失った。
    const h2 = await h.restart();
    const a2 = await a.reconnect(h2);
    const b2 = await b.reconnect(h2);
    await a2.open(identity, {resume: {key, baseSaveSeq: 0}});
    await b2.open(identity, {resume: {key, baseSaveSeq: 0}});
    await a2.subscribe(key);
    await b2.subscribe(key);
    const caughtA = ok(await api2(a2).catchUp(key, 2));
    assert.equal(caughtA.how, 'log');
    assert.equal(caughtA.version, 2);
    assert.deepEqual(caughtA.batches, []);
    const caughtB = ok(await api2(b2).catchUp(key, 1));
    assert.equal(caughtB.how, 'log');
    assert.deepEqual(caughtB.batches.map(batch => batch.version), [2]);
    assert.equal(ok(await api2(a2).claimEdit(key)).version, 2);
    assert.equal(await applyBatch(a2, key, 2, [createBlock(A, 'b3', 'g3')]), 3);
});

test('RC-02 applyOps sent again after the worker stopped before storing it is applied once', async t => {
    const {clock, inner, storage, arm} = stoppableStorage();
    const {h, tabs: [a], key, identity, listeners: [, lb]} = await startEditing(t, 2, {storage, clock});
    const batch = {key, reqId: a.reqId(), baseVersion: 0, ops: [createBlock(A, 'b1', 'g1')]};
    arm();
    void api2(a).applyOps(batch);
    await clock.flush();
    assert.deepEqual(opsBatches(lb), []);
    const h2 = await h.restart({storage: inner});
    const a2 = await a.reconnect(h2);
    await a2.open(identity, {resume: {key, baseSaveSeq: 0}});
    ok(await api2(a2).claimEdit(key));
    assert.equal(ok(await api2(a2).applyOps(batch)).version, 1);
    assert.equal(ok(await api2(a2).applyOps(batch)).version, 1);
    assert.deepEqual((await inner.listOps(key)).map(record => record.version), [1]);
});

test('RC-03 applyOps stored but not answered before the worker stopped is answered again with the same version', async t => {
    const {h, storage, tabs: [a], key, identity} = await startEditing(t);
    const batch = {key, reqId: a.reqId(), baseVersion: 0, ops: [createBlock(A, 'b1', 'g1')]};
    // 保存は済んだが、答えはタブに届かなかった。
    await api2(a).applyOps(batch);
    const h2 = await h.restart();
    const a2 = await a.reconnect(h2);
    await a2.open(identity, {resume: {key, baseSaveSeq: 0}});
    ok(await api2(a2).claimEdit(key));
    assert.equal(ok(await api2(a2).applyOps(batch)).version, 1);
    assert.deepEqual((await storage.listOps(key)).map(record => record.version), [1]);
    assert.equal(await applyBatch(a2, key, 1, [createBlock(A, 'b2', 'g2')]), 2);
});

test('RC-04 a background tab that missed a snapshot truncation reloads with reload and matches the canon', async t => {
    const {h, tabs: [a, b], key, identity, share} = await startEditing(t);
    let version = 0;
    for (let i = 1; i <= 3; i++) version = await applyBatch(a, key, version, [createBlock(A, `b${i}`, `g${i}`)]);
    const snapshotJson = makeProject({sprites: ['A', 'B'], blocks: {b1: {}, b2: {}, b3: {}}});
    assert.equal(ok(await api2(a).snapshot(key, snapshotJson, share.targetKeys, version)).taken, true);
    // b は版 0 のまま止まっていて、戻ってきた。
    const back = ok(await api2(b).catchUp(key, 0));
    assert.equal(back.how, 'reload');
    if (back.how !== 'reload') return;
    assert.equal(back.version, 3);
    assert.deepEqual(back.batches, []);
    const c = await h.tab();
    await c.open(identity);
    const canon = ok(await api2(c).shareProject({key, projectJson: makeProject(), reqId: c.reqId()}));
    assert.equal(canon.version, back.version);
    assert.equal(back.projectJson, canon.projectJson);
    assert.deepEqual(back.targetKeys, canon.targetKeys);
});

test('RC-05 putAsset sent again after the worker stopped in the middle keeps one asset', async t => {
    const {clock, inner, storage, arm} = stoppableStorage();
    const {h, tabs: [a]} = await startEditing(t, 1, {storage, clock});
    const asset = makeAsset('interrupted', 512);
    const reqId = a.reqId();
    arm();
    void api2(a).putAsset(asset, reqId);
    await clock.flush();
    const h2 = await h.restart({storage: inner});
    const a2 = await a.reconnect(h2);
    ok(await api2(a2).putAsset(asset, reqId));
    ok(await api2(a2).putAsset(asset, reqId));
    assert.deepEqual(await inner.listAssetKeys(), [asset.md5ext]);
    assert.deepEqual(new Uint8Array((await inner.getAsset(asset.md5ext))!.data), new Uint8Array(asset.data));
});

test('RC-06 undo sent again after the worker stopped in the middle undoes once', async t => {
    const {clock, inner, storage, arm} = stoppableStorage();
    const {h, tabs: [a, b], key, identity, listeners: [, lb]} = await startEditing(t, 2, {storage, clock});
    await applyBatch(a, key, 0, [createBlock(A, 'b1', 'g1')]);
    await applyBatch(a, key, 1, [createBlock(A, 'b2', 'g2')]);
    await clock.flush();
    const sent = opsBatches(lb).length;
    const reqId = a.reqId();
    arm();
    void api2(a).undo(key, A, false, reqId);
    await clock.flush();
    assert.equal(opsBatches(lb).length, sent);
    const h2 = await h.restart({storage: inner});
    const a2 = await a.reconnect(h2);
    const b2 = await b.reconnect(h2);
    await a2.open(identity, {resume: {key, baseSaveSeq: 0}});
    await b2.open(identity, {resume: {key, baseSaveSeq: 0}});
    const lb2 = await b2.subscribe(key);
    ok(await api2(a2).claimEdit(key));
    assert.equal(ok(await api2(a2).undo(key, A, false, reqId)).applied, true);
    assert.equal(ok(await api2(a2).undo(key, A, false, reqId)).applied, true);
    await h2.clock.flush();
    assert.equal(opsBatches(lb2).filter(batch => batch.from === 'hub').length, 1);
    const buffers = await inner.getUndo(key, A);
    assert.equal(buffers?.undo.length, 1);
    assert.equal(buffers?.redo.length, 1);
});
