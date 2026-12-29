// SPDX-License-Identifier: MPL-2.0
//
// 段階2の知らせ（詳細設計 10.14）。workbench の `showNotice`（画面の下の、編集を止めない知らせ）で出す。
// 初めて出すときに読み込む。読み込めなければ、ログに残すだけにする（知らせのために編集を止めない）。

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

/** Shows `text` with workbench's `showNotice`; logs it when workbench is missing. */
export function showStage2Notice(document: Document, text: string, locale: string,
    log: (message: string, detail?: unknown) => void, timeout?: number): void {
    void loadShowNotice(log).then(show => {
        if (show) show(document, text, {locale, ...(timeout === undefined ? {} : {timeout})});
        else log(`notice: ${text}`);
    }).catch(error => log('the notice could not be shown', error));
}
