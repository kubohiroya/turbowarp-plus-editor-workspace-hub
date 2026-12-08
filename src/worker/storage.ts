// SPDX-License-Identifier: MPL-2.0
//
// hub の永続化（詳細設計 6章）。IndexedDB `tw-plus-workspace-hub` の版1のスキーマ、移行、
// プロジェクトごとの書き込みの直列化、容量不足の扱い、掃除（6.4）を持つ。
// IndexedDB が使えないときは、同じ形のメモリだけの保存を返す（`isPersistent()` が偽）。
// 段階1の骨組み：形だけで、呼ぶと NotImplementedError を投げる（#990）。

import type {HubError, HubRetention, MetaRecords, ProjectKey, ProjectRecordV1, TransferRecordV1} from '../types.ts';
import {notImplemented} from '../not-implemented.ts';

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

/** Opens (and creates or upgrades) the database. Never rejects: on any failure it returns memory-only storage. */
export function openHubStorage(options: OpenHubStorageOptions): Promise<HubStorage> {
    return Promise.resolve().then(() => notImplemented('openHubStorage'));
}

/** Storage that keeps everything in memory (`isPersistent()` is false). */
export function createMemoryStorage(options?: Partial<Pick<OpenHubStorageOptions, 'now' | 'retention' | 'onProblem'>>): HubStorage {
    return notImplemented('createMemoryStorage');
}
