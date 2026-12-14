// SPDX-License-Identifier: MPL-2.0
//
// 段階2の永続化（詳細設計 6.2〜6.4、10.7・10.8・10.12）。DB 版 2 のスキーマ（`snapshots`・`ops`・`undo`・`assets`）、
// 版1からの移行、記録の `v` の読み替え、作業コピーの保持と削除を持つ。
// 段階1の `HubStorage` を広げる形にし、段階1の口（記録・転送・meta）はそのまま使えるようにする。
//
// - 版1の記録は、読んだ時に版2の形にして書き戻す（6.3）。
// - op の記録は、プロジェクトの記録と同じトランザクションで書く（R6：版と記録が食い違わない）。
// - 容量不足は、段階1と同じく掃除（force）をして1度だけやり直す（6.4、9章）。
// - 版1の保存しか持たない hub-core のために、版1の保存を版2の形で包む口（`asStorageV2`）も置く。

import {
    HUB_DB_NAME, type AssetRecordV2, type HubRetention, type Md5Ext, type MetaRecords, type OpRecordV2, type ProjectKey,
    type ProjectRecordV1, type ProjectRecordV2, type SnapshotRecordV2, type TransferRecordV1, type UndoKey, type UndoRecordV2
} from '../types.ts';
import {
    DEFAULT_RETENTION, OK, STORES, TRANSFER_KEY, describe, failure, isQuota, openDatabase, serialQueue,
    toStoredRecord, transact, upgradeToV1, whichToDelete, type HubStorage, type OpenHubStorageOptions, type StorageProblem,
    type StorageWrite
} from './storage.ts';

/** The schema version stage 2 writes (6.2). */
export const HUB_DB_VERSION_V2 = 2;

/** Stores the stage 2 schema adds to version 1 (6.2). */
export const STAGE2_STORES = {snapshots: 'snapshots', ops: 'ops', undo: 'undo', assets: 'assets'} as const;

export type CleanupOptions = {now: number; openKeys: ReadonlySet<ProjectKey>; force?: boolean};
export type CleanupResultV2 = {ran: boolean; deleted: ProjectKey[]; workingCopies: ProjectKey[]};

export interface HubStorageV2 extends HubStorage {
    /** A project record in the version 2 form. A record of `v: 1` is turned into `v: 2` and written back (6.3). */
    getProjectV2(key: ProjectKey): Promise<ProjectRecordV2 | undefined>;
    listProjectsV2(): Promise<ProjectRecordV2[]>;
    putProjectV2(record: ProjectRecordV2): Promise<StorageWrite>;

    getSnapshot(key: ProjectKey): Promise<SnapshotRecordV2 | undefined>;
    /** Stores the snapshot and drops the op records up to its version (10.7); with `project`, in the same write. */
    putSnapshot(record: SnapshotRecordV2, project?: ProjectRecordV2): Promise<StorageWrite>;

    /** Op records of the project after `afterVersion` (all when omitted), by version. */
    listOps(key: ProjectKey, afterVersion?: number): Promise<OpRecordV2[]>;
    /** Writes one op record together with the project record that moved to its version (R6). */
    appendOps(record: OpRecordV2, project: ProjectRecordV2): Promise<StorageWrite>;

    getUndo(key: ProjectKey, undoKey: UndoKey): Promise<UndoRecordV2 | undefined>;
    putUndo(record: UndoRecordV2): Promise<StorageWrite>;

    getAsset(md5ext: Md5Ext): Promise<AssetRecordV2 | undefined>;
    putAsset(record: AssetRecordV2): Promise<StorageWrite>;
    deleteAsset(md5ext: Md5Ext): Promise<StorageWrite>;
    /** Every md5ext the `assets` store holds. */
    listAssetKeys(): Promise<Md5Ext[]>;

    /** Drops the working copy of a project: snapshot, ops and undo, and the record's `assets` (10.4, 6.4). */
    deleteWorkingCopy(key: ProjectKey): Promise<StorageWrite>;

    /**
     * Stage 1's cleanup plus the working copies (6.4): those of projects no tab has open and closed longer than
     * `workingCopyMs` ago. `force` (the quota path) drops every working copy no tab has open, oldest closed first.
     */
    cleanup(options: CleanupOptions): Promise<CleanupResultV2>;
}

