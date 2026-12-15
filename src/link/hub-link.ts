// SPDX-License-Identifier: MPL-2.0
//
// タブ側の hub への接続（詳細設計 5.1〜5.3）：SharedWorker の起動、comlink の接続、タブのロック、
// ハートビート、つなぎ直し、答えのない依頼の送り直し、`pagehide`・`pageshow`。
// 文書ごとに1つ作る（`installWorkspaceHub` が持つ）。ブラウザーの API は `env` で受けるので、Node で試験できる。
//
// 接続ごとに世代を持つ。置き換えた接続のポートは閉じ、その接続からの遅れた答えと時間切れは無視する（5.2）。
// 答えのないまま接続を失った依頼は、つなぎ直しの手順（hello → プロジェクトの開き直し → 購読 → 再開の手順）の後で、
// 同じ引数（同じ依頼番号）で1回ずつ送り直す（3.5）。

import * as Comlink from 'comlink';
import {
    DEFAULT_TIMING, HUB_PROTOCOL, HUB_WORKER_NAME, lockNames, type HubPortApi, type HubPortApiStage2, type HubResult, type HubTiming,
    type HelloAnswer, type Remote,
    type LinkState, type OpenProjectAnswer, type OpenProjectRequest, type ProjectEvent, type ProjectIdentity,
    type ProjectKey, type RequestId, type SubscriptionId, type TabId
} from '../types.ts';
import type {HubClock, LockManagerLike} from '../worker/hub-core.ts';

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
    /** The project's key now: a `rekeyed` event, `updateIdentity` or a reopen may change it. */
    readonly key: ProjectKey;
    /** The last answer about the project (open, identity update or reopen). */
    readonly answer: OpenProjectAnswer;
    /** The base the link resumes with. */
    readonly baseSaveSeq: number;
    /** The identity the link reopens with. */
    readonly identity: ProjectIdentity;
    /** The base the link resumes with: the tab's own save moved it (4.3). */
    setBase(baseSaveSeq: number): void;
    /** `updateIdentity` (4.2). On success the project takes the answer's key, and its identity for reconnects. */
    updateIdentity(identity: ProjectIdentity, reason: 'late' | 'saved-as'): Promise<HubResult<OpenProjectAnswer>>;
    /** `closeProject`, and forget it for reconnects. */
    close(): Promise<void>;
}

/** The port API of both stages: the methods `call` sends (10.2). */
export type HubLinkApi = HubPortApi & HubPortApiStage2;

/** Called when a reconnect reopened the project and the hub answered (its key may have changed, 4.1). */
export type ReopenListener = (answer: OpenProjectAnswer) => void;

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
     * Calls the hub. While reconnecting it waits for the new port. A call that loses its answer with the worker is
     * sent again, with the same arguments, after the reconnect, and resolves with that answer (every method is safe
     * to send again: the `ResentMethod`s by their request id, the others by design, 3.2). Rejects once the link is
     * alone or disposed.
     */
    call<M extends keyof HubLinkApi>(method: M, ...args: Parameters<HubLinkApi[M]>): Promise<Awaited<ReturnType<HubLinkApi[M]>>>;
    /** Stage 2: whether this tab holds the right to edit `key`; sent with each heartbeat (`editing`, 10.9). */
    setEditing(key: ProjectKey, editing: boolean): void;
    /** `openProject` and `subscribe`; the link keeps both across reconnects. */
    openProject(request: OpenProjectRequest, listener: (events: ProjectEvent[]) => void,
        onReopen?: ReopenListener): Promise<HubResult<{project: LinkedProject}>>;
    /** A step run after the projects are reopened and subscribed on reconnect (the transfer copy, 7.3). */
    addResumeStep(step: () => Promise<void>): () => void;
    /** Unsubscribes, closes the projects, stops the timers and lets the tab lock go. */
    dispose(): void;
}

