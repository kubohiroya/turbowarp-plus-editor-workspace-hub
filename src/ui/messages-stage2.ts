// SPDX-License-Identifier: MPL-2.0
//
// 段階2の文言（詳細設計 10.14、ja・en）。利用者に見せる文言はここだけに置く（Plus Editor の `site/` には書かない）。
// 帯の3つの状態、知らせ（後から開いたタブ・大きすぎる）、作業コピーを戻すかの確認。

import type {CommandRefusal} from '../types.ts';
import type {Work, WorkEnd} from '../link/co-creation.ts';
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

/* --- co-creation: waiting for the host, and what came of it --- */

export type WaitCase = 'waiting' | 'sending' | 'receiving' | 'paused';
interface WorkNames {name: string; to: string; kind: string}
interface CoWords {
    wait: Record<WaitCase, string>;
    kinds: Record<string, string>;
    /** Shown to a guest, whose screen changes only after the host's answer. */
    done: Partial<Record<Work['what'], (names: WorkNames) => string>>;
    failed: Record<Work['what'], (names: WorkNames) => string>;
    why: Record<CommandRefusal, string>;
}
const CO_WORDS: Record<'ja' | 'en', CoWords> = {
    ja: {
        wait: {
            waiting: 'ホストの返事を待っています…',
            sending: '絵や音を送っています…',
            receiving: 'ホストの作品を受け取っています…',
            paused: '接続が切れています。つながったら続けます'
        },
        kinds: {'': '変数', list: 'リスト', broadcast_msg: 'メッセージ'},
        done: {
            rename: ({name, to}) => `「${name}」の名前を「${to}」に変えました。`,
            delete: ({name}) => `「${name}」を削除しました。`,
            renameVariable: ({name, to, kind}) => `${kind}「${name}」の名前を「${to}」に変えました。`,
            deleteVariable: ({name, kind}) => `${kind}「${name}」を削除しました。`
        },
        failed: {
            add: () => 'スプライトを追加できませんでした。',
            copy: ({name}) => `「${name}」を複製できませんでした。`,
            rename: ({name}) => `「${name}」の名前を変えられませんでした。`,
            delete: ({name}) => `「${name}」を削除できませんでした。`,
            move: ({name}) => `「${name}」を並べ替えられませんでした。`,
            front: ({name}) => `「${name}」を手前に出せませんでした。`,
            setting: () => '設定を変えられませんでした。',
            monitor: () => 'ステージの表示を変えられませんでした。',
            undo: () => '元に戻す・やり直す操作ができませんでした。',
            name: ({name, kind}) => `${kind}に「${name}」という名前を付けられませんでした。`,
            renameVariable: ({name, kind}) => `${kind}「${name}」の名前を変えられませんでした。`,
            deleteVariable: ({name, kind}) => `${kind}「${name}」を削除できませんでした。`,
            addVariable: ({name, kind}) => `${kind}「${name}」をステージに追加できませんでした。`,
            join: () => 'ホストの作品を受け取れませんでした。'
        },
        why: {
            version: '2台のエディターの版が違います。どちらのページも開き直してから、もう一度つないでください。',
            full: 'この作品には、もう入れません。人数がいっぱいか、2台のエディターの版が違います。',
            unsaved: 'このタブの作品には変更があります。新しい作品を開いてから、もう一度つないでください。',
            offline: 'ホストとつながっていません。',
            'not-owner': 'ほかの人が担当しています。',
            'other-newer': 'その後にほかの人が変更しています。',
            gone: 'すでに削除されています。',
            'name-used': '同じ名前がすでに使われています。',
            'in-use': 'ほかの人のスプライトで使われています。'
        }
    },
    en: {
        wait: {
            waiting: 'Waiting for the host…',
            sending: 'Sending images and sounds…',
            receiving: "Receiving the host's project…",
            paused: 'Disconnected. This continues when the connection is back'
        },
        kinds: {'': 'variable', list: 'list', broadcast_msg: 'message'},
        done: {
            rename: ({name, to}) => `Renamed “${name}” to “${to}”.`,
            delete: ({name}) => `Deleted “${name}”.`,
            renameVariable: ({name, to, kind}) => `Renamed the ${kind} “${name}” to “${to}”.`,
            deleteVariable: ({name, kind}) => `Deleted the ${kind} “${name}”.`
        },
        failed: {
            add: () => 'Could not add the sprite.',
            copy: ({name}) => `Could not duplicate “${name}”.`,
            rename: ({name}) => `Could not rename “${name}”.`,
            delete: ({name}) => `Could not delete “${name}”.`,
            move: ({name}) => `Could not move “${name}”.`,
            front: ({name}) => `Could not bring “${name}” to the front.`,
            setting: () => 'Could not change the setting.',
            monitor: () => 'Could not change what the stage shows.',
            undo: () => 'Could not undo or redo.',
            name: ({name, kind}) => `Could not name the ${kind} “${name}”.`,
            renameVariable: ({name, kind}) => `Could not rename the ${kind} “${name}”.`,
            deleteVariable: ({name, kind}) => `Could not delete the ${kind} “${name}”.`,
            addVariable: ({name, kind}) => `Could not add the ${kind} “${name}” to the stage.`,
            join: () => "Could not receive the host's project."
        },
        why: {
            version: 'The two editors are of different versions. Reload both pages, then connect again.',
            full: 'You cannot join this project now: it has no place for more people, or the two editors are of different versions.',
            unsaved: 'The project in this tab has changes. Open a new project, then connect again.',
            offline: 'You are not connected to the host.',
            'not-owner': 'Somebody else is working on it.',
            'other-newer': 'Somebody else has changed it since.',
            gone: 'It has already been deleted.',
            'name-used': 'The name is already used.',
            'in-use': "Somebody else's sprites use it."
        }
    }
};

export const waitWording = (kind: WaitCase, locale: string): string => CO_WORDS[language(locale)].wait[kind];

/** The snackbar's text; undefined when the screen itself shows the result. */
export function resultWording(work: Work, end: WorkEnd, locale: string): string | undefined {
    const words = CO_WORDS[language(locale)];
    const names = {name: work.name ?? '', to: ('done' in end && end.name) || work.to || '', kind: words.kinds[work.varType ?? ''] ?? words.kinds['']};
    if ('done' in end) return words.done[work.what]?.(names);
    return words.failed[work.what](names) + (language(locale) === 'en' ? ' ' : '') + words.why[end.refused];
}
