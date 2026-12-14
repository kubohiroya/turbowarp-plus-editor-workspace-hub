// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.4 永続化（DB-01〜DB-06）。IndexedDB は fake-indexeddb（試験ごとに新しい IDBFactory）。
// 実装の前に書いた試験で、今は段階2の骨組みの NotImplementedError で失敗する（#991）。

import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {IDBFactory, IDBObjectStore} from 'fake-indexeddb';
import {
    HUB_DB_NAME, type ProjectKey, type ProjectRecordV1, type ProjectRecordV2, type TabId, type UndoRecordV2
} from '../../../src/types.ts';
import {openHubStorage, type StorageProblem} from '../../../src/worker/storage.ts';
import {HUB_DB_VERSION_V2, openHubStorageV2} from '../../../src/worker/storage-v2.ts';
import {FakeClock} from '../../support/fake-clock.ts';
import {flush} from '../../support/flush.ts';
import {failed, ok, startHub} from '../../support/hub-harness.ts';
import {
    api2, applyBatch, createBlock, makeAsset, makeProject, opsBatches, shareProject, startStage2Hub, tKey
} from '../../support/stage2-hub.ts';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 8, 9, 0, 0);
const A = tKey(1);

function recordV1(key: string, fields: Partial<ProjectRecordV1> = {}): ProjectRecordV1 {
    return {
        v: 1, key: key as ProjectKey, kind: 'url', urlProjectId: key.slice(2), saveSeq: 0, lastSave: null, seen: {},
        createdAt: NOW - 60 * DAY, lastOpenedAt: NOW, lastClosedAt: null, ...fields
    };
}

function recordV2(key: string, fields: Partial<ProjectRecordV2> = {}): ProjectRecordV2 {
    return {
        ...recordV1(key), v: 2, version: 1, snapshotVersion: 0, targetKeys: [tKey(0), tKey(1)], assets: [], ...fields
    } as ProjectRecordV2;
}

const open = (factory: IDBFactory, now = () => NOW) => openHubStorageV2({indexedDB: factory, now, workerVersion: 'stage2'});

function rawOpen(factory: IDBFactory): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = factory.open(HUB_DB_NAME);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('blocked: the other connection did not close'));
    });
}

function rawRequest<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

/** Makes `put` and `add` on the `ops` store throw QuotaExceededError the next `times` times; counts the attempts. */
function failOpsWithQuota(t: TestContext, times: number) {
    const state = {left: times, attempts: 0};
    for (const method of ['put', 'add'] as const) {
        const original = IDBObjectStore.prototype[method];
        IDBObjectStore.prototype[method] = function (this: IDBObjectStore, ...args: Parameters<typeof original>) {
            if (this.name === 'ops') {
                state.attempts++;
                if (state.left > 0) {
                    state.left--;
                    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
                }
            }
            return original.apply(this, args);
        } as typeof original;
        t.after(() => { IDBObjectStore.prototype[method] = original; });
    }
    return state;
}

test('DB-01 a stage 2 worker upgrades a version 1 database to version 2 and still reads the stage 1 records', async () => {
    const factory = new IDBFactory();
    const stage1 = await openHubStorage({indexedDB: factory, now: () => NOW, workerVersion: 'stage1'});
    assert.equal(stage1.isPersistent(), true);
    const mark = {saveSeq: 3, tabId: 'tab-x' as TabId, at: NOW - DAY, title: 'Project'};
    ok(await stage1.putProject(recordV1('p:one', {saveSeq: 3, lastSave: mark})));
    stage1.close();

    const storage = await open(factory);
    assert.equal(storage.isPersistent(), true);
    const read = await storage.getProjectV2('p:one' as ProjectKey);
    assert.equal(read?.key, 'p:one');
    assert.equal(read?.saveSeq, 3);
    assert.equal(read?.urlProjectId, 'one');
    assert.deepEqual(read?.lastSave, mark);
    storage.close();

    const db = await rawOpen(factory);
    assert.equal(db.version, HUB_DB_VERSION_V2);
    for (const store of ['meta', 'projects', 'transfer', 'snapshots', 'ops', 'undo', 'assets']) {
        assert.ok(db.objectStoreNames.contains(store), store);
    }
    db.close();
});

