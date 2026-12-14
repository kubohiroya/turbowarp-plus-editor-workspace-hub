// SPDX-License-Identifier: MPL-2.0
//
// hub の永続化（詳細設計 6章）。IndexedDB `tw-plus-workspace-hub` の版1のスキーマ、移行、
// プロジェクトごとの書き込みの直列化、容量不足の扱い、掃除（6.4）を持つ。
// IndexedDB が使えないときは、同じ形のメモリだけの保存を返す（`isPersistent()` が偽）。
// 開いている途中で別の版が DB を上げたら（`versionchange`）、接続を閉じてメモリだけに切り替える（6.3）。

import {
    HUB_DB_NAME, HUB_DB_VERSION, type HubError, type HubErrorCode, type HubRetention, type MetaRecords, type ProjectKey,
    type ProjectRecordV1, type SaveMark, type TransferRecordV1
} from '../types.ts';

/** Stage 1 retention defaults (Q4): records unopened for 30 days, cleanup at most once a day. */
export const DEFAULT_RETENTION: HubRetention = {
    projectRecordMs: 30 * 24 * 60 * 60 * 1000,
    workingCopyMs: 7 * 24 * 60 * 60 * 1000,
    cleanupEveryMs: 24 * 60 * 60 * 1000
};

/** A write either lands or fails with `storage-quota` / `storage-failed` / `storage-blocked` as a value. */
export type StorageWrite = {ok: true} | {ok: false; error: HubError};

/** Something the storage noticed and kept going after (for `diagnostics` and tests). */
export interface StorageProblem {
    kind: 'unknown-record-version' | 'write-failed' | 'quota' | 'version-change' | 'version-error' | 'open-failed' | 'handle-not-storable';
    key?: string;
    message: string;
}

export interface HubStorage {
    /** False when working from memory only: IndexedDB could not be opened, was newer, or another version took it. */
    isPersistent(): boolean;
    /** Every readable record. Records of an unknown `v` are reported and left out. */
    listProjects(): Promise<ProjectRecordV1[]>;
    getProject(key: ProjectKey): Promise<ProjectRecordV1 | undefined>;
    /** Writes to one project run in the order they were called. Resolves after the write landed. */
    putProject(record: ProjectRecordV1): Promise<StorageWrite>;
    deleteProject(key: ProjectKey): Promise<StorageWrite>;
    getTransfer(): Promise<TransferRecordV1 | undefined>;
    putTransfer(record: TransferRecordV1): Promise<StorageWrite>;
    getMeta<K extends keyof MetaRecords>(key: K): Promise<MetaRecords[K] | undefined>;
    putMeta<K extends keyof MetaRecords>(key: K, value: MetaRecords[K]): Promise<StorageWrite>;
    /**
     * Deletes project records no tab has open and nobody opened within the retention (6.4). Runs at most once per
     * `cleanupEveryMs` (`meta.lastCleanup`) unless `force` (the quota path).
     */
    cleanup(options: {now: number; openKeys: ReadonlySet<ProjectKey>; force?: boolean}): Promise<{ran: boolean; deleted: ProjectKey[]}>;
    close(): void;
}

export interface OpenHubStorageOptions {
    /** `self.indexedDB` in the worker; null or a factory that fails means memory only. */
    indexedDB: IDBFactory | null | undefined;
    now(): number;
    workerVersion: string;
    retention?: Partial<HubRetention>;
    /** Keys a tab has open now: the quota path never deletes them. The worker passes the core's open projects. */
    openKeys?: () => ReadonlySet<ProjectKey>;
    onProblem?(problem: StorageProblem): void;
}

export const STORES = {meta: 'meta', projects: 'projects', transfer: 'transfer'} as const;
export const TRANSFER_KEY = 'latest';
/** How long `open` may stay blocked by an older connection that does not close before the hub gives up on it. */
const OPEN_BLOCKED_MS = 5000;

