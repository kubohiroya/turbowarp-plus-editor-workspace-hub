// SPDX-License-Identifier: MPL-2.0
// 試験の補助（段階2のタブ側、詳細設計 15章の EG・JN・SV・SU）。
// - 窓と前面の偽物（`visibilityState`・`hasFocus()`・`focus`・`blur`・`visibilitychange`、15章の前置き）と、入力が
//   ページに届いたかを見る聞き手。
// - 複数のタブが分け合う Web Locks の偽物（`signal`・`steal`・クラッシュ）。
// - 段階2の hub の呼び出しの偽物（直に呼ぶ）と、MessageChannel 越しに段階1と段階2の両方に答える hub の偽物。
// - 帯の試験のための、小さな DOM の偽物。

import {EventEmitter} from 'node:events';
import type {TestContext} from 'node:test';
import * as Comlink from 'comlink';
import {
    DEFAULT_LIMITS, HUB_PROTOCOL, LIMIT_CEILING_BYTES, type AppliedBatch, type AssetRecordV2, type Epoch, type HubLimits,
    type HubPortApi, type HubPortApiStage2, type ProjectEvent, type ProjectIdentity, type ProjectKey, type SaveMark,
    type SubscriptionId, type TabId, type TargetKey
} from '../../src/types.ts';
import type {EditGateHub, EditGateLocks, GateDocument, GateWindow} from '../../src/link/edit-gate.ts';
import type {ShareVm, Stage2Calls, VmAssetLike} from '../../src/link/share.ts';
import type {HubLink} from '../../src/link/hub-link.ts';
import {documentHub} from '../../src/link/context.ts';
import {disposeWorkspaceHub, installWorkspaceHub, workspaceHubReady} from '../../src/index.ts';
import {FakeClock} from './fake-clock.ts';
import {FakeLocks} from './fake-locks.ts';
import {FakeDialog, FakeGui, fakePage, settle, type FakePage, type TabApi} from './tab-harness.ts';

/* --- promises --- */

export interface Deferred<T> {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(reason: unknown): void;
}

export function deferred<T = void>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return {promise, resolve, reject};
}

/* --- windows and the foreground --- */

export class FakeGateDocument extends EventTarget implements GateDocument {
    visibilityState: DocumentVisibilityState = 'visible';
    focused = false;
    hasFocus(): boolean {
        return this.focused;
    }
}

export class FakeGateWindow extends EventTarget implements GateWindow {
    readonly document = new FakeGateDocument();
    closed = false;
    readonly name: string;
    constructor(name: string) {
        super();
        this.name = name;
    }
}

/** The windows on the user's screen. At most one has the focus. */
export class FakeDesktop {
    readonly windows: FakeGateWindow[] = [];
    #focused: FakeGateWindow | null = null;

    window(name: string, options: {visible?: boolean} = {}): FakeGateWindow {
        const window = new FakeGateWindow(name);
        window.document.visibilityState = options.visible === false ? 'hidden' : 'visible';
        this.windows.push(window);
        return window;
    }

    focused(): FakeGateWindow | null {
        return this.#focused;
    }

    /**
     * Gives `window` the focus: the window that had it gets `blur` first. `deliverBlur: false` takes the focus from it
     * without telling it (a tab that hangs and runs no events).
     */
    focus(window: FakeGateWindow, options: {deliverBlur?: boolean} = {}): void {
        const previous = this.#focused;
        if (previous && previous !== window) {
            previous.document.focused = false;
            if (options.deliverBlur !== false) previous.dispatchEvent(new Event('blur'));
        }
        if (window.document.visibilityState !== 'visible') this.show(window);
        this.#focused = window;
        window.document.focused = true;
        window.dispatchEvent(new Event('focus'));
    }

    /** No window of the browser has the focus (another application is in front). */
    blurAll(): void {
        const previous = this.#focused;
        this.#focused = null;
        if (!previous) return;
        previous.document.focused = false;
        previous.dispatchEvent(new Event('blur'));
    }

