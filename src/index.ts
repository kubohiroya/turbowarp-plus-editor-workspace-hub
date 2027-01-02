// SPDX-License-Identifier: MPL-2.0
//
// タブ側の入口（`dist/index.js`、詳細設計 2.1・8.2）。Plus Editor の結線が呼ぶ口を出す。
//
//   installWorkspaceHub(vm, options)          `installExtensionHost` から。文書ごとに hub-link を1つ作り、VM の記録をつなぐ
//   withSaveArbitration(prepare)              gui-integration の `prepareProjectSb3Save` を包む
//   withFolderSaveArbitration(saveWithLock)   project-folder の `saveWithLock` を包む
//   sharedScriptClipboard(document)           script-transfer の `sharedClipboard`
//   attachWorkspaceHub(options)               段階2。`attachToWorkspace` から。捕捉・反映・入力の門（sync.ts）
//   attachWindow(vm, window)                  段階2。windows の `onWindow` から。開いた窓を門のまとまりに入れる
//   undoProvider(vm)                          段階2。code-views の `undoProvider`
//   coCreationRoom(vm)                        共同編集（詳細設計 16章）。turbowarp-plus-editor-co-creation に渡す部屋の口
//
// 段階2（10.13）：`installWorkspaceHub` に `replaceProject`・`setProjectChanged`・`limits`・`vmModules` を渡すと、
// 読み込んだプロジェクトを VM ごとの共有の始まり（share.ts）で hub の正本と結ぶ。`replaceProject` がなければ段階1の動き。
//
// 口を呼ばなければ（切り戻し）、各タブは今と同じ単独のタブで動く（8.5）。

import {DEFAULT_TIMING, type AttachWorkspaceHubOptions, type InstallWorkspaceHubOptions, type LinkState,
    type SharedScriptClipboard, type UndoProvider, type WorkspaceHubInstallation} from './types.ts';
import {createHubLink, type HubLinkEnvironment, type SharedWorkerConstructorLike, type WorkerLike} from './link/hub-link.ts';
import {attachProjectSession, type ProjectSessionStage2, type VmLike} from './link/project-session.ts';
import {bindShareSession, createShareSession, shareSessionOf, stage2Calls, type ShareSession, type ShareSessionOptions,
    type ShareVm} from './link/share.ts';
import {attachEditWindow, editGateOf, type EditGateLocks, type GateWindow} from './link/edit-gate.ts';
import {attachSync, syncUndoProvider} from './link/sync.ts';
import {askRestoreWorkingCopy} from './ui/restore-dialog.ts';
import {showStage2Notice} from './ui/notice.ts';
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
export {conflictWording, formatSavedAt, type ConflictCase, type ConflictPlace, type ConflictWording} from './ui/messages.ts';
export type {ConflictDialogDeps, ConfirmDialogOptions} from './ui/conflict-dialog.ts';
export {PACKAGE_VERSION} from './version.ts';
export {shareSessionOf, stage2Calls, editGateHub} from './link/share.ts';
export type {CanonLoad, ShareOutcome, ShareSession, Stage2Calls} from './link/share.ts';
export {BLOCKED_INPUT_EVENTS, editGateOf, startVmEditGate} from './link/edit-gate.ts';
export type {EditGate, EditGateSignal, GateWindow, VmEditGateOptions} from './link/edit-gate.ts';
export {createStatusBand, type StatusBand, type StatusBandOptions} from './ui/status.ts';
export {normalizeLimits} from './link/limits.ts';
export {coCreationRoom} from './link/room-port.ts';
export type {CoCreationRoom, RoomBridge, RoomHandover, RoomTarget, SendText} from './link/room-port.ts';
export type {Work, WorkEnd} from './link/co-creation.ts';
export * from './types.ts';

/**
 * Test-only replacements of what `installWorkspaceHub` otherwise takes from the page. Plus Editor passes none.
 * (`connect` of InstallWorkspaceHubOptions replaces only the SharedWorker's port.)
 */
