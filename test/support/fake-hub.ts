// SPDX-License-Identifier: MPL-2.0
// 試験の補助：タブ側（hub-link・project-session・保存の調停・転送）の相手をする、台本どおりに答える hub。
// SharedWorker の代わりに MessageChannel を作り、ポートごとに API を `Comlink.expose` する。
// 呼び出しをすべて記録し、答えを止める・遅らせる・差し替える・イベントを送ることができる。

import * as Comlink from 'comlink';
import {
    HUB_PROTOCOL, type Epoch, type HubDiagnostics, type HubPortApi, type IdentityKind, type ProjectEvent, type ProjectKey,
    type SaveMark, type SubscriptionId, type TabId, type TransferEntry
} from '../../src/types.ts';
import type {SharedWorkerConstructorLike, WorkerLike} from '../../src/link/hub-link.ts';

type Method = keyof HubPortApi;
type Handler<M extends Method> = (call: FakeHubCall, ...args: Parameters<HubPortApi[M]>) => unknown;

export interface FakeHubCall {
    /** Index of the connection (0 for the first port). */
    conn: number;
    method: Method;
    args: unknown[];
    at: number;
}

interface Connection {
    index: number;
    port: MessagePort;
    tabId: TabId | null;
    /** Calls of these methods (or all, with '*') never answer. */
    held: Set<Method | '*'>;
    worker: FakeWorker;
}

interface Held {
    conn: number;
    method: Method;
    resolve(value: unknown): void;
}

class FakeWorker extends EventTarget implements WorkerLike {
    readonly port: MessagePort;

    constructor(port: MessagePort) {
        super();
        this.port = port;
    }
}

export class FakeHub {
    epoch = 'epoch-1' as Epoch;
    readonly calls: FakeHubCall[] = [];
    readonly connections: Connection[] = [];
    /** Hold every method on connections made from now on (a worker that does not answer at all). */
    holdNewConnections = false;
    #held: Held[] = [];
    #handlers = new Map<Method, Handler<Method>>();
    #subscriptions = new Map<string, {conn: number; key: ProjectKey; listener: Comlink.Remote<(events: ProjectEvent[]) => void>}>();
    #transferListeners = new Map<string, {conn: number; listener: Comlink.Remote<(entry: TransferEntry) => void>}>();
    #saveSeq = new Map<string, number>();
    #nextId = 1;
    #forget = 0;
    #transfer: TransferEntry | null = null;
    readonly #now: () => number;
    readonly #log?: string[];

    constructor(options: {now?: () => number; log?: string[]} = {}) {
        this.#now = options.now ?? (() => Date.now());
        this.#log = options.log;
    }

    /** InstallWorkspaceHubOptions.connect: one new port per call, as `new SharedWorker()` gives. */
    readonly connect = (name: string): MessagePort => this.#open(name).worker.port;

    /** A SharedWorker constructor for HubLinkEnvironment. */
    get SharedWorker(): SharedWorkerConstructorLike {
        const hub = this;
        return class {
            constructor(_url: URL | string, options: {name: string}) {
                return hub.#open(options.name).worker;
            }
        } as unknown as SharedWorkerConstructorLike;
    }

    /** Replaces the default answer of `method`. */
    answer<M extends Method>(method: M, handler: Handler<M>): void {
        this.#handlers.set(method, handler as unknown as Handler<Method>);
    }

    /** Calls of `method` (or every method) on connection `conn` stop answering. */
    hold(conn: number, method: Method | '*' = '*'): void {
        this.connections[conn]?.held.add(method);
    }

    /** Answers the held calls now (late answers), with `value` or what the default would have answered. */
    releaseHeld(value?: (call: Held) => unknown): void {
        const held = this.#held;
        this.#held = [];
        for (const call of held) call.resolve(value ? value(call) : undefined);
    }

    /** The next heartbeat answers known: false. */
    forgetOnce(): void {
        this.#forget++;
    }

    /** Fires the worker's `error` event on connection `conn`. */
    workerError(conn: number): void {
        this.connections[conn]?.worker.dispatchEvent(new Event('error'));
    }

    callsOf(method: Method, conn?: number): FakeHubCall[] {
        return this.calls.filter(call => call.method === method && (conn === undefined || call.conn === conn));
    }

    /** Sends `events` to every subscriber of `key` (not awaited, like the hub). */
    emit(key: ProjectKey, events: ProjectEvent[]): void {
        for (const subscription of this.#subscriptions.values()) {
            if (subscription.key === key) void Promise.resolve(subscription.listener(events)).catch(() => {});
        }
    }

