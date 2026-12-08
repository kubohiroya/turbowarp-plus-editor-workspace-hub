// SPDX-License-Identifier: MPL-2.0
//
// タブ側の入口（`dist/index.js`、詳細設計 2.1・8.2）。Plus Editor の結線が呼ぶ口を出す。
//
//   installWorkspaceHub(vm, options)          `installExtensionHost` から。文書ごとに hub-link を1つ作り、VM の記録をつなぐ
//   withSaveArbitration(prepare)              gui-integration の `prepareProjectSb3Save` を包む
//   withFolderSaveArbitration(saveWithLock)   project-folder の `saveWithLock` を包む
//   sharedScriptClipboard(document)           script-transfer の `sharedClipboard`
//
// 口を呼ばなければ（切り戻し）、各タブは今と同じ単独のタブで動く（8.5）。

import {DEFAULT_TIMING, type InstallWorkspaceHubOptions, type LinkState, type SharedScriptClipboard,
    type WorkspaceHubInstallation} from './types.ts';
import {createHubLink, type HubLinkEnvironment, type SharedWorkerConstructorLike, type WorkerLike} from './link/hub-link.ts';
import {attachProjectSession, type VmLike} from './link/project-session.ts';
import {createTransferChannel, readRouteEntry} from './link/transfer-channel.ts';
import {bindVm, documentHub, setDocumentHub, type DocumentHub} from './link/context.ts';
import type {ConflictDialogDeps} from './ui/conflict-dialog.ts';
import type {HubClock} from './worker/hub-core.ts';
import {PACKAGE_VERSION} from './version.ts';

export {withSaveArbitration} from './link/save-arbitration.ts';
export {withFolderSaveArbitration} from './link/folder-save.ts';
export {projectSessionFor} from './link/project-session.ts';
export type {ProjectSession, SessionRecord, VmLike} from './link/project-session.ts';
export type {FolderSaveResult} from './link/folder-save.ts';
export {conflictWording, formatSavedAt, type ConflictCase, type ConflictWording} from './ui/messages.ts';
export type {ConflictDialogDeps, ConfirmDialogOptions} from './ui/conflict-dialog.ts';
export {PACKAGE_VERSION} from './version.ts';
export * from './types.ts';

/**
 * Test-only replacements of what `installWorkspaceHub` otherwise takes from the page. Plus Editor passes none.
 * (`connect` of InstallWorkspaceHubOptions replaces only the SharedWorker's port.)
 */
export interface WorkspaceHubInternals {
    env?: Partial<HubLinkEnvironment>;
    dialog?: ConflictDialogDeps;
}

const log = (message: string, detail?: unknown) => {
    if (detail === undefined) console.warn(`[workspace-hub] ${message}`);
    else console.warn(`[workspace-hub] ${message}`, detail);
};

function pageClock(view: (Window & typeof globalThis) | null): HubClock {
    const timers = view ?? globalThis;
    return {
        now: () => Date.now(),
        setTimeout: (callback, ms) => timers.setTimeout(callback, ms),
        clearTimeout: handle => timers.clearTimeout(handle as number),
        setInterval: (callback, ms) => timers.setInterval(callback, ms),
        clearInterval: handle => timers.clearInterval(handle as number)
    };
}

/** A SharedWorker constructor over `connect` (tests): one new port per worker, no error events. */
function connectedWorker(connect: (name: string) => MessagePort | null): SharedWorkerConstructorLike {
    return class {
        constructor(_url: URL | string, options: {name: string}) {
            const port = connect(options.name);
            if (!port) throw new Error('connect gave no port');
            const worker: WorkerLike = {port, addEventListener() {}, removeEventListener() {}};
            return worker;
        }
    } as unknown as SharedWorkerConstructorLike;
}

function environment(options: InstallWorkspaceHubOptions, internals: WorkspaceHubInternals | undefined): HubLinkEnvironment {
    const document = options.document;
    const view = document.defaultView as (Window & typeof globalThis) | null;
    const page: HubLinkEnvironment = {
        SharedWorker: options.connect ? connectedWorker(options.connect)
            : (view as unknown as {SharedWorker?: SharedWorkerConstructorLike} | null)?.SharedWorker,
        locks: (view?.navigator as {locks?: HubLinkEnvironment['locks']} | undefined)?.locks,
        window: (view ?? document) as EventTarget,
        document: document as unknown as HubLinkEnvironment['document'],
        clock: pageClock(view)
    };
    return {...page, ...internals?.env};
}

/**
 * Connects this document to the hub (once per document; later calls reuse the link, 5.1) and attaches the
 * project session of `vm` (5.5). `dispose` detaches the session from this installation only.
 */
export function installWorkspaceHub(vm: VmLike, options: InstallWorkspaceHubOptions & {internals?: WorkspaceHubInternals}): WorkspaceHubInstallation {
    const {document} = options;
    let hub = documentHub(document);
    if (!hub) {
        const env = environment(options, options.internals);
        const timing = {...DEFAULT_TIMING, ...options.timing};
        const link = createHubLink({workerUrl: options.workerUrl, clientVersion: PACKAGE_VERSION, env, timing, log});
        hub = {document, link, clock: env.clock, timing, getLocale: options.getLocale, attachments: new Set(), log};
        setDocumentHub(document, hub);
    }
    const current: DocumentHub = hub;
    // The newest installation's reads win (a language switch installs again with the same GUI state).
    current.getLocale = options.getLocale;
    current.dialog = options.internals?.dialog;
    current.lastVm = vm;
    const reads = {
        readFileHandle: options.readFileHandle, readFolderHandle: options.readFolderHandle,
        readUrlProjectId: options.readUrlProjectId, readTitle: options.readTitle, subscribe: options.subscribe
    };
    bindVm(vm, {hub: current, reads});
    const attachment = attachProjectSession(vm, current.link, reads);
    current.attachments.add(attachment);
    let disposed = false;
    return {
        dispose() {
            if (disposed) return;
            disposed = true;
            attachment.detach();
            current.attachments.delete(attachment);
        }
    };
}

/** The clipboard for turbowarp-script-transfer (7.2). Undefined for a tab that works alone. */
export function sharedScriptClipboard(document: Document): SharedScriptClipboard | undefined {
    const hub = documentHub(document);
    if (!hub || hub.link.state().kind === 'alone') return undefined;
    hub.channel ??= createTransferChannel(hub.link, {
        readCurrentRoute: () => readRouteEntry((document.defaultView as {localStorage?: Storage} | null)?.localStorage),
        log
    });
    return hub.channel;
}

/** Disconnects `document` from the hub and forgets its link (tests; a page simply ends). */
export function disposeWorkspaceHub(document: Document): void {
    const hub = documentHub(document);
    if (!hub) return;
    setDocumentHub(document, undefined);
    for (const attachment of [...hub.attachments]) attachment.detach();
    hub.attachments.clear();
    hub.channel?.dispose();
    hub.link.dispose();
}

/** Tests and diagnostics: the link state of `document` now; undefined if never installed. */
export function workspaceHubState(document: Document): LinkState | undefined {
    return documentHub(document)?.link.state();
}

/** Tests and diagnostics: the link state of `document` once it is connected or alone; undefined if never installed. */
export async function workspaceHubReady(document: Document): Promise<LinkState | undefined> {
    return documentHub(document)?.link.ready();
}