/** True for storage that has the version 2 stores. */
export const isStorageV2 = (storage: HubStorage): storage is HubStorageV2 =>
    typeof (storage as Partial<HubStorageV2>).getProjectV2 === 'function';

/* ------------------------------------------------------------------------------------------------
 * Records
 * ---------------------------------------------------------------------------------------------- */

/** The stored form of a version 2 record: only its own fields, never handles (S1). */
export function toStoredRecordV2(record: ProjectRecordV2): ProjectRecordV2 {
    const v1 = toStoredRecord({...record, v: 1} as unknown as ProjectRecordV1);
    return {
        ...v1, v: 2, version: record.version, snapshotVersion: record.snapshotVersion,
        targetKeys: [...record.targetKeys], assets: [...record.assets]
    };
}

/** A version 1 record in the version 2 form: no working copy yet. */
export function upgradeRecord(record: ProjectRecordV1): ProjectRecordV2 {
    return {...toStoredRecord(record), v: 2, version: 0, snapshotVersion: 0, targetKeys: [], assets: []};
}

/** The stage 1 view of a record (for the stage 1 methods of the interface). */
const downgradeRecord = (record: ProjectRecordV2): ProjectRecordV1 => toStoredRecord({...record, v: 1} as unknown as ProjectRecordV1);

/** A record without its working copy. */
const withoutWorkingCopy = (record: ProjectRecordV2): ProjectRecordV2 =>
    ({...record, version: 0, snapshotVersion: 0, targetKeys: [], assets: []});

/** Reads a stored value: v 2 as is, v 1 upgraded (`upgraded` true), anything else reported and left out. */
function readRecordV2(value: unknown, report: (problem: StorageProblem) => void): {record: ProjectRecordV2; upgraded: boolean} | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const record = value as {v?: unknown; key?: unknown};
    if (record.v === 2) return {record: value as ProjectRecordV2, upgraded: false};
    if (record.v === 1) return {record: upgradeRecord(value as ProjectRecordV1), upgraded: true};
    report({kind: 'unknown-record-version', key: String(record.key), message: `project record of unknown version ${String(record.v)}`});
    return undefined;
}

/** When a working copy counts as closed: the last close, or never while a tab may still come back (6.4). */
const closedAt = (record: ProjectRecordV2) => record.lastClosedAt;

/** Working copies the cleanup drops, besides those of the records it deletes. */
function workingCopiesToDrop(records: ProjectRecordV2[], withCopy: ReadonlySet<ProjectKey>, options: CleanupOptions,
    retention: HubRetention): ProjectKey[] {
    const closed = records.filter(record => withCopy.has(record.key) && !options.openKeys.has(record.key));
    if (options.force) {
        return closed.sort((a, b) => (closedAt(a) ?? a.lastOpenedAt) - (closedAt(b) ?? b.lastOpenedAt)).map(record => record.key);
    }
    return closed.filter(record => {
        const at = closedAt(record);
        return at !== null && options.now - at > retention.workingCopyMs;
    }).map(record => record.key);
}

const assetCopy = (record: AssetRecordV2): AssetRecordV2 => {
    if (!(record.data instanceof ArrayBuffer)) throw new TypeError('asset data must be an ArrayBuffer (R3)');
    return {md5ext: record.md5ext, assetType: record.assetType, dataFormat: record.dataFormat, data: record.data, bytes: record.data.byteLength};
};

/* ------------------------------------------------------------------------------------------------
 * Memory only
 * ---------------------------------------------------------------------------------------------- */

