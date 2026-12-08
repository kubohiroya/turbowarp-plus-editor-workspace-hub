// SPDX-License-Identifier: MPL-2.0
// 試験の補助：hub-core を偽物の時計・ロックと保存で動かし、タブをポートの API で直接つなぐ。
// HC・ST の試験が使う。Worker の作り直しは、同じ保存で新しい hub-core を作ることで模す。

import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import {
    HUB_PROTOCOL, lockNames, type HelloAnswer, type HubPortApi, type HubResult, type HubRetention, type HubTiming,
    type OpenProjectAnswer, type OpenProjectRequest, type ProjectEvent, type ProjectIdentity, type ProjectKey,
    type ProjectListener, type SaveTarget, type TabId, type TransferEntry, type TransferListener
} from '../../src/types.ts';
import {createHubCore, createPortApi, type HubCore, type HubCoreOptions} from '../../src/worker/hub-core.ts';
import {createMemoryStorage, type HubStorage} from '../../src/worker/storage.ts';
import {FakeClock} from './fake-clock.ts';
import {FakeLocks} from './fake-locks.ts';
import {fakeListener, type FakeListener} from './fake-listener.ts';

export interface HubHarnessOptions {
    storage?: HubStorage | ((clock: FakeClock) => HubStorage | Promise<HubStorage>);
    timing?: Partial<HubTiming>;
    retention?: Partial<HubRetention>;
    maxTransferBytes?: number;
    clock?: FakeClock;
    locks?: FakeLocks;
    log?: HubCoreOptions['log'];
}

export interface HubHarness {
    core: HubCore;
    clock: FakeClock;
    locks: FakeLocks;
    storage: HubStorage;
    /** A new tab: takes its tab lock, then says hello on a new port. */
    tab(options?: {tabId?: string; protocol?: number}): Promise<TabHarness>;
    /** The worker is replaced: a new core on the same storage, clock and locks (the old one is stopped). */
    restart(options?: {storage?: HubStorage}): Promise<HubHarness>;
    /** Moves the time, with every listed tab sending a heartbeat each second, so they are not dropped. */
    advanceWithBeats(ms: number, tabs: TabHarness[]): Promise<void>;
}

export interface TabHarness {
    tabId: TabId;
    api: HubPortApi;
    hello: HubResult<HelloAnswer>;
    releaseLock(): void;
    /** The next request id of this tab (1, 2, ...). */
    reqId(): number;
    /** A new port of the same tab to the same worker (a reconnect): hello again. */
    reconnect(harness?: HubHarness): Promise<TabHarness>;
    open(identity: ProjectIdentity, extra?: Partial<OpenProjectRequest>): Promise<OpenProjectAnswer>;
    subscribe(key: ProjectKey, listener?: FakeListener<ProjectEvent[]>): Promise<FakeListener<ProjectEvent[]>>;
    /** beginSave and commitSave of a save to `target` (the tab's current file when omitted). */
    save(key: ProjectKey, baseSaveSeq: number, target: SaveTarget, title?: string): Promise<{ticket: string | null; saveSeq: number | null}>;
}

let tabCounter = 0;

export function ok<T>(result: HubResult<T>): {ok: true} & T {
    assert.equal(result.ok, true, `expected ok, got ${JSON.stringify(result)}`);
    return result as {ok: true} & T;
}

export function failed<T>(result: HubResult<T>, code: string) {
    assert.equal(result.ok, false, `expected ${code}, got ${JSON.stringify(result)}`);
    const error = (result as {ok: false; error: {code: string; detail?: unknown}}).error;
    assert.equal(error.code, code);
    return error;
}

export async function startHub(t: TestContext, options: HubHarnessOptions = {}): Promise<HubHarness> {
    const clock = options.clock ?? new FakeClock();
    const locks = options.locks ?? new FakeLocks();
    const storage = typeof options.storage === 'function' ? await options.storage(clock)
        : options.storage ?? createMemoryStorage({now: () => clock.now()});
    let ids = 0;
    const core = createHubCore({
        clock, locks, storage, workerVersion: 'test',
        timing: options.timing, retention: options.retention, maxTransferBytes: options.maxTransferBytes, log: options.log,
        newId: () => `id-${++ids}-${Math.random().toString(16).slice(2, 10)}`
    });
    t.after(() => core.stop());
    await core.start();

    const harness: HubHarness = {
        core, clock, locks, storage,
        async tab(tabOptions = {}) {
            const tabId = (tabOptions.tabId ?? `tab-${++tabCounter}`) as TabId;
            const releaseLock = locks.hold(lockNames.tab(tabId));
            t.after(releaseLock);
            return connectTab(harness, tabId, releaseLock, tabOptions.protocol ?? HUB_PROTOCOL, {next: 0});
        },
        async restart(restartOptions = {}) {
            core.stop();
            return startHub(t, {...options, clock, locks, storage: restartOptions.storage ?? storage});
        },
        async advanceWithBeats(ms, tabs) {
            for (let left = ms; left > 0; left -= 1000) {
                await clock.advance(Math.min(1000, left));
                for (const tab of tabs) tab.api.heartbeat({tabId: tab.tabId, visible: true});
            }
        }
    };
    return harness;
}

async function connectTab(harness: HubHarness, tabId: TabId, releaseLock: () => void, protocol: number,
    counter: {next: number}): Promise<TabHarness> {
    const api = createPortApi(harness.core);
    const hello = await api.hello({protocol, tabId, clientVersion: 'test'});
    const tab: TabHarness = {
        tabId, api, hello, releaseLock,
        reqId: () => ++counter.next,
        reconnect: (other = harness) => connectTab(other, tabId, releaseLock, protocol, counter),
        async open(identity, extra = {}) {
            return ok(await api.openProject(openRequest(identity, extra)));
        },
        async subscribe(key, listener = fakeListener<ProjectEvent[]>()) {
            ok(await api.subscribe(key, listener.fn as unknown as ProjectListener));
            return listener;
        },
        async save(key, baseSaveSeq, target, title) {
            const begun = ok(await api.beginSave({key, baseSaveSeq, target, reqId: tab.reqId()}));
            const committed = ok(await api.commitSave({
                ticket: begun.ticket, key, recordKey: begun.recordKey, target, baseSaveSeq, reqId: tab.reqId(), title
            }));
            return {ticket: begun.ticket, saveSeq: committed.mark?.saveSeq ?? null};
        }
    };
    return tab;
}

let loadSeq = 0;

/** An openProject request with a fresh loadSeq. */
export function openRequest(identity: ProjectIdentity, extra: Partial<OpenProjectRequest> = {}): OpenProjectRequest {
    return {identity, loadSeq: ++loadSeq, ...extra};
}

/** A transfer listener as the worker sees it. */
export function transferListener(answer: 'ok' | 'reject' | 'never' = 'ok') {
    const listener = fakeListener<TransferEntry>(answer);
    return {...listener, remote: listener.fn as unknown as TransferListener};
}

export const handleTarget = (handle: FileSystemFileHandle): SaveTarget => ({kind: 'handle', handle});
export const downloadTarget = (filename = 'Project.sb3'): SaveTarget => ({kind: 'download', filename});
export const folderTarget = (folderHandle: FileSystemDirectoryHandle): SaveTarget => ({kind: 'folder', folderHandle});
