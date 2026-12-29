// SPDX-License-Identifier: MPL-2.0
//
// 正本の決まりごと（詳細設計 10.4・10.7・10.8）。状態は持たず、hub-core が呼ぶ純粋な関数だけを置く。
// - ターゲットのキー：正本の並び順で `t:0`、`t:1`…。追加したスプライトは送ったタブが振った `s:<タブ>:<番号>`。
// - キーの並びを変える op は `spriteAdd`・`spriteDelete`・`order` だけ。
// - 大きさの上限：添えられた値と天井の小さい方。0 以下や数でない値は既定値（10.8）。
// - 追い付き：タブの版が記録の範囲内なら記録、外なら正本（スナップショット）とその後の記録。

import {
    DEFAULT_LIMITS, LIMIT_CEILING_BYTES, type AppliedBatch, type CatchUp, type HubLimits, type Md5Ext, type Op,
    type TargetKey
} from '../types.ts';

/** The limits a request is judged by: the tab's values capped at the ceiling, defaults where missing or invalid. */
export function effectiveLimits(limits?: Partial<HubLimits>): HubLimits {
    const pick = (value: unknown, fallback: number) =>
        typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(value, LIMIT_CEILING_BYTES) : fallback;
    return {
        projectJsonBytes: pick(limits?.projectJsonBytes, DEFAULT_LIMITS.projectJsonBytes),
        assetBytes: pick(limits?.assetBytes, DEFAULT_LIMITS.assetBytes)
    };
}

export function utf8Length(text: string): number {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
    let bytes = 0;
    for (const char of text) {
        const code = char.codePointAt(0)!;
        bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }
    return bytes;
}

interface AssetLike {
    md5ext?: unknown;
    assetId?: unknown;
    dataFormat?: unknown;
}

const md5extOf = (asset: AssetLike): Md5Ext | undefined => {
    if (typeof asset?.md5ext === 'string') return asset.md5ext;
    if (typeof asset?.assetId === 'string' && typeof asset.dataFormat === 'string') return `${asset.assetId}.${asset.dataFormat}`;
    return undefined;
};

/** md5ext of every costume and sound of the given targets (sprite JSON as `vm.toJSON` writes it). */
export function assetsOfTargets(targets: unknown[]): Md5Ext[] {
    const found = new Set<Md5Ext>();
    for (const target of targets) {
        if (!target || typeof target !== 'object') continue;
        const {costumes, sounds} = target as {costumes?: unknown; sounds?: unknown};
        for (const list of [costumes, sounds]) {
            if (!Array.isArray(list)) continue;
            for (const asset of list) {
                const md5ext = md5extOf(asset as AssetLike);
                if (md5ext) found.add(md5ext);
            }
        }
    }
    return [...found];
}

/** The targets of a project.json, or none when it cannot be read. */
function targetsOf(projectJson: string): unknown[] {
    try {
        const project = JSON.parse(projectJson) as {targets?: unknown};
        return Array.isArray(project?.targets) ? project.targets : [];
    } catch {
        return [];
    }
}

/** Keys of a new canon: `t:<index>` in the order of its targets (10.4). */
export function targetKeysOf(projectJson: string): TargetKey[] {
    return targetsOf(projectJson).map((_, index) => `t:${index}` as TargetKey);
}

export const assetsOfProject = (projectJson: string): Md5Ext[] => assetsOfTargets(targetsOf(projectJson));

/** md5ext the ops bring in (added sprites and the costume and sound lists of `state`). */
export function assetsOfOps(ops: readonly Op[]): Md5Ext[] {
    const found = new Set<Md5Ext>();
    for (const {event} of ops) {
        if (event.type === 'spriteAdd' || event.type === 'spriteDelete') {
            for (const md5ext of event.assets ?? []) found.add(md5ext);
        } else if (event.type === 'state') {
            for (const state of [event.before, event.after]) {
                for (const md5ext of assetsOfTargets([state])) found.add(md5ext);
            }
        }
    }
    return [...found];
}

/** The keys after one op (10.7): sprites added and deleted, and the order of the sprites. Other ops keep them. */
export function applyToKeys(keys: TargetKey[], op: Op): TargetKey[] {
    const event = op.event;
    if (event.type === 'spriteAdd') return keys.includes(event.key) ? keys : [...keys, event.key];
    if (event.type === 'spriteDelete') return keys.filter(key => key !== event.key);
    if (event.type === 'order' || event.type === 'roster') {
        // 並べ替えに出てくるキーの位置を、新しい並びで埋める。それ以外（ステージなど）の位置は変えない。
        const after = event.type === 'order' ? event.after : event.order;
        const moved = new Set(after);
        const order = after.filter(key => keys.includes(key));
        let next = 0;
        return keys.map(key => moved.has(key) && next < order.length ? order[next++] : key);
    }
    return keys;
}

export const applyBatchesToKeys = (keys: TargetKey[], batches: readonly AppliedBatch[]): TargetKey[] =>
    batches.reduce((current, batch) => batch.ops.reduce(applyToKeys, current), keys);

/**
 * Whether ops can still be applied to a canon with `keys` (10.10): every op's target must be there, except that a
 * sprite is added only when its key is not there yet. Checked op by op, as they apply.
 */
export function applicable(keys: TargetKey[], ops: readonly Op[]): boolean {
    let current = keys;
    for (const op of ops) {
        const event = op.event;
        if (event.type === 'spriteAdd') {
            if (current.includes(event.key)) return false;
        } else if (event.type === 'spriteDelete') {
            if (!current.includes(event.key)) return false;
        } else if (!current.includes(op.target)) {
            return false;
        }
        current = applyToKeys(current, op);
    }
    return true;
}

/**
 * What `catchUp` answers (10.7): the log when `fromVersion` is within it; else the snapshot, at the snapshot's version,
 * and the log after it.
 */
export function catchUpFrom(canon: {snapshotVersion: number; version: number; projectJson: string; snapshotKeys: TargetKey[];
    log: readonly AppliedBatch[]}, fromVersion: number): CatchUp {
    if (fromVersion >= canon.snapshotVersion && fromVersion <= canon.version) {
        return {how: 'log', version: canon.version, batches: canon.log.filter(batch => batch.version > fromVersion)};
    }
    return {how: 'reload', version: canon.snapshotVersion, projectJson: canon.projectJson, targetKeys: [...canon.snapshotKeys], batches: [...canon.log]};
}
