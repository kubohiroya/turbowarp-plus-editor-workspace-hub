// SPDX-License-Identifier: MPL-2.0
//
// 保存の競合のダイアログ（詳細設計 4.5）。family の windows の `confirmDialog` を、
// workbench の `withoutWaitCursor` の中で出す（保存は待ちカーソルの中で呼ばれる）。
// 依存は引数で受ける。既定は windows・workbench の実物で、初めてダイアログを出すときに読み込む
// （どちらも Plus Editor が既に持つ任意の peer 依存。読み込めなければ、ブラウザーの confirm・alert で同じ文言を出す）。

import type {ConflictCase} from './messages.ts';
import {conflictWording} from './messages.ts';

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
export async function showConflictDialog(document: Document, conflict: ConflictCase,
    options: {locale: string; deps?: ConflictDialogDeps}): Promise<ConflictChoice> {
    const wording = conflictWording(conflict, options.locale);
    const deps = options.deps ?? await defaultDialogDeps();
    if (wording.overwriteLabel) {
        const overwrite = await deps.withoutWaitCursor(document, () => deps.confirmDialog(document, {
            title: wording.title, message: wording.message, confirmLabel: wording.overwriteLabel!,
            cancelLabel: wording.cancelLabel, closeLabel: wording.closeLabel, destructive: true
        }));
        return overwrite ? 'overwrite' : 'cancel';
    }
    await deps.withoutWaitCursor(document, () => deps.noticeDialog(document, {
        title: wording.title, message: wording.message, closeLabel: wording.closeLabel
    }));
    return 'cancel';
}

let defaults: Promise<ConflictDialogDeps> | undefined;

/** The family's dialog frame and wait cursor, loaded on first use; the browser's own dialogs if they are missing. */
export function defaultDialogDeps(): Promise<ConflictDialogDeps> {
    defaults ??= loadFamilyDeps().catch(() => browserDialogDeps);
    return defaults;
}

async function loadFamilyDeps(): Promise<ConflictDialogDeps> {
    const [windows, busyCursor] = await Promise.all([
        import('@kubohiroya/turbowarp-plus-editor-windows'),
        import('@kubohiroya/turbowarp-plus-editor-workbench/busy-cursor')
    ]);
    return {
        confirmDialog: windows.confirmDialog,
        noticeDialog: (document, options) => new Promise<void>(resolve => {
            const frame = windows.createPlusDialog(document, {title: options.title, closeLabel: options.closeLabel, size: 'small'});
            const message = document.createElement('p');
            message.className = 'tw-plus-dialog__message';
            message.textContent = options.message;
            const close = document.createElement('button');
            close.type = 'button';
            close.textContent = options.closeLabel;
            windows.dialogAction(close, 'cancel');
            close.addEventListener('click', () => frame.close());
            frame.body.append(message);
            frame.actions(close);
            frame.dialog.addEventListener('close', () => {
                frame.dialog.remove();
                resolve();
            }, {once: true});
            frame.showModal();
            close.focus();
        }),
        withoutWaitCursor: busyCursor.withoutWaitCursor
    };
}

const browserDialogDeps: ConflictDialogDeps = {
    async confirmDialog(document, options) {
        return document.defaultView?.confirm(`${options.title}\n\n${options.message}`) ?? false;
    },
    async noticeDialog(document, options) {
        document.defaultView?.alert(`${options.title}\n\n${options.message}`);
    },
    async withoutWaitCursor<T>(_document: Document | undefined, ask: () => T): Promise<Awaited<T>> {
        return await ask();
    }
};
