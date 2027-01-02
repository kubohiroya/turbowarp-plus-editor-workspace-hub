// SPDX-License-Identifier: MPL-2.0
//
// SharedWorker の入口（詳細設計 2.1・3.1）。`dist/hub-worker.js`（IIFE、comlink を含む）になる。
// `onconnect` でポートごとに API を作って `Comlink.expose` する。hub-core に本物の時計・ロック・保存を渡す。
// IndexedDB を開き終わる前につながったポートの呼び出しは、開き終わるのを待ってから処理する。
//
// 試験の口（BR の試験だけ）：Worker の URL の検索部に `test-hooks=1` があるとき、
// - ポートの API に `__testStop()` を足す。呼ぶと Worker を閉じる（`self.close()`、BR-04）。
// - `tabTimeoutMs`・`sweepMs` を検索部の値で置き換える（BR-09 で30秒を待たないため）。
// 製品の URL には付けない。

import * as Comlink from 'comlink';
import type {HubPortApi, HubPortApiRoom, HubPortApiStage2, HubTiming} from '../types.ts';
import {PACKAGE_VERSION} from '../version.ts';
import {createHubCore, createPortApi, type HubClock, type HubCore, type HubLogEntry, type LockManagerLike} from './hub-core.ts';
import {openHubStorageV2} from './storage-v2.ts';

/** The parts of SharedWorkerGlobalScope the entry uses. */
export interface HubWorkerScope {
    location: {search: string};
    indexedDB?: IDBFactory;
    navigator: {locks?: unknown};
    addEventListener(type: 'connect', listener: (event: MessageEvent) => void): void;
    close(): void;
}

type Api = HubPortApi & HubPortApiStage2 & HubPortApiRoom;
const METHODS = [
    'hello', 'heartbeat', 'bye', 'openProject', 'updateIdentity', 'closeProject', 'subscribe', 'unsubscribe',
    'beginSave', 'commitSave', 'abortSave', 'transferPut', 'transferGet', 'transferSubscribe', 'diagnostics',
    // 段階2（10.2）
    'shareProject', 'discardWorkingCopy', 'applyOps', 'undo', 'snapshot', 'catchUp', 'missingAssets', 'putAsset', 'getAsset',
    'claimEdit', 'releaseEdit',
    // 共同編集（16章）
    'joinRoom', 'roomState', 'roomWelcome', 'roomRemove', 'roomAdopt', 'command', 'roomLink', 'roomProgress', 'takeTarget', 'giveTarget', 'dropWant', 'endRoom', 'roomOutbox', 'roomReceive'
] as const satisfies readonly (keyof Api)[];
/** Does not compile while a method of the API is missing above: the tabs could not call it. */
const _all: [Exclude<keyof Api, typeof METHODS[number]>] extends [never] ? true : never = true;
void _all;
const TEST_TIMINGS = ['tabTimeoutMs', 'sweepMs'] as const;

function log(entry: HubLogEntry): void {
    const write = entry.level === 'error' ? console.error : entry.level === 'warn' ? console.warn : undefined;
    write?.(`[workspace-hub] ${entry.message}`, ...(entry.detail === undefined ? [] : [entry.detail]));
}

export function startHubWorker(scope: HubWorkerScope): void {
    const params = new URLSearchParams(scope.location.search);
    const testHooks = params.get('test-hooks') === '1';
    const timing: Partial<HubTiming> = {};
    if (testHooks) {
        for (const name of TEST_TIMINGS) {
            const value = Number(params.get(name));
            if (Number.isFinite(value) && value > 0) timing[name] = value;
        }
    }
    const clock: HubClock = {
        now: () => Date.now(),
        setTimeout: (callback, ms) => setTimeout(callback, ms),
        clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
        setInterval: (callback, ms) => setInterval(callback, ms),
        clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>)
    };
    let core: HubCore | undefined;
    const ready: Promise<HubCore> = (async () => {
        // DB 版 2（6.2）。版1の DB は開く時に上がる（6.3）。
        const storage = await openHubStorageV2({
            indexedDB: scope.indexedDB ?? null, now: clock.now, workerVersion: PACKAGE_VERSION,
            openKeys: () => core?.openKeys() ?? new Set(),
            onProblem: problem => log({level: 'warn', message: `storage: ${problem.kind}${problem.key ? ` (${problem.key})` : ''}: ${problem.message}`})
        });
        const created = createHubCore({
            clock, locks: (scope.navigator.locks as LockManagerLike | undefined) ?? null, storage, workerVersion: PACKAGE_VERSION, timing, log
        });
        core = created;
        await created.start();
        return created;
    })();

    scope.addEventListener('connect', event => {
        const port = event.ports[0];
        // The port's API is made at once (so its hello state belongs to this port); calls wait for the core.
        const api = ready.then(created => createPortApi(created));
        const exposed: Record<string, (...args: unknown[]) => unknown> = {};
        for (const method of METHODS) {
            exposed[method] = (...args: unknown[]) => api.then(target => (target[method] as (...rest: unknown[]) => unknown)(...args));
        }
        if (testHooks) exposed.__testStop = () => { scope.close(); };
        Comlink.expose(exposed, port);
    });
}

const scope = globalThis as unknown as Partial<HubWorkerScope> & {onconnect?: unknown};
if ('onconnect' in scope && typeof scope.addEventListener === 'function') startHubWorker(scope as HubWorkerScope);
