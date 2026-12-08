// SPDX-License-Identifier: MPL-2.0
// 試験の補助：マクロタスクを数回回して、MessageChannel と comlink の往復を終わらせる。

/** Lets queued messages and promise chains run (a comlink round trip over MessageChannel takes a few turns). */
export async function flush(turns = 20): Promise<void> {
    for (let i = 0; i < turns; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

/** Waits (in real time) until `predicate` holds. */
export async function until(predicate: () => boolean, what = 'condition', timeoutMs = 2000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() > end) throw new Error(`until: timed out waiting for ${what}`);
        await new Promise<void>(resolve => setTimeout(resolve, 2));
    }
}

/** Rejects if `promise` does not settle within `ms` of real time. */
export function within<T>(promise: Promise<T>, ms: number, what = 'promise'): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`within: ${what} did not settle in ${ms}ms`)), ms);
        })
    ]).finally(() => clearTimeout(timer));
}
