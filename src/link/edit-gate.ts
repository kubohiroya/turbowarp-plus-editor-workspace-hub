// SPDX-License-Identifier: MPL-2.0
//
// 編集の権利と入力の門（詳細設計 10.9、Q5）。状態は `EditGateState`（idle・waiting・catching-up・editable・
// releasing・reconnecting）。
//
// - 前面：タブと、タブが開いた窓（`attachWindow`）をまとまりとして扱う。どれかの窓の文書が
//   `visibilityState === 'visible'` かつ `hasFocus()` なら前面。どの窓も前面でない状態が `graceMs`（50ms）続いたら前面でない。
//   窓の `focus`・`blur` と文書の `visibilitychange` で見直す。
// - 取得：前面になったら `edit:<key>` のロックを `signal` 付きで頼む（waiting）。得たら `catchUp` で Worker の版まで
//   反映し（catching-up）、まだ前面なら `claimEdit` して入力を受ける（editable）。
// - 見えているだけの間：前面でなくても、まとまりのどれかの窓が見えていれば、空いているロックを `ifAvailable` で取り、
//   持っている権利は保つ。ほかのタブがロックを待っていたら放す（`WATCH_MS` ごとに `locks.query()` で見る）。
//   ロックをほかのタブが持っていて取れなかったことは `heldElsewhere` で知らせ、帯はこれが真のときだけ出す。
// - 解放：どの窓も見えなくなったか、前面でない間にほかのタブが待っていたら、入力を止め、`endGesture` でドラッグを終え、`drain`（送り途中の op とアセットの答え）を
//   待ってから `releaseEdit` し、ロックを放す（releasing → idle）。
// - 門：権利がない間は、まとまりの各窓で、入力（`BLOCKED_INPUT_EVENTS`）を捕捉の段階で止め、ページに届けない。
//   前面にするためのクリックも止める（D3）。
// - 持ち主が応答しない（D4）：Worker が持ち主を外した（`editor` が null）うえで `stealWaitMs`（5秒）以上待ったら、
//   `steal: true` でロックを取り、`claimEdit(key, {steal: true})` する。取られた側はロックの約束が拒まれたら `catchUp` で合わせる。
// - Worker を失った：`reconnecting` で入力を止める。つなぎ直したら catching-up から入り直す。
// - 正本の読み込み直し（10.4、`reload`）の間も catching-up として入力を止める。
// - hub-link が単独（`alone`）になったら、共有をやめたので門を開ける（dispose と同じ）。

import {lockNames, type EditGateState, type HubResult, type LinkState, type ProjectKey, type TabId} from '../types.ts';
import type {HubClock} from '../worker/hub-core.ts';
import {vmBinding} from './context.ts';
import {editGateHub} from './share.ts';

/** The part of a window's document the gate reads. */
export interface GateDocument extends EventTarget {
    readonly visibilityState: DocumentVisibilityState;
    hasFocus(): boolean;
}
/** A window of the tab's unit: the tab itself, or a stage or code window it opened. Fires `focus` and `blur`. */
export interface GateWindow extends EventTarget {
    readonly document: GateDocument;
    readonly closed?: boolean;
}

/** Web Locks as the gate uses them: an exclusive lock, cancellable while waiting, `ifAvailable` and `steal` (D4). */
export interface EditGateLocks {
    request<T>(name: string, options: {signal?: AbortSignal; steal?: boolean; ifAvailable?: boolean},
        callback: (lock: unknown) => T | Promise<T>): Promise<T>;
    /** Whether another tab waits for the lock. Without it, the gate holds the right only in front. */
    query?(): Promise<{pending?: {name?: string}[]}>;
}

/** The hub calls of the gate (10.2). */
export interface EditGateHub {
    claimEdit(key: ProjectKey, options?: {steal?: boolean}): Promise<HubResult<{version: number}>>;
    releaseEdit(key: ProjectKey): Promise<void>;
}

