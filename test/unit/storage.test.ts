// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.2 保存層（ST-01〜ST-11）。IndexedDB は fake-indexeddb（試験ごとに新しい IDBFactory）。
// 今は骨組みの NotImplementedError で失敗する（#990）。

import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {IDBFactory, IDBObjectStore} from 'fake-indexeddb';
import {HUB_DB_NAME, HUB_DB_VERSION, type ProjectKey, type ProjectRecordV1, type TabId} from '../../src/types.ts';
import {DEFAULT_RETENTION, openHubStorage, type StorageProblem} from '../../src/worker/storage.ts';
import {ok, startHub} from '../support/hub-harness.ts';
import {cloneableFileHandle} from '../support/fake-handles.ts';
import {FakeClock} from '../support/fake-clock.ts';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 8, 9, 0, 0);

function record(key: string, fields: Partial<ProjectRecordV1> = {}): ProjectRecordV1 {
    return {
        v: 1, key: key as ProjectKey, kind: 'url', urlProjectId: key.slice(2), saveSeq: 0, lastSave: null, seen: {},
        createdAt: NOW - 60 * DAY, lastOpenedAt: NOW, lastClosedAt: null, ...fields
    };
}

function open(factory: IDBFactory | null, problems: StorageProblem[] = [], now = () => NOW) {
    return openHubStorage({indexedDB: factory, now, workerVersion: 'test', onProblem: problem => problems.push(problem)});
}

/** Opens the database directly, as another worker version or a test would. */
function rawOpen(factory: IDBFactory, version?: number): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = version === undefined ? factory.open(HUB_DB_NAME) : factory.open(HUB_DB_NAME, version);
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

/** Makes `put` on the projects store throw QuotaExceededError the next `times` times. */
function failPutsWithQuota(t: TestContext, times: number) {
    const original = IDBObjectStore.prototype.put;
    let left = times;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof original>) {
        if (this.name === 'projects' && left > 0) {
            left--;
            throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        return original.apply(this, args);
    } as typeof original;
    t.after(() => { IDBObjectStore.prototype.put = original; });
}

test('ST-01 opening without a database creates the version 1 stores, indexes and meta.schema', async () => {
    const factory = new IDBFactory();
    const storage = await open(factory);
    assert.equal(storage.isPersistent(), true);
    const schema = await storage.getMeta('schema');
    assert.equal(schema?.schemaVersion, HUB_DB_VERSION);
    assert.equal(schema?.createdAt, NOW);
    storage.close();
    const db = await rawOpen(factory);
    assert.equal(db.version, HUB_DB_VERSION);
    assert.deepEqual([...db.objectStoreNames].sort(), ['meta', 'projects', 'transfer']);
    const projects = db.transaction('projects').objectStore('projects');
    assert.equal(projects.keyPath, 'key');
    assert.deepEqual([...projects.indexNames].sort(), ['lastOpenedAt', 'urlProjectId']);
    db.close();
});

test('ST-02 a ProjectRecordV1 written and read back is the same, seen and identity included', async () => {
    const storage = await open(new IDBFactory());
    const written = record('p:2', {
        kind: 'file', urlProjectId: undefined, saveSeq: 3,
        lastSave: {saveSeq: 3, tabId: 'tab-a' as TabId, at: NOW, title: 'A'}, seen: {'tab-a': 7, 'tab-b': 2}
    });
    delete written.urlProjectId;
    assert.deepEqual(await storage.putProject(written), {ok: true});
    assert.deepEqual(await storage.getProject(written.key), written);
});

test('ST-03 a record whose in-memory identity holds a handle is written without it and keeps its kind and version', async () => {
    const storage = await open(new IDBFactory());
    // The hub's in-memory record carries the handle; the stored one must not (S1).
    const inMemory = {...record('p:3', {kind: 'file', saveSeq: 2}), fileHandle: cloneableFileHandle('/F.sb3')} as ProjectRecordV1;
    delete inMemory.urlProjectId;
    assert.deepEqual(await storage.putProject(inMemory), {ok: true});
    const read = await storage.getProject(inMemory.key) as (ProjectRecordV1 & {fileHandle?: unknown}) | undefined;
    assert.equal(read?.kind, 'file');
    assert.equal(read?.saveSeq, 2);
    assert.equal(read?.fileHandle, undefined);
});

test('ST-04 three writes to the same project land in the order they were called', async () => {
    const storage = await open(new IDBFactory());
    const landed: number[] = [];
    await Promise.all([1, 2, 3].map(saveSeq =>
        storage.putProject(record('p:4', {saveSeq})).then(result => {
            assert.deepEqual(result, {ok: true});
            landed.push(saveSeq);
        })));
    assert.deepEqual(landed, [1, 2, 3]);
    assert.equal((await storage.getProject('p:4' as ProjectKey))?.saveSeq, 3);
});