    show(window: FakeGateWindow): void {
        window.document.visibilityState = 'visible';
        window.document.dispatchEvent(new Event('visibilitychange'));
    }

    hide(window: FakeGateWindow): void {
        if (this.#focused === window) this.blurAll();
        window.document.visibilityState = 'hidden';
        window.document.dispatchEvent(new Event('visibilitychange'));
    }

    close(window: FakeGateWindow): void {
        this.hide(window);
        window.closed = true;
        window.dispatchEvent(new Event('pagehide'));
    }
}

/** The page's own listeners on `window`, added after the gate's: which input reached the page. */
export function inputProbe(window: EventTarget, types: readonly string[]) {
    const reached: string[] = [];
    for (const type of types) window.addEventListener(type, () => { reached.push(type); });
    return {
        reached,
        /** Sends one input event of `type` and tells whether the page got it. */
        send(type: string): boolean {
            const before = reached.length;
            window.dispatchEvent(new Event(type, {cancelable: true}));
            return reached.length > before;
        }
    };
}

/* --- Web Locks shared by tabs --- */

interface Holder {
    client: string;
    rejectStolen(reason: unknown): void;
    released: boolean;
}
interface Waiter {
    client: string;
    grant(): void;
}

/** Exclusive Web Locks of one origin, shared by the tabs of a test. Each tab uses `client(name)`. */
export class SharedLocks {
    /** Every request, in order: `<client> <lock name>` and ` steal` when stolen. */
    readonly requests: string[] = [];
    readonly #holders = new Map<string, Holder>();
    readonly #queues = new Map<string, Waiter[]>();

