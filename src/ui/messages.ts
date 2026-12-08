// SPDX-License-Identifier: MPL-2.0
//
// 保存の競合のダイアログの文言（詳細設計 4.5、ja・en）。利用者に見せる文言はここだけに置く
// （Plus Editor の `site/` には書かない）。hub の `message` は記録用の英語で、ここでは使わない。
// 段階1の骨組み：形だけで、呼ぶと NotImplementedError を投げる（#990）。

import type {SaveConflictDetail} from '../types.ts';
import {notImplemented} from '../not-implemented.ts';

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

/** The locales the package words: 'ja' and 'en'. Others fall back to 'en'. */
export function conflictWording(conflict: ConflictCase, locale: string): ConflictWording {
    return notImplemented('conflictWording');
}

/** How the time of the other tab's save appears in the message. */
export function formatSavedAt(at: number, locale: string): string {
    return notImplemented('formatSavedAt');
}
