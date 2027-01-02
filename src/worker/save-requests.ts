// SPDX-License-Identifier: MPL-2.0
import type {
    BeginSaveAnswer, BeginSaveRequest, CommitSaveAnswer, CommitSaveRequest, ProjectIdentity, ProjectKey,
    RequestId, SaveConflictDetail, SaveMark, TabId
} from '../types.ts';
import {error, NOT_REGISTERED, sameEntry, type HubState, type ProjectState, type TabState} from './hub-state.ts';

export interface SaveRequests {
    beginSave(tabId: TabId, request: BeginSaveRequest): Promise<BeginSaveAnswer>;
    commitSave(tabId: TabId, request: CommitSaveRequest): Promise<CommitSaveAnswer>;
    abortSave(tabId: TabId, ticket: string): Promise<void>;
}

interface SaveContext extends HubState {
    newId(): string;
    ticketTtlMs: number;
    newProject(identity: ProjectIdentity, key?: ProjectKey): ProjectState;
    setIdentity(project: ProjectState, identity: ProjectIdentity): void;
    fileProject(handle: FileSystemFileHandle): Promise<ProjectState | undefined>;
    liveOpeners(project: ProjectState): TabId[];
    goesAlong(project: ProjectState, tabId: TabId): boolean;
    persist(project: ProjectState): Promise<unknown>;
    remember<T>(tab: TabState, reqId: RequestId, answer: T): T;
}

interface Ticket {
    id: string;
    tabId: TabId;
    /** The project the save will be recorded on. */
    key: ProjectKey;
    issuedAt: number;
    /** Stage 2: the canon version the saving tab had applied, when it matched the canon (10.11). */
    appliedVersion?: number;
    /** The saving tab does not share the project the save is recorded on: the content is not the canon's. */
    outside?: boolean;
}

