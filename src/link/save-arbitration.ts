// SPDX-License-Identifier: MPL-2.0
//
// 保存の調停（詳細設計 4.4・4.5）。workbench の `prepareProjectSb3Save` を包む。
// hub が使えないとき（単独のタブ、つなぎ直しが `saveWaitMs` を超えた、`storage-*`）は、調停せずに `inner` の動作のまま。
//
// 手順：`beginSave` → 競合・保存中・別のタブのファイルならダイアログ（「上書きして保存」は `force` でやり直す）→
// `inner` の準備 → GUI が `assertCurrent`（写しの版で判定）・`serialize`・書き込み・`commit` → `commitSave`（待たない）。
// 段階2（10.11）：共有中は `beginSave` に適用済みの版（`appliedVersion`）を添える。

import {type HubError, type PreparedSave, type PrepareProjectSb3Save, type ProjectKey, type SaveTarget} from '../types.ts';
import {showConflictDialog} from '../ui/conflict-dialog.ts';
import type {ConflictCase} from '../ui/messages.ts';
import {vmBinding, type DocumentHub} from './context.ts';
import {sessionInternals, type SessionInternals, type SessionRecord} from './project-session.ts';

/** The error the GUI's save treats as "stopped on purpose" and shows nothing for (4.4). */
export function abortError(message: string): Error {
    return typeof DOMException === 'function' ? new DOMException(message, 'AbortError')
        : Object.assign(new Error(message), {name: 'AbortError'});
}

/** A save the hub allowed: what `commit` records, or the ticket `abort` gives back. */
export interface ArbitratedSave {
    ticket: string | null;
    recordKey: ProjectKey | null;
    /** The project the save was for, and its base at the start. */
    key: ProjectKey;
    baseSaveSeq: number;
    /** The newest save generation the tab knew of when the hub allowed this save (for `assertCurrent`). */
    knownSaveSeq: number;
    target: SaveTarget;
}

/** `pass`: save without arbitration (no hub, it did not answer in time, or it failed). */
export type Arbitration = {kind: 'pass'; why: string} | {kind: 'go'; save: ArbitratedSave};

const CHOICE_CODES = new Set(['save-conflict', 'target-open-elsewhere']);

/**
 * Asks the hub for a save of `record` to `target` (4.4). Shows the dialog of a conflict (4.5); rejects with AbortError
 * when the user does not save, or when another tab is saving now.
 */
export async function arbitrate(hub: DocumentHub, session: SessionInternals, record: SessionRecord, target: SaveTarget): Promise<Arbitration> {
    const {link} = hub;
    const waitMs = hub.timing.saveWaitMs;
    // The dialog names what is saved: a project folder, or a file (4.5・4.6).
    const place = target.kind === 'folder' ? 'folder' : 'file';
    let force = false;
    for (;;) {
        if (link.state().kind === 'alone') return {kind: 'pass', why: 'the tab works alone'};
        const reqId = link.nextReqId();
        // 共有中は適用済みの版を添える（10.11）
        const appliedVersion = session.appliedVersion();
        const request = {
            key: record.key, baseSaveSeq: record.baseSaveSeq, target, reqId,
            ...(force ? {force: true} : {}), ...(appliedVersion === undefined ? {} : {appliedVersion})
        };
        const asked = link.call('beginSave', request);
        const answer = await within(hub, asked, waitMs);
        if (answer === 'timeout') {
            // The hub may still answer later: give back a ticket nobody will commit.
            void asked.then(late => {
                if (late.ok && late.ticket) void link.call('abortSave', late.ticket).catch(() => undefined);
            }, () => undefined);
            hub.log(`the hub did not answer a save within ${waitMs} ms; saving without arbitration`);
            return {kind: 'pass', why: 'timeout'};
        }
        if (answer === 'failed') return {kind: 'pass', why: 'the hub is not available'};
        if (answer.ok) {
            return {kind: 'go', save: {
                ticket: answer.ticket, recordKey: answer.recordKey, key: record.key, baseSaveSeq: record.baseSaveSeq,
                knownSaveSeq: session.current()?.knownSaveSeq ?? record.knownSaveSeq, target
            }};
        }
        const error: HubError = answer.error;
        if (CHOICE_CODES.has(error.code)) {
            const conflict = {code: error.code, detail: error.detail, place} as ConflictCase;
            const choice = await showConflictDialog(hub.document, conflict, {locale: hub.getLocale(), deps: hub.dialog});
            if (choice !== 'overwrite') throw abortError('The save was stopped: another tab saved this file.');
            force = true;
            continue;
        }
        if (error.code === 'save-busy') {
            await showConflictDialog(hub.document, {code: 'save-busy', place}, {locale: hub.getLocale(), deps: hub.dialog});
            throw abortError('The save was stopped: another tab is saving this file.');
        }
        // storage-*, a tab the hub forgot, a project it does not know: never let the hub stop a save (4.4).
        hub.log(`the hub answered ${error.code} to a save; saving without arbitration`, error);
        return {kind: 'pass', why: error.code};
    }
}

