// SPDX-License-Identifier: MPL-2.0
//
// 状態の帯（詳細設計 10.14）。ブロック画面とステージの上に薄い帯を出す。文言は messages-stage2.ts。
//
// - 権利をほかのタブが持ち（`heldElsewhere`）、表示されている（`idle`・`releasing` で `shown`）：「別のタブで編集中です…」
// - `catching-up` が `thresholdMs`（300ms）を超えた：「ほかのタブの変更を反映しています…」。それより短ければ出さない
// - `reconnecting`：「接続し直しています…」
// - `editable`（前面になった）・`waiting`：出さない

import type {EditGateState} from '../types.ts';
import type {HubClock} from '../worker/hub-core.ts';
import {bandWording, type BandCase} from './messages-stage2.ts';

export interface StatusBandOptions {
    /** Makes the band's element. */
    document: Document;
    /** Where the band goes: over the block area and the stage. */
    container: Element;
    clock: HubClock;
    locale(): string;
    /** Catching up shorter than this shows nothing. Default 300. */
    thresholdMs?: number;
}

export interface StatusBand {
    /**
     * The gate's state, whether this tab is shown (`visibilityState === 'visible'`), and whether another tab was
     * found to hold the right. Without that, no band says that another tab is editing.
     */
    update(state: EditGateState, shown: boolean, heldElsewhere?: boolean): void;
    /** What the band shows now; null when hidden. */
    current(): {kind: BandCase; text: string} | null;
    /** Removes the band. */
    dispose(): void;
}

export const STATUS_BAND_CLASS = 'tw-plus-workspace-hub-band';

export function createStatusBand(options: StatusBandOptions): StatusBand {
    const {clock} = options;
    const thresholdMs = options.thresholdMs ?? 300;
    let element: HTMLElement | null = null;
    let shown: {kind: BandCase; text: string} | null = null;
    let catchingSince: unknown;
    /** 追い付きが閾値を超えた */
    let slow = false;
    let disposed = false;

    const show = (kind: BandCase | null) => {
        if (disposed) return;
        if (!kind) {
            shown = null;
            if (element) {
                element.hidden = true;
                element.textContent = '';
            }
            return;
        }
        const text = bandWording(kind, options.locale());
        shown = {kind, text};
        if (!element) {
            element = options.document.createElement('div');
            element.className = STATUS_BAND_CLASS;
            element.setAttribute('role', 'status');
            element.setAttribute('aria-live', 'polite');
            Object.assign(element.style, {
                position: 'absolute', top: '0', left: '0', right: '0', zIndex: '1000', padding: '0.25rem 0.75rem',
                background: 'rgba(255, 191, 0, 0.9)', color: '#000', fontSize: '0.75rem', pointerEvents: 'none'
            });
            options.container.appendChild(element);
        }
        element.hidden = false;
        element.textContent = text;
    };
    const stopTimer = () => {
        if (catchingSince !== undefined) clock.clearTimeout(catchingSince);
        catchingSince = undefined;
    };

    let last: {state: EditGateState; visible: boolean; elsewhere: boolean} = {state: 'idle', visible: false, elsewhere: false};
    const render = () => {
        const {state, visible, elsewhere} = last;
        if (state !== 'catching-up') {
            stopTimer();
            slow = false;
        }
        if (!visible) return show(null);
        switch (state) {
        case 'idle':
        case 'releasing':
            return show(elsewhere ? 'not-editor' : null);
        case 'reconnecting':
            return show('reconnecting');
        case 'catching-up':
            if (slow) return show('catching-up');
            if (catchingSince === undefined) {
                catchingSince = clock.setTimeout(() => {
                    catchingSince = undefined;
                    slow = true;
                    render();
                }, thresholdMs);
            }
            return show(null);
        default:
            return show(null);
        }
    };

    return {
        update(state, visible, elsewhere = false) {
            if (disposed) return;
            last = {state, visible, elsewhere};
            render();
        },
        current: () => shown,
        dispose() {
            if (disposed) return;
            stopTimer();
            shown = null;
            disposed = true;
            (element as {remove?(): void} | null)?.remove?.();
            element = null;
        }
    };
}
