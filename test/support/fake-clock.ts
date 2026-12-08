// SPDX-License-Identifier: MPL-2.0
// 試験の補助：手で進める時計。hub-core と hub-link の `HubClock` になる。

import type {HubClock} from '../../src/worker/hub-core.ts';
import {flush} from './flush.ts';

interface Timer {
    id: number;
    at: number;
    callback: () => void;
    every?: number;
}

export class FakeClock implements HubClock {
    #now: number;
    #nextId = 1;
    #timers = new Map<number, Timer>();
    /** Errors thrown by timer callbacks (a test may assert there are none). */
    readonly errors: unknown[] = [];

    constructor(start = Date.UTC(2026, 11, 8, 9, 0, 0)) {
        this.#now = start;
    }

    now(): number {
        return this.#now;
    }

    setTimeout(callback: () => void, ms: number): unknown {
        const id = this.#nextId++;
        this.#timers.set(id, {id, at: this.#now + Math.max(0, ms), callback});
        return id;
    }

    clearTimeout(handle: unknown): void {
        this.#timers.delete(handle as number);
    }

    setInterval(callback: () => void, ms: number): unknown {
        const id = this.#nextId++;
        const every = Math.max(1, ms);
        this.#timers.set(id, {id, at: this.#now + every, callback, every});
        return id;
    }

    clearInterval(handle: unknown): void {
        this.#timers.delete(handle as number);
    }

    /** Timers still scheduled (0 after everything was stopped). */
    pending(): number {
        return this.#timers.size;
    }

    /** Lets messages and promises run without moving the time. */
    flush(): Promise<void> {
        return flush();
    }

    /** Moves the time forward, running each due timer in order and letting messages run after each. */
    async advance(ms: number): Promise<void> {
        const end = this.#now + ms;
        await flush();
        for (;;) {
            let next: Timer | undefined;
            for (const timer of this.#timers.values()) {
                if (timer.at <= end && (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) next = timer;
            }
            if (!next) break;
            this.#now = next.at;
            if (next.every) next.at += next.every;
            else this.#timers.delete(next.id);
            try {
                next.callback();
            } catch (error) {
                this.errors.push(error);
            }
            await flush();
        }
        this.#now = end;
        await flush();
    }
}

/** The real clock, for tests that run on real time. */
export const realClock: HubClock = {
    now: () => Date.now(),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (callback, ms) => setInterval(callback, ms),
    clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>)
};
