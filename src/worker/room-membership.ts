// SPDX-License-Identifier: MPL-2.0
import type {
    AppliedBatch, HubResult, ProjectKey, ProjectRecordV2, RequestId, RoomPerson, RoomSide, RoomState, RoomWelcome, TabId
} from '../types.ts';
import {assetsOfOps, assetsOfProject} from './canon.ts';
import {error, NOT_REGISTERED, NOT_SHARED, union, type Canon, type HubState, type ProjectState} from './hub-state.ts';
import {HostView, Room} from './room.ts';
import type {HubStorageV2} from './storage-v2.ts';
import {createUndoBuffers} from './undo-buffers.ts';

export interface RoomMembership {
    joinRoom(tabId: TabId, key: ProjectKey, side: RoomSide, open?: boolean): Promise<HubResult<{room: RoomState}>>;
    roomState(tabId: TabId, key: ProjectKey): Promise<HubResult<{room: RoomState | null; fresh: boolean}>>;
    roomWelcome(tabId: TabId, key: ProjectKey, who?: string): Promise<HubResult<{welcome: RoomWelcome}>>;
    roomAdopt(tabId: TabId, key: ProjectKey, welcome: RoomWelcome): Promise<HubResult<{}>>;
    roomRemove(tabId: TabId, key: ProjectKey, person: RoomPerson): Promise<HubResult<{}>>;
    roomLink(tabId: TabId, key: ProjectKey, linked: boolean, person?: RoomPerson): Promise<HubResult<{}>>;
}

interface MembershipContext extends HubState {
    storage: Pick<HubStorageV2, 'putSnapshot'>;
    adopt(project: ProjectState, next: ProjectRecordV2): void;
    appendBatch(project: ProjectState, canon: Canon, tabId: TabId, reqId: RequestId, from: AppliedBatch['from'],
        ops: AppliedBatch['ops']): Promise<HubResult<{batch: AppliedBatch}>>;
    emitRoom(project: ProjectState, room: Room): void;
}

export function createRoomMembership(context: MembershipContext) {
    const {clock, tabs, serial, lookup, loadCanon, emit, storage, adopt, appendBatch, emitRoom} = context;
    /** Tells this worker's rooms from those of another one. */
    const roomName = `${clock.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

    /** Of all rooms here: a guest of an ended one does not fit a new one. */
    let stays = 0;

    const roomOf = (tabId: TabId, key: ProjectKey) => {
        if (!tabs.has(tabId)) return {refused: NOT_REGISTERED()};
        const project = lookup(key);
        const room = project?.room;
        return project && room ? {project, room} : {refused: error('unknown-project', `no room for ${key}`)};
    };
    /** New, and nothing done in it: a guest's room may take its place. */
    const fresh = ({room, record}: ProjectState) =>
        !room && record.version === 0 && !record.lastSave && record.kind !== 'file' && record.kind !== 'folder';


    function publishLink(project: ProjectState, room: Room) {
        if (room.over) project.room = undefined;
        emitRoom(project, room);
    }

    function disconnect(project: ProjectState, tabId: TabId) {
        const {room} = project;
        if (room?.unlink(tabId)) publishLink(project, room);
    }

    const api: RoomMembership = {
        joinRoom: (tabId, key, side, open) => serial(async (): Promise<HubResult<{room: RoomState}>> => {
            if (!tabs.has(tabId)) return NOT_REGISTERED();
            const project = lookup(key);
            const canon = project && await loadCanon(project);
            if (!project || !canon) return NOT_SHARED(key);
            if (!project.room) {
                project.room = new Room(side, canon.keys, side === 'host' ? new HostView(canon.projectJson, canon.snapshotKeys) : null, {open});
                for (const batch of canon.log) for (const op of batch.ops) project.room.host?.note(op);
                emitRoom(project, project.room);
            }
            return {ok: true, room: project.room.state()};
        }),

        roomState: async (tabId, key) => {
            const project = lookup(key);
            return tabs.has(tabId) ? {ok: true, room: project?.room?.state() ?? null, fresh: !!project && fresh(project)} : NOT_REGISTERED();
        },

        roomWelcome: (tabId, key, who) => serial(async (): Promise<HubResult<{welcome: RoomWelcome}>> => {
            const {refused, project, room} = roomOf(tabId, key);
            if (refused) return refused;
            const canon = await loadCanon(project);
            if (!canon) return NOT_SHARED(key);
            const stay = `${roomName}/${++stays}`;
            const place = room.host && !room.ending ? room.welcome(stay, who) : null;
            if (!place) return error('full', 'the room has no place for another guest');
            emitRoom(project, room);
            const batches = canon.log.map(batch => batch.ops);
            return {ok: true, welcome: {room: stay, ...place, projectJson: canon.projectJson, targetKeys: [...canon.snapshotKeys], batches,
                owners: {...room.owners}, assets: union(assetsOfProject(canon.projectJson), assetsOfOps(batches.flat()))}};
        }),

        roomAdopt: (tabId, key, welcome) => serial(async (): Promise<HubResult<{}>> => {
            if (!tabs.has(tabId)) return NOT_REGISTERED();
            const project = lookup(key);
            const old = project && await loadCanon(project);
            if (!project || !old) return NOT_SHARED(key);
            const {record} = project;
            if (!fresh(project)) {
                return error('unsaved', 'the project here is not a new one');
            }
            const {projectJson, targetKeys} = welcome;
            const next: ProjectRecordV2 = {...record, version: 0, snapshotVersion: 0, targetKeys: [...targetKeys], assets: assetsOfProject(projectJson)};
            const written = await storage.putSnapshot({key, version: 0, projectJson}, next);
            if (!written.ok) return written;
            adopt(project, next);
            const canon: Canon = {projectJson, snapshotVersion: 0, snapshotKeys: [...targetKeys], log: [], keys: [...targetKeys],
                undo: createUndoBuffers(), changedAt: clock.now()};
            project.canon = canon;
            for (const ops of welcome.batches) {
                const appended = await appendBatch(project, canon, 'peer' as TabId, 0 as RequestId, 'peer', ops);
                if (!appended.ok) return {ok: false, error: appended.error};
            }
            const room = new Room('guest', canon.keys, null, {me: welcome.me});
            Object.assign(room.peer()!, {stay: welcome.room, received: welcome.seq});
            room.meetOthers(welcome.people);
            Object.assign(room.owners, welcome.owners);
            project.room = room;
            emit(key, [{type: 'reseed', key}, {type: 'room', key, room: room.state()}]);
            return {ok: true};
        }),

        roomRemove: (tabId, key, person) => serial(async (): Promise<HubResult<{}>> => {
            const {refused, project, room} = roomOf(tabId, key);
            if (refused) return refused;
            if (room.ending || !room.remove(person)) return error('unknown-project', `${person} is not a guest here`);
            emitRoom(project, room);
            return {ok: true};
        }),

        roomLink: (tabId, key, linked, person) => serial(async (): Promise<HubResult<{}>> => {
            const {refused, project, room} = roomOf(tabId, key);
            if (refused) return refused;
            room.link(tabId, linked, person);
            publishLink(project, room);
            return {ok: true};
        })
    };
    return {api, roomOf, disconnect};
}
