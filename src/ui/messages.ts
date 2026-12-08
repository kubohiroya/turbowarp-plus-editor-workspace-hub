// SPDX-License-Identifier: MPL-2.0
//
// 保存の競合のダイアログの文言（詳細設計 4.5、ja・en）。利用者に見せる文言はここだけに置く
// （Plus Editor の `site/` には書かない）。hub の `message` は記録用の英語で、ここでは使わない。

import type {SaveConflictDetail} from '../types.ts';

/** The cases of 4.5. `aborted-before-write`: `assertCurrent` found another tab's save. */
export type ConflictCase =
    | {code: 'save-conflict'; detail?: SaveConflictDetail}
    | {code: 'target-open-elsewhere'; detail?: SaveConflictDetail}
    | {code: 'save-busy'}
    | {code: 'aborted-before-write'};

export interface ConflictWording {
    title: string;
    message: string;
    /** The button that overwrites ('上書きして保存'); absent for the cases with one button. */
    overwriteLabel?: string;
    /** The default button: 'don't save' for the two-choice cases, 'close' otherwise. */
    cancelLabel: string;
    /** The accessible name of the ×. */
    closeLabel: string;
}

type Language = 'ja' | 'en';

const language = (locale: string): Language => String(locale).toLowerCase().startsWith('ja') ? 'ja' : 'en';

const words = {
    ja: {
        conflictTitle: '保存の競合',
        busyTitle: '保存できません',
        stoppedTitle: '保存をやめました',
        dontSave: '保存しない',
        overwrite: '上書きして保存',
        close: '閉じる',
        conflict: (who: string, when: string) =>
            `別のタブ${who}が、このファイルに新しい内容を保存しています${when}。このまま保存すると、その内容が失われます。`,
        openElsewhere: (who: string) =>
            `このファイルは別のタブ${who}で開いています。このまま保存すると、そのタブで開いている内容を上書きします。`,
        busy: '別のタブがこのファイルを保存しています。保存が終わってから、もう一度保存してください。',
        stopped: '別のタブが保存したため、保存をやめました。',
        who: (title: string) => `（${title}）`,
        when: (time: string) => `（${time}）`
    },
    en: {
        conflictTitle: 'Save conflict',
        busyTitle: 'Cannot save now',
        stoppedTitle: 'Save stopped',
        dontSave: "Don't save",
        overwrite: 'Overwrite and save',
        close: 'Close',
        conflict: (who: string, when: string) =>
            `Another tab${who} saved newer content to this file${when}. If you save now, that content will be lost.`,
        openElsewhere: (who: string) =>
            `This file is open in another tab${who}. If you save now, you will overwrite what that tab has open.`,
        busy: 'Another tab is saving this file. Save again once it has finished.',
        stopped: 'Another tab saved this file, so this save was stopped.',
        who: (title: string) => ` ("${title}")`,
        when: (time: string) => ` at ${time}`
    }
} as const;

/** The locales the package words: 'ja' and 'en'. Others fall back to 'en'. */
export function conflictWording(conflict: ConflictCase, locale: string): ConflictWording {
    const lang = language(locale);
    const w = words[lang];
    switch (conflict.code) {
    case 'save-conflict':
    case 'target-open-elsewhere': {
        const detail = conflict.detail;
        const who = detail?.savedTitle ? w.who(detail.savedTitle) : '';
        const message = conflict.code === 'save-conflict'
            ? w.conflict(who, detail && detail.savedAt > 0 ? w.when(formatSavedAt(detail.savedAt, locale)) : '')
            : w.openElsewhere(who);
        return {title: w.conflictTitle, message, overwriteLabel: w.overwrite, cancelLabel: w.dontSave, closeLabel: w.close};
    }
    case 'save-busy':
        return {title: w.busyTitle, message: w.busy, cancelLabel: w.close, closeLabel: w.close};
    case 'aborted-before-write':
        return {title: w.stoppedTitle, message: w.stopped, cancelLabel: w.close, closeLabel: w.close};
    }
}

/** How the time of the other tab's save appears in the message. */
export function formatSavedAt(at: number, locale: string): string {
    const lang = language(locale);
    try {
        return new Intl.DateTimeFormat(lang === 'ja' ? 'ja-JP' : 'en-US', {
            month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
        }).format(new Date(at));
    } catch {
        return new Date(at).toISOString();
    }
}
