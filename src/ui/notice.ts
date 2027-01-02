// SPDX-License-Identifier: MPL-2.0
//
// 段階2の知らせ（詳細設計 10.14）。workbench の `showNotice`（画面の下の、編集を止めない知らせ）で出す。
// 初めて出すときに読み込む。読み込めなければ、ログに残すだけにする（知らせのために編集を止めない）。

import type {DocumentHub} from '../link/context.ts';

type Feedback = Pick<DocumentHub, 'document' | 'getLocale' | 'feedback' | 'log'>;

type ShowNotice = (document: Document, text: string, options: {locale: string; timeout?: number}) => unknown;

let loading: Promise<ShowNotice | null> | undefined;

function loadShowNotice(log: (message: string, detail?: unknown) => void): Promise<ShowNotice | null> {
    loading ??= import('@kubohiroya/turbowarp-plus-editor-workbench/project-notice')
        .then(module => module.showNotice as ShowNotice, error => {
            log('workbench showNotice is not available; notices go to the log', error);
            return null;
        });
    return loading;
}

/** Share sessions and room commands use the current document's callbacks. */
export async function showStage2Notice(hub: Feedback, text: string, timeout?: number): Promise<void> {
    try {
        if (hub.feedback?.notice) {
            await hub.feedback.notice(text, timeout);
            return;
        }
        const show = await loadShowNotice(hub.log);
        if (show) show(hub.document, text, {locale: hub.getLocale(), ...(timeout === undefined ? {} : {timeout})});
        else hub.log(`notice: ${text}`);
    } catch (error) {
        hub.log('the notice could not be shown', error);
    }
}

export async function showWaitCursor(hub: Feedback, until: Promise<void>): Promise<void> {
    try {
        if (hub.feedback?.waitCursor) {
            await hub.feedback.waitCursor(until);
            return;
        }
        const {withWaitCursor} = await import('@kubohiroya/turbowarp-plus-editor-workbench/busy-cursor');
        await withWaitCursor([hub.document], () => until);
    } catch (error) {
        hub.log('the wait cursor could not be shown', error);
    }
}