test('DB-02 a record of v 1 is read in the version 2 form and written back', async () => {
    const factory = new IDBFactory();
    (await open(factory)).close();
    // 版 2 の DB に、v が 1 の記録を直に置く（移行の途中や、古い版が書いた記録）。
    const db = await rawOpen(factory);
    const old = recordV1('p:old', {saveSeq: 2});
    await rawRequest(db.transaction('projects', 'readwrite').objectStore('projects').put(old));
    db.close();

    const storage = await open(factory);
    const read = await storage.getProjectV2('p:old' as ProjectKey);
    assert.deepEqual(read, {...old, v: 2, version: 0, snapshotVersion: 0, targetKeys: [], assets: []});
    await flush();
    const check = await rawOpen(factory);
    const stored = await rawRequest(check.transaction('projects').objectStore('projects').get('p:old')) as {v: number};
    assert.equal(stored.v, 2);
    check.close();
    storage.close();
});

test('DB-03 the canon, ops, undo and assets read back the same after the worker is replaced', async t => {
    const factory = new IDBFactory();
    const clock = new FakeClock();
    const first = await openHubStorageV2({indexedDB: factory, now: () => clock.now(), workerVersion: 'stage2'});
    const {h} = await startStage2Hub(t, {storage: first, clock});
    const a = await h.tab();
    const b = await h.tab();
    const asset = makeAsset('kept', 128);
    const {key, identity, share, listeners: [, lb]} = await shareProject([a, b], makeProject({sprites: ['A'], assets: [asset.md5ext]}));
    ok(await api2(a).putAsset(asset, a.reqId()));
    ok(await api2(a).claimEdit(key));
    await applyBatch(a, key, 0, [createBlock(A, 'b1', 'g1')]);
    await applyBatch(a, key, 1, [createBlock(A, 'b2', 'g2')]);
    await clock.flush();
    const before = {
        project: await first.getProjectV2(key), snapshot: await first.getSnapshot(key), ops: await first.listOps(key),
        undo: await first.getUndo(key, A), asset: await first.getAsset(asset.md5ext)
    };
    first.close();

    const second = await openHubStorageV2({indexedDB: factory, now: () => clock.now(), workerVersion: 'stage2'});
    assert.deepEqual({
        project: await second.getProjectV2(key), snapshot: await second.getSnapshot(key), ops: await second.listOps(key),
        undo: await second.getUndo(key, A), asset: await second.getAsset(asset.md5ext)
    }, before);
    const h2 = await h.restart({storage: second});
    const a2 = await a.reconnect(h2);
    await a2.open(identity, {resume: {key, baseSaveSeq: 0}});
    const log = ok(await api2(a2).catchUp(key, 0));
    assert.equal(log.how, 'log');
    assert.deepEqual(log.batches, opsBatches(lb));
    const c = await h2.tab();
    await c.open(identity);
    const later = ok(await api2(c).shareProject({key, projectJson: makeProject(), reqId: c.reqId()}));
    assert.equal(later.version, 2);
    assert.deepEqual(later.targetKeys, share.targetKeys);
    assert.deepEqual(new Uint8Array((await api2(c).getAsset(asset.md5ext))!.data), new Uint8Array(asset.data));
    ok(await api2(a2).claimEdit(key));
    assert.equal(ok(await api2(a2).undo(key, A, false, a2.reqId())).applied, true);
});

