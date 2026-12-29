// SPDX-License-Identifier: MPL-2.0
//
// ホストへの命令の待ちと結果の表示（詳細設計 16章）。文言は messages-stage2.ts。
//
// - 待ちが `delayMs`（150ms）を超えたら：待ちカーソルにし、対象のスプライトを一覧で薄くする。それより短ければ出さない
// - `slowMs`（1秒）を超えたら：文と進捗バー。割合が分かるのは、絵や音を送っている間だけ
// - 線が切れたら：待ちカーソルをやめ、つながったら続けることを伝える
// - 結果：断られたら理由を、参加者の改名と削除は成功も、画面の下のスナックバー（workbench の `showNotice`）で知らせる
//
// 編集は止めない。帯はポインターを受けない。重なり順（`front`）はドラッグに付いてくるだけなので、何も出さない。

import type {HubClock} from '../worker/hub-core.ts';
import type {RoomView, Work, WorkEnd} from '../link/co-creation.ts';
import {resultWording, waitWording, type WaitCase} from './messages-stage2.ts';

export interface CommandStatusOptions {
    document: Document;
    container: Element;
    clock: HubClock;
    locale(): string;
    view: RoomView;
    /** The sprite's tile in the GUI's list. */
    tileOf(work: Work): HTMLElement | undefined;
    /** Shows the wait cursor until `until` resolves. */
    waitCursor(until: Promise<void>): void;
    /** The snackbar. `timeout`: how long it stays. */
    notice(text: string, timeout: number): void;
    delayMs?: number;
    slowMs?: number;
}
export interface CommandStatus {
    /** What the line says; null when hidden. `share`: the part sent, 0 to 1, when known. */
    current(): {kind: WaitCase; text: string; share: number | null} | null;
    dispose(): void;
}

export const COMMAND_STATUS_CLASS = 'tw-plus-workspace-hub-command';
const SUCCESS_MS = 4000;
const FAILURE_MS = 12000;

