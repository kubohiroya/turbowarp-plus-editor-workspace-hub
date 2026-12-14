// SPDX-License-Identifier: MPL-2.0
//
// 段階2のアセット（詳細設計 6.2・10.8）。参照の数は持ち歩かず、掃除のときに、どのプロジェクトの記録の
// `assets` からも指されないアセットを消す（参照の数え直し。途中で落ちても食い違わない）。

import type {Md5Ext} from '../types.ts';
import type {HubStorageV2} from './storage-v2.ts';

/**
 * Deletes every stored asset no project record refers to. Returns what was deleted.
 * `keep`: assets a tab sent for ops that have not arrived yet (the hub passes the ones it received recently).
 */
export async function sweepAssets(storage: HubStorageV2, options: {keep?: ReadonlySet<Md5Ext>} = {}): Promise<{deleted: Md5Ext[]}> {
    const referred = new Set<Md5Ext>(options.keep);
    for (const record of await storage.listProjectsV2()) for (const md5ext of record.assets) referred.add(md5ext);
    const deleted: Md5Ext[] = [];
    for (const md5ext of await storage.listAssetKeys()) {
        if (referred.has(md5ext)) continue;
        if ((await storage.deleteAsset(md5ext)).ok) deleted.push(md5ext);
    }
    return {deleted};
}
