// SPDX-License-Identifier: MPL-2.0
//
// 2人での共同編集のタブ側（詳細設計 16章）。
//
// - `RoomView`：この作品の部屋の状態を VM ごとに1つ持つ。同期（sync.ts）が hub の知らせで更新し、捕捉と入力の止め方
//   （target-lock.ts）が「このターゲットを編集してよいか」を聞く。
// - `startBridge`：接続役のタブが、自分の hub の送り箱を相手に届け、相手の知らせを自分の hub に渡す。通信路は文字列を
//   順番どおりに運ぶもの（WebRTC の信頼できるチャンネル、試験では中継）なら何でもよい。

import {fromText, toText} from './settings.ts';
import type {HubPortApiRoom, Md5Ext, Op, ProjectKey, RoomMessage, RoomPerson, RoomSide, RoomState, TargetKey, CommandRefusal} from '../types.ts';
import {mayDo} from '../worker/room.ts';
import type {Stage2Calls} from './share.ts';

/** Something the host was asked for, from the press until this VM has the result. */
export interface Work {
    readonly what: 'add' | 'copy' | 'delete' | 'rename' | 'move' | 'front' | 'setting' | 'monitor' | 'undo' | 'name' | 'renameVariable' |
        'deleteVariable' | 'addVariable' | 'join';
    /** What it is about, as named at the press, and the new name asked for. */
    readonly name?: string;
    readonly to?: string;
    readonly varType?: string;
    /** Whether `name` is a sprite's, whose tile shows the waiting. */
    readonly sprite?: boolean;
    /** Bytes of images and sounds the other hub confirmed, of all to send. */
    sent?: number;
    total?: number;
}
/** `name`: the name the host gave. */
export type WorkEnd = {done: true; name?: string} | {refused: CommandRefusal};
export interface WorkHandle {
    /** The command under way for it, whose progress is the work's. */
    command(id: string): void;
    /** Without an end: it failed by an error, which the caller of the VM reports. */
    end(end?: WorkEnd): void;
}

export interface RoomView {
    state(): RoomState | null;
    set(state: RoomState | null): void;
    side(): RoomSide | null;
    /** Whether this person may do `op`. True without a room. */
    mayDo(op: Pick<Op, 'target' | 'event'>): boolean;
    /** Whether this person edits the target now. True without a room, but not while the host's project comes in. */
    mayEdit(key: TargetKey | undefined): boolean;
    /** This tab is letting `key` go: no new edits, while those under way are still sent. */
    leaving(key: TargetKey, now: boolean): void;
    onChange(listener: () => void): () => void;
    begin(work: Work): WorkHandle;
    works(): Work[];
    progress(command: string, sent: number, total: number): void;
    /** The same for a work that is not a command. */
    measure(work: Work, sent: number, total: number): void;
    onWork(listener: () => void): () => void;
    /** The sync has put the host's project into this VM. */
    loaded(): void;
    onLoaded(listener: () => void): () => void;
    onResult(listener: (work: Work, end: WorkEnd) => void): () => void;
    /** Something asked for was not done. */
    onRefused(listener: (reason: CommandRefusal) => void): () => void;
}

const views = new WeakMap<object, RoomView>();