test('ST-05 QuotaExceededError: clean up and retry once; if it fails again, storage-quota', async t => {
    const factory = new IDBFactory();
    const problems: StorageProblem[] = [];
    const storage = await openHubStorage({
        indexedDB: factory, now: () => NOW, workerVersion: 'test', onProblem: problem => problems.push(problem),
        openKeys: () => new Set(['p:open' as ProjectKey])
    });
    ok(await storage.putProject(record('p:closed', {lastOpenedAt: NOW - 2 * DAY, lastClosedAt: NOW - 2 * DAY})));
    ok(await storage.putProject(record('p:open', {lastOpenedAt: NOW - 40 * DAY})));

    failPutsWithQuota(t, 1);
    assert.deepEqual(await storage.putProject(record('p:new')), {ok: true});
    assert.ok(await storage.getProject('p:new' as ProjectKey));
    assert.equal(await storage.getProject('p:closed' as ProjectKey), undefined);
    assert.ok(await storage.getProject('p:open' as ProjectKey));

    failPutsWithQuota(t, 2);
    const result = await storage.putProject(record('p:newer'));
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.error.code, 'storage-quota');
});

test('ST-06 another connection raising the version (versionchange) closes ours; it goes on in memory, persistent false', async () => {
    const factory = new IDBFactory();
    const problems: StorageProblem[] = [];
    const storage = await open(factory, problems);
    ok(await storage.putProject(record('p:6')));
    const newer = await rawOpen(factory, HUB_DB_VERSION + 1);
    newer.close();
    assert.equal(storage.isPersistent(), false);
    assert.ok(problems.some(problem => problem.kind === 'version-change'));
    ok(await storage.putProject(record('p:6b')));
    assert.ok(await storage.getProject('p:6b' as ProjectKey));
});

test('ST-07 a database of a newer, unknown version: VersionError is caught and it works in memory', async () => {
    const factory = new IDBFactory();
    (await rawOpen(factory, HUB_DB_VERSION + 4)).close();
    const problems: StorageProblem[] = [];
    const storage = await open(factory, problems);
    assert.equal(storage.isPersistent(), false);
    assert.ok(problems.some(problem => problem.kind === 'version-error'));
    ok(await storage.putProject(record('p:7')));
    assert.ok(await storage.getProject('p:7' as ProjectKey));
});

test('ST-08 IndexedDB that cannot be opened: the worker works in memory and hello answers persistent false', async t => {
    const refusing = {
        open() { throw new DOMException('The operation is insecure.', 'SecurityError'); }
    } as unknown as IDBFactory;
    const storage = await open(refusing);
    assert.equal(storage.isPersistent(), false);
    const h = await startHub(t, {storage});
    const a = await h.tab();
    assert.equal(ok(a.hello).persistent, false);
    assert.equal(h.core.diagnostics().persistent, false);
});

test('ST-09 cleanup deletes a record unopened for 31 days, not an old record that is open', async () => {
    const storage = await open(new IDBFactory());
    ok(await storage.putProject(record('p:old', {lastOpenedAt: NOW - 31 * DAY, lastClosedAt: NOW - 31 * DAY})));
    ok(await storage.putProject(record('p:open', {lastOpenedAt: NOW - 45 * DAY})));
    ok(await storage.putProject(record('p:recent', {lastOpenedAt: NOW - DAY, lastClosedAt: NOW - DAY})));
    const result = await storage.cleanup({now: NOW, openKeys: new Set(['p:open' as ProjectKey])});
    assert.deepEqual(result, {ran: true, deleted: ['p:old']});
    assert.equal(await storage.getProject('p:old' as ProjectKey), undefined);
    assert.ok(await storage.getProject('p:open' as ProjectKey));
    assert.ok(await storage.getProject('p:recent' as ProjectKey));
});

test('ST-10 after a cleanup today, starting the worker and closing a project do not clean up', async t => {
    const factory = new IDBFactory();
    const clock = new FakeClock(NOW);
    const seeded = await open(factory);
    ok(await seeded.putMeta('lastCleanup', NOW - 60 * 60 * 1000));
    ok(await seeded.putProject(record('p:old', {lastOpenedAt: NOW - 31 * DAY, lastClosedAt: NOW - 31 * DAY})));
    assert.deepEqual(await seeded.cleanup({now: NOW, openKeys: new Set()}), {ran: false, deleted: []});
    seeded.close();

    const h = await startHub(t, {clock, storage: () => open(factory, [], () => clock.now())});
    const a = await h.tab();
    const {key} = ok(await a.api.openProject({identity: {urlProjectId: '10'}, loadSeq: 1}));
    await a.api.closeProject(key);
    await clock.flush();
    assert.ok(await h.storage.getProject('p:old' as ProjectKey));
    assert.equal(await h.storage.getMeta('lastCleanup'), NOW - 60 * 60 * 1000);
    assert.ok(DEFAULT_RETENTION.cleanupEveryMs > 60 * 60 * 1000);
});

test('ST-11 a record of an unknown v is reported, does not crash the read, and is not used', async () => {
    const factory = new IDBFactory();
    (await open(factory)).close();
    const db = await rawOpen(factory);
    await rawRequest(db.transaction('projects', 'readwrite').objectStore('projects').put({...record('p:future'), v: 99}));
    db.close();
    const problems: StorageProblem[] = [];
    const storage = await open(factory, problems);
    assert.equal(await storage.getProject('p:future' as ProjectKey), undefined);
    assert.ok(!(await storage.listProjects()).some(r => r.key === 'p:future'));
    assert.ok(problems.some(problem => problem.kind === 'unknown-record-version' && problem.key === 'p:future'));
});