export interface EditGateOptions {
    key: ProjectKey;
    /** The tab's own window. */
    window: GateWindow;
    clock: HubClock;
    locks: EditGateLocks;
    hub: EditGateHub;
    /** Reflects what the Worker has, up to its version (sync's catch-up). */
    catchUp(): Promise<void>;
    /** Resolves once the ops and assets this tab sent were answered. */
    drain(): Promise<void>;
    /** Ends a drag on the stage or in the block area. */
    endGesture(): void;
    /** No window of the unit in front for this long: not in front (hidden: lets go; visible: lets go if wanted). Default 50. */
    graceMs?: number;
    /** Waiting this long while the Worker reports no live editor: take the lock with `steal`. Default 5000. */
    stealWaitMs?: number;
    /**
     * This tab has just made the canon, so no other tab is known to edit: input goes through until the right is
     * here, unless another tab turns out to hold it (`starting`).
     */
    fresh?: boolean;
    log?(message: string, detail?: unknown): void;
}

/** What the gate learns from outside the windows. */
export type EditGateSignal =
    /** hub-link's state: `reconnecting` stops input; `connected` after it catches up again. */
    | {type: 'link'; state: LinkState}
    /** The hub's `editor` event. Null while the lock is held: the Worker found the holder silent (3 s, D4). */
    | {type: 'editor'; editor: TabId | null}
    /** The canon is being loaded into the VM again (10.4): no input meanwhile. */
    | {type: 'reload'; active: boolean};

/** The input the gate stops while the tab has no right to edit (pointer, keys, wheel, clipboard, drag and drop). */
export const BLOCKED_INPUT_EVENTS = [
    'pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu',
    'touchstart', 'touchend', 'keydown', 'keyup', 'keypress', 'wheel',
    'copy', 'cut', 'paste', 'dragstart', 'dragenter', 'dragover', 'drop'
] as const;

export interface EditGate {
    state(): EditGateState;
    /** True only in `editable`. */
    editable(): boolean;
    /** True while a `fresh` gate takes the right for the first time and lets input through meanwhile. */
    starting(): boolean;
    /** How `starting` ended: true once editable, false when the tab did not get the right at once. */
    started(): Promise<boolean>;
    onState(listener: (state: EditGateState) => void): () => void;
    /** True while this tab has no right because another tab was found to hold it. */
    heldElsewhere(): boolean;
    /** Called when `heldElsewhere` changes. Returns the unsubscribe. */
    onHeldElsewhere(listener: () => void): () => void;
    update(signal: EditGateSignal): void;
    /** Puts a window the tab opened into the unit (windows' `onWindow`, 10.13). Returns the detach, for when it closes. */
    attachWindow(window: GateWindow): () => void;
    /** Stops listening, lets the lock go and lets input through (the page ends, or the project closes). */
    dispose(): void;
}

/** In sight but not in front: how often the gate tries a free lock, or looks for a tab that waits for its lock. */
const WATCH_MS = 250;

interface LockRequest {
    abort: AbortController;
    granted: boolean;
    /** Lets the held lock go (resolves the callback's promise). */
    release(): void;
}

