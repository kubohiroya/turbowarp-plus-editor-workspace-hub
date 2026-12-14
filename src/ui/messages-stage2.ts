// SPDX-License-Identifier: MPL-2.0
//
// 段階2の文言（詳細設計 10.14、ja・en）。利用者に見せる文言はここだけに置く（Plus Editor の `site/` には書かない）。
// 帯の3つの状態、知らせ（後から開いたタブ・大きすぎる）、作業コピーを戻すかの確認。

import {formatSavedAt} from './messages.ts';

/** The three states of the band over the block area and the stage (10.14). */
export type BandCase = 'not-editor' | 'catching-up' | 'reconnecting';
/** The notices shown once through workbench's `showNotice`. */
export type NoticeCase = 'joined' | 'too-large';

/** The restore question (D2): "restore" is the default button; Esc and × mean the same (SU-04). */
export interface RestoreWording {
    title: string;
    message: string;
    restoreLabel: string;
    openFileLabel: string;
    /** The accessible name of the ×. */
    closeLabel: string;
}

/** The wording of 10.14. `restore` takes the time of the working copy as `formatSavedAt` writes it. */
export const STAGE2_WORDS = {
    ja: {
        band: {
            'not-editor': '別のタブで編集中です。クリックすると、このタブで編集します',
            'catching-up': 'ほかのタブの変更を反映しています…',
            reconnecting: '接続し直しています。少しの間、編集できません'
        },
        notice: {
            joined: 'このプロジェクトは別のタブでも開いています。変更は自動で同期されます',
            'too-large': 'このプロジェクトは大きいため、ほかのタブと同期しません'
        },
        restoreTitle: '保存していない変更',
        restore: (when: string) => `保存していない変更が残っています（${when}）。変更を戻しますか？`,
        restoreUndated: '保存していない変更が残っています。変更を戻しますか？',
        restoreLabel: '戻す',
        openFileLabel: 'ファイルの内容で開く',
        close: '閉じる'
    },
    en: {
        band: {
            'not-editor': 'This project is being edited in another tab. Click to edit it in this tab',
            'catching-up': 'Applying the changes from other tabs…',
            reconnecting: 'Reconnecting. You cannot edit for a moment'
        },
        notice: {
            joined: 'This project is also open in another tab. Changes are synced automatically',
            'too-large': 'This project is too large to sync with other tabs'
        },
        restoreTitle: 'Unsaved changes',
        restore: (when: string) => `Unsaved changes remain (${when}). Restore them?`,
        restoreUndated: 'Unsaved changes remain. Restore them?',
        restoreLabel: 'Restore',
        openFileLabel: "Open the file's content",
        close: 'Close'
    }
} as const;

const language = (locale: string): 'ja' | 'en' => String(locale).toLowerCase().startsWith('ja') ? 'ja' : 'en';

/** The band's text in `locale` ('ja', else 'en'). */
export function bandWording(band: BandCase, locale: string): string {
    return STAGE2_WORDS[language(locale)].band[band];
}

/** The notice's text in `locale`. */
export function noticeWording(notice: NoticeCase, locale: string): string {
    return STAGE2_WORDS[language(locale)].notice[notice];
}

/** The restore question. `changedAt`: when the working copy last changed; null when the hub did not say. */
export function restoreWording(changedAt: number | null, locale: string): RestoreWording {
    const w = STAGE2_WORDS[language(locale)];
    return {
        title: w.restoreTitle,
        message: changedAt === null ? w.restoreUndated : w.restore(formatSavedAt(changedAt, locale)),
        restoreLabel: w.restoreLabel,
        openFileLabel: w.openFileLabel,
        closeLabel: w.close
    };
}
