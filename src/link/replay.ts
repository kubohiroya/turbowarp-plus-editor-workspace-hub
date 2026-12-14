// SPDX-License-Identifier: MPL-2.0
//
// 届いた op を VM とブロック画面に反映する（詳細設計 10.6）。段階2の骨組み：形だけを持ち、呼ばれると
// NotImplementedError を投げる（#991）。
//
// - `state`・`spriteAdd`・`spriteDelete`・`order`・`monitor`・`setting` は VM に直接反映する（捕捉の `suppress` の中で）。
//   足りないアセットは先に受け取り、`vmModules.loadCostume`・`loadSound` で読み込む。
// - 表示中のターゲットのブロックと変数は `Blockly.Events.fromJson(e, ws).run(true)` で再生する（まとまり
//   `remote:<版>`、`recordUndo = false`）。表示していないターゲットは `target.blocks.blocklyListen(e)`。
// - `addSprite` の後は、読み直しのイベントが出切ってから（`setTimeout` 0 を2回）元の表示に戻す（落とし穴2）。
// - 変数の改名・削除は、来るはずのイベントを先に登録し、届いたら捨てる（落とし穴1）。
// - コードの別窓には `refreshExternalBlockViews(vm, targetIds)` で知らせる。

import type {AppliedBatch, AssetRecordV2, Md5Ext, Op, TargetKey} from '../types.ts';
import {notImplemented} from '../not-implemented.ts';
import type {BlocklyLike, Capture, ScratchVmLike} from './capture.ts';
import type {EditedState} from './edited-state.ts';

export interface ReplayOptions {
    vm: ScratchVmLike;
    blockly: BlocklyLike;
    capture: Pick<Capture, 'suppress'>;
    edited: EditedState;
    /** The target of this VM with `key`, or undefined (deleted, or not here yet). */
    targetOf(key: TargetKey): string | undefined;
    /** Records the key of a sprite a `spriteAdd` created here, or forgets it (`undefined`). */
    bindKey(key: TargetKey, targetId: string | undefined): void;
    /** An asset this VM's storage lacks, from the worker (`getAsset`). */
    fetchAsset(md5ext: Md5Ext): Promise<AssetRecordV2 | null>;
    /** What Plus Editor passes (10.13). */
    vmModules: {loadCostume?: unknown; loadSound?: unknown};
    /** code-views' `refreshExternalBlockViews` (10.6 step 8), when a code window may be open. */
    refreshExternalBlockViews?(vm: object, targetIds: string[]): void;
}

export interface Replay {
    /** Applies the ops of one batch, in order (the version checks are the caller's, 10.6 step 1). */
    apply(batch: AppliedBatch): Promise<void>;
    /** Applies ops with no batch around them (catching up from a log after a reload). */
    applyOps(ops: Op[], group: string): Promise<void>;
}

export function createReplay(options: ReplayOptions): Replay {
    void options;
    return notImplemented('createReplay');
}
