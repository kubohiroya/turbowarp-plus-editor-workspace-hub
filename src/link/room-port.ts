// SPDX-License-Identifier: MPL-2.0
//
// 共同編集のつなぐ側（turbowarp-plus-editor-co-creation）に渡す口（詳細設計 16章）。
//
// 部屋、担当、命令、作品の受け渡しは、この package が持つ。つなぐ側は、文字列を順番どおりに運ぶ線と画面だけを持ち、
// 線で運ぶ文字列の中身を知らない。

import type {CommandRefusal, HubPortApiRoom, HubResult, ProjectKey, RoomPerson, RoomSide, RoomState, TabId, TargetKey} from '../types.ts';
import {endCoCreation, giveTarget, roomViewOf, startBridge, type Bridge, type Work, type WorkEnd, type WorkHandle} from './co-creation.ts';
import {vmBinding} from './context.ts';
import {startJoin, startWelcome, type JoinWire} from './join.ts';
import {projectSessionFor} from './project-session.ts';
import {fromText, toText} from './settings.ts';
import {roomCalls, shareSessionOf, stage2Calls, type Stage2Calls} from './share.ts';
import {syncFor} from './sync.ts';

export interface RoomTarget {key: TargetKey; name: string; stage: boolean}
/** Sends one text to the other end of the line: in order, reliable while connected. May resolve when there is room for more. */
export type SendText = (text: string) => void | Promise<void>;
/** One end of handing the project over. */
export interface RoomHandover {
    receive(text: string): void;
    /** The hub is putting the host's project in: too late to stop. */
    readonly adopting: boolean;
    /** The line is gone; a guest asks again on the next one, and gets only what it still lacks. */
    dispose(): void;
}
export type RoomBridge = Bridge;

/** The room of the project this VM shares now. */
export interface CoCreationRoom {
    readonly key: ProjectKey;
    readonly tabId: TabId;
    state(): RoomState | null;
    side(): RoomSide | null;
    onChange(listener: () => void): () => void;
    /** Whether this person edits the target now. True without a room, but not while the host's project comes in. */
    mayEdit(target: TargetKey | undefined): boolean;
    /** What is under way: commands to the host, and receiving its project (`join`). */
    works(): readonly Readonly<Work>[];
    onWork(listener: () => void): () => void;
    onResult(listener: (work: Readonly<Work>, end: WorkEnd) => void): () => void;

    /** The targets of the project now, the stage among them. */
    targets(): RoomTarget[];
    shown(): TargetKey | undefined;
    /** Sprites came, went, were renamed, or another one is shown. */
    onTargets(listener: () => void): () => void;

    /** Resolves when the edits made so far are at the hub. */
    idle(): Promise<void>;
    /** Whether a guest's project may take the place of this one. Rejects when the hub does not answer. */
    replaceable(): Promise<boolean>;
    /** Makes the room, with everything in the host's hands. */
    host(): Promise<void>;
    take(target: TargetKey): Promise<HubResult<{}>>;
    /** To somebody in the room, or to nobody, after the edits under way. Resolves to false when it was not let go. */
    give(target: TargetKey, to: RoomPerson | null): Promise<boolean>;
    /** Withdraws the own asking, or turns somebody's for an own target down. */
    drop(target: TargetKey): Promise<HubResult<{}>>;
    /** The host ends the co-creation for all; a guest leaves it. After the edits of this tab. */
    end(): Promise<boolean>;
    /** At the host: lets a guest out. Their targets are nobody's then, and their edits that are not here yet stay out. */
    remove(person: RoomPerson): Promise<boolean>;

    /** Carries the edits over a line, until disposed. */
    bridge(options: {send: SendText; onOver(): void}): RoomBridge;
    /** Whether the other end of the line has a bridge that waits for one here. */
    greets(text: string): boolean;
    /** At the host: who sent a bridge's first text. Null when nobody here has that stay, or it does not say. */
    caller(text: string): RoomPerson | null;
    /** The answer to a bridge's text for a room that has ended here, or that its sender is not in any more; null when it needs none. */
    ended(text: string): string | null;
    /** At the host: hands the project to who asks for it on this line. */
    welcome(send: SendText): RoomHandover;
    /** At a guest without a room: asks for the project. The work (`join`) goes on over lines, until it is there. */
    receive(send: SendText): RoomHandover;
    /** Gives up receiving. */
    stopReceiving(): void;
}
export type {CommandRefusal};

interface PortVm {
    runtime: {targets: {id: string; isStage: boolean; isOriginal: boolean; getName(): string}[]};
    editingTarget?: {id: string} | null;
    on(event: 'targetsUpdate', listener: () => void): unknown;
    removeListener(event: 'targetsUpdate', listener: () => void): unknown;
}

const ports = new WeakMap<object, CoCreationRoom>();