export const OK: StorageWrite = {ok: true};
export const failure = (code: HubErrorCode, message: string): StorageWrite => ({ok: false, error: {code, message}});
export const describe = (error: unknown) => error && typeof error === 'object' && 'name' in error && 'message' in error
    ? `${String(error.name)}: ${String(error.message)}` : String(error);
export const isQuota = (error: unknown) => !!error && typeof error === 'object' && (error as {name?: unknown}).name === 'QuotaExceededError';

/**
 * The stored form of a record: only the fields of ProjectRecordV1. The hub's in-memory project may carry file and
 * folder handles; they are never written (S1).
 */
export function toStoredRecord(record: ProjectRecordV1): ProjectRecordV1 {
    const stored: ProjectRecordV1 = {
        v: 1, key: record.key, kind: record.kind, saveSeq: record.saveSeq,
        lastSave: record.lastSave ? copyMark(record.lastSave) : null,
        seen: {...record.seen}, createdAt: record.createdAt, lastOpenedAt: record.lastOpenedAt, lastClosedAt: record.lastClosedAt
    };
    if (record.urlProjectId !== undefined) stored.urlProjectId = record.urlProjectId;
    return stored;
}

export function copyMark(mark: SaveMark): SaveMark {
    const copy: SaveMark = {saveSeq: mark.saveSeq, tabId: mark.tabId, at: mark.at};
    if (mark.title !== undefined) copy.title = mark.title;
    if (mark.overwroteNewer !== undefined) copy.overwroteNewer = mark.overwroteNewer;
    if (mark.version !== undefined) copy.version = mark.version;
    return copy;
}

/** A record read back, or undefined (reported) when its `v` is not one this build knows. */
function readRecord(value: unknown, report: (problem: StorageProblem) => void): ProjectRecordV1 | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const record = value as {v?: unknown; key?: unknown};
    if (record.v === 1) return value as ProjectRecordV1;
    report({kind: 'unknown-record-version', key: String(record.key), message: `project record of unknown version ${String(record.v)}`});
    return undefined;
}

export function whichToDelete(records: ProjectRecordV1[], options: {now: number; openKeys: ReadonlySet<ProjectKey>; force?: boolean},
    retention: HubRetention): ProjectKey[] {
    const closed = records.filter(record => !options.openKeys.has(record.key));
    if (options.force) {
        // The quota path: everything no tab has open, the longest closed first.
        return closed.sort((a, b) => (a.lastClosedAt ?? a.lastOpenedAt) - (b.lastClosedAt ?? b.lastOpenedAt)).map(record => record.key);
    }
    return closed.filter(record => options.now - record.lastOpenedAt > retention.projectRecordMs).map(record => record.key);
}

/** Runs the writes of one key one after another, in the order they were asked for. */
export function serialQueue() {
    const tails = new Map<string, Promise<unknown>>();
    return <T>(key: string, run: () => Promise<T>): Promise<T> => {
        const next = (tails.get(key) ?? Promise.resolve()).then(run, run);
        const tail = next.catch(() => undefined);
        tails.set(key, tail);
        void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
        return next;
    };
}

/* ------------------------------------------------------------------------------------------------
 * Memory only
 * ---------------------------------------------------------------------------------------------- */

