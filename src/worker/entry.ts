// SPDX-License-Identifier: MPL-2.0
//
// SharedWorker の入口（詳細設計 2.1・3.1）。`dist/hub-worker.js`（IIFE、comlink を含む）になる。
// `onconnect` でポートごとに API を作って `Comlink.expose` する。hub-core に本物の時計・ロック・保存を渡す。
//
// 試験の口（BR の試験だけ）：Worker の URL の検索部に `test-hooks=1` があるとき、
// - ポートの API に `__testStop()` を足す。呼ぶと Worker を閉じる（`self.close()`、BR-04）。
// - `tabTimeoutMs`・`sweepMs` を検索部の値で置き換える（BR-09 で30秒を待たないため）。
// 製品の URL には付けない。
// 段階1の骨組み：形だけで、呼ぶと NotImplementedError を投げる（#990）。

import {notImplemented} from '../not-implemented.ts';

/** The parts of SharedWorkerGlobalScope the entry uses. */
export interface HubWorkerScope {
    location: {search: string};
    indexedDB?: IDBFactory;
    navigator: {locks?: unknown};
    addEventListener(type: 'connect', listener: (event: MessageEvent) => void): void;
    close(): void;
}

export function startHubWorker(scope: HubWorkerScope): void {
    notImplemented('startHubWorker');
}

const scope = globalThis as unknown as Partial<HubWorkerScope> & {onconnect?: unknown};
if ('onconnect' in scope && typeof scope.addEventListener === 'function') startHubWorker(scope as HubWorkerScope);
