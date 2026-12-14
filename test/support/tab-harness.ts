// SPDX-License-Identifier: MPL-2.0
// 試験の補助：タブ側の試験の環境。偽物の文書・VM・GUI の状態を作り、
// `installWorkspaceHub` を FakeHub（MessageChannel）と偽物の時計・ロック・ダイアログでつなぐ。

import {EventEmitter} from 'node:events';
import type {TestContext} from 'node:test';
import type {HubTiming, InstallWorkspaceHubOptions, TabId, WorkspaceHubInstallation} from '../../src/types.ts';
import type {HubLinkEnvironment} from '../../src/link/hub-link.ts';
import type {VmLike} from '../../src/link/project-session.ts';
import type {ConfirmDialogOptions, ConflictDialogDeps} from '../../src/ui/conflict-dialog.ts';
import {disposeWorkspaceHub, installWorkspaceHub, workspaceHubReady} from '../../src/index.ts';
import {FakeClock} from './fake-clock.ts';
import {FakeHub} from './fake-hub.ts';
import {FakeLocks} from './fake-locks.ts';

export class FakeStorageArea {
    readonly #items = new Map<string, string>();
    getItem(key: string): string | null {
        return this.#items.get(key) ?? null;
    }
    setItem(key: string, value: string): void {
        this.#items.set(key, String(value));
    }
    removeItem(key: string): void {
        this.#items.delete(key);
    }
}

export interface FakePage {
    window: EventTarget & {localStorage: FakeStorageArea};
    document: Document;
    setVisibility(state: DocumentVisibilityState): void;
}

/** A document with what the package reads: visibility, its window (pagehide, localStorage) and baseURI. */
export function fakePage(): FakePage {
    const window = Object.assign(new EventTarget(), {localStorage: new FakeStorageArea()});
    let visibility: DocumentVisibilityState = 'visible';
    const document = Object.assign(new EventTarget(), {
        defaultView: window,
        baseURI: 'http://editor.test/',
        get visibilityState() {
            return visibility;
        }
    });
    return {
        window, document: document as unknown as Document,
        setVisibility(state) {
            visibility = state;
            document.dispatchEvent(new Event('visibilitychange'));
        }
    };
}

export interface FakeVm extends VmLike {
    /** The GUI loaded a project: `vm.runtime` emits PROJECT_LOADED. */
    loadProject(): void;
}

export function fakeVm(): FakeVm {
    const runtime = new EventEmitter();
    return {runtime, loadProject: () => { runtime.emit('PROJECT_LOADED'); }};
}

/** The GUI state Plus Editor reads (Redux and the project folder). */
export class FakeGui {
    fileHandle: FileSystemFileHandle | null = null;
    folderHandle: FileSystemDirectoryHandle | null = null;
    urlProjectId: string | null = null;
    title: string | undefined = 'Project';
    readonly #listeners = new Set<() => void>();

