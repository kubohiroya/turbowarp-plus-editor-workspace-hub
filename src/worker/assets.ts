// SPDX-License-Identifier: MPL-2.0
//
// 段階2のアセット（詳細設計 6.2・10.8）。参照の数は持ち歩かず、掃除のときに、どのプロジェクトの記録の
// `assets` からも指されないアセットを消す（参照の数え直し。途中で落ちても食い違わない）。
// 今は骨組み：呼ぶと NotImplementedError を投げる（#991）。

import {notImplemented} from '../not-implemented.ts';
import type {Md5Ext} from '../types.ts';
import type {HubStorageV2} from './storage-v2.ts';

/** Deletes every stored asset no project record refers to. Returns what was deleted. */
export async function sweepAssets(storage: HubStorageV2): Promise<{deleted: Md5Ext[]}> {
    void storage;
    return notImplemented('sweepAssets');
}
