// SPDX-License-Identifier: MPL-2.0
//
// 同期（sync.ts）が使う編集の権利の口と、前面の知らせだけで動く小さな門（詳細設計 10.9 の状態の流れ）。
// 製品では edit-gate.ts の `createEditGate`（Web Lock・入力の門・持ち主の応答なし）をこの口に渡す。
// 小さな門は、Worker の代わりのページの中の hub（CP・RP）と `internals.front` のためのもの：ロックも入力の門も持たない。
//
//   idle → waiting → catching-up（`catchUp`・`claimEdit`、版が進んでいればもう一度 `catchUp`）→ editable
//   editable →（前面でない状態が graceMs 続く）→ releasing（`endGesture`・`drain`・`releaseEdit`）→ idle

import type {EditGateState, HubResult, ProjectKey} from '../types.ts';
import type {HubClock} from '../worker/hub-core.ts';

/** What the sync gives the edit gate. The same three `createEditGate` takes (edit-gate.ts `EditGateOptions`). */
export interface SyncGateDeps {
    /** Reflects what the worker has, up to its version. */
    catchUp(): Promise<void>;
    /** Resolves once the ops and assets this tab sent were answered. */
    drain(): Promise<void>;
    /** Ends a drag on the stage or in the block area. */
    endGesture(): void;
}

/** The edit gate as the sync reads it. edit-gate.ts's `EditGate` has this shape. */
export interface SyncGate {
    state(): EditGateState;
    onState(listener: (state: EditGateState) => void): () => void;
    /** Puts a window the tab opened into the unit (10.9). Optional: the small gate has no windows. */
    attachWindow?(window: never): () => void;
    dispose(): void;
}

/** Whether the tab's unit of windows is in front, as the small gate reads it (sync.ts `FrontSource`). */
export interface GateFront {
    isFront(): boolean;
    subscribe(listener: () => void): () => void;
}

export interface FrontGateOptions {
    key: ProjectKey;
    front: GateFront;
    hub: {
        claimEdit(key: ProjectKey, options?: {steal?: boolean}): Promise<HubResult<{version: number}>>;
        releaseEdit(key: ProjectKey): Promise<void>;
    };
    deps: SyncGateDeps;
    /** The canon version this tab has applied. */
    applied(): number;
    clock?: Pick<HubClock, 'setTimeout' | 'clearTimeout'>;
    graceMs?: number;
    log?(message: string, detail?: unknown): void;
}

const realClock: Pick<HubClock, 'setTimeout' | 'clearTimeout'> = {
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>)
};

/** The small gate: front in, front out. */
export function createFrontGate(options: FrontGateOptions): SyncGate {
    const {key, front, hub, deps} = options;
    const clock = options.clock ?? realClock;
    const graceMs = options.graceMs ?? 50;
    const log = options.log ?? (() => {});
    const listeners = new Set<(state: EditGateState) => void>();
    let state: EditGateState = 'idle';
    let busy = false;
    let disposed = false;
    let lossTimer: unknown = null;

    const set = (next: EditGateState) => {
        if (next === state) return;
        state = next;
        for (const listener of [...listeners]) {
            try {
                listener(next);
            } catch (error) {
                log('gate: a listener threw', error);
            }
        }
    };

    async function acquire(): Promise<void> {
        set('waiting');
        set('catching-up');
        await deps.catchUp();
        const claimed = await Reflect.apply(hub.claimEdit, hub, [key]);
        if (claimed.ok && claimed.version > options.applied()) await deps.catchUp();
        if (!claimed.ok) log('gate: claimEdit failed', claimed.error);
        set('editable');
    }

    async function release(): Promise<void> {
        set('releasing');
        try {
            deps.endGesture();
        } catch (error) {
            log('gate: endGesture threw', error);
        }
        await deps.drain();
        await Reflect.apply(hub.releaseEdit, hub, [key]);
        set('idle');
    }

    /** Moves one step towards what the front says, then looks again. */
    async function step(): Promise<void> {
        if (busy || disposed) return;
        busy = true;
        try {
            if (front.isFront() && state === 'idle') await acquire();
            else if (!front.isFront() && state === 'editable' && lossTimer === null) await release();
            else return;
        } catch (error) {
            log('gate: a step failed', error);
            set('idle');
        } finally {
            busy = false;
        }
        void step();
    }

    const onFront = () => {
        if (disposed) return;
        if (front.isFront()) {
            if (lossTimer !== null) clock.clearTimeout(lossTimer);
            lossTimer = null;
            void step();
            return;
        }
        // 窓の間でフォーカスが移る間は、どの窓も前面でない。graceMs 続いたら前面でない
        if (lossTimer !== null) return;
        lossTimer = clock.setTimeout(() => {
            lossTimer = null;
            void step();
        }, graceMs);
    };
    const unsubscribe = front.subscribe(onFront);
    onFront();

    return {
        state: () => state,
        onState(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            unsubscribe();
            if (lossTimer !== null) clock.clearTimeout(lossTimer);
            const was = state;
            listeners.clear();
            if (was === 'editable' || was === 'releasing' || was === 'catching-up') void Reflect.apply(hub.releaseEdit, hub, [key]);
        }
    };
}
