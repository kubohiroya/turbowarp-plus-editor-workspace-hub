// SPDX-License-Identifier: MPL-2.0
//
// タブ側の hub への接続（詳細設計 5.1〜5.3）：SharedWorker の起動、comlink の接続、タブのロック、
// ハートビート、つなぎ直し、答えのない依頼の送り直し、`pagehide`・`pageshow`。
// 文書ごとに1つ作る（`installWorkspaceHub` が持つ）。ブラウザーの API は `env` で受けるので、Node で試験できる。
// 段階1の骨組み：形だけで、呼ぶと NotImplementedError を投げる（#990）。

import type {
    HubPortApi, HubResult, HubTiming, LinkState, OpenProjectAnswer, OpenProjectRequest, ProjectEvent, ProjectKey,
    RequestId, TabId
} from '../types.ts';
import type {HubClock, LockManagerLike} from '../worker/hub-core.ts';
import {notImplemented} from '../not-implemented.ts';

/** What `new SharedWorker(url, {name})` gives the link. */
export interface WorkerLike {
    port: MessagePort;
    addEventListener(type: 'error', listener: (event: Event) => void): void;
    removeEventListener(type: 'error', listener: (event: Event) => void): void;
}
export type SharedWorkerConstructorLike = new (url: URL | string, options: {name: string}) => WorkerLike;

/** The browser the link runs in. `installWorkspaceHub` builds it from the page; tests build a fake one. */
export interface HubLinkEnvironment {
    /** Undefined: the tab works alone ('no-shared-worker'). */
    SharedWorker: SharedWorkerConstructorLike | undefined;
    /** Undefined: the tab works alone ('no-web-locks'). */
    locks: LockManagerLike | undefined;
    /** `pagehide` and `pageshow`. */
    window: EventTarget;
    /** `visibilitychange` and `visibilityState`. */
    document: EventTarget & {readonly visibilityState: DocumentVisibilityState};
    clock: HubClock;
    /** Defaults to `crypto.randomUUID()`. */
    newTabId?: () => TabId;
}

export interface HubLinkOptions {
    workerUrl: URL | string;
    clientVersion: string;
    env: HubLinkEnvironment;
    timing?: Partial<HubTiming>;
    log?: (message: string, detail?: unknown) => void;
}

/** A project this tab opened through the link. The link reopens it with `resume` after a reconnect (5.2). */
export interface LinkedProject {
    readonly key: ProjectKey;
    readonly answer: OpenProjectAnswer;
    /** The base the link resumes with: the tab's own save moved it (4.3). */
    setBase(baseSaveSeq: number): void;
    /** `closeProject`, and forget it for reconnects. */
    close(): Promise<void>;
}

/** Methods whose unanswered calls are sent again, with the same request id, after a reconnect (3.5). */
export type ResentMethod = 'beginSave' | 'commitSave' | 'transferPut';

export interface HubLink {
    readonly tabId: TabId;
    state(): LinkState;
    onState(listener: (state: LinkState) => void): () => void;
    /** Resolves at the first state that is not 'connecting' (connected or alone). */
    ready(): Promise<LinkState>;
    /** 1, 2, 3, ... for this tab (3.5). */
    nextReqId(): RequestId;
    /**
     * Calls the hub. While reconnecting it waits for the new port. A call of a `ResentMethod` that loses its
     * answer with the worker is sent again once, after the reconnect, and resolves with that answer.
     */
    call<M extends keyof HubPortApi>(method: M, ...args: Parameters<HubPortApi[M]>): Promise<Awaited<ReturnType<HubPortApi[M]>>>;
    /** `openProject` and `subscribe`; the link keeps both across reconnects. */
    openProject(request: OpenProjectRequest, listener: (events: ProjectEvent[]) => void): Promise<HubResult<{project: LinkedProject}>>;
    /** A step run after the projects are reopened and subscribed on reconnect (the transfer copy, 7.3). */
    addResumeStep(step: () => Promise<void>): () => void;
    /** Unsubscribes, closes the projects, stops the timers and lets the tab lock go. */
    dispose(): void;
}

export function createHubLink(options: HubLinkOptions): HubLink {
    return notImplemented('createHubLink');
}