export function createCommandStatus(options: CommandStatusOptions): CommandStatus {
    const {clock, view, document} = options;
    const delayMs = options.delayMs ?? 150;
    const slowMs = options.slowMs ?? 1000;
    let element: HTMLElement | null = null;
    let label: HTMLElement;
    let bar: HTMLElement;
    let shown: ReturnType<CommandStatus['current']> = null;
    let releaseCursor: (() => void) | null = null;
    let timer: unknown;
    let queued = false;
    let disposed = false;
    const since = new Map<Work, number>();
    const dimmed = new Map<HTMLElement, string>();
    let failures: {text: string; until: number}[] = [];

    const cursor = (on: boolean) => {
        if (on && !releaseCursor) options.waitCursor(new Promise(resolve => { releaseCursor = resolve; }));
        if (on || !releaseCursor) return;
        releaseCursor();
        releaseCursor = null;
    };
    const dim = (works: Work[]) => {
        const tiles = new Set(works.map(options.tileOf).filter(tile => !!tile));
        for (const [tile, opacity] of [...dimmed]) {
            if (tiles.has(tile)) continue;
            tile.style.opacity = opacity;
            tile.removeAttribute('aria-busy');
            dimmed.delete(tile);
        }
        for (const tile of tiles) {
            if (dimmed.has(tile)) continue;
            dimmed.set(tile, tile.style.opacity ?? '');
            tile.style.opacity = '0.5';
            tile.setAttribute('aria-busy', 'true');
        }
    };
    const line = (kind: WaitCase | null, share: number | null = null) => {
        if (!kind) {
            shown = null;
            if (element) element.hidden = true;
            return;
        }
        const text = waitWording(kind, options.locale());
        if (!element) {
            element = document.createElement('div');
            element.className = COMMAND_STATUS_CLASS;
            Object.assign(element.style, {
                position: 'absolute', top: '0', left: '50%', transform: 'translateX(-50%)', zIndex: '1001', padding: '0.25rem 0.75rem',
                borderRadius: '0 0 0.5rem 0.5rem', background: 'rgba(255, 191, 0, 0.95)', color: '#000', fontSize: '0.75rem', pointerEvents: 'none'
            });
            label = document.createElement('span');
            label.setAttribute('role', 'status');
            bar = document.createElement('progress');
            bar.setAttribute('max', '1');
            Object.assign(bar.style, {display: 'block', width: '100%', height: '0.375rem'});
            element.append(label, bar);
            options.container.appendChild(element);
        }
        element.hidden = false;
        if (label.textContent !== text) label.textContent = text;
        bar.setAttribute('aria-label', text);
        bar.style.display = kind === 'paused' ? 'none' : 'block';
        if (share === null) bar.removeAttribute('value');
        else bar.setAttribute('value', String(share));
        shown = {kind, text, share};
    };

    const render = () => {
        if (disposed) return;
        clock.clearTimeout(timer);
        const works = view.works().filter(work => work.what !== 'front');
        for (const work of [...since.keys()]) if (!works.includes(work)) since.delete(work);
        const now = clock.now();
        for (const work of works) if (!since.has(work)) since.set(work, now);
        const state = view.state();
        const paused = works.length > 0 && !!state && state.side === 'guest' && !state.linked;
        const waited = works.length ? now - Math.min(...since.values()) : -1;
        // 作品を受け取る間は、つなぐ画面の「受け取りをやめる」を押せる：待ちカーソルにしない
        cursor(!paused && waited >= delayMs && works.some(work => work.what !== 'join'));
        dim(paused || waited >= delayMs ? works : []);
        if (paused) return line('paused');
        if (waited >= slowMs) {
            const sending = works.filter(work => work.total && (work.sent ?? 0) < work.total);
            const sum = (key: 'sent' | 'total') => sending.reduce((all, work) => all + (work[key] ?? 0), 0);
            line(works.some(work => work.what === 'join') ? 'receiving' : sending.length ? 'sending' : 'waiting', sum('sent') ? sum('sent') / sum('total') : null);
        } else {
            line(null);
        }
        if (works.length && waited < slowMs) timer = clock.setTimeout(render, (waited < delayMs ? delayMs : slowMs) - waited);
    };
    // 続けて頼む命令の間でちらつかないように、まとめて描く
    const renderSoon = () => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => {
            queued = false;
            render();
        });
    };
    const result = (work: Work, end: WorkEnd) => {
        if (work.what === 'front' || (!view.state() && work.what !== 'join')) return;
        const refused = 'refused' in end;
        if (!refused && view.side() !== 'guest') return;
        const text = resultWording(work, end, options.locale());
        if (!text) return;
        const now = clock.now();
        // スナックバーは1つだけ：新しい知らせで、まだ読んでいない失敗を消さない
        failures = failures.filter(each => each.until > now && each.text !== text);
        options.notice([...failures.map(each => each.text), text].join(' '), refused || failures.length ? FAILURE_MS : SUCCESS_MS);
        if (refused) failures = [...failures, {text, until: now + FAILURE_MS / 2}].slice(-3);
    };

    const offs = [view.onWork(renderSoon), view.onChange(renderSoon), view.onResult(result)];
    render();
    return {
        current: () => shown,
        dispose() {
            if (disposed) return;
            offs.forEach(off => off());
            clock.clearTimeout(timer);
            cursor(false);
            dim([]);
            shown = null;
            disposed = true;
            (element as {remove?(): void} | null)?.remove?.();
        }
    };
}

/** The tile of a sprite in the GUI's list, by the name it shows (sprite-panes finds tiles in the same way). */
export function spriteTile(document: Document, name: string | undefined): HTMLElement | undefined {
    if (!name) return undefined;
    return [...document.querySelectorAll<HTMLElement>('[class*="sprite-selector-item_sprite-selector-item_"]')]
        .find(tile => tile.querySelector('[class*="sprite-selector-item_sprite-name_"]')?.textContent === name);
}

/** Shows workbench's wait cursor; without workbench, none. */
export function showWaitCursor(document: Document, until: Promise<void>, log: (message: string, detail?: unknown) => void): void {
    void import('@kubohiroya/turbowarp-plus-editor-workbench/busy-cursor')
        .then(module => module.withWaitCursor([document], () => until))
        .catch(error => log('workbench withWaitCursor is not available', error));
}