/** Records a save the GUI completed (not awaited by the GUI). */
export function commitArbitrated(hub: DocumentHub, session: SessionInternals, save: ArbitratedSave, title: string | undefined): void {
    if (save.recordKey && save.recordKey !== save.key) session.noteSavedAs(save.recordKey);
    const request = {
        ticket: save.ticket, key: save.key, recordKey: save.recordKey, target: save.target, baseSaveSeq: save.baseSaveSeq,
        reqId: hub.link.nextReqId(), ...(title === undefined ? {} : {title})
    };
    void hub.link.call('commitSave', request).then(answer => {
        if (!answer.ok) {
            hub.log(`the hub did not record a save: ${answer.error.code}`, answer.error);
            return;
        }
        if (answer.mark && save.recordKey === session.current()?.key) session.markSaved(answer.mark);
    }, error => hub.log('the hub did not record a save', error));
}

export function abortArbitrated(hub: DocumentHub, save: ArbitratedSave): void {
    if (save.ticket) void hub.link.call('abortSave', save.ticket).catch(() => undefined);
}

/** True when another tab's save arrived after the hub allowed this one (checked synchronously, 4.4). */
export function overtaken(session: SessionInternals, save: ArbitratedSave): boolean {
    if (!save.recordKey || save.recordKey !== save.key) return false;
    const current = session.current();
    return !!current && current.key === save.key && current.knownSaveSeq > save.knownSaveSeq;
}

/** Tells the user a save stopped right before the write (4.5). Not awaited: `assertCurrent` is synchronous. */
export function noticeOvertaken(hub: DocumentHub): void {
    void showConflictDialog(hub.document, {code: 'aborted-before-write'}, {locale: hub.getLocale(), deps: hub.dialog})
        .catch(error => hub.log('the conflict notice failed', error));
}

/**
 * The title the GUI gives a project saved as this file, or undefined when it keeps the one it has.
 * The GUI records the save before it changes the title, so the other tabs would be told the previous one.
 */
function titleFromFile(name: string): string | undefined {
    return /^(.*)\.sb[23]?$/.exec(name)?.[1].slice(0, 100) || undefined;
}

async function within<T>(hub: DocumentHub, promise: Promise<T>, ms: number): Promise<T | 'timeout' | 'failed'> {
    const clock = hub.clock;
    let timer: unknown;
    const timeout = new Promise<'timeout'>(resolve => { timer = clock.setTimeout(() => resolve('timeout'), ms); });
    try {
        return await Promise.race([promise.catch(error => {
            hub.log('the hub call failed', error);
            return 'failed' as const;
        }), timeout]);
    } finally {
        clock.clearTimeout(timer);
    }
}

export function withSaveArbitration(inner?: PrepareProjectSb3Save): PrepareProjectSb3Save {
    return async (vm, serialize, current, target?) => {
        const passThrough = () => inner ? inner(vm, serialize, current, target) : Promise.resolve(undefined);
        const binding = vmBinding(vm);
        const session = sessionInternals(vm);
        const record = session?.current();
        if (!binding || !session || !record || binding.hub.link.state().kind === 'alone') return passThrough();
        const {hub, reads} = binding;
        // Without the fourth argument (an older connection): the GUI's handle is the current file, else a download (4.4).
        const fileHandle = reads.readFileHandle();
        const saveTarget: SaveTarget = target ?? (fileHandle
            ? {kind: 'handle', handle: fileHandle}
            : {kind: 'download', filename: `${reads.readTitle() || 'Project'}.sb3`});

        // Another file than the current one: the GUI names the project after it when the save is done.
        const newTitle = saveTarget.kind === 'handle' && saveTarget.handle !== fileHandle ? titleFromFile(saveTarget.handle.name) : undefined;

        const decided = await arbitrate(hub, session, record, saveTarget);
        if (decided.kind === 'pass') return passThrough();
        const save = decided.save;
        let prepared: PreparedSave | undefined;
        try {
            prepared = await inner?.(vm, serialize, current, target);
        } catch (error) {
            abortArbitrated(hub, save);
            throw error;
        }
        let stopped = false;
        let committed = false;
        return {
            assertCurrent() {
                if (!stopped && overtaken(session, save)) {
                    stopped = true;
                    abortArbitrated(hub, save);
                    noticeOvertaken(hub);
                }
                if (stopped) throw abortError('The save was stopped: another tab saved this file.');
                prepared?.assertCurrent();
            },
            serialize<T>(run: () => T): T {
                return prepared ? prepared.serialize(run) : serialize(run);
            },
            commit() {
                prepared?.commit();
                if (stopped || committed) return;
                committed = true;
                commitArbitrated(hub, session, save, newTitle ?? reads.readTitle());
            }
        };
    };
}
