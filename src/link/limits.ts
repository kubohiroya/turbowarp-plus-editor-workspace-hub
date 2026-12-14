// SPDX-License-Identifier: MPL-2.0
//
// 大きさの上限（詳細設計 10.8 の「大きさの上限」、D6）。`installWorkspaceHub` の `limits` を既定値と天井で直す。
// 渡さない値は既定値。0 以下・数でない値は既定値、天井（50MB）を超える値は天井にし、どちらもログに残す。

import {DEFAULT_LIMITS, LIMIT_CEILING_BYTES, type HubLimits} from '../types.ts';

const FIELDS = ['projectJsonBytes', 'assetBytes'] as const;

/** The limits a tab uses and sends with `shareProject`, `snapshot` and `putAsset`. */
export function normalizeLimits(partial: Partial<HubLimits> | undefined,
    log: (message: string, detail?: unknown) => void): HubLimits {
    const limits: HubLimits = {...DEFAULT_LIMITS};
    for (const field of FIELDS) {
        const value: unknown = partial?.[field];
        if (value === undefined) continue;
        if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) {
            log(`limits.${field} is not a positive number; using the default ${DEFAULT_LIMITS[field]}`, value);
            continue;
        }
        if (value > LIMIT_CEILING_BYTES) {
            log(`limits.${field} is over the ceiling; using ${LIMIT_CEILING_BYTES}`, value);
            limits[field] = LIMIT_CEILING_BYTES;
            continue;
        }
        limits[field] = Math.floor(value);
    }
    return limits;
}

/** The size of a project.json as the limits count it: UTF-8 bytes, as the hub measures. */
export function projectJsonBytes(projectJson: string): number {
    // TextEncoder で写しを作らずに数える（孤立したサロゲートは U+FFFD の3バイト）
    let bytes = 0;
    for (let i = 0; i < projectJson.length; i++) {
        const code = projectJson.charCodeAt(i);
        if (code < 0x80) bytes += 1;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff && i + 1 < projectJson.length) {
            const next = projectJson.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i++;
            } else {
                bytes += 3;
            }
        } else bytes += 3;
    }
    return bytes;
}