export function createEditGate(options: EditGateOptions): EditGate {
    const {key, clock, locks, hub} = options;
    const graceMs = options.graceMs ?? 50;
    const stealWaitMs = options.stealWaitMs ?? 5000;
    const log = options.log ?? (() => {});
    const lockName = lockNames.edit(key);

    let state: EditGateState = 'idle';
    const listeners = new Set<(state: EditGateState) => void>();
    /** まとまりの窓と、その聞き手を外す関数 */
    const unit = new Map<GateWindow, () => void>();
    let disposed = false;
    let graceTimer: unknown;
    let watchTimer: unknown;
    /** `ifAvailable` の答えを待っている */
    let probing = false;
    let elsewhere = false;
    const elsewhereListeners = new Set<() => void>();
    let stealTimer: unknown;
    let request: LockRequest | null = null;
    /** claimEdit が通り、まだ releaseEdit していない */
    let claimed = false;
    let linkDown = false;
    let reloading = false;
    /** catchUp と claimEdit の途中 */
    let entering = false;
    /** Worker が持ち主の途切れを知らせた（editor が null） */
    let holderSilent = false;
    let waitingSince = 0;
    /** 追い付きの試みの世代。放す・つなぎ直す・取られると進め、古い試みの続きを捨てる */
    let attempt = 0;
    /** 正本を作ったばかりで、初めての権利を取っている途中。ほかのタブが持っていると分かるまで、入力を通す */
    let starting = options.fresh === true;
    let tellStarted: (editable: boolean) => void = () => {};
    const started = new Promise<boolean>(resolve => { tellStarted = resolve; });
    const endStarting = (editable: boolean) => {
        starting = false;
        // 2度目からは何も起きない
        tellStarted(editable);
    };

    const setState = (next: EditGateState) => {
        if (state === next) return;
        state = next;
        if (next !== 'waiting' && next !== 'catching-up') endStarting(next === 'editable');
        for (const listener of [...listeners]) {
            try {
                listener(next);
            } catch (error) {
                log('an edit gate listener threw', error);
            }
        }
    };

    const inFront = () => [...unit.keys()].some(window => !window.closed &&
        window.document.visibilityState === 'visible' && window.document.hasFocus());

    /** 前面でなくても、見えていれば権利を持ってよい（待っているタブに譲れるときだけ） */
    const mayHold = () => inFront() || (typeof locks.query === 'function' && [...unit.keys()].some(window =>
        !window.closed && window.document.visibilityState === 'visible'));

    const setElsewhere = (next: boolean) => {
        if (next) endStarting(false);
        if (elsewhere === next) return;
        elsewhere = next;
        for (const listener of [...elsewhereListeners]) {
            try {
                listener();
            } catch (error) {
                log('an edit gate listener threw', error);
            }
        }
    };

    const clearWatch = () => {
        if (watchTimer !== undefined) clock.clearTimeout(watchTimer);
        watchTimer = undefined;
    };
    const clearGrace = () => {
        if (graceTimer !== undefined) clock.clearTimeout(graceTimer);
        graceTimer = undefined;
    };
    const clearSteal = () => {
        if (stealTimer !== undefined) clock.clearTimeout(stealTimer);
        stealTimer = undefined;
    };

    /** 窓の前面が変わったかもしれない */
    const review = () => {
        if (disposed) return;
        if (inFront()) {
            clearGrace();
            clearWatch();
            if (state === 'idle') acquire(false);
            return;
        }
        if (mayHold()) {
            if (state === 'idle') probe();
            watch();
        } else {
            clearWatch();
            endStarting(false);
        }
        if (state === 'idle' || state === 'releasing' || graceTimer !== undefined) return;
        graceTimer = clock.setTimeout(() => {
            graceTimer = undefined;
            if (disposed || inFront()) return;
            if (mayHold() && state !== 'waiting') void yieldIfWanted();
            else leave();
        }, graceMs);
    };

    /** 見えているが前面でない間：空いた権利を取り、待っているタブがあれば譲る */
    const watch = () => {
        if (watchTimer !== undefined || disposed) return;
        watchTimer = clock.setTimeout(() => {
            watchTimer = undefined;
            if (disposed || inFront() || !mayHold()) return;
            if (state === 'idle') probe();
            else void yieldIfWanted();
            watch();
        }, WATCH_MS);
    };

    /** 前面でない間に、ほかのタブがロックを待っていたら放す */
    const yieldIfWanted = async () => {
        const req = request;
        if (!req?.granted) return;
        let wanted: boolean;
        try {
            const {pending} = await locks.query!();
            wanted = !!pending?.some(lock => lock.name === lockName);
        } catch (error) {
            log('the lock query failed; letting the right go', error);
            wanted = true;
        }
        if (!wanted || disposed || request !== req || inFront() || state === 'releasing') return;
        setElsewhere(true);
        release();
    };

    /** 前面でないまま、空いていればロックを取る。待ち行列には入らない */
    const probe = () => {
        if (probing || request) return;
        probing = true;
        const req: LockRequest = {abort: new AbortController(), granted: false, release: () => {}};
        locks.request(lockName, {ifAvailable: true}, lock => {
            probing = false;
            // 答えを待つ間に前面になった（acquire が待っている）・見えなくなった
            if (disposed || request || state !== 'idle' || !mayHold()) return undefined;
            if (!lock) {
                setElsewhere(true);
                return undefined;
            }
            request = req;
            return hold(req, false);
        }).catch(error => {
            probing = false;
            if (request === req) stolen(req);
            else log(`the edit lock of ${key} could not be tried`, error);
        });
    };

    /** ロックを得た。戻り値の約束が終わるまで持つ */
    const hold = (req: LockRequest, steal: boolean): Promise<void> => {
        req.granted = true;
        clearSteal();
        setElsewhere(false);
        return new Promise<void>(resolve => {
            req.release = resolve;
            if (linkDown) setState('reconnecting');
            else void enter(req, steal);
        });
    };

    /** 前面でなくなった：待っていれば取り消し、持っていれば放す */
    const leave = () => {
        if (state === 'waiting') {
            const req = request;
            request = null;
            clearSteal();
            req?.abort.abort();
            setState('idle');
            review();
            return;
        }
        if (state === 'catching-up' || state === 'editable' || state === 'reconnecting') release();
    };

    const acquire = (steal: boolean) => {
        const previous = request;
        const req: LockRequest = {abort: new AbortController(), granted: false, release: () => {}};
        request = req;
        if (!steal) {
            waitingSince = clock.now();
            holderSilent = false;
        }
        setState('waiting');
        // steal と signal は同時に渡せない（Web Locks）
        const lockOptions = steal ? {steal: true} : {signal: req.abort.signal};
        locks.request(lockName, lockOptions, () => {
            if (request !== req || disposed) return undefined;
            return hold(req, steal);
        }).catch(error => {
            if (request !== req) return;
            if (req.granted) {
                stolen(req);
                return;
            }
            log(`the edit lock of ${key} was not granted`, error);
            request = null;
            setState('idle');
        });
        // 待っていた要求を、steal の要求に置き換えた
        if (previous && previous !== req && !previous.granted) previous.abort.abort();
        armSteal();
        if (starting) void checkStart(req);
    };

    /** ロックの要求より後に尋ねるので、まだ待っていれば、ほかのタブが持っている */
    const checkStart = async (req: LockRequest) => {
        try {
            const {pending} = await (locks.query?.() ?? Promise.reject(new Error('no lock query')));
            if (req.granted || request !== req || !pending?.some(lock => lock.name === lockName)) return;
        } catch (error) {
            log('the lock query failed; input waits for the right', error);
            if (req.granted || request !== req) return;
        }
        endStarting(false);
    };

    /** ロックを得た（またはつなぎ直した）：Worker の版まで反映し、まだ前面か見えていれば claimEdit して入力を受ける */
    const enter = async (req: LockRequest, steal: boolean) => {
        const token = ++attempt;
        entering = true;
        setState('catching-up');
        try {
            try {
                await options.catchUp();
            } catch (error) {
                log('catching up before editing failed', error);
            }
            if (token !== attempt || request !== req || disposed || state !== 'catching-up') return;
            // 猶予の間（別窓へ移る途中）は続け、猶予がなければここで放す
            if (!mayHold() && graceTimer === undefined) return release();
            let answer: HubResult<{version: number}>;
            try {
                answer = await hub.claimEdit(key, steal ? {steal: true} : undefined);
            } catch (error) {
                answer = {ok: false, error: {code: 'not-editor', message: String(error)}};
            }
            if (token !== attempt || request !== req || disposed) {
                // 放した後に届いた権利は返す
                if (answer.ok && !claimed) void hub.releaseEdit(key).catch(() => undefined);
                return;
            }
            if (!answer.ok) {
                log(`claimEdit of ${key} failed: ${answer.error.code}`);
                return release();
            }
            claimed = true;
            if (state !== 'catching-up') return;
            if (!mayHold() && graceTimer === undefined) return release();
            if (!reloading) setState('editable');
        } finally {
            if (token === attempt) entering = false;
        }
    };

    /** 入力を止め、ドラッグを終え、送り途中の答えを待ってから releaseEdit し、ロックを放す */
    const release = () => {
        if (state === 'releasing' || state === 'idle' || state === 'waiting') return;
        const req = request;
        attempt++;
        entering = false;
        clearGrace();
        setState('releasing');
        try {
            options.endGesture();
        } catch (error) {
            log('ending the gesture failed', error);
        }
        void (async () => {
            try {
                await options.drain();
            } catch (error) {
                log('waiting for the answers failed', error);
            }
            if (request !== req || disposed) return;
            if (claimed) {
                claimed = false;
                try {
                    await hub.releaseEdit(key);
                } catch (error) {
                    log(`releaseEdit of ${key} failed`, error);
                }
            }
            if (request !== req || disposed) return;
            request = null;
            req?.release();
            setState('idle');
            // 前面でなければ、間を置いてから試す（claimEdit が断られ続けても、すぐには繰り返さない）
            if (!inFront() && mayHold()) watch();
            else review();
        })();
    };

    /** 持ち主が応答しないまま取られた（D4）：入力を止め、追い付いてから前面を見直す */
    const stolen = (req: LockRequest) => {
        request = null;
        attempt++;
        entering = false;
        claimed = false;
        clearGrace();
        setElsewhere(true);
        req.release();
        setState('idle');
        void Promise.resolve().then(() => options.catchUp()).catch(error => log('catching up after the lock was taken failed', error))
            .then(() => review());
    };

    /** Worker が持ち主の途切れを知らせ、5秒以上待ったら steal で取る */
    const armSteal = () => {
        if (state !== 'waiting' || !holderSilent || !request || request.granted || disposed) return;
        const wait = waitingSince + stealWaitMs - clock.now();
        if (wait <= 0) {
            clearSteal();
            holderSilent = false;
            log(`the editor of ${key} is silent; taking the edit lock`);
            acquire(true);
            return;
        }
        if (stealTimer === undefined) {
            stealTimer = clock.setTimeout(() => {
                stealTimer = undefined;
                armSteal();
            }, wait);
        }
    };

    /** 入力を、ページに届く前（捕捉の段階）に止める */
    const block = (event: Event) => {
        if (disposed || state === 'editable' || (starting && !reloading)) return;
        event.stopImmediatePropagation();
        if (event.cancelable) event.preventDefault();
    };

    const attachWindow = (window: GateWindow): (() => void) => {
        const existing = unit.get(window);
        if (existing) return existing;
        const onPageHide = () => {
            if (window !== options.window) detach();
        };
        for (const type of BLOCKED_INPUT_EVENTS) window.addEventListener(type, block, {capture: true});
        window.addEventListener('focus', review);
        window.addEventListener('blur', review);
        window.addEventListener('pagehide', onPageHide);
        window.document.addEventListener('visibilitychange', review);
        let detached = false;
        const detach = () => {
            if (detached) return;
            detached = true;
            for (const type of BLOCKED_INPUT_EVENTS) window.removeEventListener(type, block, {capture: true});
            window.removeEventListener('focus', review);
            window.removeEventListener('blur', review);
            window.removeEventListener('pagehide', onPageHide);
            window.document.removeEventListener('visibilitychange', review);
            unit.delete(window);
            review();
        };
        unit.set(window, detach);
        review();
        return detach;
    };

    const dispose = () => {
        if (disposed) return;
        disposed = true;
        endStarting(false);
        clearGrace();
        clearWatch();
        clearSteal();
        attempt++;
        for (const detach of [...unit.values()]) detach();
        const req = request;
        request = null;
        if (req?.granted) {
            if (claimed) void hub.releaseEdit(key).catch(() => undefined);
            req.release();
        } else {
            req?.abort.abort();
        }
        claimed = false;
        setState('idle');
        listeners.clear();
        elsewhereListeners.clear();
    };

    const gate: EditGate = {
        state: () => state,
        editable: () => state === 'editable',
        starting: () => starting,
        started: () => started,
        onState(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        heldElsewhere: () => elsewhere,
        onHeldElsewhere(listener) {
            elsewhereListeners.add(listener);
            return () => { elsewhereListeners.delete(listener); };
        },
        update(signal) {
            if (disposed) return;
            switch (signal.type) {
            case 'link': {
                const kind = signal.state.kind;
                if (kind === 'alone') return dispose();
                if (kind === 'reconnecting' || kind === 'connecting') {
                    linkDown = true;
                    if (state === 'catching-up' || state === 'editable') {
                        attempt++;
                        entering = false;
                        setState('reconnecting');
                    }
                    return;
                }
                linkDown = false;
                if (state === 'reconnecting' && request?.granted) void enter(request, false);
                return;
            }
            case 'editor':
                if (signal.editor === null) {
                    holderSilent = true;
                    armSteal();
                } else {
                    holderSilent = false;
                    clearSteal();
                }
                return;
            case 'reload':
                reloading = signal.active;
                if (reloading) {
                    if (state === 'editable') setState('catching-up');
                    return;
                }
                if (state === 'catching-up' && claimed && !entering && request?.granted) {
                    if (mayHold()) setState('editable');
                    else release();
                }
                return;
            }
        },
        attachWindow,
        dispose
    };
    attachWindow(options.window);
    return gate;
}

/* --- VM ごとの門（sync が作り、share と Plus Editor の `attachWindow` が引く） --- */

const gates = new WeakMap<object, EditGate>();
const pendingWindows = new WeakMap<object, Map<GateWindow, () => void>>();

/**
 * Registers the gate of `vm` (the sync makes it per shared project). Windows attached before it join it.
 * Returns the unregister.
 */
export function bindEditGate(vm: object, gate: EditGate): () => void {
    gates.set(vm, gate);
    const waiting = pendingWindows.get(vm);
    if (waiting) {
        for (const [window, detach] of [...waiting]) {
            const inner = gate.attachWindow(window);
            waiting.set(window, () => {
                inner();
                detach();
            });
        }
    }
    return () => {
        if (gates.get(vm) === gate) gates.delete(vm);
    };
}

/** The gate of `vm`, when the sync made one. */
export function editGateOf(vm: object): EditGate | undefined {
    return gates.get(vm);
}

/**
 * Puts a window the tab opened into the unit of `vm` (windows' `onWindow`, 10.13): into the gate now, and into
 * every gate bound later while the window stays. Returns the detach, for when it closes.
 */
export function attachEditWindow(vm: object, window: GateWindow): () => void {
    let windows = pendingWindows.get(vm);
    if (!windows) {
        windows = new Map();
        pendingWindows.set(vm, windows);
    }
    const unit = windows;
    const gate = gates.get(vm);
    const fromGate = gate ? gate.attachWindow(window) : () => {};
    let done = false;
    const forget = () => {
        if (done) return;
        done = true;
        unit.delete(window);
    };
    unit.set(window, () => {
        fromGate();
        forget();
    });
    return () => unit.get(window)?.() ?? forget();
}

export interface VmEditGateOptions {
    /** The tab's own window. */
    window: GateWindow;
    catchUp(): Promise<void>;
    drain(): Promise<void>;
    endGesture(): void;
    graceMs?: number;
    stealWaitMs?: number;
    fresh?: boolean;
}

/**
 * Makes the gate of the project `key` of `vm` over the document's link (the sync calls it per shared project):
 * the clock, the Web Locks, `claimEdit`/`releaseEdit` (with the heartbeat's `editing`) and the link's state come
 * from `installWorkspaceHub`. The gate is bound to `vm` until its `dispose`. Undefined when `vm` was not installed or
 * the page has no Web Locks.
 */
export function startVmEditGate(vm: object, key: ProjectKey, options: VmEditGateOptions): EditGate | undefined {
    const hub = vmBinding(vm)?.hub;
    if (!hub?.locks) return undefined;
    const gate = createEditGate({
        ...options, key, clock: hub.clock, locks: hub.locks, hub: editGateHub(hub.link), log: hub.log
    });
    const offLink = hub.link.onState(state => gate.update({type: 'link', state}));
    const state = hub.link.state();
    if (state.kind !== 'connected') gate.update({type: 'link', state});
    const unbind = bindEditGate(vm, gate);
    const dispose = gate.dispose;
    gate.dispose = () => {
        offLink();
        unbind();
        dispose();
    };
    return gate;
}