/** The error a call rejects with once the link no longer talks to a hub. */
export class HubUnavailableError extends Error {
    constructor(state: LinkState) {
        super(`the workspace hub is not available (${state.kind}${'reason' in state ? `: ${state.reason}` : ''})`);
        this.name = 'HubUnavailableError';
    }
}

interface Connection {
    gen: number;
    worker: WorkerLike;
    /** `Comlink.wrap` of the port, typed without comlink's distribution over unions. */
    remote: Remote<HubLinkApi>;
    closed: boolean;
    /** Rejects when this connection is given up (replaced, alone, disposed). */
    lost: Promise<never>;
    lose(): void;
    onError: (event: Event) => void;
    /** Aborts the wait for the worker's lock when this connection is given up. */
    watch: AbortController;
}

interface PendingCall {
    method: keyof HubLinkApi;
    args: unknown[];
    resolve(value: unknown): void;
    reject(reason: unknown): void;
    /** The connection it was sent on; undefined while it waits to be sent (again). */
    sentOn?: Connection;
}

interface ProjectEntry {
    key: ProjectKey;
    request: OpenProjectRequest;
    answer: OpenProjectAnswer;
    baseSaveSeq: number;
    dispatch: (events: ProjectEvent[]) => void;
    onReopen?: ReopenListener;
    subscription?: SubscriptionId;
    closed: boolean;
}

const LOST = Symbol('connection lost');
const TIMEOUT = Symbol('timeout');

