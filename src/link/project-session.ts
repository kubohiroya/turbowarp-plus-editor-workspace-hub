// SPDX-License-Identifier: MPL-2.0
//
// VM ごとのプロジェクトの記録（詳細設計 4.2・5.5）。読み込みと同定の変化を hub に伝え、
// 保存の印（`saved`）の写しを持つ。記録は VM をキーにした WeakMap に持ち、口の付け直し（言語の切り替え）では消さない。
// 段階1の骨組み：形だけで、呼ぶと NotImplementedError を投げる（#990）。

import type {IdentityKind, ProjectIdentity, ProjectKey, SaveMark} from '../types.ts';
import type {HubLink} from './hub-link.ts';
import {notImplemented} from '../not-implemented.ts';

/** The part of scratch-vm the session listens to (`vm.runtime` emits PROJECT_LOADED). */
export interface VmLike {
    runtime: {
        on(event: 'PROJECT_LOADED', listener: () => void): unknown;
        off?(event: 'PROJECT_LOADED', listener: () => void): unknown;
        removeListener?(event: 'PROJECT_LOADED', listener: () => void): unknown;
    };
}

/** Reads of the GUI state Plus Editor passes (8.2). */
export interface ProjectSessionReads {
    readFileHandle(): FileSystemFileHandle | null;
    readFolderHandle(): FileSystemDirectoryHandle | null;
    readUrlProjectId(): string | null;
    readTitle(): string | undefined;
    subscribe(listener: () => void): () => void;
}

/** The tab's record of the project its VM has loaded. */
export interface SessionRecord {
    key: ProjectKey;
    kind: IdentityKind;
    identity: ProjectIdentity;
    loadSeq: number;
    /** The save generation this tab's content starts from (4.3). */
    baseSaveSeq: number;
    /** The newest save generation this tab has heard of (its copy of the hub's `saveSeq`). */
    knownSaveSeq: number;
    lastSave: SaveMark | null;
    /** True when another tab saved after this tab's base: a save would conflict. */
    stale: boolean;
}

export interface ProjectSession {
    current(): SessionRecord | null;
    /** After this tab's own save was committed and recorded at `saveSeq`. */
    markSaved(mark: SaveMark): void;
}

export interface ProjectSessionAttachment {
    readonly session: ProjectSession;
    /** Stops listening. Does not close the project (a language switch attaches again, 5.5). */
    detach(): void;
}

/** Attaches (or re-attaches) the session of `vm`. Projects are opened on PROJECT_LOADED (the hook is installed before the GUI loads one). */
export function attachProjectSession(vm: VmLike, link: HubLink, reads: ProjectSessionReads): ProjectSessionAttachment {
    return notImplemented('attachProjectSession');
}

/** The session of `vm`, if one was attached in this document. */
export function projectSessionFor(vm: object): ProjectSession | undefined {
    return notImplemented('projectSessionFor');
}