/** The room port of the project `vm` shares now, the same one for all who ask; undefined while it is not shared. */
export function coCreationRoom(vm: object): CoCreationRoom | undefined {
    const binding = vmBinding(vm);
    const key = projectSessionFor(vm as Parameters<typeof projectSessionFor>[0])?.current()?.key;
    if (!binding || !key || shareSessionOf(vm)?.current()?.kind !== 'shared') return undefined;
    const existing = ports.get(vm);
    if (existing?.key === key) return existing;
    const {link, log} = binding.hub;
    const port = createRoomPort(vm as PortVm, key, link.tabId, {...stage2Calls(link), ...roomCalls(link)}, () => link.nextReqId() as number, log);
    ports.set(vm, port);
    return port;
}

function createRoomPort(vm: PortVm, key: ProjectKey, tabId: TabId, calls: Stage2Calls & HubPortApiRoom, nextReqId: () => number,
    log: (message: string, detail?: unknown) => void): CoCreationRoom {
    const view = roomViewOf(vm);
    const targetKey = (id: string | undefined) => id === undefined ? undefined : syncFor(vm)?.targetKey(id);
    const idle = async () => { await syncFor(vm)?.idle(); };
    let joining: {work: Work; handle: WorkHandle} | null = null;
    const port: CoCreationRoom = {
        key, tabId,
        state: view.state, side: view.side, onChange: view.onChange, mayEdit: view.mayEdit,
        works: view.works, onWork: view.onWork, onResult: view.onResult,
        targets: () => vm.runtime.targets.filter(({isOriginal}) => isOriginal).flatMap(target => {
            const each = targetKey(target.id);
            return each ? [{key: each, name: target.getName(), stage: target.isStage}] : [];
        }),
        shown: () => targetKey(vm.editingTarget?.id),
        onTargets(listener) {
            const heard = () => listener();
            vm.on('targetsUpdate', heard);
            return () => { vm.removeListener('targetsUpdate', heard); };
        },
        idle,
        async replaceable() {
            const answer = await calls.roomState(key);
            if (!answer.ok) throw new Error(answer.error.message);
            return answer.fresh;
        },
        async host() {
            const answer = await calls.joinRoom(key, 'host', true);
            if (!answer.ok) throw new Error(answer.error.message);
            // つないだ途端に編集が止まらないように、今あるものはホストの担当で始める
            for (const target of port.targets()) await calls.takeTarget(key, target.key);
            view.set(answer.room);
            const now = await calls.roomState(key);
            if (now.ok && now.room) view.set(now.room);
        },
        take: target => calls.takeTarget(key, target),
        give: (target, to) => giveTarget({view, calls, key, target, to, idle}),
        drop: target => calls.dropWant(key, target),
        end: () => endCoCreation({view, calls, key, idle}),
        remove: async person => (await calls.roomRemove(key, person)).ok,
        bridge: ({send, onOver}) => startBridge({key, view, calls, nextReqId, log, send, onOver}),
        greets: text => ['hello', 'call'].includes(fromText<{t: string}>(text).t),
        ended(text) {
            const wire = fromText<{t: string; room?: string | null}>(text);
            return wire.t === 'hello' && wire.room && !port.caller(text) ? toText({t: 'over'}) : null;
        },
        caller(text) {
            const wire = fromText<{t: string; room?: string | null}>(text);
            return (wire.t === 'hello' && wire.room && view.side() === 'host' && view.state()!.people.find(({stay}) => stay === wire.room)?.id) || null;
        },
        welcome(send) {
            const end = startWelcome({key, view, calls, nextReqId, log, send: wire => send(toText(wire))});
            return handover(end);
        },
        receive(send) {
            if (!joining) {
                const work: Work = {what: 'join'};
                joining = {work, handle: view.begin(work)};
            }
            const {work, handle} = joining;
            return handover(startJoin({
                key, view, calls, nextReqId, log, who: thisBrowser(), send: wire => send(toText(wire)),
                work: {command: handle.command, end(end) {
                    joining = null;
                    handle.end(end);
                }},
                progress(sent, total) { if (view.works().includes(work)) view.measure(work, sent, total); }
            }));
        },
        stopReceiving() {
            joining?.handle.end();
            joining = null;
        }
    };
    return port;
}

const WHO = 'tw-plus-workspace-hub:who';
/** A random name of this browser, told to hosts only: who lost the room by a reload gets the same place again. */
function thisBrowser(): string | undefined {
    try {
        const known = localStorage.getItem(WHO) ?? crypto.randomUUID();
        localStorage.setItem(WHO, known);
        return known;
    } catch {
        return undefined;
    }
}

const handover = (end: ReturnType<typeof startWelcome>): RoomHandover => ({
    receive(text) { end.receive(fromText<JoinWire>(text)); },
    get adopting() { return end.adopting; },
    dispose() { end.dispose(); }
});