export function createSaveRequests(context: SaveContext) {
    const {clock, tabs, serial, lookup, loadCanon, emit, newId, ticketTtlMs, newProject, setIdentity,
        fileProject, liveOpeners, goesAlong, persist, remember} = context;
    const tickets = new Map<string, Ticket>();
    const ticketLive = (ticket: Ticket) => tabs.has(ticket.tabId) && clock.now() - ticket.issuedAt < ticketTtlMs;
    const busyTicket = (key: ProjectKey, tabId: TabId) =>
        [...tickets.values()].find(ticket => ticket.key === key && ticket.tabId !== tabId && ticketLive(ticket));
    const dropTickets = (filter: (ticket: Ticket) => boolean) => {
        for (const [id, ticket] of tickets) if (filter(ticket)) tickets.delete(id);
    };

    const dropForTab = (tabId: TabId, key?: ProjectKey) =>
        dropTickets(ticket => ticket.tabId === tabId && (key === undefined || ticket.key === key));

    function conflictDetail(project: ProjectState): SaveConflictDetail {
        const last = project.record.lastSave;
        const detail: SaveConflictDetail = {savedBy: last?.tabId ?? null, savedAt: last?.at ?? 0, savedByOpen: !!last && tabs.has(last.tabId)};
        if (last?.title !== undefined) detail.savedTitle = last.title;
        return detail;
    }

    const api: SaveRequests = {
        beginSave: (tabId, request) => serial(async (): Promise<BeginSaveAnswer> => {
            const tab = tabs.get(tabId);
            if (!tab) return NOT_REGISTERED();
            const cached = tab.answers.get(request.reqId);
            if (cached) return cached as BeginSaveAnswer;
            const project = lookup(request.key);
            if (!project) return error('unknown-project', `no project ${request.key}`);
            // A new save of the tab replaces its earlier ticket (a write that failed never commits, 4.4).
            dropForTab(tabId);
            const target = request.target;
            if (target.kind === 'download') return remember(tab, request.reqId, {ok: true as const, ticket: null, recordKey: null});

            let recordProject = project;
            let checkCurrent = true;
            let appliedVersion: number | undefined;
            if (target.kind === 'handle' && !await sameEntry(project.fileHandle, target.handle)) {
                // Another file: not checked, unless another tab has that file open (4.4).
                const other = await fileProject(target.handle);
                if (other && other !== project) {
                    if (!request.force && liveOpeners(other).some(opener => opener !== tabId)) {
                        return remember(tab, request.reqId, error('target-open-elsewhere', 'the file is open in another tab',
                            conflictDetail(other)));
                    }
                    recordProject = other;
                } else if (!other && !goesAlong(project, tabId)) {
                    recordProject = newProject({fileHandle: target.handle});
                    recordProject.record.lastClosedAt = clock.now();
                }
                checkCurrent = false;
            }
            if (recordProject === project) {
                const busy = busyTicket(project.record.key, tabId);
                if (busy) return remember(tab, request.reqId, error('save-busy', `tab ${busy.tabId} is saving this project now`));
                // 共有中で正本の版まで反映したタブは、今の保存の世代を基点とみなす（10.11）。
                // ただし、最後の保存が正本と別の中身（共有していないタブの保存）なら、みなさない。
                const {lastSave, saveSeq} = project.record;
                const outside = !!lastSave && lastSave.version === undefined && request.baseSaveSeq < saveSeq;
                if (request.appliedVersion !== undefined && await loadCanon(project) && request.appliedVersion === project.record.version) {
                    if (!outside || request.force) appliedVersion = request.appliedVersion;
                }
                if (checkCurrent && !request.force && appliedVersion === undefined && request.baseSaveSeq < project.record.saveSeq) {
                    return remember(tab, request.reqId, error('save-conflict',
                        `another tab saved generation ${project.record.saveSeq} after this tab's base ${request.baseSaveSeq}`,
                        conflictDetail(project)));
                }
            }
            if (!tabs.has(tabId)) return NOT_REGISTERED();
            const ticket: Ticket = {id: newId(), tabId, key: recordProject.record.key, issuedAt: clock.now()};
            if (appliedVersion !== undefined) ticket.appliedVersion = appliedVersion;
            if (request.appliedVersion === undefined || recordProject !== project) ticket.outside = true;
            tickets.set(ticket.id, ticket);
            return remember(tab, request.reqId, {ok: true as const, ticket: ticket.id, recordKey: ticket.key});
        }),

        commitSave: (tabId, request) => serial(async (): Promise<CommitSaveAnswer> => {
            const tab = tabs.get(tabId);
            if (!tab) return NOT_REGISTERED();
            const cached = tab.answers.get(request.reqId);
            if (cached) return cached as CommitSaveAnswer;
            if (!request.recordKey) return remember(tab, request.reqId, {ok: true as const, mark: null});
            const ticket = request.ticket ? tickets.get(request.ticket) : undefined;
            const valid = !!ticket && ticket.tabId === tabId && ticket.key === request.recordKey;
            if (request.ticket) tickets.delete(request.ticket);
            let project = lookup(request.recordKey);
            if (!project) {
                // The worker was replaced and nothing was stored: record the save anyway (4.4).
                const target = request.target;
                project = newProject(target.kind === 'handle' ? {fileHandle: target.handle}
                    : target.kind === 'folder' ? {folderHandle: target.folderHandle} : {}, request.recordKey);
                project.record.saveSeq = request.recordKey === request.key ? request.baseSaveSeq : 0;
            }
            if (request.target.kind === 'handle' && request.recordKey === request.key &&
                !await sameEntry(project.fileHandle, request.target.handle)) {
                // The project's file is now the one it was saved to, unless another tab opened the previous one meanwhile.
                const unread = project.record.kind === 'file' && !project.fileHandle;
                if (unread || goesAlong(project, tabId)) setIdentity(project, {fileHandle: request.target.handle, folderHandle: project.folderHandle});
                else project = await fileProject(request.target.handle) ?? newProject({fileHandle: request.target.handle});
            }
            const record = project.record;
            if ((record.seen[tabId] ?? 0) >= request.reqId) {
                // Applied before the worker was replaced: do not record it twice.
                return remember(tab, request.reqId, {ok: true as const, mark: record.lastSave});
            }
            const overwroteNewer = !valid && request.recordKey === request.key && request.baseSaveSeq < record.saveSeq;
            const mark: SaveMark = {saveSeq: record.saveSeq + 1, tabId, at: clock.now()};
            if (request.title !== undefined) mark.title = request.title;
            if (overwroteNewer) mark.overwroteNewer = true;
            const version = valid ? ticket.appliedVersion : undefined;
            if (version !== undefined) mark.version = version;
            else if (project.canon && !(valid && ticket.outside)) mark.version = record.version;
            record.saveSeq = mark.saveSeq;
            record.lastSave = mark;
            record.seen[tabId] = request.reqId;
            // Stored first, then answered and sent (R6).
            await persist(project);
            emit(record.key, [{type: 'saved', key: record.key, mark}], tabId);
            return remember(tab, request.reqId, {ok: true as const, mark});
        }),

        async abortSave(tabId, ticketId) {
            const ticket = tickets.get(ticketId);
            if (ticket && ticket.tabId === tabId) tickets.delete(ticketId);
        }
    };
    return {
        api, dropForTab,
        dropForProject: (key: ProjectKey) => dropTickets(ticket => ticket.key === key),
        sweep: () => dropTickets(ticket => !ticketLive(ticket))
    };
}
