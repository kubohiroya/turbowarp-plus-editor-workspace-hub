// SPDX-License-Identifier: MPL-2.0
//
// タブ側の段階2のまとめ役（詳細設計 10.2・10.4〜10.12）。捕捉・反映・編集の結果だけの値・編集の権利をまとめ、
// 送信の直列化（前の `applyOps` の答えが来てから次を送る）、1つのマイクロタスクの op を1回の `applyOps` にする
// こと、版の飛びの `catchUp`、静かになって 100ms 後のスナップショット、Undo の依頼を受け持つ。
// 段階2の骨組み：形だけを持ち、呼ばれると NotImplementedError を投げる（#991）。
//
// Plus Editor の `attachToWorkspace` が `attachWorkspaceHub` を通してここを呼ぶ（10.13）。hub がない・共有しない
// （大きすぎる、`replaceProject` がない、SharedWorker がない）ときは、何も包まずに単独のタブのまま動く。

import type {
    AttachWorkspaceHubOptions, EditGateState, HubLimits, HubPortApiStage2, ProjectEvent, ProjectKey, TabId, TargetKey,
    UndoProvider
} from '../types.ts';
import type {HubClock} from '../worker/hub-core.ts';
import {notImplemented} from '../not-implemented.ts';

/** The stage 2 calls the sync makes, for one project of one tab. Called with `Reflect.apply` only (10.1, #9). */
export interface SyncPort extends Pick<HubPortApiStage2, 'shareProject' | 'discardWorkingCopy' | 'applyOps' | 'undo' |
    'snapshot' | 'catchUp' | 'missingAssets' | 'putAsset' | 'getAsset' | 'claimEdit' | 'releaseEdit'> {
    readonly tabId: TabId;
    readonly key: ProjectKey;
    /** The project's events (`ops`, `editor`, `saved`, …). Returns the unsubscribe. */
    subscribe(listener: (events: ProjectEvent[]) => void): () => void;
    /** A fresh request id (3.5). */
    nextReqId(): number;
}

/** Whether the tab's unit of windows is in front (10.9), as the edit gate reads it. */
export interface FrontSource {
    isFront(): boolean;
    subscribe(listener: () => void): () => void;
}

/** Test-only replacements. Plus Editor passes none. */
export interface SyncInternals {
    /** In place of the document's link to the worker (a page without the worker, CP and RP). */
    port?: SyncPort;
    /** In place of `visibilityState`, `hasFocus()` and the events of the unit's windows. */
    front?: FrontSource;
    clock?: HubClock;
}

export interface SyncOptions extends AttachWorkspaceHubOptions {
    /** Default: what Plus Editor gave `installWorkspaceHub` for this VM (10.13). */
    replaceProject?(projectJson: string): Promise<void>;
    setProjectChanged?(changed: boolean): void;
    vmModules?: {loadCostume?: unknown; loadSound?: unknown};
    limits?: Partial<HubLimits>;
    /** code-views' `refreshExternalBlockViews` (10.6 step 8). */
    refreshExternalBlockViews?(vm: object, targetIds: string[]): void;
    internals?: SyncInternals;
}

export interface SyncHandle {
    /** True while this tab shares the project's edits with the worker. */
    shared(): boolean;
    gateState(): EditGateState;
    /** Called on every change of the gate's state. Returns the unsubscribe. */
    onGateState(listener: (state: EditGateState) => void): () => void;
    /** The canon version this tab has applied. */
    version(): number;
    /** Resolves once this tab has applied `version`. */
    whenApplied(version: number): Promise<void>;
    /** The stable key of a target of this VM (10.7). */
    targetKey(targetId: string): TargetKey | undefined;
    /** Undo or redo in the buffer of `targetId` (or `__project__` for the stage), through the worker (10.10). */
    undo(targetId: string, redo: boolean): Promise<boolean>;
    /** Resolves when the ops and assets sent so far have their answers. */
    idle(): Promise<void>;
    dispose(): void;
}

/** Starts capture, replay and the edit gate for the VM of `options` (10.13 `attachToWorkspace`). */
export async function attachSync(options: SyncOptions): Promise<SyncHandle> {
    void options;
    return notImplemented('attachSync');
}

/** The sync of `vm`, when one is attached. */
export function syncFor(vm: object): SyncHandle | undefined {
    void vm;
    return notImplemented('syncFor');
}

/** Puts a window the tab opened into the tab's unit (10.9). Returns the detach. */
export function attachSyncWindow(vm: object, window: Window): () => void {
    void vm;
    void window;
    return notImplemented('attachSyncWindow');
}

/** The port code-views takes (10.10), or undefined while the VM's project is not shared. */
export function syncUndoProvider(vm: object): UndoProvider | undefined {
    void vm;
    return notImplemented('syncUndoProvider');
}
