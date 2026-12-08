// SPDX-License-Identifier: MPL-2.0
//
// The few declarations of the optional peer dependencies the conflict dialog loads on first use (conflict-dialog.ts).
// They are not installed here: Plus Editor has them. These match @kubohiroya/turbowarp-plus-editor-windows 0.3 and
// @kubohiroya/turbowarp-plus-editor-workbench's busy-cursor.

declare module '@kubohiroya/turbowarp-plus-editor-windows' {
    export interface PlusDialog {
        dialog: HTMLDialogElement;
        body: HTMLDivElement;
        actions(...buttons: HTMLButtonElement[]): HTMLDivElement;
        showModal(): void;
        close(): void;
    }
    export function confirmDialog(document: Document, options: {
        title: string; message: string; confirmLabel: string; cancelLabel: string; closeLabel: string; destructive?: boolean;
    }): Promise<boolean>;
    export function createPlusDialog(document: Document, options: {
        title: string; closeLabel?: string; size?: 'small' | 'medium' | 'large' | 'full'; dismissible?: boolean;
    }): PlusDialog;
    export function dialogAction(button: HTMLButtonElement, action: 'cancel' | 'confirm' | 'delete' | 'close'): HTMLButtonElement;
}

declare module '@kubohiroya/turbowarp-plus-editor-workbench/busy-cursor' {
    export function withoutWaitCursor<T>(document: Document | undefined, ask: () => T): Promise<Awaited<T>>;
}
