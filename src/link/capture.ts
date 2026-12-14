// SPDX-License-Identifier: MPL-2.0
//
// 編集から op を作る（詳細設計 10.5）。段階2の骨組み：形だけを持ち、呼ばれると NotImplementedError を投げる（#991）。
//
// - ブロックと変数：ターゲットごとの `blocks.blocklyListen` を、この VM のターゲットで包む（ブロック画面と
//   コードの別窓の両方が通る）。`vm.blockListener` は置き換えない。
// - 送らないもの：UI とドラッグ中のイベント、`remote:*`（反映中）と `rebuild:*`（読み直し）のまとまり、
//   編集の権利がない間のイベント。`rebuild:*` は `vm.prependListener('workspaceUpdate', …)` で付ける。
// - ブロック以外：VM の公開メソッドとターゲットの `setCostume` を、この VM のインスタンスで包み、前後の差分を
//   `state` などにする。スレッドの実行中の `setCostume`・`setVariableValue`・モニターは送らない（Q10）。

import type {AssetRecordV2, BlockEvent, Op, TabId, TargetKey, TargetState, VariableEvent} from '../types.ts';
import {notImplemented} from '../not-implemented.ts';

/** Blockly event groups the hub gives meaning to (10.5, 10.6). */
export const REMOTE_GROUP = 'remote:';
export const REBUILD_GROUP = 'rebuild:';
export const DRAG_GROUP = 'drag:';

/** The scratch-vm the GUI made (the pinned Plus fork). Only what the hub touches; the rest is left as is. */
export interface ScratchVmLike {
    runtime: object;
    editingTarget?: object | null;
    [member: string]: unknown;
}

/** The global `Blockly` of scratch-blocks (what `getBlockly()` resolves to). */
export interface BlocklyLike {
    Events: object;
    Xml: object;
    [member: string]: unknown;
}

/** A Blockly event as the change listener gets it (`toJson()` and the old values undo needs). */
export interface BlocklyEventLike {
    type: string;
    group?: string;
    isUiEvent?: boolean;
    toJson(): Record<string, unknown>;
    [member: string]: unknown;
}

export interface CaptureOptions {
    vm: ScratchVmLike;
    blockly: BlocklyLike;
    tabId: TabId;
    /** The stable key of a target of this VM (10.7); undefined for a clone or a target not yet keyed. */
    keyOf(targetId: string): TargetKey | undefined;
    /** Gives a sprite this tab added a new key `s:<tab>:<n>` and records it. */
    addKey(targetId: string): TargetKey;
    /** True while this tab may send edits (`editable`, and `releasing` for what was already under way). */
    mayCapture(): boolean;
    /** One op, with the assets it uses that are new (sent before the op, 10.8). */
    emit(op: Op, assets: AssetRecordV2[]): void;
}

export interface Capture {
    /** Runs `apply` as a replay (`remote:*`): nothing it does to the VM or the workspace is captured. */
    suppress<T>(apply: () => T): T;
    /** True inside `suppress`. */
    readonly suppressed: boolean;
    /** Ends a drag that is under way (the edit gate stops input, 10.9): its `state` op is emitted now. */
    endDrag(): void;
    /** Puts the wrapped methods and listeners back. */
    dispose(): void;
}

/** Wraps the VM's methods and block listeners of `options.vm` (10.5). */
export function attachCapture(options: CaptureOptions): Capture {
    void options;
    return notImplemented('attachCapture');
}

/** `toJson()` of a block or variable event plus what undo needs (`oldValue`, `oldParentId`…, `oldXml`). */
export function serializeBlockEvent(event: BlocklyEventLike, blockly: BlocklyLike): BlockEvent | VariableEvent | null {
    void event;
    void blockly;
    return notImplemented('serializeBlockEvent');
}

/** The edit-set values of a target (`TargetState`), to diff before and after a wrapped call. */
export function targetStateOf(target: object, fields?: (keyof TargetState)[]): TargetState {
    void target;
    void fields;
    return notImplemented('targetStateOf');
}