test('DB-04 cleanup drops the working copy closed 7 days ago (canon, ops, undo) and keeps open ones', async () => {
    const factory = new IDBFactory();
    const storage = await open(factory);
    const old = 'p:old' as ProjectKey;
    const open7 = 'p:open' as ProjectKey;
    const recent = 'p:recent' as ProjectKey;
    const records = [
        recordV2(old, {lastOpenedAt: NOW - 8 * DAY, lastClosedAt: NOW - 8 * DAY}),
        recordV2(open7, {lastOpenedAt: NOW - 8 * DAY, lastClosedAt: NOW - 8 * DAY}),
        recordV2(recent, {lastOpenedAt: NOW - 6 * DAY, lastClosedAt: NOW - 6 * DAY})
    ];
    for (const record of records) {
        ok(await storage.putProjectV2(record));
        ok(await storage.putSnapshot({key: record.key, version: 0, projectJson: makeProject({sprites: ['A']})}));
        ok(await storage.appendOps({key: record.key, version: 1, batch: {from: 'tab-x' as TabId, version: 1, ops: [createBlock(A, 'b1')], sentAt: NOW}},
            record));
        const undo: UndoRecordV2 = {key: record.key, undoKey: A, undo: [{group: 'batch:1', ops: [createBlock(A, 'b1')]}], redo: []};
        ok(await storage.putUndo(undo));
    }
    const result = await storage.cleanup({now: NOW, openKeys: new Set([open7])});
    assert.equal(result.ran, true);
    assert.deepEqual(result.workingCopies, [old]);
    assert.equal(await storage.getSnapshot(old), undefined);
    assert.deepEqual(await storage.listOps(old), []);
    assert.equal(await storage.getUndo(old, A), undefined);
    for (const kept of [open7, recent]) {
        assert.ok(await storage.getSnapshot(kept), kept);
        assert.equal((await storage.listOps(kept)).length, 1, kept);
        assert.ok(await storage.getUndo(kept, A), kept);
    }
    // 記録そのものは段階1の保持（最後に開いてから30日）に従い、まだ残る。
    assert.ok(await storage.getProjectV2(old));
    storage.close();
});

test('DB-05 applyOps out of space cleans up and retries once; failing again it answers storage-quota', async t => {
    const factory = new IDBFactory();
    const clock = new FakeClock(NOW);
    let openKeys: () => ReadonlySet<ProjectKey> = () => new Set();
    const storage = await openHubStorageV2({
        indexedDB: factory, now: () => clock.now(), workerVersion: 'stage2', openKeys: () => openKeys()
    });
    // 閉じて久しい作業コピー：容量不足の掃除で消える。
    const stale = recordV2('p:stale', {lastOpenedAt: NOW - 2 * DAY, lastClosedAt: NOW - 2 * DAY});
    ok(await storage.putProjectV2(stale));
    ok(await storage.putSnapshot({key: stale.key, version: 0, projectJson: makeProject()}));
    const {h} = await startStage2Hub(t, {storage, clock});
    openKeys = () => h.core.openKeys();
    const a = await h.tab();
    const b = await h.tab();
    const {key, listeners: [, lb]} = await shareProject([a, b]);
    ok(await api2(a).claimEdit(key));

    const once = failOpsWithQuota(t, 1);
    assert.equal(await applyBatch(a, key, 0, [createBlock(A, 'b1', 'g1')]), 1);
    assert.equal(once.attempts, 2);
    assert.equal(await storage.getSnapshot(stale.key), undefined);

    const always = failOpsWithQuota(t, Infinity);
    failed(await api2(a).applyOps({key, reqId: a.reqId(), baseVersion: 1, ops: [createBlock(A, 'b2', 'g2')]}), 'storage-quota');
    assert.equal(always.attempts, 2);
    assert.deepEqual((await storage.listOps(key)).map(record => record.version), [1]);
    await clock.flush();
    assert.deepEqual(opsBatches(lb).map(batch => batch.version), [1]);
    // タブが単独に戻るのは、この答えを受けたタブの側の動き（JN・SV の試験）。
});

test('DB-06 a stage 1 worker opening a version 2 database gets VersionError and works from memory', async t => {
    const factory = new IDBFactory();
    (await open(factory)).close();
    const problems: StorageProblem[] = [];
    const stage1 = await openHubStorage({indexedDB: factory, now: () => NOW, workerVersion: 'stage1', onProblem: problem => problems.push(problem)});
    assert.equal(stage1.isPersistent(), false);
    assert.ok(problems.some(problem => problem.kind === 'version-error'), JSON.stringify(problems));
    const h = await startHub(t, {storage: stage1});
    const a = await h.tab();
    assert.equal(ok(a.hello).persistent, false);
    const opened = await a.open({urlProjectId: 'rolled-back'});
    assert.equal(opened.created, true);
});
