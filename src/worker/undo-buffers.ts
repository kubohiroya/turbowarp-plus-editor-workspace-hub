// SPDX-License-Identifier: MPL-2.0
//
// 段階2の Undo（詳細設計 10.10）。ターゲットのキーごとと `__project__` のバッファ、逆向きの op、上限（各 1024 項目）。
// 1項目は、Blockly のまとまり1つ、`drag:*` 1つ、または1回の送信（まとまりのない op は `batch:<版>`）。
// 今は骨組み：呼ぶと NotImplementedError を投げる（#991）。

import {notImplemented} from '../not-implemented.ts';
import type {AppliedBatch, Op, UndoEntry, UndoKey} from '../types.ts';

/** Entries per buffer (Q9). The pinned scratch-blocks does not keep its own limit, so the hub does. */
export const UNDO_LIMIT = 1024;

/**
 * The op that undoes `op` (10.10): create ↔ delete, var_create ↔ var_delete, spriteAdd ↔ spriteDelete;
 * change, move, var_rename, state, monitor, setting and order swap their before and after. Inverting twice gives `op`.
 */
export function invertOp(op: Op): Op {
    void op;
    return notImplemented('invertOp');
}

/** The entry that undoes `entry`: each op inverted, in reverse order. */
export function invertEntry(entry: UndoEntry): UndoEntry {
    void entry;
    return notImplemented('invertEntry');
}

export interface UndoBuffers {
    /** Puts the ops of one applied send on the buffers (`op.undoKey ?? op.target`), and empties their redo. */
    record(batch: AppliedBatch): void;
    /** The entries of one buffer, oldest first. */
    buffer(undoKey: UndoKey): {undo: readonly UndoEntry[]; redo: readonly UndoEntry[]};
}

export function createUndoBuffers(options: {limit?: number} = {}): UndoBuffers {
    void options;
    return notImplemented('createUndoBuffers');
}
