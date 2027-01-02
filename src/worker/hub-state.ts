// SPDX-License-Identifier: MPL-2.0
import type {
    AppliedBatch, HubError, HubErrorCode, HubResult, Md5Ext, OpenProjectAnswer, ProjectEvent, ProjectKey,
    ProjectRecordV2, RequestId, TabId, TargetKey
} from '../types.ts';
import type {Room} from './room.ts';
import type {UndoBuffers} from './undo-buffers.ts';

/** The core owns the registry and queue. Save and room requests run against these same objects. */
export interface HubState {
    clock: {now(): number};
    tabs: ReadonlyMap<TabId, TabState>;
    serial<T>(run: () => Promise<T>): Promise<T>;
    lookup(key: ProjectKey): ProjectState | undefined;
    loadCanon(project: ProjectState): Promise<Canon | null>;
    emit(key: ProjectKey, events: ProjectEvent[], except?: TabId): void;
}

export interface TabState {
    tabId: TabId;
    lastBeatAt: number;
    visible: boolean;
    /** Answers of state-changing requests by request id, so a request sent again gets the same answer (3.5). */
    answers: Map<RequestId, unknown>;
    /** Answers of `updateIdentity` by the key it was called with: the old key may be gone when it is sent again. */
    moved: Map<ProjectKey, HubResult<OpenProjectAnswer>>;
}

export interface OpenState {
    loadSeq: number;
    title?: string;
    answer: OpenProjectAnswer;
}

export interface ProjectState {
    /** Replaced (not changed in place) by the stage 2 writes, which store the next record before they keep it. */
    record: ProjectRecordV2;
    /** In memory only, never stored (S1). */
    fileHandle?: FileSystemFileHandle;
    folderHandle?: FileSystemDirectoryHandle;
    /** Live tabs that have the project open. */
    openBy: Map<TabId, OpenState>;
    /** Stage 2: the working copy. Undefined until read from storage; null when there is none. */
    canon?: Canon | null;
    /** Stage 2: the tab that told the hub it holds the Web Lock `edit:<key>` (claimEdit). Not stored. */
    editor?: TabId | null;
    /** Co-creation: in memory only. */
    room?: Room;
}

/** The working copy in memory (10.7). The version is the record's. */
export interface Canon {
    /** The snapshot's project.json, version and target keys. */
    projectJson: string;
    snapshotVersion: number;
    snapshotKeys: TargetKey[];
    /** Batches after the snapshot, by version. */
    log: AppliedBatch[];
    /** The target keys now: the snapshot's with the log applied. */
    keys: TargetKey[];
    undo: UndoBuffers;
    changedAt: number;
}

export const error = (code: HubErrorCode, message: string, detail?: HubError['detail']): {ok: false; error: HubError} =>
    ({ok: false, error: detail ? {code, message, detail} : {code, message}});
export const NOT_REGISTERED = () => error('not-registered', 'this port has not said hello, or the hub dropped the tab: say hello again');
export const NOT_SHARED = (key: ProjectKey) => error('unknown-project', `project ${key} has no working copy`);

export const union = (a: readonly Md5Ext[], b: readonly Md5Ext[]): Md5Ext[] => [...new Set([...a, ...b])];

export async function sameEntry(a: FileSystemHandle | undefined | null, b: FileSystemHandle | undefined | null): Promise<boolean> {
    if (!a || !b) return false;
    if (a === b) return true;
    try {
        return typeof a.isSameEntry === 'function' && await a.isSameEntry(b);
    } catch {
        return false;
    }
}
