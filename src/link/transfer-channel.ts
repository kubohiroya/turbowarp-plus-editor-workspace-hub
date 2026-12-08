// SPDX-License-Identifier: MPL-2.0
//
// スクリプト転送に渡す `SharedScriptClipboard`（詳細設計 7章）。hub の写しを同期で返し（`latest()`）、
// つなぎ直したら、今の経路（localStorage `tw-plus-script-clipboard-v1`）の最新と hub の最新の新しい方にそろえる。
// 段階1の骨組み：形だけで、呼ぶと NotImplementedError を投げる（#990）。

import type {SharedScriptClipboard, TransferEntry} from '../types.ts';
import type {HubLink} from './hub-link.ts';
import {notImplemented} from '../not-implemented.ts';

/** The localStorage key turbowarp-script-transfer's `createScriptClipboard` writes `{time, script}` to. */
export const CURRENT_ROUTE_KEY = 'tw-plus-script-clipboard-v1';

export interface TransferChannelOptions {
    /** The newest entry of the current route. Defaults to reading CURRENT_ROUTE_KEY from the window's localStorage. */
    readCurrentRoute?: () => TransferEntry | null;
}

export interface TransferChannel extends SharedScriptClipboard {
    dispose(): void;
}

export function createTransferChannel(link: HubLink, options?: TransferChannelOptions): TransferChannel {
    return notImplemented('createTransferChannel');
}