    client(name: string): EditGateLocks {
        return {
            request: (lock, options, callback) => this.#request(name, lock, options, callback),
            query: async () => ({pending: [...this.#queues].flatMap(([lock, queue]) => queue.map(() => ({name: lock})))})
        };
    }

    /** The client holding `lock`, or null. */
    holder(lock: string): string | null {
        return this.#holders.get(lock)?.client ?? null;
    }

    waiting(lock: string): number {
        return this.#queues.get(lock)?.length ?? 0;
    }

    /** The tab of `client` crashed: its locks go and its requests are dropped. */
    crash(client: string): void {
        for (const [lock, queue] of this.#queues) this.#queues.set(lock, queue.filter(waiter => waiter.client !== client));
        for (const [lock, holder] of [...this.#holders]) if (holder.client === client) this.#release(lock, holder);
    }

    #request<T>(client: string, lock: string, options: {signal?: AbortSignal; steal?: boolean; ifAvailable?: boolean},
        callback: (lock: unknown) => T | Promise<T>): Promise<T> {
        this.requests.push(`${client} ${lock}${options.steal ? ' steal' : ''}`);
        return new Promise<T>((resolve, reject) => {
            const run = () => {
                const holder: Holder = {client, rejectStolen: reject, released: false};
                this.#holders.set(lock, holder);
                Promise.resolve().then(() => callback({name: lock, mode: 'exclusive'})).then(resolve, reject)
                    .finally(() => this.#release(lock, holder));
            };
            if (options.signal?.aborted) {
                reject(new DOMException('The lock request was aborted', 'AbortError'));
                return;
            }
            const current = this.#holders.get(lock);
            if (options.steal) {
                if (current) {
                    current.released = true;
                    this.#holders.delete(lock);
                    current.rejectStolen(new DOMException('The lock was stolen', 'AbortError'));
                }
                run();
                return;
            }
            if (!current) {
                run();
                return;
            }
            if (options.ifAvailable) {
                Promise.resolve().then(() => callback(null)).then(resolve, reject);
                return;
            }
            const queue = this.#queues.get(lock) ?? [];
            this.#queues.set(lock, queue);
            const waiter: Waiter = {client, grant: run};
            queue.push(waiter);
            options.signal?.addEventListener('abort', () => {
                const index = queue.indexOf(waiter);
                if (index < 0) return;
                queue.splice(index, 1);
                reject(new DOMException('The lock request was aborted', 'AbortError'));
            });
        });
    }

    #release(lock: string, holder: Holder) {
        if (holder.released) return;
        holder.released = true;
        if (this.#holders.get(lock) === holder) this.#holders.delete(lock);
        if (this.#holders.has(lock)) return;
        this.#queues.get(lock)?.shift()?.grant();
    }
}

/** The gate's hub calls, as spies that write `<prefix>claimEdit` and `<prefix>releaseEdit` to `log`. */
export function gateHub(log: string[], prefix = '', version = () => 0): EditGateHub & {
    claims: {steal: boolean}[];
    releases: number;
} {
    const hub = {
        claims: [] as {steal: boolean}[],
        releases: 0,
        async claimEdit(_key: ProjectKey, options?: {steal?: boolean}) {
            log.push(`${prefix}claimEdit${options?.steal ? ':steal' : ''}`);
            hub.claims.push({steal: !!options?.steal});
            return {ok: true as const, version: version()};
        },
        async releaseEdit() {
            log.push(`${prefix}releaseEdit`);
            hub.releases++;
        }
    };
    return hub;
}

/* --- the stage 2 calls, called directly --- */

type Stage2Method = keyof HubPortApiStage2;
const STAGE2_METHODS: Stage2Method[] = [
    'shareProject', 'discardWorkingCopy', 'applyOps', 'undo', 'snapshot', 'catchUp', 'missingAssets', 'putAsset', 'getAsset',
    'claimEdit', 'releaseEdit'
];

/** `Stage2Calls` that record every call and answer from a script (defaults: a new canon, nothing missing...). */
export function fakeStage2Calls() {
    const calls: {method: Stage2Method; args: unknown[]}[] = [];
    const handlers = new Map<Stage2Method, (...args: never[]) => unknown>();
    const defaults: {[M in Stage2Method]: (...args: Parameters<HubPortApiStage2[M]>) => Awaited<ReturnType<HubPortApiStage2[M]>>} = {
        shareProject: () => ({ok: true, version: 0, snapshotVersion: 0, targetKeys: ['t:0' as TargetKey], created: true, unsaved: false, workingCopyOnly: false}),
        discardWorkingCopy: () => undefined,
        applyOps: batch => ({ok: true, version: batch.baseVersion + 1}),
        undo: () => ({ok: true, applied: true}),
        snapshot: () => ({ok: true, taken: true}),
        catchUp: (_key, fromVersion) => ({ok: true, how: 'log', version: fromVersion, batches: []}),
        missingAssets: md5exts => md5exts,
        putAsset: () => ({ok: true, persisted: true}),
        getAsset: () => null,
        claimEdit: () => ({ok: true, version: 0}),
        releaseEdit: () => undefined
    };
    const api = {} as Stage2Calls;
    for (const method of STAGE2_METHODS) {
        (api as Record<string, unknown>)[method] = async (...args: unknown[]) => {
            calls.push({method, args});
            const handler = handlers.get(method) ?? defaults[method];
            return (handler as (...rest: unknown[]) => unknown)(...args);
        };
    }
    return {
        api,
        calls,
        of: (method: Stage2Method) => calls.filter(call => call.method === method).map(call => call.args),
        answer<M extends Stage2Method>(method: M, handler: (...args: Parameters<HubPortApiStage2[M]>) =>
            Awaited<ReturnType<HubPortApiStage2[M]>> | Promise<Awaited<ReturnType<HubPortApiStage2[M]>>>): void {
            handlers.set(method, handler as (...args: never[]) => unknown);
        }
    };
}

/* --- a VM with content --- */

/** A project.json with the stage and one sprite, `pad` characters of padding in a comment to make it large. */
export function projectJson(options: {pad?: number; sprite?: string} = {}): string {
    const stage = {isStage: true, name: 'Stage', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {},
        currentCostume: 0, costumes: [{name: 'backdrop1', assetId: 'aaa', md5ext: 'aaa.svg', dataFormat: 'svg'}],
        sounds: [], volume: 100, layerOrder: 0};
    const sprite = {isStage: false, name: options.sprite ?? 'Sprite1', variables: {}, lists: {}, broadcasts: {}, blocks: {},
        comments: options.pad ? {pad: {text: 'x'.repeat(options.pad)}} : {}, currentCostume: 0,
        costumes: [], sounds: [{name: 'pop', assetId: 'bbb', md5ext: 'bbb.wav', dataFormat: 'wav'}],
        volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'};
    return JSON.stringify({targets: [stage, sprite], monitors: [], extensions: [], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}});
}

export const ASSETS: VmAssetLike[] = [
    {assetId: 'aaa', dataFormat: 'svg', assetType: {name: 'ImageVector'}, data: new TextEncoder().encode('<svg/>')},
    {assetId: 'bbb', dataFormat: 'wav', assetType: {name: 'Sound'}, data: new Uint8Array([82, 73, 70, 70])}
];

export interface FakeShareVm extends ShareVm {
    runtime: EventEmitter;
    /** Arguments of every `toJSON` call. */
    toJsonCalls: unknown[][];
    json: string;
    /** The GUI loaded a project: PROJECT_LOADED. */
    loadProject(): void;
}

export function fakeShareVm(json = projectJson(), assets: VmAssetLike[] = ASSETS): FakeShareVm {
    const runtime = new EventEmitter();
    const vm: FakeShareVm = {
        runtime, json, assets, toJsonCalls: [],
        toJSON(...args: unknown[]) {
            vm.toJsonCalls.push(args);
            return vm.json;
        },
        loadProject: () => { runtime.emit('PROJECT_LOADED'); }
    };
    return vm;
}

/* --- a hub over MessageChannel that answers stage 1 and stage 2 --- */

interface HubProject {
    key: ProjectKey;
    match: string;
    kind: 'file' | 'folder' | 'url' | 'none';
    saveSeq: number;
    lastSave: SaveMark | null;
    version: number;
    canon: string | null;
    targetKeys: TargetKey[];
    batches: AppliedBatch[];
    editor: TabId | null;
    open: Set<number>;
}
interface HubConnection {
    index: number;
    port: MessagePort;
    tabId: TabId | null;
    /** Events to this connection wait while held (a late delivery). */
    heldEvents: ProjectEvent[][] | null;
}
type AnyApi = HubPortApi & HubPortApiStage2;

/**
 * A small hub for the tab side: the stage 1 rules the tab relies on (a save based on an older save generation is a
 * `save-conflict`) and the stage 2 methods (one canon per project, versions, the editor). Projects match by the
 * `path` of the fake handles (they are cloned plain objects here) or the URL id.
 */
export class Stage2FakeHub {
    readonly epoch = 'epoch-s2' as Epoch;
    readonly calls: {conn: number; method: keyof AnyApi; args: unknown[]}[] = [];
    readonly connections: HubConnection[] = [];
    /** Every mark `commitSave` recorded. */
    readonly marks: SaveMark[] = [];
    readonly projects = new Map<ProjectKey, HubProject>();
    readonly #subscriptions = new Map<string, {conn: number; key: ProjectKey; listener: (events: ProjectEvent[]) => unknown}>();
    readonly #tickets = new Map<string, {key: ProjectKey; version: number}>();
    readonly #assets = new Map<string, AssetRecordV2>();
    #next = 1;
    readonly #now: () => number;

    constructor(options: {now?: () => number} = {}) {
        this.#now = options.now ?? (() => Date.now());
    }

    readonly connect = (_name: string): MessagePort => {
        const channel = new MessageChannel();
        const connection: HubConnection = {index: this.connections.length, port: channel.port1, tabId: null, heldEvents: null};
        this.connections.push(connection);
        Comlink.expose(this.#api(connection), channel.port1);
        return channel.port2;
    };

    callsOf(method: keyof AnyApi, conn?: number) {
        return this.calls.filter(call => call.method === method && (conn === undefined || call.conn === conn));
    }

    /** Events to connection `conn` wait until `releaseEvents`. */
    holdEvents(conn: number): void {
        this.connections[conn].heldEvents ??= [];
    }

    releaseEvents(conn: number): void {
        const connection = this.connections[conn];
        const held = connection.heldEvents ?? [];
        connection.heldEvents = null;
        for (const events of held) this.#deliver(conn, events);
    }

    close(): void {
        for (const {listener} of this.#subscriptions.values()) (listener as unknown as {[Comlink.releaseProxy](): void})[Comlink.releaseProxy]?.();
        this.#subscriptions.clear();
        for (const connection of this.connections) connection.port.close();
    }

    #deliver(conn: number, events: ProjectEvent[]) {
        const connection = this.connections[conn];
        if (connection.heldEvents) {
            connection.heldEvents.push(events);
            return;
        }
        for (const subscription of this.#subscriptions.values()) {
            if (subscription.conn === conn && events.every(event => event.key === subscription.key)) {
                void Promise.resolve(subscription.listener(events)).catch(() => {});
            }
        }
    }

    #emit(key: ProjectKey, events: ProjectEvent[], except?: number) {
        const conns = new Set([...this.#subscriptions.values()].filter(s => s.key === key && s.conn !== except).map(s => s.conn));
        for (const conn of conns) this.#deliver(conn, events);
    }

    #matchOf(identity: ProjectIdentity): {match: string; kind: HubProject['kind']} {
        const path = (handle: unknown) => (handle as {path?: string}).path;
        if (identity.fileHandle) return {match: `file:${path(identity.fileHandle)}`, kind: 'file'};
        if (identity.folderHandle) return {match: `folder:${path(identity.folderHandle)}`, kind: 'folder'};
        if (identity.urlProjectId) return {match: `url:${identity.urlProjectId}`, kind: 'url'};
        return {match: `none:${this.#next++}`, kind: 'none'};
    }

    #api(connection: HubConnection): AnyApi {
        const conn = connection.index;
        const tabId = () => connection.tabId ?? ('tab-unknown' as TabId);
        const project = (key: ProjectKey) => this.projects.get(key);
        const answer = (p: HubProject, created: boolean, baseSaveSeq = p.saveSeq) => ({
            ok: true as const, key: p.key, kind: p.kind, baseSaveSeq, lastSave: p.lastSave,
            otherTabs: [...p.open].filter(other => other !== conn).length, created
        });
        const notEditor = () => ({ok: false as const, error: {code: 'not-editor' as const, message: 'not the editor'}});
        const unknown = (key: ProjectKey) => ({ok: false as const, error: {code: 'unknown-project' as const, message: `no project ${key}`}});
        const api: AnyApi = {
            hello: async request => {
                if (request.protocol !== HUB_PROTOCOL) return {ok: false, error: {code: 'protocol-mismatch', message: 'protocol'}};
                connection.tabId = request.tabId;
                return {ok: true, protocol: HUB_PROTOCOL, epoch: this.epoch, workerVersion: 'stage2-fake', persistent: true};
            },
            heartbeat: () => ({epoch: this.epoch, known: true}),
            bye: () => undefined,
            openProject: async request => {
                const resumed = request.resume ? project(request.resume.key) : undefined;
                const {match, kind} = this.#matchOf(request.identity);
                let p = resumed ?? [...this.projects.values()].find(candidate => candidate.match === match);
                const created = !p;
                if (!p) {
                    p = {key: `p:s2-${this.#next++}` as ProjectKey, match, kind, saveSeq: 0, lastSave: null, version: 0, canon: null,
                        targetKeys: [], batches: [], editor: null, open: new Set()};
                    this.projects.set(p.key, p);
                }
                p.open.add(conn);
                return answer(p, created, request.resume?.baseSaveSeq ?? p.saveSeq);
            },
            updateIdentity: async key => {
                const p = project(key);
                return p ? answer(p, false) : unknown(key);
            },
            closeProject: async key => {
                project(key)?.open.delete(conn);
                for (const [id, subscription] of this.#subscriptions) {
                    if (subscription.conn === conn && subscription.key === key) this.#subscriptions.delete(id);
                }
            },
            subscribe: async (key, listener) => {
                for (const [id, subscription] of this.#subscriptions) {
                    if (subscription.conn === conn && subscription.key === key) this.#subscriptions.delete(id);
                }
                const id = `sub-${this.#next++}`;
                this.#subscriptions.set(id, {conn, key, listener: listener as unknown as (events: ProjectEvent[]) => unknown});
                return {ok: true, id: id as SubscriptionId};
            },
            unsubscribe: async id => { this.#subscriptions.delete(id); },
            beginSave: async request => {
                const p = project(request.key);
                if (!p) return unknown(request.key);
                if (request.target.kind === 'download') return {ok: true, ticket: null, recordKey: null};
                if (!request.force && request.baseSaveSeq < p.saveSeq) {
                    return {ok: false, error: {code: 'save-conflict', message: 'another tab saved', detail: {
                        savedBy: p.lastSave?.tabId ?? null, savedAt: p.lastSave?.at ?? 0, savedTitle: p.lastSave?.title,
                        savedByOpen: true
                    }}};
                }
                const ticket = `ticket-${this.#next++}`;
                this.#tickets.set(ticket, {key: p.key, version: p.version});
                return {ok: true, ticket, recordKey: p.key};
            },
            commitSave: async request => {
                if (!request.recordKey) return {ok: true, mark: null};
                const p = project(request.recordKey);
                if (!p) return unknown(request.recordKey);
                const ticket = request.ticket ? this.#tickets.get(request.ticket) : undefined;
                p.saveSeq++;
                const mark: SaveMark = {saveSeq: p.saveSeq, tabId: tabId(), at: this.#now(), title: request.title,
                    version: ticket?.version ?? p.version};
                p.lastSave = mark;
                this.marks.push(mark);
                this.#emit(p.key, [{type: 'saved', key: p.key, mark}], conn);
                return {ok: true, mark};
            },
            abortSave: async ticket => { this.#tickets.delete(ticket); },
            transferPut: async () => ({ok: true, persisted: true}),
            transferGet: async () => null,
            transferSubscribe: async () => ({ok: true, id: `tsub-${this.#next++}` as SubscriptionId}),
            diagnostics: () => ({epoch: this.epoch, persistent: true, tabs: [], projects: [], tabSignals: []}),

            shareProject: async request => {
                const p = project(request.key);
                if (!p) return unknown(request.key);
                const limit = Math.min(request.limits?.projectJsonBytes ?? DEFAULT_LIMITS.projectJsonBytes, LIMIT_CEILING_BYTES);
                const others = [...p.open].filter(other => other !== conn).length;
                if (p.canon === null) {
                    if (new TextEncoder().encode(request.projectJson).length > limit) {
                        return {ok: false, error: {code: 'too-large', message: 'project.json over the limit'}};
                    }
                    p.canon = request.projectJson;
                    p.version = 0;
                    p.targetKeys = (JSON.parse(request.projectJson) as {targets: unknown[]}).targets.map((_t, i) => `t:${i}` as TargetKey);
                    return {ok: true, version: 0, snapshotVersion: 0, targetKeys: p.targetKeys, created: true, unsaved: false, workingCopyOnly: false};
                }
                return {ok: true, version: p.version, snapshotVersion: p.version, targetKeys: p.targetKeys, created: false, projectJson: p.canon,
                    unsaved: p.version > (p.lastSave?.version ?? 0), workingCopyOnly: others === 0};
            },
            discardWorkingCopy: async key => {
                const p = project(key);
                if (p) {
                    p.canon = null;
                    p.batches = [];
                }
            },
            applyOps: async batch => {
                const p = project(batch.key);
                if (!p) return unknown(batch.key);
                if (p.editor !== connection.tabId) return notEditor();
                if (batch.baseVersion !== p.version) return {ok: false, error: {code: 'version-gap', message: 'catch up first'}};
                p.version++;
                const applied: AppliedBatch = {from: tabId(), version: p.version, ops: batch.ops, sentAt: this.#now()};
                p.batches.push(applied);
                this.#emit(p.key, [{type: 'ops', key: p.key, batch: applied}], conn);
                return {ok: true, version: p.version};
            },
            undo: async key => {
                const p = project(key);
                if (!p) return unknown(key);
                if (p.editor !== connection.tabId) return notEditor();
                const last = [...p.batches].reverse().find(batch => batch.from !== 'hub');
                if (!last) return {ok: true, applied: false};
                p.version++;
                const applied: AppliedBatch = {from: 'hub', version: p.version, ops: [...last.ops].reverse(), sentAt: this.#now()};
                p.batches.push(applied);
                this.#emit(p.key, [{type: 'ops', key: p.key, batch: applied}]);
                return {ok: true, applied: true};
            },
            snapshot: async () => ({ok: true, taken: true}),
            catchUp: async (key, fromVersion) => {
                const p = project(key);
                if (!p) return unknown(key);
                return {ok: true, how: 'log', version: p.version, batches: p.batches.filter(batch => batch.version > fromVersion)};
            },
            missingAssets: async md5exts => md5exts.filter(md5ext => !this.#assets.has(md5ext)),
            putAsset: async (record, _reqId, limits?: Partial<HubLimits>) => {
                const limit = Math.min(limits?.assetBytes ?? DEFAULT_LIMITS.assetBytes, LIMIT_CEILING_BYTES);
                if (record.bytes > limit) return {ok: false, error: {code: 'too-large', message: 'asset over the limit'}};
                this.#assets.set(record.md5ext, record);
                return {ok: true, persisted: true};
            },
            getAsset: async md5ext => this.#assets.get(md5ext) ?? null,
            claimEdit: async key => {
                const p = project(key);
                if (!p) return unknown(key);
                p.editor = connection.tabId;
                this.#emit(p.key, [{type: 'editor', key: p.key, editor: p.editor}]);
                return {ok: true, version: p.version};
            },
            releaseEdit: async key => {
                const p = project(key);
                if (p && p.editor === connection.tabId) {
                    p.editor = null;
                    this.#emit(p.key, [{type: 'editor', key: p.key, editor: null}]);
                }
            }
        };
        const recorded = {} as Record<string, unknown>;
        for (const [method, fn] of Object.entries(api)) {
            recorded[method] = (...args: unknown[]) => {
                this.calls.push({conn, method: method as keyof AnyApi, args});
                return (fn as (...rest: unknown[]) => unknown)(...args);
            };
        }
        return recorded as unknown as AnyApi;
    }
}

/* --- a tab installed with the stage 2 options (10.13) --- */

/** What a stage 2 tab installs through: the sources, or a build of them (JN-12). */
export interface Stage2TabApi extends TabApi {
    documentHub: typeof documentHub;
}
const sources: Stage2TabApi = {installWorkspaceHub, disposeWorkspaceHub, workspaceHubReady, documentHub};

export interface Stage2TabSetup {
    hub: Stage2FakeHub;
    clock: FakeClock;
    gui?: FakeGui;
    vm?: FakeShareVm;
    limits?: Partial<HubLimits>;
    /** False: Plus Editor passes no `replaceProject`. */
    replaceProject?: boolean;
    locale?: string;
    api?: Stage2TabApi;
}

export interface Stage2Tab {
    hub: Stage2FakeHub;
    gui: FakeGui;
    vm: FakeShareVm;
    page: FakePage;
    clock: FakeClock;
    dialog: FakeDialog;
    /** Every `setProjectChanged` value, in order. */
    changed: boolean[];
    /** Every project.json passed to `replaceProject`. */
    replaced: string[];
    link(): HubLink;
    /** The index of this tab's connection in `hub.connections`. */
    conn: number;
}

let stage2Tabs = 0;

export async function startStage2Tab(t: TestContext, setup: Stage2TabSetup): Promise<Stage2Tab> {
    const {hub, clock} = setup;
    const gui = setup.gui ?? new FakeGui();
    const vm = setup.vm ?? fakeShareVm();
    const page = fakePage();
    const dialog = new FakeDialog();
    const changed: boolean[] = [];
    const replaced: string[] = [];
    const api = setup.api ?? sources;
    const tabId = `s2tab-${++stage2Tabs}` as TabId;
    const conn = hub.connections.length;
    const options = {
        document: page.document,
        workerUrl: new URL('http://editor.test/static/workspace-hub/test/hub-worker.js'),
        ...gui.reads,
        getLocale: () => setup.locale ?? 'en',
        connect: hub.connect,
        vmModules: {loadCostume: () => undefined, loadSound: () => undefined},
        ...(setup.replaceProject === false ? {} : {
            replaceProject: async (json: string) => {
                replaced.push(json);
                vm.json = json;
            }
        }),
        setProjectChanged: (value: boolean) => { changed.push(value); },
        ...(setup.limits ? {limits: setup.limits} : {}),
        internals: {env: {locks: new FakeLocks(), clock, window: page.window, document: page.document, newTabId: () => tabId}, dialog}
    };
    api.installWorkspaceHub(vm, options);
    t.after(() => api.disposeWorkspaceHub(page.document));
    await settle(page.document, clock, api);
    return {
        hub, gui, vm, page, clock, dialog, changed, replaced, conn,
        link: () => {
            const linked = api.documentHub(page.document);
            if (!linked) throw new Error('the tab has no hub');
            return linked.link;
        }
    };
}

/* --- a small DOM for the band --- */

export class FakeElement extends EventTarget {
    readonly children: FakeElement[] = [];
    parent: FakeElement | null = null;
    hidden = false;
    className = '';
    readonly style: Record<string, string> = {};
    readonly attributes = new Map<string, string>();
    #text = '';
    readonly tagName: string;

    constructor(tagName: string) {
        super();
        this.tagName = tagName;
    }

    get textContent(): string {
        return this.#text + this.children.map(child => child.textContent).join('');
    }

    set textContent(text: string) {
        for (const child of [...this.children]) child.remove();
        this.#text = text;
    }

    setAttribute(name: string, value: string): void {
        this.attributes.set(name, String(value));
    }

    getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
    }

    removeAttribute(name: string): void {
        this.attributes.delete(name);
    }

    append(...nodes: (FakeElement | string)[]): void {
        for (const node of nodes) {
            if (typeof node === 'string') {
                this.#text += node;
                continue;
            }
            node.remove();
            node.parent = this;
            this.children.push(node);
        }
    }

    appendChild(node: FakeElement): FakeElement {
        this.append(node);
        return node;
    }

    remove(): void {
        if (!this.parent) return;
        const siblings = this.parent.children;
        siblings.splice(siblings.indexOf(this), 1);
        this.parent = null;
    }
}

/** A document that makes FakeElements, and a container to put the band in. */
export function fakeDom() {
    const document = Object.assign(new EventTarget(), {
        visibilityState: 'visible' as DocumentVisibilityState,
        createElement: (tagName: string) => new FakeElement(tagName),
        hasFocus: () => true
    });
    const container = new FakeElement('div');
    return {document: document as unknown as Document, container, element: container as unknown as Element};
}

/** The text a user sees in `element`: hidden elements (and `display: none`) left out. */
export function visibleText(element: FakeElement): string {
    if (element.hidden || element.style.display === 'none' || element.getAttribute('hidden') !== null) return '';
    return element.children.length === 0 ? element.textContent : element.children.map(visibleText).join('');
}
