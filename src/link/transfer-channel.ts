// SPDX-License-Identifier: MPL-2.0
//
// スクリプト転送に渡す `SharedScriptClipboard`（詳細設計 7章）。hub の写しを同期で返し（`latest()`）、
// つなぎ直したら、今の経路（localStorage `tw-plus-script-clipboard-v1`）の最新と hub の最新の新しい方にそろえる。
// 書き込みの両方の経路（hub と今の経路）への振り分けは script-transfer が行う（7.3）。ここは hub の側だけを持つ。

import * as Comlink from 'comlink';
import type {SharedScriptClipboard, TransferEntry} from '../types.ts';
import type {HubLink} from './hub-link.ts';

/** The localStorage key turbowarp-script-transfer's `createScriptClipboard` writes `{time, script}` to. */
export const CURRENT_ROUTE_KEY = 'tw-plus-script-clipboard-v1';

export interface TransferChannelOptions {
    /** The newest entry of the current route. Defaults to reading CURRENT_ROUTE_KEY from the window's localStorage. */
    readCurrentRoute?: () => TransferEntry | null;
    log?: (message: string, detail?: unknown) => void;
}

export interface TransferChannel extends SharedScriptClipboard {
    dispose(): void;
}

/** Reads the current route's entry from `storage`; null when there is none or it is not an entry. */
export function readRouteEntry(storage: Pick<Storage, 'getItem'> | undefined | null): TransferEntry | null {
    try {
        const text = storage?.getItem(CURRENT_ROUTE_KEY);
        if (!text) return null;
        const value = JSON.parse(text) as Partial<TransferEntry> | null;
        return value && typeof value === 'object' && typeof value.time === 'number' && 'script' in value
            ? {time: value.time, script: value.script} : null;
    } catch {
        return null;
    }
}

const newer = (a: TransferEntry | null, b: TransferEntry | null) => !b ? a : !a ? b : b.time > a.time ? b : a;

export function createTransferChannel(link: HubLink, options: TransferChannelOptions = {}): TransferChannel {
    const readCurrentRoute = options.readCurrentRoute ??
        (() => readRouteEntry((globalThis as {localStorage?: Storage}).localStorage));
    const log = options.log ?? (() => {});
    const listeners = new Set<(entry: TransferEntry) => void>();
    let copy: TransferEntry | null = null;
    let disposed = false;

    /** Takes `entry` as the copy if it is newer; tells the listeners when `notify`. */
    const take = (entry: TransferEntry | null, notify: boolean) => {
        if (!entry || (copy && entry.time <= copy.time)) return;
        copy = entry;
        if (!notify) return;
        for (const listener of [...listeners]) {
            try {
                listener(entry);
            } catch (error) {
                log('a shared clipboard listener threw', error);
            }
        }
    };
    const fromHub = (entry: TransferEntry) => {
        if (!disposed) take(entry, true);
    };

    /** Subscribes on the current port and aligns the copy, the hub and the current route on the newest (7.3). */
    const sync = async () => {
        if (disposed) return;
        const subscribed = await link.call('transferSubscribe', Comlink.proxy(fromHub) as never);
        if (!subscribed.ok) log(`subscribing to the transfer failed: ${subscribed.error.code}`);
        const inHub = await link.call('transferGet');
        const newest = newer(newer(inHub, readCurrentRoute()), copy);
        if (newest && (!inHub || newest.time > inHub.time)) {
            const put = await link.call('transferPut', newest, link.nextReqId());
            if (!put.ok) log(`sending the newest entry to the hub failed: ${put.error.code}`);
        }
        take(newest, true);
    };
    const removeStep = link.addResumeStep(sync);
    if (link.state().kind !== 'alone') void sync().catch(error => log('the shared clipboard could not start', error));

    return {
        available: () => !disposed && link.state().kind === 'connected',
        latest: () => copy,
        async put(entry) {
            take(entry, false);
            if (disposed || link.state().kind === 'alone') return;
            try {
                const answer = await link.call('transferPut', entry, link.nextReqId());
                if (!answer.ok) log(`the hub did not take the entry: ${answer.error.code}`);
            } catch (error) {
                // The current route still carries it (7.3).
                log('the hub did not take the entry', error);
            }
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        dispose() {
            disposed = true;
            removeStep();
            listeners.clear();
        }
    };
}
