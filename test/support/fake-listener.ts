// SPDX-License-Identifier: MPL-2.0
// 試験の補助：`Comlink.proxy` で包んだ聞き手が Worker 側から見える形（呼ぶと約束、`releaseProxy` を持つ）。

import {releaseProxy} from 'comlink';

export interface FakeListener<E> {
    /** What the hub is given in place of the comlink remote. */
    readonly fn: ((events: E) => Promise<void>) & {[releaseProxy](): void};
    /** Every call's argument, in order. */
    readonly calls: E[];
    released(): number;
}

/** `answer`: 'ok' resolves, 'reject' rejects (a dead tab's port), 'never' never settles (no answer). */
export function fakeListener<E>(answer: 'ok' | 'reject' | 'never' = 'ok'): FakeListener<E> {
    const calls: E[] = [];
    let released = 0;
    const fn = ((events: E) => {
        calls.push(events);
        if (answer === 'reject') return Promise.reject(new Error('listener rejected'));
        if (answer === 'never') return new Promise<void>(() => {});
        return Promise.resolve();
    }) as FakeListener<E>['fn'];
    fn[releaseProxy] = () => { released++; };
    return {fn, calls, released: () => released};
}