    set(patch: Partial<Pick<FakeGui, 'fileHandle' | 'folderHandle' | 'urlProjectId' | 'title'>>): void {
        Object.assign(this, patch);
        for (const listener of [...this.#listeners]) listener();
    }

    readonly reads = {
        readFileHandle: () => this.fileHandle,
        readFolderHandle: () => this.folderHandle,
        readUrlProjectId: () => this.urlProjectId,
        readTitle: () => this.title,
        subscribe: (listener: () => void) => {
            this.#listeners.add(listener);
            return () => { this.#listeners.delete(listener); };
        }
    };
}

/** The conflict dialog's dependencies; `confirmAnswers` are the answers of the next confirm dialogs. */
export class FakeDialog implements ConflictDialogDeps {
    readonly confirms: ConfirmDialogOptions[] = [];
    readonly notices: {title: string; message: string; closeLabel: string}[] = [];
    readonly confirmAnswers: boolean[] = [];
    waitCursorDepth = 0;
    readonly insideWithoutWaitCursor: boolean[] = [];

    confirmDialog = (_document: Document, options: ConfirmDialogOptions): Promise<boolean> => {
        this.confirms.push(options);
        this.insideWithoutWaitCursor.push(this.waitCursorDepth > 0);
        return Promise.resolve(this.confirmAnswers.shift() ?? false);
    };

    noticeDialog = (_document: Document, options: {title: string; message: string; closeLabel: string}): Promise<void> => {
        this.notices.push(options);
        this.insideWithoutWaitCursor.push(this.waitCursorDepth > 0);
        return Promise.resolve();
    };

    withoutWaitCursor = async <T>(_document: Document | undefined, ask: () => T): Promise<Awaited<T>> => {
        this.waitCursorDepth++;
        try {
            return await ask();
        } finally {
            this.waitCursorDepth--;
        }
    };
}

export interface TabSetup {
    hub?: FakeHub;
    gui?: FakeGui;
    vm?: FakeVm;
    page?: FakePage;
    clock?: FakeClock;
    timing?: Partial<HubTiming>;
    /** Leave the SharedWorker out (a tab that works alone). */
    noSharedWorker?: boolean;
    locale?: string;
    /** The tab side to install: the sources by default, or another build of them (HL-18). */
    api?: TabApi;
}

/** What a tab installs the hub through. */
export interface TabApi {
    installWorkspaceHub: typeof installWorkspaceHub;
    disposeWorkspaceHub: typeof disposeWorkspaceHub;
    workspaceHubReady: typeof workspaceHubReady;
}
const sources: TabApi = {installWorkspaceHub, disposeWorkspaceHub, workspaceHubReady};

export interface Tab {
    hub: FakeHub;
    gui: FakeGui;
    vm: FakeVm;
    page: FakePage;
    clock: FakeClock;
    locks: FakeLocks;
    dialog: FakeDialog;
    installation: WorkspaceHubInstallation;
    options: InstallWorkspaceHubOptions & {internals: {env: Partial<HubLinkEnvironment>; dialog: FakeDialog}};
    /** Installs again on the same VM and document (the GUI's language switch). */
    reinstall(): WorkspaceHubInstallation;
}

let tabs = 0;

/** Installs the hub for a fake tab and waits until it is connected (or alone). */
export async function startTab(t: TestContext, setup: TabSetup = {}): Promise<Tab> {
    const clock = setup.clock ?? new FakeClock();
    const hub = setup.hub ?? new FakeHub({now: () => clock.now()});
    const gui = setup.gui ?? new FakeGui();
    const vm = setup.vm ?? fakeVm();
    const page = setup.page ?? fakePage();
    const locks = new FakeLocks();
    const dialog = new FakeDialog();
    t.after(() => hub.close());
    const tabId = `tab-${++tabs}` as TabId;
    const options = {
        document: page.document,
        workerUrl: new URL('http://editor.test/static/workspace-hub/test/hub-worker.js'),
        ...gui.reads,
        getLocale: () => setup.locale ?? 'en',
        timing: setup.timing,
        connect: setup.noSharedWorker ? undefined : hub.connect,
        internals: {
            env: {
                SharedWorker: setup.noSharedWorker ? undefined : hub.SharedWorker,
                locks, clock, window: page.window, document: page.document, newTabId: () => tabId
            },
            dialog
        }
    };
    const api = setup.api ?? sources;
    const installation = api.installWorkspaceHub(vm, options);
    t.after(() => api.disposeWorkspaceHub(page.document));
    await settle(page.document, clock, api);
    return {
        hub, gui, vm, page, clock, locks, dialog, installation, options,
        reinstall: () => api.installWorkspaceHub(vm, options)
    };
}

/** Waits for the link to be connected or alone, moving the fake time in small steps (at most 10 s). */
export async function settle(document: Document, clock: FakeClock, api: TabApi = sources): Promise<void> {
    let settled = false;
    const ready = api.workspaceHubReady(document).finally(() => { settled = true; });
    await clock.flush();
    for (let waited = 0; !settled && waited < 10_000; waited += 100) await clock.advance(100);
    if (!settled) throw new Error('settle: the link neither connected nor fell back to alone in 10 s');
    await ready;
}
