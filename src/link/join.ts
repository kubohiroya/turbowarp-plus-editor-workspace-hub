// SPDX-License-Identifier: MPL-2.0
//
// 途中からの参加（詳細設計 16章）：つながった参加者が、ホストの今の作品を受け取って部屋に入る。
//
//   参加者 ask → ホスト welcome（作品と、使う絵や音の一覧）→ 参加者 lack（手元にないもの）→ ホスト 絵や音 → 参加者の hub に入れる
//
// - ホストは止めない。welcome の後の編集は送り箱にたまり、参加者が入ってから順に届く（`seq` で続きが分かる）。
// - 参加者のタブは、受け取って読み込み終えるまで編集を止める。
// - 参加者の元の作品は上書きしない：編集してある作品やファイルとつながった作品には、hub が入れない（`unsaved`）。
//   呼ぶ側が、先に新しい作品を開いておく。

import type {HubPortApiRoom, Md5Ext, ProjectKey, RoomWelcome} from '../types.ts';
import type {Stage2Calls} from './share.ts';
import {createParts, sendParts, type Part, type RoomView, type WorkHandle} from './co-creation.ts';

/** Of what goes over a line: 1 was for two people (0.3.x). Another one is refused, as it would take all for its own. */
export const JOIN_VERSION = 2;

export type JoinWire =
    /** `v`: see `JOIN_VERSION`; `who`: this browser, to come back to the own place. */
    | {t: 'ask'; v?: number; who?: string}
    | {t: 'full'}
    | {t: 'welcome'; welcome: RoomWelcome}
    | {t: 'lack'; list: Md5Ext[]}
    | {t: 'total'; bytes: number; none: Md5Ext[]}
    | {t: 'part'; part: Part};

export interface JoinOptions {
    key: ProjectKey;
    view: RoomView;
    calls: Stage2Calls & HubPortApiRoom;
    nextReqId(): number;
    send(wire: JoinWire): void | Promise<void>;
    log(message: string, detail?: unknown): void;
}
export interface JoinEnd {
    receive(wire: JoinWire): void;
    /** The hub is putting the host's project in: too late to stop. */
    readonly adopting: boolean;
    /** The line is gone; a guest asks again on the next one, and gets only what it still lacks. */
    dispose(): void;
}

/** At the host: answers one guest. */
export function startWelcome(options: JoinOptions): JoinEnd {
    const {key, calls, send, log} = options;
    let stopped = false;
    let chain: Promise<unknown> = Promise.resolve();
    const handle = async (wire: JoinWire) => {
        if (wire.t === 'ask') {
            if (wire.v !== JOIN_VERSION) {
                log('join: a guest of another version', wire.v);
                return void await send({t: 'full'});
            }
            const answer = await calls.roomWelcome(key, wire.who);
            if (!answer.ok) log('join: no welcome', answer.error);
            await send(answer.ok ? {t: 'welcome', welcome: answer.welcome} : {t: 'full'});
        } else if (wire.t === 'lack') {
            const records = (await Promise.all(wire.list.map(md5ext => calls.getAsset(md5ext)))).filter(record => !!record);
            const found = new Set(records.map(record => record.md5ext));
            await send({t: 'total', bytes: records.reduce((sum, {data}) => sum + data.byteLength, 0), none: wire.list.filter(md5ext => !found.has(md5ext))});
            await sendParts(records, part => send({t: 'part', part}), () => stopped);
        }
    };
    return {
        receive(wire) { chain = chain.then(() => stopped ? undefined : handle(wire)).catch(error => log('join: a step failed', error)); },
        adopting: false,
        dispose() { stopped = true; }
    };
}

/** At a guest without a room: asks for the project. `work` goes on over lines until the project is loaded. */
export function startJoin(options: JoinOptions & {work: WorkHandle; who?: string; progress(sent: number, total: number): void}): JoinEnd {
    const {key, view, calls, send, log, work} = options;
    let stopped = false;
    let chain: Promise<unknown> = Promise.resolve();
    let welcome: RoomWelcome | null = null;
    let total = 0;
    let got = 0;
    let adopting = false;
    const none = new Set<Md5Ext>();
    const parts = createParts(record => calls.putAsset(record as never, options.nextReqId() as never));

    const next = async () => {
        const lacking = (await calls.missingAssets(welcome!.assets)).filter(md5ext => !none.has(md5ext));
        if (stopped) return;
        if (lacking.length) return send({t: 'lack', list: lacking});
        const loaded = new Promise<void>(resolve => {
            const off = view.onLoaded(() => {
                off();
                resolve();
            });
        });
        adopting = true;
        const answer = await calls.roomAdopt(key, welcome!);
        if (!answer.ok) {
            adopting = false;
            log('join: the project was not taken', answer.error);
            return work.end({refused: answer.error.code === 'unsaved' ? 'unsaved' : 'offline'});
        }
        await loaded;
        adopting = false;
        work.end({done: true});
    };
    const handle = async (wire: JoinWire) => {
        switch (wire.t) {
        case 'full':
            return work.end({refused: 'full'});
        case 'welcome':
            if (!wire.welcome.me) return work.end({refused: 'version'});
            welcome = wire.welcome;
            return next();
        case 'total':
            total = wire.bytes;
            got = 0;
            for (const md5ext of wire.none) none.add(md5ext);
            if (none.size) log('join: the host does not have some images or sounds', [...none]);
            options.progress(0, total);
            return total ? undefined : next();
        case 'part':
            got += await parts(wire.part);
            options.progress(got, total);
            return got >= total ? next() : undefined;
        }
    };
    void send({t: 'ask', v: JOIN_VERSION, who: options.who});
    return {
        get adopting() { return adopting; },
        receive(wire) { chain = chain.then(() => stopped ? undefined : handle(wire)).catch(error => log('join: a step failed', error)); },
        dispose() { stopped = true; }
    };
}
