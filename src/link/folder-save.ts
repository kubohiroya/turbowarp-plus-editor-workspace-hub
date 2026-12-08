// SPDX-License-Identifier: MPL-2.0
//
// 作品フォルダの保存の調停（詳細設計 4.6）。project-folder の `saveWithLock` を包む。
// 保存の結果の `status` が 'saved' なら確定、'unchanged' か例外なら中止する。
// `saveWithLock` は VM を受け取らないので、文書（既定は `globalThis.document`）のプロジェクトの記録を使う。
// 段階1の骨組み：形だけで、呼ぶと NotImplementedError を投げる（#990）。

import type {SaveWithLock} from '../types.ts';
import {notImplemented} from '../not-implemented.ts';

/** What project-folder's save resolves with; only `status` is read. */
export interface FolderSaveResult {
    status: 'saved' | 'unchanged' | string;
}

export function withFolderSaveArbitration(inner?: SaveWithLock, options?: {document?: Document}): SaveWithLock {
    return notImplemented('withFolderSaveArbitration');
}
