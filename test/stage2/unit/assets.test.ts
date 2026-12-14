// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.3 アセット（AS-01〜AS-07）。ポートの API（`missingAssets`・`putAsset`・`getAsset`）と、
// 掃除のときの参照の数え直し（assets の `sweepAssets`）。
// 実装の前に書いた試験で、今は段階2の骨組みの NotImplementedError で失敗する（#991）。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sweepAssets} from '../../../src/worker/assets.ts';
import {failed, ok} from '../../support/hub-harness.ts';
import {MB, api2, makeAsset, makeProject, shareProject, startStage2Hub} from '../../support/stage2-hub.ts';

test('AS-01 missingAssets returns only the md5exts the worker does not have', async t => {
    const {h} = await startStage2Hub(t);
    const a = await h.tab();
    const have = makeAsset('have');
    const lack = makeAsset('lack');
    ok(await api2(a).putAsset(have, a.reqId()));
    assert.deepEqual(await api2(a).missingAssets([have.md5ext, lack.md5ext]), [lack.md5ext]);
});

test('AS-02 putAsset of the same md5ext twice keeps one', async t => {
    const {h, storage} = await startStage2Hub(t);
    const a = await h.tab();
    const b = await h.tab();
    const asset = makeAsset('same');
    ok(await api2(a).putAsset(asset, a.reqId()));
    ok(await api2(b).putAsset(makeAsset('same'), b.reqId()));
    assert.deepEqual(await storage.listAssetKeys(), [asset.md5ext]);
});

test('AS-03 getAsset returns the data as an ArrayBuffer, never a Blob', async t => {
    const {h, storage} = await startStage2Hub(t);
    const a = await h.tab();
    const asset = makeAsset('data', 256);
    ok(await api2(a).putAsset(asset, a.reqId()));
    const record = await api2(a).getAsset(asset.md5ext);
    assert.ok(record);
    assert.ok(record.data instanceof ArrayBuffer);
    assert.ok(!(record.data instanceof Blob));
    assert.equal(record.bytes, 256);
    assert.deepEqual(new Uint8Array(record.data), new Uint8Array(asset.data));
    assert.ok((await storage.getAsset(asset.md5ext))?.data instanceof ArrayBuffer);
    assert.equal(await api2(a).getAsset(makeAsset('absent').md5ext), null);
});

test('AS-04 cleanup deletes an asset no canon refers to and keeps the ones referred to', async t => {
    const {h, storage} = await startStage2Hub(t);
    const a = await h.tab();
    const used = makeAsset('used');
    const unused = makeAsset('unused');
    await shareProject([a], makeProject({sprites: ['A'], assets: [used.md5ext]}));
    ok(await api2(a).putAsset(used, a.reqId()));
    ok(await api2(a).putAsset(unused, a.reqId()));
    assert.deepEqual((await sweepAssets(storage)).deleted, [unused.md5ext]);
    assert.deepEqual(await storage.listAssetKeys(), [used.md5ext]);
});

test('AS-05 putAsset over the limit fails with too-large', async t => {
    const {h, storage} = await startStage2Hub(t);
    const a = await h.tab();
    const big = makeAsset('big', 10 * MB + 1);
    failed(await api2(a).putAsset(big, a.reqId()), 'too-large');
    assert.deepEqual(await storage.listAssetKeys(), []);
    assert.deepEqual(await api2(a).missingAssets([big.md5ext]), [big.md5ext]);
});

test('AS-06 deleting the working copy of one of two projects that use an asset keeps the asset', async t => {
    const {h, storage} = await startStage2Hub(t);
    const shared = makeAsset('shared');
    const a = await h.tab();
    const b = await h.tab();
    const first = await shareProject([a], makeProject({sprites: ['A'], assets: [shared.md5ext]}));
    await shareProject([b], makeProject({sprites: ['B'], assets: [shared.md5ext]}));
    ok(await api2(a).putAsset(shared, a.reqId()));
    // 1つめのプロジェクトの全タブを閉じ、開き直したタブが作業コピーを戻さないと答える（10.4）。
    a.api.bye();
    await h.clock.flush();
    const c = await h.tab();
    await c.open(first.identity);
    await api2(c).discardWorkingCopy(first.key);
    assert.equal(await storage.getSnapshot(first.key), undefined);
    await sweepAssets(storage);
    assert.deepEqual(await storage.listAssetKeys(), [shared.md5ext]);
});

test('AS-07 a 15MB putAsset is accepted with a 20MB limit and too-large with the default 10MB', async t => {
    const {h, storage} = await startStage2Hub(t);
    const a = await h.tab();
    const withLimit = makeAsset('fifteen-a', 15 * MB);
    const withoutLimit = makeAsset('fifteen-b', 15 * MB);
    ok(await api2(a).putAsset(withLimit, a.reqId(), {assetBytes: 20 * MB}));
    failed(await api2(a).putAsset(withoutLimit, a.reqId()), 'too-large');
    assert.deepEqual(await storage.listAssetKeys(), [withLimit.md5ext]);
});
