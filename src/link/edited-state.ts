// SPDX-License-Identifier: MPL-2.0
//
// 編集の結果だけの値の追跡（詳細設計 10.6・10.7、試作 spike/www/edited-state.js）と、短い形の入力の値の ID
// （試作 spike/www/primitives.js）。段階2の骨組み：形だけを持ち、呼ばれると NotImplementedError を投げる（#991）。
//
// 正本は、実行で変わった値ではなく、最後の編集の値を持つ。タブは op を通すたびにここを更新し、スナップショットと
// 最初の `shareProject` では、VM の書き出しをここの値で置き換えてから送る。

import type {Op, TargetKey} from '../types.ts';
import {notImplemented} from '../not-implemented.ts';
import type {ScratchVmLike} from './capture.ts';

export interface EditedState {
    /** Starts over from a project.json and the keys of its targets, in order. */
    reset(projectJson: string, targetKeys: TargetKey[]): void;
    /** An op this tab sent or received. */
    track(op: Op): void;
    /** `projectJson` (this VM's export) with the values of the last edit in place of what a run changed. */
    apply(projectJson: string, targetKeys: TargetKey[]): string;
}

export function createEditedState(): EditedState {
    return notImplemented('createEditedState');
}

/**
 * The project of `vm` as the canon keeps it (10.4, 10.7): `vm.toJSON(undefined, {allowOptimization: false})`, the
 * edited values, and the short form of input values rewritten as blocks with the ids this VM uses.
 */
export function canonProjectJson(vm: ScratchVmLike, edited: EditedState, targetKeys: TargetKey[]): string {
    void vm;
    void edited;
    void targetKeys;
    return notImplemented('canonProjectJson');
}

/** Rewrites the short form of input values (`[4, "10"]`) of a project as blocks, with the ids `vm` uses for them. */
export function expandPrimitives(project: {targets: unknown[]}, vm: ScratchVmLike): {targets: unknown[]} {
    void project;
    void vm;
    return notImplemented('expandPrimitives');
}
