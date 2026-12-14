// SPDX-License-Identifier: MPL-2.0
//
// 作業コピーを戻すかの確認（詳細設計 10.4・10.14、D2）。段階1の競合と同じ family のダイアログ（windows の
// `confirmDialog`、workbench の `withoutWaitCursor` の中）で出す。
// 「戻す」を既定（取り消しの側のボタン）にし、「ファイルの内容で開く」を確定の側に置く。`confirmDialog` は
// 取り消し・×・Esc を false で返すので、閉じただけなら「戻す」になる（変更を失わない側、SU-04）。
// 骨組み：実装まで NotImplementedError を投げる（#991）。

import type {ConflictDialogDeps} from './conflict-dialog.ts';
import {notImplemented} from '../not-implemented.ts';

export type RestoreChoice = 'restore' | 'open-file';

export interface RestoreDialogOptions {
    /** When the working copy last changed; null when unknown. */
    changedAt: number | null;
    locale: string;
    /** The family's dialog and wait cursor; loaded on first use when omitted (as the conflict dialog). */
    deps?: ConflictDialogDeps;
}

export async function askRestoreWorkingCopy(document: Document, options: RestoreDialogOptions): Promise<RestoreChoice> {
    return notImplemented(`askRestoreWorkingCopy(${options.locale})`);
}