/** Version 2 storage in memory only (`isPersistent()` is false). */
export function createMemoryStorageV2(options: Partial<Pick<OpenHubStorageOptions, 'now' | 'retention' | 'onProblem'>> = {}): HubStorageV2 {
    const retention = {...DEFAULT_RETENTION, ...options.retention};
    const report = (problem: StorageProblem) => {
        try {
            options.onProblem?.(problem);
        } catch {
            // A problem listener must not break the storage.
        }
    };
    const projects = new Map<ProjectKey, ProjectRecordV2>();
    const snapshots = new Map<ProjectKey, SnapshotRecordV2>();
    const ops = new Map<ProjectKey, Map<number, OpRecordV2>>();
    const undo = new Map<ProjectKey, Map<UndoKey, UndoRecordV2>>();
    const assets = new Map<Md5Ext, AssetRecordV2>();
    const meta = new Map<string, unknown>();
    let transfer: TransferRecordV1 | undefined;
    const clone = <T>(value: T): T => structuredClone(value);

    const dropWorkingCopy = (key: ProjectKey) => {
        snapshots.delete(key);
        ops.delete(key);
        undo.delete(key);
        const record = projects.get(key);
        if (record) projects.set(key, withoutWorkingCopy(record));
    };
    const getV2 = (key: ProjectKey) => {
        const read = readRecordV2(projects.get(key), report);
        if (read?.upgraded) projects.set(key, read.record);
        return read && clone(read.record);
    };

    const storage: HubStorageV2 = {
        isPersistent: () => false,
        listProjects: async () => (await storage.listProjectsV2()).map(downgradeRecord),
        getProject: async key => {
            const record = getV2(key);
            return record && downgradeRecord(record);
        },
        putProject: async record => {
            const existing = getV2(record.key);
            const upgraded = upgradeRecord(record);
            projects.set(record.key, existing
                ? {...upgraded, version: existing.version, snapshotVersion: existing.snapshotVersion, targetKeys: existing.targetKeys, assets: existing.assets}
                : upgraded);
            return OK;
        },
        deleteProject: async key => {
            dropWorkingCopy(key);
            projects.delete(key);
            return OK;
        },
        getTransfer: async () => transfer && clone(transfer),
        putTransfer: async record => {
            transfer = clone(record);
            return OK;
        },
        getMeta: async key => clone(meta.get(key)) as never,
        putMeta: async (key, value) => {
            meta.set(key, clone(value));
            return OK;
        },
        getProjectV2: async key => getV2(key),
        listProjectsV2: async () => [...projects.keys()].map(getV2).filter((record): record is ProjectRecordV2 => !!record),
        putProjectV2: async record => {
            projects.set(record.key, toStoredRecordV2(record));
            return OK;
        },
        getSnapshot: async key => clone(snapshots.get(key)),
        putSnapshot: async (record, project) => {
            snapshots.set(record.key, clone(record));
            const log = ops.get(record.key);
            if (log) for (const version of [...log.keys()]) if (version <= record.version) log.delete(version);
            if (project) projects.set(project.key, toStoredRecordV2(project));
            return OK;
        },
        listOps: async (key, afterVersion = -Infinity) => [...(ops.get(key)?.values() ?? [])]
            .filter(record => record.version > afterVersion).sort((a, b) => a.version - b.version).map(clone),
        appendOps: async (record, project) => {
            let log = ops.get(record.key);
            if (!log) ops.set(record.key, log = new Map());
            log.set(record.version, clone(record));
            projects.set(project.key, toStoredRecordV2(project));
            return OK;
        },
        getUndo: async (key, undoKey) => clone(undo.get(key)?.get(undoKey)),
        putUndo: async record => {
            let buffers = undo.get(record.key);
            if (!buffers) undo.set(record.key, buffers = new Map());
            buffers.set(record.undoKey, clone(record));
            return OK;
        },
        getAsset: async md5ext => clone(assets.get(md5ext)),
        putAsset: async record => {
            assets.set(record.md5ext, clone(assetCopy(record)));
            return OK;
        },
        deleteAsset: async md5ext => {
            assets.delete(md5ext);
            return OK;
        },
        listAssetKeys: async () => [...assets.keys()].sort(),
        deleteWorkingCopy: async key => {
            dropWorkingCopy(key);
            return OK;
        },
        cleanup: async cleanupOptions => {
            if (!cleanupOptions.force) {
                const last = meta.get('lastCleanup') as number | undefined;
                if (last !== undefined && cleanupOptions.now - last < retention.cleanupEveryMs) return {ran: false, deleted: [], workingCopies: []};
            }
            const records = await storage.listProjectsV2();
            const deleted = whichToDelete(records.map(downgradeRecord), cleanupOptions, retention);
            const withCopy = new Set(snapshots.keys());
            const workingCopies = new Set(workingCopiesToDrop(records, withCopy, cleanupOptions, retention));
            for (const key of deleted) if (withCopy.has(key)) workingCopies.add(key);
            for (const key of workingCopies) dropWorkingCopy(key);
            for (const key of deleted) projects.delete(key);
            if (!cleanupOptions.force) meta.set('lastCleanup', cleanupOptions.now);
            return {ran: true, deleted, workingCopies: [...workingCopies]};
        },
        close: () => {}
    };
    return storage;
}

