// SPDX-License-Identifier: MPL-2.0
//
// 大きさの上限（詳細設計 10.8 の「大きさの上限」、D6）。`installWorkspaceHub` の `limits` を既定値と天井で直す。
// 渡さない値は既定値。0 以下・数でない値は既定値、天井（50MB）を超える値は天井にし、どちらもログに残す。
// 骨組み：実装まで NotImplementedError を投げる（#991）。

import type {HubLimits} from '../types.ts';
import {notImplemented} from '../not-implemented.ts';

/** The limits a tab uses and sends with `shareProject`, `snapshot` and `putAsset`. */
export function normalizeLimits(partial: Partial<HubLimits> | undefined,
    log: (message: string, detail?: unknown) => void): HubLimits {
    return notImplemented('normalizeLimits');
}

/** The size of a project.json as the limits count it: UTF-8 bytes, as the hub measures. */
export function projectJsonBytes(projectJson: string): number {
    return notImplemented('projectJsonBytes');
}