/** Storage that keeps everything in memory (`isPersistent()` is false). */
export function createMemoryStorage(options: Partial<Pick<OpenHubStorageOptions, 'now' | 'retention' | 'onProblem'>> = {}): HubStorage {
    const retention = {...DEFAULT_RETENTION, ...options.retention};
    const projects = new Map<ProjectKey, ProjectRecordV1>();
    const meta = new Map<string, unknown>();
    let transfer: TransferRecordV1 | undefined;
    const clone = <T>(value: T): T => structuredClone(value);

    return {
        isPersistent: () => false,
        listProjects: async () => [...projects.values()].map(clone),
        getProject: async key => {
            const record = projects.get(key);
            return record && clone(record);
        },
        putProject: async record => {
            projects.set(record.key, toStoredRecord(record));
            return OK;
        },
        deleteProject: async key => {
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
        cleanup: async cleanupOptions => {
            if (!cleanupOptions.force) {
                const last = meta.get('lastCleanup') as number | undefined;
                if (last !== undefined && cleanupOptions.now - last < retention.cleanupEveryMs) return {ran: false, deleted: []};
            }
            const deleted = whichToDelete([...projects.values()], cleanupOptions, retention);
            for (const key of deleted) projects.delete(key);
            if (!cleanupOptions.force) meta.set('lastCleanup', cleanupOptions.now);
            return {ran: true, deleted};
        },
        close: () => {}
    };
}

/* ------------------------------------------------------------------------------------------------
 * IndexedDB
 * ---------------------------------------------------------------------------------------------- */

/** Opens (and creates or upgrades) the database. Never rejects: on any failure it returns memory-only storage. */
export async function openHubStorage(options: OpenHubStorageOptions): Promise<HubStorage> {
    const report = (problem: StorageProblem) => {
        try {
            options.onProblem?.(problem);
        } catch {
            // A problem listener must not break the storage.
        }
    };
    const memory = createMemoryStorage({retention: options.retention});
    if (!options.indexedDB) {
        report({kind: 'open-failed', message: 'IndexedDB is not available'});
        return memory;
    }
    let db: IDBDatabase;
    try {
        db = await openDatabase(options.indexedDB, options);
    } catch (error) {
        const versionError = !!error && typeof error === 'object' && (error as {name?: unknown}).name === 'VersionError';
        report({kind: versionError ? 'version-error' : 'open-failed', message: describe(error)});
        return memory;
    }
    return createIndexedDbStorage(db, memory, options, report);
}

/** The version 1 step of `onupgradeneeded` (0→1). Version 2 runs it first, then its own step (6.3). */
export function upgradeToV1(database: IDBDatabase, transaction: IDBTransaction, options: Pick<OpenHubStorageOptions, 'now' | 'workerVersion'>): void {
    database.createObjectStore(STORES.meta);
    const projects = database.createObjectStore(STORES.projects, {keyPath: 'key'});
    projects.createIndex('urlProjectId', 'urlProjectId', {unique: false});
    projects.createIndex('lastOpenedAt', 'lastOpenedAt', {unique: false});
    database.createObjectStore(STORES.transfer);
    const schema: MetaRecords['schema'] = {schemaVersion: 1, createdAt: options.now(), writtenBy: options.workerVersion};
    transaction.objectStore(STORES.meta).put(schema, 'schema');
}

/** Opens the database at `version`; `upgrade` runs the steps from `oldVersion` up. */
export function openDatabase(factory: IDBFactory, options: OpenHubStorageOptions, version = HUB_DB_VERSION,
    upgrade: (database: IDBDatabase, transaction: IDBTransaction, oldVersion: number) => void =
    (database, transaction, oldVersion) => { if (oldVersion < 1) upgradeToV1(database, transaction, options); }): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        let settled = false;
        let blockedTimer: ReturnType<typeof setTimeout> | undefined;
        const settle = (run: () => void) => {
            if (settled) return;
            settled = true;
            if (blockedTimer !== undefined) clearTimeout(blockedTimer);
            run();
        };
        const request = factory.open(HUB_DB_NAME, version);
        request.onupgradeneeded = event => {
            const database = request.result;
            const transaction = request.transaction!;
            // One step per version, from the old one up (6.3). Nothing is deleted.
            upgrade(database, transaction, event.oldVersion);
        };
        request.onsuccess = () => {
            const database = request.result;
            if (settled) {
                database.close();
                return;
            }
            settle(() => resolve(database));
        };
        request.onerror = () => settle(() => reject(request.error));
        request.onblocked = () => {
            // An older connection has not closed yet. Wait a little; if it never does, work from memory.
            blockedTimer ??= setTimeout(() => settle(() => reject(new DOMException('opening the database stayed blocked', 'AbortError'))),
                OPEN_BLOCKED_MS);
        };
    });
}

