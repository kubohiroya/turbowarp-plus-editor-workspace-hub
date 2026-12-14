// SPDX-License-Identifier: MPL-2.0
//
// 段階2の実装より先にテストを書くための印（turbowarp-plus-editor#991、段階1は #990 と同じ形）。
// 各モジュールの骨組みは、関数とクラスの形だけを持ち、呼ばれるとこの例外を投げる。
// `npm run test:ids` は、段階2の試験がこの例外だけで失敗していることを確かめる（詳細設計 15章）。
// 実装が進んだら、該当する呼び出しを消す。すべて消えたら、このファイルも消す。

/** A stable marker that survives comlink and Playwright, which carry only an error's name and message. */
export const NOT_IMPLEMENTED = 'not-implemented';

export class NotImplementedError extends Error {
    readonly code = NOT_IMPLEMENTED;

    constructor(what: string) {
        super(`${NOT_IMPLEMENTED}: ${what} (stage 2, turbowarp-plus-editor#991)`);
        this.name = 'NotImplementedError';
    }
}

/** Throws: the skeleton's body of every stage 2 function until it is implemented. */
export function notImplemented(what: string): never {
    throw new NotImplementedError(what);
}

/**
 * True for a NotImplementedError, also after it crossed comlink or `page.evaluate`, where only the name and
 * the message arrive (sometimes folded into one message such as `NotImplementedError: not-implemented: ...`).
 */
export function isNotImplemented(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const {code, name, message} = error as {code?: unknown; name?: unknown; message?: unknown};
    if (code === NOT_IMPLEMENTED && name === 'NotImplementedError') return true;
    return typeof message === 'string' && message.includes('NotImplementedError') &&
        message.includes(`${NOT_IMPLEMENTED}: `);
}
