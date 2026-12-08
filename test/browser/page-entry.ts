// SPDX-License-Identifier: MPL-2.0
//
// BR の試験のページ（scripts/build.ts --test-page で dist/test-page/page.js になる）。
// パッケージの口を、偽物の VM と GUI の状態で呼び、Playwright から `window.hubTest` で操作する。
// Worker の URL には試験の口（`test-hooks=1`）と、ページの検索部（`tabTimeoutMs` など）を付ける。

import * as Comlink from 'comlink';
import {
    HUB_PROTOCOL, HUB_WORKER_NAME, installWorkspaceHub, lockNames, sharedScriptClipboard, withSaveArbitration,
    workspaceHubReady, workspaceHubState, type HubPortApi, type PreparedSave, type SaveTarget, type TabId
} from '../../src/index.ts';
import {projectSessionFor} from '../../src/link/project-session.ts';
import type {HubClock} from '../../src/worker/hub-core.ts';
import type {ConflictDialogDeps} from '../../src/ui/conflict-dialog.ts';
import type {HubTestApi, PageSession} from './page-api.ts';

const workerUrl = new URL(`/static/workspace-hub/test/hub-worker.js?test-hooks=1${location.search.replace(/^\?/, '&')}`, location.href);

/** Real timers whose intervals can be paused (a background tab whose timers the browser holds back). */
let intervalsPaused = false;
const clock: HubClock = {
    now: () => Date.now(),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: handle => clearTimeout(handle as number),
    setInterval: (callback, ms) => setInterval(() => { if (!intervalsPaused) callback(); }, ms),
    clearInterval: handle => clearInterval(handle as number)
};

class Emitter {
    readonly #listeners = new Map<string, Set<() => void>>();
    on(event: string, listener: () => void) {
        const set = this.#listeners.get(event) ?? new Set();
        set.add(listener);
        this.#listeners.set(event, set);
        return this;
    }
    off(event: string, listener: () => void) {
        this.#listeners.get(event)?.delete(listener);
        return this;
    }
    emit(event: string) {
        for (const listener of [...(this.#listeners.get(event) ?? [])]) listener();
    }
}

const vm = {runtime: new Emitter()};
const gui = {
    fileHandle: null as FileSystemFileHandle | null,
    urlProjectId: null as string | null,
    title: 'Project' as string | undefined,
    listeners: new Set<() => void>()
};
const shown: string[] = [];
const dialog: ConflictDialogDeps = {
    confirmDialog: async (_document, options) => { shown.push(`confirm:${options.title}`); return false; },
    noticeDialog: async (_document, options) => { shown.push(`notice:${options.title}`); },
    withoutWaitCursor: async <T>(_document: Document | undefined, ask: () => T): Promise<Awaited<T>> => await ask()
};

function session(): PageSession | null {
    const record = projectSessionFor(vm)?.current();
    if (!record) return null;
    const {key, kind, baseSaveSeq, knownSaveSeq, stale} = record;
    return {key, kind, baseSaveSeq, knownSaveSeq, stale};
}

let observer: Comlink.Remote<HubPortApi & {__testStop(): void}> | null = null;

const api: HubTestApi = {
    async start(options = {}) {
        gui.title = options.title ?? gui.title;
        installWorkspaceHub(vm, {
            document, workerUrl,
            readFileHandle: () => gui.fileHandle,
            readFolderHandle: () => null,
            readUrlProjectId: () => gui.urlProjectId,
            readTitle: () => gui.title,
            subscribe: listener => { gui.listeners.add(listener); return () => { gui.listeners.delete(listener); }; },
            getLocale: () => options.locale ?? 'en',
            internals: {env: {clock}, dialog}
        });
        return workspaceHubReady(document);
    },
    async load(identity) {
        gui.urlProjectId = identity.urlProjectId ?? null;
        gui.fileHandle = identity.opfsFile
            ? await (await navigator.storage.getDirectory()).getFileHandle(identity.opfsFile, {create: true})
            : null;
        for (const listener of gui.listeners) listener();
        vm.runtime.emit('PROJECT_LOADED');
        for (let i = 0; i < 200 && !session(); i++) await new Promise(resolve => setTimeout(resolve, 10));
        return session();
    },
    session,
    state: () => workspaceHubState(document),
    async save(kind = 'current') {
        const target: SaveTarget = kind === 'download' || !gui.fileHandle
            ? {kind: 'download', filename: 'Project.sb3'}
            : {kind: 'handle', handle: gui.fileHandle};
        const inner = async (): Promise<PreparedSave> => ({assertCurrent() {}, serialize: run => run(), commit() {}});
        try {
            const prepared = await withSaveArbitration(inner)(vm, run => run(), () => true, target);
            prepared?.assertCurrent();
            prepared?.serialize(() => '{}');
            prepared?.commit();
            return {ok: true};
        } catch (error) {
            return {ok: false, error: (error as Error).name};
        }
    },
    dialogs: () => [...shown],
    async observe() {
        const tabId = `observer-${crypto.randomUUID()}` as TabId;
        void navigator.locks.request(lockNames.tab(tabId), () => new Promise(() => {}));
        const worker = new SharedWorker(workerUrl, {name: HUB_WORKER_NAME});
        observer = Comlink.wrap(worker.port);
        const hello = await observer.hello({protocol: HUB_PROTOCOL, tabId, clientVersion: 'observer'});
        if (!hello.ok) throw new Error(`observer hello: ${hello.error.code}`);
        return tabId;
    },
    async diagnostics() {
        if (!observer) throw new Error('observe() first');
        return observer.diagnostics();
    },
    async roundTrips(n) {
        if (!observer) throw new Error('observe() first');
        const times: number[] = [];
        for (let i = 0; i < n; i++) {
            const start = performance.now();
            await observer.diagnostics();
            times.push(performance.now() - start);
        }
        return times;
    },
    async stopWorker() {
        if (!observer) throw new Error('observe() first');
        void observer.__testStop();
        observer = null;
    },
    clipboardAvailable: () => sharedScriptClipboard(document)?.available() ?? false,
    async clipboardPut(entry) {
        const clipboard = sharedScriptClipboard(document);
        if (!clipboard) throw new Error('no shared clipboard');
        await clipboard.put(entry);
    },
    clipboardLatest: () => sharedScriptClipboard(document)?.latest() ?? null,
    pauseHeartbeats() { intervalsPaused = true; },
    resumeHeartbeats() { intervalsPaused = false; }
};

(globalThis as unknown as {hubTest: HubTestApi}).hubTest = api;
