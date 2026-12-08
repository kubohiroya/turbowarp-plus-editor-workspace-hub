// SPDX-License-Identifier: MPL-2.0
//
// hub の中心（詳細設計 2.1・3〜7章）：登録簿、タブの生存の判定、プロジェクトの同定、保存の調停、転送の記録。
// ブラウザーの API に直接触れない。時計・ロック・保存を引数で受けるので、Node で試験できる。
// 段階1の骨組み：形だけで、呼ぶと NotImplementedError を投げる（#990）。

import type {Epoch, HubDiagnostics, HubPortApi, HubRetention, HubTiming} from '../types.ts';
import type {HubStorage} from './storage.ts';
import {notImplemented} from '../not-implemented.ts';

/** The same limit as turbowarp-script-transfer's `MAX_BYTES` (7.3): 8 MiB of the entry's JSON in UTF-8. */
export const MAX_TRANSFER_BYTES = 8 * 1024 * 1024;

/** The clock the core runs on. The worker passes the real one; tests pass a fake one. */
export interface HubClock {
    now(): number;
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
    setInterval(callback: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
}

/** The part of `LockManager` the hub and the link use (exclusive locks only). */
export interface LockManagerLike {
    request<T>(name: string, callback: (lock: unknown) => T | Promise<T>): Promise<T>;
    request<T>(name: string, options: {signal?: AbortSignal; ifAvailable?: boolean}, callback: (lock: unknown) => T | Promise<T>): Promise<T>;
}

export interface HubLogEntry {
    level: 'info' | 'warn' | 'error';
    message: string;
    detail?: unknown;
}

export interface HubCoreOptions {
    clock: HubClock;
    /** Null where the worker has no Web Locks: tabs are then detected only by `bye` and silence. */
    locks: LockManagerLike | null;
    storage: HubStorage;
    workerVersion: string;
    timing?: Partial<HubTiming>;
    retention?: Partial<HubRetention>;
    /** Defaults to MAX_TRANSFER_BYTES. */
    maxTransferBytes?: number;
    /** UUIDs for the epoch, project keys, tickets and subscriptions. Defaults to `crypto.randomUUID`. */
    newId?: () => string;
    log?: (entry: HubLogEntry) => void;
}

export interface HubCore {
    readonly epoch: Epoch;
    /** Reads what the storage has, runs the start-up cleanup, and starts the silence sweep. */
    start(): Promise<void>;
    diagnostics(): HubDiagnostics;
    /** Stops timers (tests; a real worker just ends). */
    stop(): void;
}

export function createHubCore(options: HubCoreOptions): HubCore {
    return notImplemented('createHubCore');
}

/** One API object per connected port (3.1): `Comlink.expose(createPortApi(core), port)`. */
export function createPortApi(core: HubCore): HubPortApi {
    return notImplemented('createPortApi');
}
