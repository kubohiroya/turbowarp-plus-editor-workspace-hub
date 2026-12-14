// SPDX-License-Identifier: MPL-2.0
//
// 状態の帯（詳細設計 10.14）。ブロック画面とステージの上に薄い帯を出す。文言は messages-stage2.ts。
//
// - 権利がなく表示されている（`idle`・`releasing` で `shown`）：「別のタブで編集中です…」
// - `catching-up` が `thresholdMs`（300ms）を超えた：「ほかのタブの変更を反映しています…」。それより短ければ出さない
// - `reconnecting`：「接続し直しています…」
// - `editable`（前面になった）・`waiting`：出さない
//
// 骨組み：実装まで NotImplementedError を投げる（#991）。

import type {EditGateState} from '../types.ts';
import type {HubClock} from '../worker/hub-core.ts';
import type {BandCase} from './messages-stage2.ts';
import {notImplemented} from '../not-implemented.ts';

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
    /** The gate's state and whether this tab is shown (`visibilityState === 'visible'`). */
    update(state: EditGateState, shown: boolean): void;
    /** What the band shows now; null when hidden. */
    current(): {kind: BandCase; text: string} | null;
    /** Removes the band. */
    dispose(): void;
}

export function createStatusBand(options: StatusBandOptions): StatusBand {
    return notImplemented(`createStatusBand(${options.thresholdMs ?? 300})`);
}