    /** Another tab's save of `key`: the next save generation, sent as `saved`. */
    savedByOther(key: ProjectKey, title = 'Other tab'): SaveMark {
        const saveSeq = (this.#saveSeq.get(key) ?? 0) + 1;
        this.#saveSeq.set(key, saveSeq);
        const mark: SaveMark = {saveSeq, tabId: 'tab-other' as TabId, at: this.#now(), title};
        this.emit(key, [{type: 'saved', key, mark}]);
        return mark;
    }

    emitTransfer(entry: TransferEntry): void {
        this.#transfer = entry;
        for (const {listener} of this.#transferListeners.values()) void Promise.resolve(listener(entry)).catch(() => {});
    }

    setTransfer(entry: TransferEntry | null): void {
        this.#transfer = entry;
    }

    setSaveSeq(key: ProjectKey, saveSeq: number): void {
        this.#saveSeq.set(key, saveSeq);
    }

    /** Closes every port and releases the listeners it holds. */
    close(): void {
        for (const {listener} of this.#subscriptions.values()) listener[Comlink.releaseProxy]();
        for (const {listener} of this.#transferListeners.values()) listener[Comlink.releaseProxy]();
        this.#subscriptions.clear();
        this.#transferListeners.clear();
        for (const connection of this.connections) connection.port.close();
        this.releaseHeld();
    }

    #open(_name: string): Connection {
        const channel = new MessageChannel();
        const connection: Connection = {
            index: this.connections.length, port: channel.port1, tabId: null,
            held: new Set(this.holdNewConnections ? ['*'] : []), worker: new FakeWorker(channel.port2)
        };
        this.connections.push(connection);
        Comlink.expose(this.#api(connection), channel.port1);
        return connection;
    }

    #api(connection: Connection): HubPortApi {
        const api = {} as Record<Method, (...args: unknown[]) => unknown>;
        for (const method of METHODS) {
            api[method] = (...args: unknown[]) => {
                const call: FakeHubCall = {conn: connection.index, method, args, at: this.#now()};
                this.calls.push(call);
                this.#log?.push(`call:${method}`);
                if (connection.held.has('*') || connection.held.has(method)) {
                    return new Promise(resolve => this.#held.push({conn: connection.index, method, resolve}));
                }
                const handler = this.#handlers.get(method) ?? this.#defaults[method];
                return (handler as (call: FakeHubCall, ...rest: unknown[]) => unknown)(call, ...args);
            };
        }
        return api as unknown as HubPortApi;
    }

    #kind(identity: {fileHandle?: unknown; folderHandle?: unknown; urlProjectId?: unknown}): IdentityKind {
        return identity.fileHandle ? 'file' : identity.folderHandle ? 'folder' : identity.urlProjectId ? 'url' : 'none';
    }

    #defaults: {[M in Method]: Handler<M>} = {
        hello: (call, request) => {
            if (request.protocol !== HUB_PROTOCOL) {
                return {ok: false, error: {code: 'protocol-mismatch', message: 'protocol mismatch'}};
            }
            this.connections[call.conn].tabId = request.tabId;
            return {ok: true, protocol: HUB_PROTOCOL, epoch: this.epoch, workerVersion: 'fake', persistent: true};
        },
        heartbeat: () => {
            if (this.#forget > 0) {
                this.#forget--;
                return {epoch: this.epoch, known: false};
            }
            return {epoch: this.epoch, known: true};
        },
        bye: () => undefined,
        openProject: (_call, request) => {
            const key = request.resume?.key ?? `p:fake-${this.#nextId++}` as ProjectKey;
            const saveSeq = this.#saveSeq.get(key) ?? 0;
            this.#saveSeq.set(key, saveSeq);
            return {
                ok: true, key, kind: this.#kind(request.identity), baseSaveSeq: request.resume?.baseSaveSeq ?? saveSeq,
                lastSave: null, otherTabs: 0, created: !request.resume
            };
        },
        updateIdentity: (_call, key, identity) => ({
            ok: true, key, kind: this.#kind(identity), baseSaveSeq: this.#saveSeq.get(key) ?? 0, lastSave: null,
            otherTabs: 0, created: false
        }),
        closeProject: () => undefined,
        subscribe: (call, key, listener) => {
            const id = `sub-${this.#nextId++}`;
            // Like the hub (3.4): the worker side releases the listener it lets go of.
            for (const [other, subscription] of this.#subscriptions) {
                if (subscription.conn === call.conn && subscription.key === key) {
                    this.#subscriptions.delete(other);
                    subscription.listener[Comlink.releaseProxy]();
                }
            }
            this.#subscriptions.set(id, {conn: call.conn, key, listener: listener as never});
            return {ok: true, id: id as SubscriptionId};
        },
        unsubscribe: (_call, id) => {
            const subscription = this.#subscriptions.get(id) ?? this.#transferListeners.get(id);
            this.#subscriptions.delete(id);
            this.#transferListeners.delete(id);
            subscription?.listener[Comlink.releaseProxy]();
        },
        beginSave: (_call, request) => request.target.kind === 'download'
            ? {ok: true, ticket: null, recordKey: null}
            : {ok: true, ticket: `ticket-${request.reqId}`, recordKey: request.key},
        commitSave: (call, request) => {
            if (!request.recordKey) return {ok: true, mark: null};
            const saveSeq = (this.#saveSeq.get(request.recordKey) ?? 0) + 1;
            this.#saveSeq.set(request.recordKey, saveSeq);
            const tabId = this.connections[call.conn].tabId ?? ('tab-unknown' as TabId);
            return {ok: true, mark: {saveSeq, tabId, at: this.#now(), title: request.title}};
        },
        abortSave: () => undefined,
        transferPut: (_call, entry) => {
            if (!this.#transfer || entry.time > this.#transfer.time) this.#transfer = entry;
            return {ok: true, persisted: true};
        },
        transferGet: () => this.#transfer,
        transferSubscribe: (call, listener) => {
            const id = `tsub-${this.#nextId++}`;
            this.#transferListeners.set(id, {conn: call.conn, listener: listener as never});
            return {ok: true, id: id as SubscriptionId};
        },
        diagnostics: (): HubDiagnostics => ({epoch: this.epoch, persistent: true, tabs: [], projects: [], tabSignals: []})
    };
}

const METHODS: Method[] = [
    'hello', 'heartbeat', 'bye', 'openProject', 'updateIdentity', 'closeProject', 'subscribe', 'unsubscribe',
    'beginSave', 'commitSave', 'abortSave', 'transferPut', 'transferGet', 'transferSubscribe', 'diagnostics'
];