export function roomViewOf(vm: object): RoomView {
    const existing = views.get(vm);
    if (existing) return existing;
    let state: RoomState | null = null;
    const works = new Map<Work, string | undefined>();
    const workListeners = new Set<() => void>();
    const loads = new Set<() => void>();
    const joining = () => [...works.keys()].some(work => work.what === 'join');
    const results = new Set<(work: Work, end: WorkEnd) => void>();
    const worked = () => { for (const listener of [...workListeners]) listener(); };
    const on = <T>(set: Set<T>, listener: T) => {
        set.add(listener);
        return () => { set.delete(listener); };
    };
    const leaving = new Set<TargetKey>();
    const changed = () => { for (const listener of [...listeners]) listener(); };
    const listeners = new Set<() => void>();
    const view: RoomView = {
        state: () => state,
        set(next) {
            // 先に開いたタブの、前の版の Worker につながっていることがある
            state = next && {...next, me: next.me ?? next.side, people: next.people ??
                [{id: next.side === 'host' ? 'guest' : 'host', linked: next.linked, bridge: next.bridge, stay: next.id, received: next.received}]};
            for (const key of [...leaving]) if (!state || state.owners[key] !== state.me) leaving.delete(key);
            changed();
        },
        side: () => state?.side ?? null,
        mayDo: op => !state || mayDo(state.owners, state.me, op, state.stage),
        mayEdit: key => !joining() && (!state || (!state.ending && !!key && !leaving.has(key) && !state.giving.includes(key) && state.owners[key] === state.me)),
        leaving(key, now) {
            if (now) leaving.add(key);
            else leaving.delete(key);
            changed();
        },
        onChange(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        begin(work) {
            works.set(work, undefined);
            worked();
            if (work.what === 'join') changed();
            return {
                command(id) { if (works.has(work)) works.set(work, id); },
                end(end) {
                    if (!works.delete(work)) return;
                    worked();
                    if (work.what === 'join') changed();
                    if (end) for (const listener of [...results]) listener(work, end);
                }
            };
        },
        works: () => [...works.keys()],
        progress(command, sent, total) {
            for (const [work, id] of works) if (id === command) Object.assign(work, {sent, total});
            worked();
        },
        measure(work, sent, total) {
            Object.assign(work, {sent, total});
            worked();
        },
        onWork: listener => on(workListeners, listener),
        loaded() { for (const listener of [...loads]) listener(); },
        onLoaded: listener => on(loads, listener),
        onResult: listener => on(results, listener),
        onRefused: listener => on(results, (_work: Work, end: WorkEnd) => { if ('refused' in end) listener(end.refused); })
    };
    views.set(vm, view);
    return view;
}

/** Lets a target go: stops new edits, sends those under way (an open field takes its value), then tells the hub. */
export async function giveTarget(options: {view: RoomView; calls: HubPortApiRoom; key: ProjectKey; target: TargetKey;
    to: RoomPerson | null; idle(): Promise<void>}): Promise<boolean> {
    const {view, calls, key, target, to} = options;
    if (!view.mayEdit(target)) return false;
    view.leaving(target, true);
    await options.idle();
    const answer = await calls.giveTarget(key, target, to);
    if (!answer.ok) view.leaving(target, false);
    return answer.ok;
}

/** Ends the co-creation (`endRoom`), after the edits of this tab: an open field takes its value first. */
export async function endCoCreation(options: {view: RoomView; calls: HubPortApiRoom; key: ProjectKey; idle(): Promise<void>}): Promise<boolean> {
    const {view, calls, key, idle} = options;
    const state = view.state();
    if (!state) return true;
    const own = (Object.keys(state.owners) as TargetKey[]).filter(target => view.mayEdit(target));
    for (const target of own) view.leaving(target, true);
    await idle();
    const {ok} = await calls.endRoom(key);
    if (!ok) for (const target of own) view.leaving(target, false);
    return ok || !view.state();
}

export interface Part {md5ext: Md5Ext; assetType: string; dataFormat: string; size: number; at: number; data: string}
type Wire =
    /** The host does not know yet whose line this is: the guest says hello (again). */
    | {t: 'call'}
    /** `room`: the guest's stay; another one's messages do not fit. */
    | {t: 'hello'; received: number; room: string | null; reply?: true}
    /** To a guest whose stay is over (another came, or the host's worker ended). */
    | {t: 'over'}
    /** Which of these does the other hub lack? Only those are sent. */
    | {t: 'have'; ask: number; list: Md5Ext[]}
    | {t: 'lack'; ask: number; list: Md5Ext[]}
    /** A part of an image or a sound, from byte `at` of `size`. */
    | ({t: 'part'} & Part)
    /** The other hub has the first `bytes` of it. */
    | {t: 'got'; md5ext: Md5Ext; bytes: number}
    | {t: 'messages'; messages: RoomMessage[]}
    | {t: 'ack'; received: number};

/** An image or a sound goes in parts of this size: an edit made meanwhile waits for the parts under way at most. */
const PART_BYTES = 96 * 1024;

function toBase64(bytes: Uint8Array): string {
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
}
const fromBase64 = (text: string) => Uint8Array.from(atob(text), char => char.charCodeAt(0));

type AssetLike = {md5ext: Md5Ext; assetType: string; dataFormat: string; data: ArrayBuffer};
/** Sends images and sounds in parts; stops when `stopped`. */
export async function sendParts(records: AssetLike[], send: (part: Part) => void | Promise<void>, stopped: () => boolean): Promise<void> {
    for (const {md5ext, assetType, dataFormat, data} of records) {
        const bytes = new Uint8Array(data);
        for (let at = 0; at === 0 || at < bytes.length; at += PART_BYTES) {
            if (stopped()) return;
            await send({md5ext, assetType, dataFormat, size: bytes.length, at, data: toBase64(bytes.subarray(at, at + PART_BYTES))});
        }
    }
}
/** Puts parts together; `put` gets each whole one. Returns the bytes of the part. */
export function createParts(put: (record: AssetLike & {bytes: number}) => Promise<unknown>): (part: Part) => Promise<number> {
    const parts = new Map<Md5Ext, Uint8Array>();
    return async ({md5ext, assetType, dataFormat, size, at, data}) => {
        const bytes = fromBase64(data);
        const whole = at === 0 ? new Uint8Array(size) : parts.get(md5ext);
        if (!whole || whole.length !== size || at + bytes.length > size) throw new Error(`a part of ${md5ext} does not fit`);
        whole.set(bytes, at);
        parts.set(md5ext, whole);
        if (at + bytes.length === size) {
            parts.delete(md5ext);
            await put({md5ext, assetType, dataFormat, data: whole.buffer as ArrayBuffer, bytes: size});
        }
        return bytes.length;
    };
}

export interface BridgeOptions {
    key: ProjectKey;
    view: RoomView;
    calls: Stage2Calls & HubPortApiRoom;
    nextReqId(): number;
    /** Sends one text to the other bridge tab: in order, reliable while connected. May resolve when there is room for more. */
    send(text: string): void | Promise<void>;
    /** The other side does not know this stay: the project has to be received anew. */
    onOver?(): void;
    log?(message: string, detail?: unknown): void;
}
export interface Bridge {
    /** The other end has answered. */
    readonly greeted: boolean;
    /** Who is at the other end; at the host, once they said so. */
    readonly person: RoomPerson | null;
    receive(text: string): void;
    dispose(): void;
}

export function startBridge(options: BridgeOptions): Bridge {
    const {key, view, calls} = options;
    const log = options.log ?? (() => {});
    const send = (wire: Wire) => options.send(toText(wire));
    /** The stay and the last message here of whoever is at the other end. */
    const peer = () => view.state()?.people.find(({id}) => id === person);
    const hello = (reply?: true): Wire => ({t: 'hello', received: peer()?.received ?? 0, room: peer()?.stay ?? null, ...(reply && {reply})});
    let person: RoomPerson | null = view.side() === 'host' ? null : 'host';
    let ack = 0;
    let sent = 0;
    let greeted = false;
    let disposed = false;
    // 送る側と受ける側は別の列：送る側が「どの絵がないか」の返事を待つ間も、受ける側は進む
    const makeChain = () => {
        let chain: Promise<void> = Promise.resolve();
        return (job: () => Promise<void>) => {
            chain = chain.then(() => (disposed ? undefined : job())).catch(error => log('bridge: a step failed', error));
        };
    };
    const outgoing = makeChain();
    const incoming = makeChain();

    /** The images and sounds of commands on their way, in bytes, until the other hub has them. */
    const sending = new Map<string, {left: Map<Md5Ext, number>; total: number}>();
    const report = (id: string, {left, total}: {left: Map<Md5Ext, number>; total: number}) =>
        calls.roomProgress(key, id, total - [...left.values()].reduce((sum, bytes) => sum + bytes, 0), total);
    const asks = new Map<number, (list: Md5Ext[]) => void>();
    // 前の接続の問い合わせへの答えと取り違えない
    let asked = Math.floor(Math.random() * 2 ** 40);
    const sizesOf = new Map<Md5Ext, number>();
    const takePart = createParts(record => calls.putAsset(record as never, options.nextReqId() as never));

    /** Sends what waits in this hub and was not sent on this connection yet, each asset before the op that uses it. */
    const pump = async () => {
        // 終わった部屋には、送るものがない
        if (!greeted || !person || !view.state()) return;
        const answer = await calls.roomOutbox(key, ack, person);
        if (!answer.ok) return log('bridge: roomOutbox failed', answer.error);
        const messages = answer.messages.filter(message => message.seq > sent);
        if (!messages.length || disposed) return;
        const used = [...new Set(messages.flatMap(message => message.kind === 'ops' || message.kind === 'command' ? message.assets : []))];
        if (used.length) {
            const ask = ++asked;
            const lacking = await new Promise<Md5Ext[]>(resolve => {
                asks.set(ask, resolve);
                void send({t: 'have', ask, list: used});
            });
            const records = (await Promise.all(lacking.map(md5ext => calls.getAsset(md5ext)))).filter(record => !!record);
            if (records.length < lacking.length) log('bridge: an asset is missing', lacking);
            const sizes = new Map(records.map(record => [record.md5ext, record.data.byteLength]));
            for (const [md5ext, size] of sizes) sizesOf.set(md5ext, size);
            for (const message of messages) {
                if (message.kind !== 'command') continue;
                const left = new Map(message.assets.filter(md5ext => sizes.has(md5ext)).map(md5ext => [md5ext, sizes.get(md5ext)!]));
                if (!left.size) continue;
                const each = {left, total: [...left.values()].reduce((sum, bytes) => sum + bytes, 0)};
                sending.set(message.id, each);
                await report(message.id, each);
            }
            await sendParts(records, part => send({t: 'part', ...part}), () => disposed);
        }
        if (disposed) return;
        sent = messages.at(-1)!.seq;
        await send({t: 'messages', messages});
    };

    const handle = async (wire: Wire) => {
        switch (wire.t) {
        case 'over':
            options.onOver?.();
            return;
        case 'call':
            if (view.side() === 'guest') void send(hello());
            return;
        case 'hello':
            if (view.side() === 'host') {
                const found = view.state()?.people.find(({stay}) => stay === wire.room);
                if (!found) return void send({t: 'over'});
                person = found.id;
            } else if (wire.room !== (peer()?.stay ?? null)) {
                options.onOver?.();
                return;
            }
            ack = sent = wire.received;
            if (!wire.reply) send(hello(true));
            await calls.roomLink(key, true, person!);
            greeted = true;
            return outgoing(pump);
        case 'ack':
            ack = Math.max(ack, wire.received);
            if (person) await calls.roomOutbox(key, ack, person);
            return;
        case 'have':
            return void send({t: 'lack', ask: wire.ask, list: await calls.missingAssets(wire.list)});
        case 'part': {
            const {md5ext, at} = wire;
            return void send({t: 'got', md5ext, bytes: at + await takePart(wire)});
        }
        case 'messages': {
            if (!person) return;
            const answer = await calls.roomReceive(key, wire.messages, person);
            if (answer.ok) send({t: 'ack', received: answer.received});
            else log('bridge: roomReceive failed', answer.error);
        }
        }
    };

    /** What the sending side waits for: at once, not after what came before. */
    const answered = (wire: Wire): boolean => {
        if (wire.t === 'lack') {
            asks.get(wire.ask)?.(wire.list);
            asks.delete(wire.ask);
        } else if (wire.t === 'got') {
            for (const [id, each] of [...sending]) {
                if (!each.left.has(wire.md5ext)) continue;
                const size = sizesOf.get(wire.md5ext) ?? 0;
                if (wire.bytes >= size) each.left.delete(wire.md5ext);
                else each.left.set(wire.md5ext, size - wire.bytes);
                if (!each.left.size) sending.delete(id);
                void report(id, each);
            }
        } else {
            return false;
        }
        return true;
    };

    const off = view.onChange(() => outgoing(pump));
    void send(person ? hello() : {t: 'call'});
    return {
        get greeted() { return greeted; },
        get person() { return person; },
        receive(text) {
            const wire = fromText<Wire>(text);
            if (!disposed && !answered(wire)) incoming(() => handle(wire));
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            for (const resolve of asks.values()) resolve([]);
            off();
            // つながっていない間、参加者は作品全体の変更を頼めない
            if (person) void calls.roomLink(key, false, person);
        }
    };
}