export function createHubLink(options: HubLinkOptions): HubLink {
    const {env} = options;
    const clock = env.clock;
    const timing: HubTiming = {...DEFAULT_TIMING, ...options.timing};
    const log = options.log ?? (() => {});
    const tabId = env.newTabId?.() ?? (crypto.randomUUID() as TabId);

    let state: LinkState = {kind: 'connecting'};
    const stateListeners = new Set<(state: LinkState) => void>();
    let resolveReady!: (state: LinkState) => void;
    const readyPromise = new Promise<LinkState>(resolve => { resolveReady = resolve; });

    let connection: Connection | undefined;
    let generation = 0;
    /** True once hello answered on the current connection (calls may be sent). */
    let portReady = false;
    let epoch: string | undefined;
    let reqId = 0;
    const pending = new Set<PendingCall>();
    const projects = new Set<ProjectEntry>();
    const resumeSteps = new Set<() => Promise<void>>();
    /** Stage 2: the projects this tab holds the right to edit (the heartbeat's `editing`). */
    const editing = new Set<ProjectKey>();

    const timers = new Set<unknown>();
    const later = (callback: () => void, ms: number) => {
        const handle = clock.setTimeout(() => {
            timers.delete(handle);
            callback();
        }, ms);
        timers.add(handle);
        return handle;
    };
    const cancel = (handle: unknown) => {
        if (handle === undefined) return;
        clock.clearTimeout(handle);
        timers.delete(handle);
    };
    let beatTimer: unknown;
    let beating = false;

    const lockAbort = new AbortController();
    let releaseLock: (() => void) | undefined;

    const finished = () => state.kind === 'alone';

    const setState = (next: LinkState) => {
        state = next;
        for (const listener of [...stateListeners]) {
            try {
                listener(next);
            } catch (error) {
                log('a link state listener threw', error);
            }
        }
        if (next.kind !== 'connecting') resolveReady(next);
    };

    /** Races `promise` against the loss of `conn` and a timeout on the link's clock. */
    const guarded = <T>(conn: Connection, promise: PromiseLike<T>, ms: number): Promise<T | typeof LOST | typeof TIMEOUT> => {
        let timer: unknown;
        const timeout = new Promise<typeof TIMEOUT>(resolve => { timer = later(() => resolve(TIMEOUT), ms); });
        const lost = conn.lost.catch((): typeof LOST => LOST);
        return Promise.race<T | typeof LOST | typeof TIMEOUT>([promise, lost, timeout]).finally(() => cancel(timer));
    };

    /* --- connections --- */
    const open = (): Connection => {
        const gen = ++generation;
        const Worker = env.SharedWorker!;
        const worker = new Worker(options.workerUrl, {name: HUB_WORKER_NAME});
        let lose!: () => void;
        const lost = new Promise<never>((_, reject) => { lose = () => reject(LOST); });
        lost.catch(() => undefined);
        const conn: Connection = {
            gen, worker, remote: Comlink.wrap(worker.port) as unknown as Remote<HubLinkApi>, closed: false, lost,
            watch: new AbortController(),
            lose: () => {
                if (conn.closed) return;
                conn.closed = true;
                conn.watch.abort();
                worker.removeEventListener('error', conn.onError);
                lose();
            },
            onError: () => {
                if (connection === conn && !conn.closed && state.kind === 'connected') reconnect('worker-error');
                else if (connection === conn) conn.lose();
            }
        };
        worker.addEventListener('error', conn.onError);
        connection = conn;
        return conn;
    };
    /** Gives a connection up: its port is closed, so late answers never arrive, and its calls wait to be sent again. */
    const drop = (conn: Connection | undefined) => {
        if (!conn) return;
        conn.lose();
        if (connection === conn) {
            connection = undefined;
            portReady = false;
        }
        try {
            conn.worker.port.close();
        } catch {
            // Already closed.
        }
        for (const call of pending) if (call.sentOn === conn) call.sentOn = undefined;
    };

    const hello = (conn: Connection, ms: number) =>
        guarded(conn, conn.remote.hello({protocol: HUB_PROTOCOL, tabId, clientVersion: options.clientVersion}), ms);

    /** Sends the calls that wait (new ones made before hello, and ones the last connection lost), in order. */
    const flush = () => {
        for (const call of pending) if (!call.sentOn) send(call);
    };
    const send = (call: PendingCall) => {
        const conn = connection;
        if (!conn || !portReady) return;
        call.sentOn = conn;
        let answer: Promise<unknown>;
        try {
            // Reflect.apply, not a spread call: a transpiler that lowers spread (Babel for IE 11) writes
            // `remote[method].apply(remote, args)`, which Comlink sends as a call of `apply` with one array,
            // so a Comlink.proxy callback inside it cannot be cloned and the tab falls back to alone.
            answer = Reflect.apply(conn.remote[call.method] as (...args: unknown[]) => Promise<unknown>, undefined, call.args);
        } catch (error) {
            answer = Promise.reject(error);
        }
        answer.then(value => {
            if (call.sentOn !== conn || conn.closed) return;
            pending.delete(call);
            call.resolve(value);
        }, error => {
            if (call.sentOn !== conn || conn.closed) return;
            // The hub threw: a bug (3.3). Record it, and work alone from now on.
            pending.delete(call);
            call.reject(error);
            log(`the hub threw on ${String(call.method)}; this tab works alone`, error);
            goAlone('hub-error');
        });
    };

    /* --- start (5.1) --- */
    const start = async () => {
        if (!env.SharedWorker) return setState({kind: 'alone', reason: 'no-shared-worker'});
        if (!env.locks) return setState({kind: 'alone', reason: 'no-web-locks'});
        // The tab lock first, held until the page ends: the worker waits for it to learn that the tab is gone.
        const granted = await new Promise<boolean>(resolve => {
            env.locks!.request(lockNames.tab(tabId), {signal: lockAbort.signal}, () => {
                resolve(true);
                return new Promise<void>(release => { releaseLock = release; });
            }).catch(error => {
                log('the tab lock was not granted', error);
                resolve(false);
            });
        });
        if (finished()) {
            releaseLock?.();
            return;
        }
        if (!granted) return setState({kind: 'alone', reason: 'no-web-locks'});
        let conn: Connection;
        try {
            conn = open();
        } catch (error) {
            log('the SharedWorker could not be started', error);
            return goAlone('no-shared-worker');
        }
        const answer = await hello(conn, timing.firstConnectTimeoutMs);
        if (finished()) return;
        if (answer === TIMEOUT || answer === LOST) return goAlone('first-connect-timeout');
        if (!answer.ok) return goAlone(answer.error.code === 'protocol-mismatch' ? 'protocol-mismatch' : 'first-connect-timeout');
        epoch = answer.epoch;
        portReady = true;
        watchWorker(conn, answer);
        listen();
        beatTimer = clock.setInterval(beat, timing.beatMs);
        setState({kind: 'connected', epoch: answer.epoch});
        flush();
    };

    /**
     * Waits for the worker's own lock (5.2): the browser grants it once the worker is gone, so the tab reconnects at
     * once rather than after a heartbeat times out (up to beat + answer timeout). The heartbeat stays as the fallback,
     * and a worker that holds no lock (before 0.1.1, or without Web Locks) is not waited for.
     */
    const watchWorker = (conn: Connection, answer: HelloAnswer) => {
        if (!answer.workerLock || !env.locks) return;
        env.locks.request(lockNames.worker(answer.epoch), {signal: conn.watch.signal}, () => {
            if (connection === conn && !conn.closed && state.kind === 'connected') reconnect('worker-gone');
        }).catch(() => undefined);
    };

    /* --- heartbeat and reconnect (5.2) --- */
    const beat = () => {
        const conn = connection;
        if (beating || state.kind !== 'connected' || !conn || !portReady) return;
        beating = true;
        const visible = env.document.visibilityState === 'visible';
        const beatRequest = editing.size ? {tabId, visible, editing: [...editing]} : {tabId, visible};
        void guarded(conn, Promise.resolve(conn.remote.heartbeat(beatRequest)), timing.answerTimeoutMs).then(answer => {
            if (connection !== conn || conn.closed) return;
            beating = false;
            if (answer === LOST) return;
            if (answer === TIMEOUT) reconnect('no-answer');
            else if (answer.epoch !== epoch) reconnect('new-worker');
            else if (!answer.known) reconnect('forgotten');
        }, error => {
            if (connection !== conn) return;
            beating = false;
            log('the heartbeat failed', error);
            reconnect('no-answer');
        });
    };

    let reconnecting = false;
    const reconnect = (reason: Extract<LinkState, {kind: 'reconnecting'}>['reason']) => {
        if (finished() || reconnecting) return;
        reconnecting = true;
        beating = false;
        setState({kind: 'reconnecting', reason, since: clock.now()});
        drop(connection);
        void reconnectLoop(reason).finally(() => { reconnecting = false; });
    };

    /**
     * hello waits after the worker let its lock go (worker-gone). Firefox can hand a `new SharedWorker()` made right
     * after the close to the closing worker, which never answers; a short wait moves on to a fresh worker instead of
     * waiting out the whole answer timeout. Later attempts, and every other reason, wait `answerTimeoutMs`.
     */
    const GONE_HELLO_MS = [250, 500, 1000];
    const reconnectLoop = async (reason: Extract<LinkState, {kind: 'reconnecting'}>['reason']) => {
        for (let attempt = 0; !finished(); attempt++) {
            let conn: Connection;
            try {
                conn = open();
            } catch (error) {
                log('the SharedWorker could not be started again', error);
                await new Promise<void>(resolve => later(resolve, timing.answerTimeoutMs));
                continue;
            }
            const wait = reason === 'worker-gone' ? GONE_HELLO_MS[attempt] ?? timing.answerTimeoutMs : timing.answerTimeoutMs;
            const answer = await hello(conn, Math.min(wait, timing.answerTimeoutMs));
            if (finished()) return;
            if (answer === TIMEOUT || answer === LOST) {
                drop(conn);
                continue;
            }
            if (!answer.ok) {
                if (answer.error.code === 'protocol-mismatch') return goAlone('protocol-mismatch');
                drop(conn);
                await new Promise<void>(resolve => later(resolve, timing.answerTimeoutMs));
                continue;
            }
            epoch = answer.epoch;
            portReady = true;
            if (!await resume(conn)) {
                if (finished()) return;
                drop(conn);
                continue;
            }
            setState({kind: 'connected', epoch: answer.epoch});
            watchWorker(conn, answer);
            flush();
            return;
        }
    };

    /** hello is done: reopen the projects, subscribe again, then the resume steps (5.2). False: start over. */
    const resume = async (conn: Connection): Promise<boolean> => {
        for (const project of [...projects]) {
            if (project.closed) continue;
            const reopened = await guarded(conn, conn.remote.openProject({
                ...project.request, resume: {key: project.key, baseSaveSeq: project.baseSaveSeq}
            }), timing.answerTimeoutMs);
            if (reopened === LOST || reopened === TIMEOUT) return false;
            if (!reopened.ok) {
                log(`reopening ${project.key} failed: ${reopened.error.code}`);
                continue;
            }
            const {ok: _ok, ...answer} = reopened;
            if (answer.key !== project.key) project.baseSaveSeq = answer.baseSaveSeq;
            project.key = answer.key;
            project.answer = answer;
            const subscribed = await guarded(conn, conn.remote.subscribe(project.key, Comlink.proxy(project.dispatch) as never),
                timing.answerTimeoutMs);
            if (subscribed === LOST || subscribed === TIMEOUT) return false;
            project.subscription = subscribed.ok ? subscribed.id : undefined;
            try {
                project.onReopen?.(answer);
            } catch (error) {
                log('a reopen listener threw', error);
            }
        }
        for (const step of [...resumeSteps]) {
            const done = await guarded(conn, step().then(() => true, error => {
                log('a resume step failed', error);
                return true;
            }), timing.answerTimeoutMs * 2);
            if (done === LOST || done === TIMEOUT) return false;
        }
        return true;
    };

    /* --- page events --- */
    const onVisibility = () => {
        if (env.document.visibilityState === 'visible') beat();
    };
    const onPageHide = () => {
        // Not awaited: the page is going away. The tab lock and the silence cover a tab that cannot say bye.
        const conn = connection;
        if (!conn || !portReady) return;
        try {
            void Promise.resolve(conn.remote.bye()).catch(() => undefined);
        } catch {
            // The port is gone.
        }
    };
    const onPageShow = (event: Event) => {
        if ((event as Event & {persisted?: boolean}).persisted) reconnect('pageshow');
    };
    let listening = false;
    const listen = () => {
        if (listening) return;
        listening = true;
        env.document.addEventListener('visibilitychange', onVisibility);
        env.window.addEventListener('pagehide', onPageHide);
        env.window.addEventListener('pageshow', onPageShow);
    };

    /* --- ending --- */
    const teardown = (reason: Extract<LinkState, {kind: 'alone'}>['reason'], goodbye: boolean) => {
        if (finished()) return;
        const conn = connection;
        if (goodbye && conn && portReady) {
            // Unsubscribe and close in order on the port, then let comlink close it once the worker read them.
            try {
                for (const project of projects) {
                    if (project.closed) continue;
                    if (project.subscription) void conn.remote.unsubscribe(project.subscription).catch(() => undefined);
                    void conn.remote.closeProject(project.key).catch(() => undefined);
                }
                void Promise.resolve(conn.remote.bye()).catch(() => undefined);
                (conn.remote as unknown as Comlink.Remote<HubPortApi>)[Comlink.releaseProxy]();
            } catch (error) {
                log('saying goodbye to the hub failed', error);
            }
            conn.lose();
            connection = undefined;
        } else {
            drop(conn);
        }
        portReady = false;
        for (const project of projects) project.closed = true;
        projects.clear();
        resumeSteps.clear();
        editing.clear();
        if (beatTimer !== undefined) clock.clearInterval(beatTimer);
        beatTimer = undefined;
        for (const handle of [...timers]) cancel(handle);
        if (listening) {
            env.document.removeEventListener('visibilitychange', onVisibility);
            env.window.removeEventListener('pagehide', onPageHide);
            env.window.removeEventListener('pageshow', onPageShow);
            listening = false;
        }
        lockAbort.abort();
        releaseLock?.();
        setState({kind: 'alone', reason});
        const error = new HubUnavailableError(state);
        for (const call of [...pending]) call.reject(error);
        pending.clear();
    };
    const goAlone = (reason: Extract<LinkState, {kind: 'alone'}>['reason']) => teardown(reason, reason === 'hub-error');

    const link: HubLink = {
        tabId,
        state: () => state,
        onState(listener) {
            stateListeners.add(listener);
            return () => { stateListeners.delete(listener); };
        },
        ready: () => readyPromise,
        nextReqId: () => ++reqId,
        call(method, ...args) {
            if (finished()) return Promise.reject(new HubUnavailableError(state));
            return new Promise((resolve, reject) => {
                const call: PendingCall = {method, args, resolve: resolve as (value: unknown) => void, reject};
                pending.add(call);
                send(call);
            });
        },
        async openProject(request, listener, onReopen) {
            const answer = await link.call('openProject', request);
            if (!answer.ok) return answer;
            const {ok: _ok, ...opened} = answer;
            const entry: ProjectEntry = {
                key: opened.key, request: {...request, resume: undefined}, answer: opened, baseSaveSeq: opened.baseSaveSeq,
                dispatch: events => {
                    for (const event of events) if (event.type === 'rekeyed' && event.key === entry.key) entry.key = event.to;
                    listener(events);
                },
                onReopen, closed: false
            };
            delete entry.request.resume;
            projects.add(entry);
            const subscribed = await link.call('subscribe', entry.key, Comlink.proxy(entry.dispatch) as never);
            if (subscribed.ok) entry.subscription = subscribed.id;
            else log(`subscribing to ${entry.key} failed: ${subscribed.error.code}`);
            const project: LinkedProject = {
                get key() { return entry.key; },
                get answer() { return entry.answer; },
                get baseSaveSeq() { return entry.baseSaveSeq; },
                get identity() { return entry.request.identity; },
                setBase(baseSaveSeq) {
                    entry.baseSaveSeq = baseSaveSeq;
                },
                async updateIdentity(identity, reason) {
                    // The hub sends `rekeyed` to this tab too, and it may arrive before the answer and move `entry.key`
                    // already: compare with the key the call was made for, or a move would keep the provisional base.
                    const before = entry.key;
                    const updated = await link.call('updateIdentity', before, identity, reason);
                    if (updated.ok) {
                        const {ok: _updatedOk, ...moved} = updated;
                        if (moved.key !== before || reason === 'saved-as') entry.baseSaveSeq = moved.baseSaveSeq;
                        entry.key = moved.key;
                        entry.answer = moved;
                        entry.request = {...entry.request, identity};
                    }
                    return updated;
                },
                async close() {
                    if (entry.closed) return;
                    entry.closed = true;
                    projects.delete(entry);
                    if (finished()) return;
                    if (entry.subscription) await link.call('unsubscribe', entry.subscription).catch(() => undefined);
                    await link.call('closeProject', entry.key).catch(() => undefined);
                }
            };
            return {ok: true, project};
        },
        setEditing(key, on) {
            if (on) editing.add(key);
            else editing.delete(key);
        },
        addResumeStep(step) {
            resumeSteps.add(step);
            return () => { resumeSteps.delete(step); };
        },
        dispose() {
            teardown('disposed', true);
        }
    };

    void start().catch(error => {
        log('the link could not start', error);
        goAlone('first-connect-timeout');
    });
    return link;
}
