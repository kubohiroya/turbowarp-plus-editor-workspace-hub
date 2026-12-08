// SPDX-License-Identifier: MPL-2.0
//
// 保存の競合のダイアログ（詳細設計 4.5）。family の windows の `confirmDialog` を、
// workbench の `withoutWaitCursor` の中で出す（保存は待ちカーソルの中で呼ばれる）。
// 依存は引数で受ける。既定は windows・workbench の実物（実装のときに依存に足す）。
// 段階1の骨組み：形だけで、呼ぶと NotImplementedError を投げる（#990）。

import type {ConflictCase} from './messages.ts';
import {notImplemented} from '../not-implemented.ts';

/** `@kubohiroya/turbowarp-plus-editor-windows` (0.3) `ConfirmDialogOptions`. */
export interface ConfirmDialogOptions {
    title: string;
    message: string;
    confirmLabel: string;
    cancelLabel: string;
    closeLabel: string;
    destructive?: boolean;
}

export interface ConflictDialogDeps {
    /** windows' `confirmDialog`: true only for the confirm button; cancel, × and Esc resolve false. */
    confirmDialog(document: Document, options: ConfirmDialogOptions): Promise<boolean>;
    /** A dialog with one button (built on windows' `createPlusDialog`). */
    noticeDialog(document: Document, options: {title: string; message: string; closeLabel: string}): Promise<void>;
    /** workbench's `withoutWaitCursor`. */
    withoutWaitCursor<T>(document: Document | undefined, ask: () => T): Promise<Awaited<T>>;
}

export type ConflictChoice = 'overwrite' | 'cancel';

/** Shows the dialog of `conflict`. The one-button cases always resolve 'cancel'. */
export function showConflictDialog(document: Document, conflict: ConflictCase,
    options: {locale: string; deps?: ConflictDialogDeps}): Promise<ConflictChoice> {
    return Promise.resolve().then(() => notImplemented('showConflictDialog'));
}
