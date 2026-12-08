// SPDX-License-Identifier: MPL-2.0
//
// タブ側の入口（`dist/index.js`、詳細設計 2.1・8.2）。Plus Editor の結線が呼ぶ口を出す。
// 段階1の骨組み：形だけで、呼ぶと NotImplementedError を投げる（#990）。

import type {
    InstallWorkspaceHubOptions, LinkState, SharedScriptClipboard, WorkspaceHubInstallation
} from './types.ts';
import type {HubLinkEnvironment} from './link/hub-link.ts';
import type {ConflictDialogDeps} from './ui/conflict-dialog.ts';
import type {VmLike} from './link/project-session.ts';
import {notImplemented} from './not-implemented.ts';

export {withSaveArbitration} from './link/save-arbitration.ts';
export {withFolderSaveArbitration} from './link/folder-save.ts';
export {NotImplementedError, isNotImplemented} from './not-implemented.ts';
export * from './types.ts';

/**
 * Test-only replacements of what `installWorkspaceHub` otherwise takes from the page. Plus Editor passes none.
 * (`connect` of InstallWorkspaceHubOptions replaces only the SharedWorker's port.)
 */
export interface WorkspaceHubInternals {
    env?: Partial<HubLinkEnvironment>;
    dialog?: ConflictDialogDeps;
}

/**
 * Connects this document to the hub (once per document; later calls reuse the link, 5.1) and attaches the
 * project session of `vm` (5.5). `dispose` detaches the session from this installation only.
 */
export function installWorkspaceHub(vm: VmLike, options: InstallWorkspaceHubOptions & {internals?: WorkspaceHubInternals}): WorkspaceHubInstallation {
    return notImplemented('installWorkspaceHub');
}

/** The clipboard for turbowarp-script-transfer (7.2). Undefined for a tab that works alone. */
export function sharedScriptClipboard(document: Document): SharedScriptClipboard | undefined {
    return notImplemented('sharedScriptClipboard');
}

/** Disconnects `document` from the hub and forgets its link (tests; a page simply ends). */
export function disposeWorkspaceHub(document: Document): void {
    notImplemented('disposeWorkspaceHub');
}

/** Tests and diagnostics: the link state of `document` now; undefined if never installed. */
export function workspaceHubState(document: Document): LinkState | undefined {
    return notImplemented('workspaceHubState');
}

/** Tests and diagnostics: the link state of `document` once it is connected or alone; undefined if never installed. */
export function workspaceHubReady(document: Document): Promise<LinkState | undefined> {
    return Promise.resolve().then(() => notImplemented('workspaceHubReady'));
}
