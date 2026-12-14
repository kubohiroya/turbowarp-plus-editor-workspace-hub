// SPDX-License-Identifier: MPL-2.0
//
// 段階2の Undo（詳細設計 10.10）。ターゲットのキーごとと `__project__` のバッファ、逆向きの op、上限（各 1024 項目）。
// 1項目は、Blockly のまとまり1つ、`drag:*` 1つ、または1回の送信（まとまりのない op は `batch:<版>`）。
// ここはメモリの上の形だけを持つ。保存（`undo` ストア）と、項目を戻せるかの判定は hub-core が行う。

import type {AppliedBatch, Op, OpEvent, UndoEntry, UndoKey} from '../types.ts';

/** Entries per buffer (Q9). The pinned scratch-blocks does not keep its own limit, so the hub does. */
export const UNDO_LIMIT = 1024;

type Fields = Record<string, unknown>;

/** Swaps the values of `a` and `b`, keeping a field absent when it was absent (so inverting twice is exact). */
function swap(event: Fields, a: string, b: string): Fields {
    const out: Fields = {...event};
    delete out[a];
    delete out[b];
    if (b in event) out[a] = event[b];
    if (a in event) out[b] = event[a];
    return out;
}

/** Renames field `from` to `to`. */
function rename(event: Fields, from: string, to: string): Fields {
    const out: Fields = {...event};
    delete out[from];
    if (from in event) out[to] = event[from];
    return out;
}

function invertEvent(event: OpEvent): OpEvent {
    const fields = event as unknown as Fields;
    switch (event.type) {
    case 'create': return {...rename(fields, 'xml', 'oldXml'), type: 'delete'} as OpEvent;
    case 'delete': return {...rename(fields, 'oldXml', 'xml'), type: 'create'} as OpEvent;
    case 'change': return swap(fields, 'oldValue', 'newValue') as OpEvent;
    case 'move': {
        let out = swap(fields, 'oldParentId', 'newParentId');
        out = swap(out, 'oldInputName', 'newInputName');
        return swap(out, 'oldCoordinate', 'newCoordinate') as OpEvent;
    }
    case 'var_create': return {...event, type: 'var_delete'};
    case 'var_delete': return {...event, type: 'var_create'};
    case 'var_rename': return swap(fields, 'oldName', 'newName') as OpEvent;
    case 'spriteAdd': return {...event, type: 'spriteDelete'};
    case 'spriteDelete': return {...event, type: 'spriteAdd'};
    case 'state':
    case 'setting':
    case 'order':
    case 'monitor':
        return swap(fields, 'before', 'after') as OpEvent;
    default:
        throw new TypeError(`no inverse for op ${(event as {type?: unknown}).type}`);
    }
}

/**
 * The op that undoes `op` (10.10): create ↔ delete, var_create ↔ var_delete, spriteAdd ↔ spriteDelete;
 * change, move, var_rename, state, monitor, setting and order swap their before and after. Inverting twice gives `op`.
 */
export function invertOp(op: Op): Op {
    return {...op, event: invertEvent(op.event)};
}

/** The entry that undoes `entry`: each op inverted, in reverse order. */
export function invertEntry(entry: UndoEntry): UndoEntry {
    return {group: entry.group, ops: entry.ops.map(invertOp).reverse()};
}

/** The buffer an op is undone from. */
export const undoKeyOf = (op: Op): UndoKey => op.undoKey ?? op.target;

export interface UndoBuffers {
    /** Puts the ops of one applied send on the buffers (`op.undoKey ?? op.target`), and empties their redo. Returns the buffers it changed. */
    record(batch: AppliedBatch): UndoKey[];
    /** The entries of one buffer, oldest first. */
    buffer(undoKey: UndoKey): {undo: readonly UndoEntry[]; redo: readonly UndoEntry[]};
    /** Whether the buffer was loaded or written in this run (hub-core reads it from storage once). */
    has(undoKey: UndoKey): boolean;
    /** Replaces one buffer (read back from storage). */
    load(undoKey: UndoKey, entries: {undo: UndoEntry[]; redo: UndoEntry[]}): void;
    /** The entry the next undo (or redo) would use, without taking it. */
    peek(undoKey: UndoKey, redo: boolean): UndoEntry | undefined;
    /** Moves that entry to the other side, after its ops were applied. */
    move(undoKey: UndoKey, redo: boolean): void;
    /** Drops that entry: what it changes is gone (10.10). */
    drop(undoKey: UndoKey, redo: boolean): void;
}

export function createUndoBuffers(options: {limit?: number} = {}): UndoBuffers {
    const limit = options.limit ?? UNDO_LIMIT;
    const buffers = new Map<UndoKey, {undo: UndoEntry[]; redo: UndoEntry[]}>();
    const get = (undoKey: UndoKey) => {
        let buffer = buffers.get(undoKey);
        if (!buffer) buffers.set(undoKey, buffer = {undo: [], redo: []});
        return buffer;
    };
    const trim = (entries: UndoEntry[]) => {
        if (entries.length > limit) entries.splice(0, entries.length - limit);
    };
    return {
        record(batch) {
            const changed = new Set<UndoKey>();
            for (const op of batch.ops) {
                const undoKey = undoKeyOf(op);
                const buffer = get(undoKey);
                if (!changed.has(undoKey)) {
                    buffer.redo = [];
                    changed.add(undoKey);
                }
                // まとまりのない op は、送信ごとに1項目。同じまとまりは、送信をまたいでも1項目にする。
                const group = op.event.group ?? `batch:${batch.version}`;
                const last = buffer.undo.at(-1);
                if (last && last.group === group) {
                    last.ops.push(op);
                } else {
                    buffer.undo.push({group, ops: [op]});
                    trim(buffer.undo);
                }
            }
            return [...changed];
        },
        buffer(undoKey) {
            const buffer = buffers.get(undoKey);
            return buffer ? {undo: buffer.undo, redo: buffer.redo} : {undo: [], redo: []};
        },
        has: undoKey => buffers.has(undoKey),
        load(undoKey, entries) {
            buffers.set(undoKey, {undo: [...entries.undo], redo: [...entries.redo]});
        },
        peek(undoKey, redo) {
            const buffer = buffers.get(undoKey);
            return (redo ? buffer?.redo : buffer?.undo)?.at(-1);
        },
        move(undoKey, redo) {
            const buffer = get(undoKey);
            const entry = (redo ? buffer.redo : buffer.undo).pop();
            if (!entry) return;
            const other = redo ? buffer.undo : buffer.redo;
            other.push(entry);
            trim(other);
        },
        drop(undoKey, redo) {
            const buffer = get(undoKey);
            (redo ? buffer.redo : buffer.undo).pop();
        }
    };
}
