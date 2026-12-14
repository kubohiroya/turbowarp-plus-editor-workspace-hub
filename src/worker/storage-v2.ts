// SPDX-License-Identifier: MPL-2.0
//
// 段階2の永続化（詳細設計 6.2〜6.4、10.7・10.8・10.12）。DB 版 2 のスキーマ（`snapshots`・`ops`・`undo`・`assets`）、
// 版1からの移行、記録の `v` の読み替え、作業コピーの保持と削除を持つ。
// 今は骨組み：形だけを持ち、呼ぶと NotImplementedError を投げる（試験を先に書く、#991）。
// 段階1の `HubStorage` を広げる形にし、段階1の口（記録・転送・meta）はそのまま使えるようにする。

import {notImplemented} from '../not-implemented.ts';
import type {
    AssetRecordV2, Md5Ext, OpRecordV2, ProjectKey, ProjectRecordV2, SnapshotRecordV2, UndoKey, UndoRecordV2
} from '../types.ts';
import type {HubStorage, OpenHubStorageOptions, StorageWrite} from './storage.ts';

/** The schema version stage 2 writes (6.2). */
export const HUB_DB_VERSION_V2 = 2;

/** Stores the stage 2 schema adds to version 1 (6.2). */
export const STAGE2_STORES = {snapshots: 'snapshots', ops: 'ops', undo: 'undo', assets: 'assets'} as const;

export interface HubStorageV2 extends HubStorage {
    /** A project record in the version 2 form. A record of `v: 1` is turned into `v: 2` and written back (6.3). */
    getProjectV2(key: ProjectKey): Promise<ProjectRecordV2 | undefined>;
    listProjectsV2(): Promise<ProjectRecordV2[]>;
    putProjectV2(record: ProjectRecordV2): Promise<StorageWrite>;

    getSnapshot(key: ProjectKey): Promise<SnapshotRecordV2 | undefined>;
    /** Stores the snapshot and drops the op records up to its version (10.7). */
    putSnapshot(record: SnapshotRecordV2): Promise<StorageWrite>;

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
    cleanup(options: {now: number; openKeys: ReadonlySet<ProjectKey>; force?: boolean}):
        Promise<{ran: boolean; deleted: ProjectKey[]; workingCopies: ProjectKey[]}>;
}

/** Opens (creating or upgrading to version 2) the database. Like stage 1, never rejects: memory only on failure. */
export async function openHubStorageV2(options: OpenHubStorageOptions): Promise<HubStorageV2> {
    void options;
    return notImplemented('openHubStorageV2');
}

/** Version 2 storage in memory only (`isPersistent()` is false). */
export function createMemoryStorageV2(options: Partial<Pick<OpenHubStorageOptions, 'now' | 'retention' | 'onProblem'>> = {}): HubStorageV2 {
    void options;
    return notImplemented('createMemoryStorageV2');
}