export interface WorkspaceHubInternals {
    env?: Partial<HubLinkEnvironment>;
    dialog?: ConflictDialogDeps;
    /** In place of workbench's `showNotice` (stage 2 notices, 10.14). */
    notice?: (message: string) => void;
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
        hub = {document, link, clock: env.clock, timing, getLocale: options.getLocale, attachments: new Set(), log,
            locks: env.locks as EditGateLocks | undefined};
        setDocumentHub(document, hub);
    }
    const current: DocumentHub = hub;
    // The newest installation's reads win (a language switch installs again with the same GUI state).
    current.getLocale = options.getLocale;
    current.dialog = options.internals?.dialog;
    current.feedback = options.feedback;
    current.lastVm = vm;
    const reads = {
        readFileHandle: options.readFileHandle, readFolderHandle: options.readFolderHandle,
        readUrlProjectId: options.readUrlProjectId, readTitle: options.readTitle, subscribe: options.subscribe
    };
    bindVm(vm, {hub: current, reads});
    const attachment = attachProjectSession(vm, current.link, reads, stage2Hooks(vm, current, options));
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

/* --- 段階2（10.13） --- */

interface Stage2Binding {
    hub: DocumentHub;
    /** The session reads these at each use, so a later installation (a language switch) replaces them. */
    options: ShareSessionOptions;
    session: ShareSession;
    hooks: ProjectSessionStage2;
    vmModules?: InstallWorkspaceHubOptions['vmModules'];
}
const stage2Bindings = new WeakMap<object, Stage2Binding>();

/** The share session of `vm` (one per VM and document, 10.4) and the hooks project-session hands its project to. */
function stage2Hooks(vm: VmLike, hub: DocumentHub,
    options: InstallWorkspaceHubOptions & {internals?: WorkspaceHubInternals}): ProjectSessionStage2 {
    const notice = options.internals?.notice ?? ((message: string) => showStage2Notice(hub, message));
    let binding = stage2Bindings.get(vm);
    if (!binding || binding.hub !== hub) {
        const shareOptions: ShareSessionOptions = {
            vm: vm as unknown as ShareVm,
            calls: stage2Calls(hub.link),
            available: () => hub.link.state().kind !== 'alone',
            limits: options.limits,
            askRestore: info => askRestoreWorkingCopy(hub.document, {
                changedAt: info.changedAt, locale: hub.getLocale(), deps: hub.dialog
            }),
            notice,
            locale: () => hub.getLocale(),
            gate: {update: signal => editGateOf(vm)?.update(signal)},
            nextReqId: () => hub.link.nextReqId(),
            clock: hub.clock,
            log: hub.log
        };
        const session = createShareSession(shareOptions);
        bindShareSession(vm, session);
        const hooks: ProjectSessionStage2 = {
            loaded(project, kind) {
                void session.start({key: project.key, kind, close: () => project.close()});
            },
            apart(key) {
                void session.apart(key);
            },
            events(events) {
                void session.onEvents(events).catch(error => hub.log('a share event failed', error));
            },
            shared(key) {
                const now = session.current();
                return now?.kind === 'shared' && now.key === key;
            },
            appliedVersion: key => session.current()?.key === key ? session.appliedVersion() : undefined,
            replacing: () => session.replacing()
        };
        binding = {hub, options: shareOptions, session, hooks};
        stage2Bindings.set(vm, binding);
    }
    // The newest installation's ports win (a language switch installs again).
    binding.options.replaceProject = options.replaceProject;
    binding.options.setProjectChanged = options.setProjectChanged;
    binding.vmModules = options.vmModules;
    binding.options.notice = notice;
    return binding.hooks;
}

/** Stage 2: capture, replay and the edit gate for the VM's workspace (10.13 `attachToWorkspace`). */
export function attachWorkspaceHub(options: AttachWorkspaceHubOptions): {dispose(): void} {
    const binding = stage2Bindings.get(options.vm);
    const handle = attachSync({
        ...options,
        replaceProject: binding?.options.replaceProject,
        setProjectChanged: binding?.options.setProjectChanged,
        vmModules: binding?.vmModules,
        limits: binding?.session.limits()
    });
    handle.catch(error => (binding?.hub.log ?? log)('the stage 2 sync could not start; the tab works as in stage 1', error));
    let disposed = false;
    return {
        dispose() {
            if (disposed) return;
            disposed = true;
            void handle.then(sync => sync.dispose(), () => undefined);
        }
    };
}

/** Stage 2: puts a window the tab opened into the tab's unit (windows' `onWindow`, 10.9). Returns the detach. */
export function attachWindow(vm: object, window: Window): () => void {
    return attachEditWindow(vm, window as unknown as GateWindow);
}

/** Stage 2: the undo port for code-views (10.10), or undefined while the VM's project is not shared. */
export function undoProvider(vm: object): UndoProvider | undefined {
    if (shareSessionOf(vm)?.current()?.kind !== 'shared') return undefined;
    return syncUndoProvider(vm);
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