/* ------------------------------------------------------------------------------------------------
 * A version 1 storage seen as version 2 (stage 1 tests and a hub given stage 1 storage)
 * ---------------------------------------------------------------------------------------------- */

/**
 * Stage 1 storage with the stage 2 stores in memory: records go to `inner` in the version 1 form, the working
 * copies and assets live only as long as this object.
 */
export function asStorageV2(inner: HubStorage, options: Partial<Pick<OpenHubStorageOptions, 'now' | 'retention'>> = {}): HubStorageV2 {
    if (isStorageV2(inner)) return inner;
    const memory = createMemoryStorageV2(options);
    const merge = async (record: ProjectRecordV1 | undefined) => {
        if (!record) return undefined;
        const kept = await memory.getProjectV2(record.key);
        const upgraded = upgradeRecord(record);
        return kept ? {...upgraded, version: kept.version, snapshotVersion: kept.snapshotVersion, targetKeys: kept.targetKeys, assets: kept.assets} : upgraded;
    };
    return {
        ...memory,
        isPersistent: () => inner.isPersistent(),
        listProjects: () => inner.listProjects(),
        getProject: key => inner.getProject(key),
        putProject: record => inner.putProject(record),
        deleteProject: async key => {
            await memory.deleteProject(key);
            return inner.deleteProject(key);
        },
        getTransfer: () => inner.getTransfer(),
        putTransfer: record => inner.putTransfer(record),
        getMeta: key => inner.getMeta(key),
        putMeta: (key, value) => inner.putMeta(key, value),
        getProjectV2: async key => merge(await inner.getProject(key)),
        listProjectsV2: async () => {
            const records = await inner.listProjects();
            return (await Promise.all(records.map(merge))).filter((record): record is ProjectRecordV2 => !!record);
        },
        putProjectV2: async record => {
            await memory.putProjectV2(record);
            return inner.putProject(downgradeRecord(record));
        },
        putSnapshot: async (record, project) => {
            await memory.putSnapshot(record, project);
            return project ? inner.putProject(downgradeRecord(project)) : OK;
        },
        appendOps: async (record, project) => {
            await memory.appendOps(record, project);
            return inner.putProject(downgradeRecord(project));
        },
        cleanup: async cleanupOptions => {
            const result = await inner.cleanup(cleanupOptions);
            for (const key of result.deleted) await memory.deleteProject(key);
            return {...result, workingCopies: []};
        },
        close: () => inner.close()
    };
}

/* ------------------------------------------------------------------------------------------------
 * IndexedDB
 * ---------------------------------------------------------------------------------------------- */

/**
 * Deletes the records of one project from `ops` or `undo` through their `key` index (no IDBKeyRange: the factory is
 * passed in, and its global may be missing). `drop` picks by the primary key `[key, version]` or `[key, undoKey]`.
 */
function deleteOfProject(transaction: IDBTransaction, store: string, key: ProjectKey, drop: (primaryKey: IDBValidKey[]) => boolean = () => true) {
    const objectStore = transaction.objectStore(store);
    const request = objectStore.index('key').getAllKeys(key);
    request.onsuccess = () => {
        for (const primaryKey of request.result) if (drop(primaryKey as IDBValidKey[])) objectStore.delete(primaryKey);
    };
}

/** Opens (creating or upgrading to version 2) the database. Like stage 1, never rejects: memory only on failure. */
export async function openHubStorageV2(options: OpenHubStorageOptions): Promise<HubStorageV2> {
    const report = (problem: StorageProblem) => {
        try {
            options.onProblem?.(problem);
        } catch {
            // A problem listener must not break the storage.
        }
    };
    const memory = createMemoryStorageV2({retention: options.retention, now: options.now});
    if (!options.indexedDB) {
        report({kind: 'open-failed', message: 'IndexedDB is not available'});
        return memory;
    }
    let db: IDBDatabase;
    try {
        db = await openDatabase(options.indexedDB, options, HUB_DB_VERSION_V2, (database, transaction, oldVersion) => {
            // 1つずつ順に上げる（0→1、1→2）。消す移行はしない（6.3）。
            if (oldVersion < 1) upgradeToV1(database, transaction, options);
            if (oldVersion < 2) {
                database.createObjectStore(STAGE2_STORES.snapshots, {keyPath: 'key'});
                database.createObjectStore(STAGE2_STORES.ops, {keyPath: ['key', 'version']}).createIndex('key', 'key', {unique: false});
                database.createObjectStore(STAGE2_STORES.undo, {keyPath: ['key', 'undoKey']}).createIndex('key', 'key', {unique: false});
                database.createObjectStore(STAGE2_STORES.assets, {keyPath: 'md5ext'});
                const schema: MetaRecords['schema'] = {schemaVersion: HUB_DB_VERSION_V2, createdAt: options.now(), writtenBy: options.workerVersion};
                transaction.objectStore(STORES.meta).put(schema, 'schema');
            }
        });
    } catch (error) {
        const versionError = !!error && typeof error === 'object' && (error as {name?: unknown}).name === 'VersionError';
        report({kind: versionError ? 'version-error' : 'open-failed', message: describe(error)});
        return memory;
    }
    return createIndexedDbStorageV2(db, memory, options, report);
}