/** Runs one transaction; resolves with `run`'s request result once the transaction completed. */
export function transact<T>(db: IDBDatabase, stores: string | string[], mode: IDBTransactionMode,
    run: (transaction: IDBTransaction) => IDBRequest<T> | void): Promise<T> {
    return new Promise((resolve, reject) => {
        let transaction: IDBTransaction;
        try {
            transaction = db.transaction(stores, mode);
        } catch (error) {
            reject(error);
            return;
        }
        let result: T;
        let thrown: {error: unknown} | undefined;
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(thrown ? thrown.error : transaction.error ?? new DOMException('The transaction was aborted', 'AbortError'));
        try {
            const request = run(transaction);
            if (request) request.onsuccess = () => { result = request.result; };
        } catch (error) {
            // A request that throws at once (QuotaExceededError, DataCloneError) aborts the whole transaction.
            thrown = {error};
            try {
                transaction.abort();
            } catch {
                reject(error);
            }
        }
    });
}

function createIndexedDbStorage(db: IDBDatabase, memory: HubStorage, options: OpenHubStorageOptions,
    report: (problem: StorageProblem) => void): HubStorage {
    const retention = {...DEFAULT_RETENTION, ...options.retention};
    const queue = serialQueue();
    let persistent = true;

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
        // A newer version of the hub wants the database: let it, and go on from memory (6.3).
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

    const readFailed = (what: string) => (error: unknown) => {
        report({kind: 'write-failed', key: what, message: `reading failed: ${describe(error)}`});
        return undefined;
    };
    const read = <T>(store: string, key: IDBValidKey) =>
        transact<T>(db, store, 'readonly', transaction => transaction.objectStore(store).get(key) as IDBRequest<T>)
            .catch(readFailed(String(key)));

    const storage: HubStorage = {
        isPersistent: () => persistent,
        async listProjects() {
            if (!persistent) return memory.listProjects();
            const values = await transact<unknown[]>(db, STORES.projects, 'readonly',
                transaction => transaction.objectStore(STORES.projects).getAll()).catch(readFailed(STORES.projects));
            return (values ?? []).map(value => readRecord(value, report)).filter((record): record is ProjectRecordV1 => !!record);
        },
        async getProject(key) {
            if (!persistent) return memory.getProject(key);
            return readRecord(await read<unknown>(STORES.projects, key), report);
        },
        putProject(record) {
            const stored = toStoredRecord(record);
            return queue(`project:${stored.key}`, () => persistent
                ? write(stored.key, () => transact(db, STORES.projects, 'readwrite', transaction => transaction.objectStore(STORES.projects).put(stored)))
                : memory.putProject(stored));
        },
        deleteProject(key) {
            return queue(`project:${key}`, () => persistent
                ? write(key, () => transact(db, STORES.projects, 'readwrite', transaction => transaction.objectStore(STORES.projects).delete(key)))
                : memory.deleteProject(key));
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
        async cleanup(cleanupOptions) {
            if (!persistent) return memory.cleanup(cleanupOptions);
            if (!cleanupOptions.force) {
                const last = await storage.getMeta('lastCleanup');
                if (last !== undefined && cleanupOptions.now - last < retention.cleanupEveryMs) return {ran: false, deleted: []};
            }
            const deleted = whichToDelete(await storage.listProjects(), cleanupOptions, retention);
            if (deleted.length > 0) {
                // Deleting frees space, so it never needs the quota path itself.
                await transact(db, STORES.projects, 'readwrite', transaction => {
                    const projects = transaction.objectStore(STORES.projects);
                    for (const key of deleted) projects.delete(key);
                }).catch(error => report({kind: 'write-failed', message: `cleanup failed: ${describe(error)}`}));
            }
            if (!cleanupOptions.force) await storage.putMeta('lastCleanup', cleanupOptions.now);
            return {ran: true, deleted};
        },
        close() {
            toMemory();
        }
    };
    return storage;
}
