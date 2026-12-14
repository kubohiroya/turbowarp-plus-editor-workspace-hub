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
// - 解放：前面でなくなったら入力を止め、`endGesture` でドラッグを終え、`drain`（送り途中の op とアセットの答え）を
//   待ってから `releaseEdit` し、ロックを放す（releasing → idle）。
// - 門：権利がない間は、まとまりの各窓で、入力（`BLOCKED_INPUT_EVENTS`）を捕捉の段階で止め、ページに届けない。
//   前面にするためのクリックも止める（D3）。
// - 持ち主が応答しない（D4）：Worker が持ち主を外した（`editor` が null）うえで `stealWaitMs`（5秒）以上待ったら、
//   `steal: true` でロックを取り、`claimEdit(key, {steal: true})` する。取られた側はロックの約束が拒まれたら `catchUp` で合わせる。
// - Worker を失った：`reconnecting` で入力を止める。つなぎ直したら catching-up から入り直す。
// - 正本の読み込み直し（10.4、`reload`）の間も catching-up として入力を止める。
//
// 骨組み：実装まで NotImplementedError を投げる（#991）。

import type {EditGateState, HubResult, LinkState, ProjectKey, TabId} from '../types.ts';
import type {HubClock} from '../worker/hub-core.ts';
import {notImplemented} from '../not-implemented.ts';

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

/** Web Locks as the gate uses them: an exclusive lock, cancellable while waiting, and `steal` (D4). */
export interface EditGateLocks {
    request<T>(name: string, options: {signal?: AbortSignal; steal?: boolean}, callback: (lock: unknown) => T | Promise<T>): Promise<T>;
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
    /** No window of the unit in front for this long: not in front. Default 50. */
    graceMs?: number;
    /** Waiting this long while the Worker reports no live editor: take the lock with `steal`. Default 5000. */
    stealWaitMs?: number;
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
    onState(listener: (state: EditGateState) => void): () => void;
    update(signal: EditGateSignal): void;
    /** Puts a window the tab opened into the unit (windows' `onWindow`, 10.13). Returns the detach, for when it closes. */
    attachWindow(window: GateWindow): () => void;
    /** Stops listening, lets the lock go and lets input through (the page ends, or the project closes). */
    dispose(): void;
}

export function createEditGate(options: EditGateOptions): EditGate {
    return notImplemented(`createEditGate(${options.key})`);
}
