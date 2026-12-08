// SPDX-License-Identifier: MPL-2.0
// 試験の補助：Web Locks の偽物（排他だけ）。hub-core と hub-link の `LockManagerLike` になる。

import type {LockManagerLike} from '../../src/worker/hub-core.ts';

type Callback<T> = (lock: unknown) => T | Promise<T>;

export class FakeLocks implements LockManagerLike {
    /** Names passed to `request`, in order (not the holds a test makes with `hold`). */
    readonly requests: string[] = [];
    readonly #held = new Set<string>();
    readonly #queues = new Map<string, Array<() => void>>();
    readonly #log?: string[];

    constructor(log?: string[]) {
        this.#log = log;
    }

    request<T>(name: string, callback: Callback<T>): Promise<T>;
    request<T>(name: string, options: {signal?: AbortSignal; ifAvailable?: boolean}, callback: Callback<T>): Promise<T>;
    request<T>(name: string, a: Callback<T> | {signal?: AbortSignal; ifAvailable?: boolean}, b?: Callback<T>): Promise<T> {
        const callback = (b ?? a) as Callback<T>;
        const options = (b ? a : {}) as {signal?: AbortSignal; ifAvailable?: boolean};
        this.requests.push(name);
        this.#log?.push(`lock:${name}`);
        return this.#acquire(name, callback, options);
    }

    /** Takes `name` the way a tab does (until the returned function is called). */
    hold(name: string): () => void {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        void this.#acquire(name, () => held, {});
        return release;
    }

    held(name: string): boolean {
        return this.#held.has(name);
    }

    /** Requests waiting for `name`. */
    waiting(name: string): number {
        return this.#queues.get(name)?.length ?? 0;
    }

    #acquire<T>(name: string, callback: Callback<T>, options: {signal?: AbortSignal; ifAvailable?: boolean}): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const run = async () => {
                this.#held.add(name);
                try {
                    resolve(await callback({name, mode: 'exclusive'}));
                } catch (error) {
                    reject(error);
                } finally {
                    this.#held.delete(name);
                    this.#queues.get(name)?.shift()?.();
                }
            };
            if (!this.#held.has(name)) {
                void run();
                return;
            }
            if (options.ifAvailable) {
                Promise.resolve(callback(null)).then(resolve, reject);
                return;
            }
            const queue = this.#queues.get(name) ?? [];
            this.#queues.set(name, queue);
            queue.push(run);
            options.signal?.addEventListener('abort', () => {
                const index = queue.indexOf(run);
                if (index >= 0) queue.splice(index, 1);
                reject(new DOMException('The lock request was aborted', 'AbortError'));
            });
        });
    }
}