function createIndexedDbStorageV2(db: IDBDatabase, memory: HubStorageV2, options: OpenHubStorageOptions,
    report: (problem: StorageProblem) => void): HubStorageV2 {
    const retention = {...DEFAULT_RETENTION, ...options.retention};
    const queue = serialQueue();
    let persistent = true;
    const {snapshots: SNAPSHOTS, ops: OPS, undo: UNDO, assets: ASSETS} = STAGE2_STORES;

    const toMemory = () => {
        if (!persistent) return;
        persistent = false;
        try {
            db.close();
        } catch {
            // Already closed.
        }
    };
    db.onversionchange = () => {
        report({kind: 'version-change', message: 'another version of the hub upgraded the database; working from memory'});
        toMemory();
    };
    db.onclose = () => {
        if (persistent) report({kind: 'open-failed', message: 'the browser closed the database; working from memory'});
        toMemory();
    };

    /** A write with the quota path: on QuotaExceededError clean up (forced) and retry once (6.4, 9). */
    const write = async (key: string, run: () => Promise<unknown>): Promise<StorageWrite> => {
        try {
            await run();
            return OK;
        } catch (error) {
            if (!isQuota(error)) {
                report({kind: 'write-failed', key, message: describe(error)});
                return failure('storage-failed', `writing ${key} failed: ${describe(error)}`);
            }
            report({kind: 'quota', key, message: describe(error)});
        }
        try {
            await storage.cleanup({now: options.now(), openKeys: options.openKeys?.() ?? new Set(), force: true});
        } catch (error) {
            report({kind: 'write-failed', key, message: `cleanup after the quota failed: ${describe(error)}`});
        }
        try {
            await run();
            return OK;
        } catch (error) {
            report({kind: isQuota(error) ? 'quota' : 'write-failed', key, message: describe(error)});
            return isQuota(error)
                ? failure('storage-quota', `no space to write ${key}, even after a cleanup`)
                : failure('storage-failed', `writing ${key} failed: ${describe(error)}`);
        }
    };
    /** A write of one project's stores, in the project's queue (or to memory once the database is gone). */
    const projectWrite = (key: ProjectKey, label: string, stores: string[], run: (transaction: IDBTransaction) => void,
        fallback: () => Promise<StorageWrite>) =>
        queue(`project:${key}`, () => persistent ? write(label, () => transact(db, stores, 'readwrite', run)) : fallback());

    const readFailed = (what: string) => (error: unknown) => {
        report({kind: 'write-failed', key: what, message: `reading failed: ${describe(error)}`});
        return undefined;
    };
    const read = <T>(store: string, key: IDBValidKey) =>
        transact<T>(db, store, 'readonly', transaction => transaction.objectStore(store).get(key) as IDBRequest<T>)
            .catch(readFailed(String(key)));
    const readAll = <T>(store: string, projectKey?: ProjectKey) =>
        transact<T[]>(db, store, 'readonly', transaction => (projectKey === undefined ? transaction.objectStore(store).getAll()
            : transaction.objectStore(store).index('key').getAll(projectKey)) as IDBRequest<T[]>)
            .catch(readFailed(store)).then(values => values ?? []);
    const readKeys = (store: string) =>
        transact<IDBValidKey[]>(db, store, 'readonly', transaction => transaction.objectStore(store).getAllKeys())
            .catch(readFailed(store)).then(keys => keys ?? []);

    /** Writes back records read in the version 1 form (6.3). */
    const writeBack = (records: ProjectRecordV2[]) => Promise.all(records.map(record => storage.putProjectV2(record)));
    /** Deletes the working copy inside a transaction over projects, snapshots, ops and undo; `resetRecord` keeps the record. */
    const dropWorkingCopy = (transaction: IDBTransaction, key: ProjectKey, resetRecord = true) => {
        transaction.objectStore(SNAPSHOTS).delete(key);
        deleteOfProject(transaction, OPS, key);
        deleteOfProject(transaction, UNDO, key);
        if (!resetRecord) return;
        const projects = transaction.objectStore(STORES.projects);
        const request = projects.get(key);
        request.onsuccess = () => {
            const read = readRecordV2(request.result, report);
            if (read) projects.put(withoutWorkingCopy(read.record));
        };
    };
    const WORKING_COPY_STORES = [STORES.projects, SNAPSHOTS, OPS, UNDO];

    const storage: HubStorageV2 = {
        isPersistent: () => persistent,
        async listProjects() {
            return (await storage.listProjectsV2()).map(downgradeRecord);
        },
        async getProject(key) {
            const record = await storage.getProjectV2(key);
            return record && downgradeRecord(record);
        },
        async putProject(record) {
            const existing = await storage.getProjectV2(record.key);
            const upgraded = upgradeRecord(record);
            return storage.putProjectV2(existing
                ? {...upgraded, version: existing.version, snapshotVersion: existing.snapshotVersion, targetKeys: existing.targetKeys, assets: existing.assets}
                : upgraded);
        },
        deleteProject(key) {
            return projectWrite(key, key, WORKING_COPY_STORES, transaction => {
                dropWorkingCopy(transaction, key, false);
                transaction.objectStore(STORES.projects).delete(key);
            }, () => memory.deleteProject(key));
        },
        async getTransfer() {
            if (!persistent) return memory.getTransfer();
            const value = await read<unknown>(STORES.transfer, TRANSFER_KEY);
            if (!value) return undefined;
            if ((value as {v?: unknown}).v === 1) return value as TransferRecordV1;
            report({kind: 'unknown-record-version', key: TRANSFER_KEY, message: 'transfer record of an unknown version'});
            return undefined;
        },
        putTransfer(record) {
            return queue('transfer', () => persistent
                ? write(TRANSFER_KEY, () => transact(db, STORES.transfer, 'readwrite',
                    transaction => transaction.objectStore(STORES.transfer).put(record, TRANSFER_KEY)))
                : memory.putTransfer(record));
        },
        async getMeta(key) {
            if (!persistent) return memory.getMeta(key);
            return await read(STORES.meta, key) as never;
        },
        putMeta(key, value) {
            return queue(`meta:${key}`, () => persistent
                ? write(`meta:${key}`, () => transact(db, STORES.meta, 'readwrite', transaction => transaction.objectStore(STORES.meta).put(value, key)))
                : memory.putMeta(key, value));
        },

        async getProjectV2(key) {
            if (!persistent) return memory.getProjectV2(key);
            const read = readRecordV2(await queue(`project:${key}`, () => read_(key)), report);
            if (read?.upgraded) await writeBack([read.record]);
            return read?.record;
        },
        async listProjectsV2() {
            if (!persistent) return memory.listProjectsV2();
            const reads = (await readAll<unknown>(STORES.projects)).map(value => readRecordV2(value, report))
                .filter((read): read is {record: ProjectRecordV2; upgraded: boolean} => !!read);
            await writeBack(reads.filter(read => read.upgraded).map(read => read.record));
            return reads.map(read => read.record);
        },
        putProjectV2(record) {
            const stored = toStoredRecordV2(record);
            return projectWrite(stored.key, stored.key, [STORES.projects],
                transaction => { transaction.objectStore(STORES.projects).put(stored); }, () => memory.putProjectV2(stored));
        },

        async getSnapshot(key) {
            if (!persistent) return memory.getSnapshot(key);
            return await read<SnapshotRecordV2>(SNAPSHOTS, key) ?? undefined;
        },
        putSnapshot(record, project) {
            const stored = project && toStoredRecordV2(project);
            return projectWrite(record.key, `snapshot:${record.key}`, [SNAPSHOTS, OPS, STORES.projects], transaction => {
                transaction.objectStore(SNAPSHOTS).put(record);
                deleteOfProject(transaction, OPS, record.key, primaryKey => (primaryKey[1] as number) <= record.version);
                if (stored) transaction.objectStore(STORES.projects).put(stored);
            }, () => memory.putSnapshot(record, stored));
        },
        async listOps(key, afterVersion) {
            if (!persistent) return memory.listOps(key, afterVersion);
            const after = afterVersion ?? -Infinity;
            // 索引の中は主キー（[key, version]）の順なので、版の順に並ぶ。
            return (await readAll<OpRecordV2>(OPS, key)).filter(record => record.version > after);
        },
        appendOps(record, project) {
            const stored = toStoredRecordV2(project);
            return projectWrite(record.key, `ops:${record.key}:${record.version}`, [OPS, STORES.projects], transaction => {
                transaction.objectStore(OPS).put(record);
                transaction.objectStore(STORES.projects).put(stored);
            }, () => memory.appendOps(record, stored));
        },
        async getUndo(key, undoKey) {
            if (!persistent) return memory.getUndo(key, undoKey);
            return await read<UndoRecordV2>(UNDO, [key, undoKey]) ?? undefined;
        },
        putUndo(record) {
            return projectWrite(record.key, `undo:${record.key}:${record.undoKey}`, [UNDO],
                transaction => { transaction.objectStore(UNDO).put(record); }, () => memory.putUndo(record));
        },

        async getAsset(md5ext) {
            if (!persistent) return memory.getAsset(md5ext);
            return await read<AssetRecordV2>(ASSETS, md5ext) ?? undefined;
        },
        putAsset(record) {
            let stored: AssetRecordV2;
            try {
                stored = assetCopy(record);
            } catch (error) {
                return Promise.resolve(failure('storage-failed', describe(error)));
            }
            return queue(`asset:${record.md5ext}`, () => persistent
                ? write(`asset:${record.md5ext}`, () => transact(db, ASSETS, 'readwrite', transaction => transaction.objectStore(ASSETS).put(stored)))
                : memory.putAsset(stored));
        },
        deleteAsset(md5ext) {
            return queue(`asset:${md5ext}`, () => persistent
                ? write(`asset:${md5ext}`, () => transact(db, ASSETS, 'readwrite', transaction => transaction.objectStore(ASSETS).delete(md5ext)))
                : memory.deleteAsset(md5ext));
        },
        async listAssetKeys() {
            if (!persistent) return memory.listAssetKeys();
            return (await readKeys(ASSETS)).map(String);
        },
        deleteWorkingCopy(key) {
            return projectWrite(key, `working-copy:${key}`, WORKING_COPY_STORES, transaction => dropWorkingCopy(transaction, key),
                () => memory.deleteWorkingCopy(key));
        },

        async cleanup(cleanupOptions) {
            if (!persistent) return memory.cleanup(cleanupOptions);
            if (!cleanupOptions.force) {
                const last = await storage.getMeta('lastCleanup');
                if (last !== undefined && cleanupOptions.now - last < retention.cleanupEveryMs) return {ran: false, deleted: [], workingCopies: []};
            }
            const records = await storage.listProjectsV2();
            const deleted = whichToDelete(records.map(downgradeRecord), cleanupOptions, retention);
            const withCopy = new Set((await readKeys(SNAPSHOTS)).map(key => String(key) as ProjectKey));
            const workingCopies = new Set(workingCopiesToDrop(records, withCopy, cleanupOptions, retention));
            for (const key of deleted) if (withCopy.has(key)) workingCopies.add(key);
            if (deleted.length > 0 || workingCopies.size > 0) {
                // 消すことは場所を空けるので、容量不足の道を通さない。
                await transact(db, WORKING_COPY_STORES, 'readwrite', transaction => {
                    for (const key of workingCopies) dropWorkingCopy(transaction, key, !deleted.includes(key));
                    for (const key of deleted) transaction.objectStore(STORES.projects).delete(key);
                }).catch(error => report({kind: 'write-failed', message: `cleanup failed: ${describe(error)}`}));
            }
            if (!cleanupOptions.force) await storage.putMeta('lastCleanup', cleanupOptions.now);
            return {ran: true, deleted, workingCopies: [...workingCopies]};
        },
        close() {
            toMemory();
        }
    };
    /** Reads one project record value (in the project's queue, so it sees the writes asked for before it). */
    const read_ = (key: ProjectKey) => read<unknown>(STORES.projects, key);
    return storage;
}

