// SPDX-License-Identifier: MPL-2.0
//
// 共有の始まり（詳細設計 10.3・10.4・10.11）。タブが読み込んだプロジェクトを hub の正本と結ぶ。
//
// - 正本がない（最初のタブ）：VM の内容を ID の最適化なしで書き出し（`vm.toJSON(undefined, {allowOptimization: false})`）、
//   `shareProject` で送る。アセットは Worker にないもの（`missingAssets`）だけ `putAsset` で送る。
// - 正本があり、ほかのタブが開いている：自分の内容は捨て、正本を `replaceProject` で読み込み直す。未保存の印を
//   正本に合わせる（`setProjectChanged(unsaved)`）。読み込み直しの間は入力を止める（門の `reload`）。知らせを一度だけ出す。
// - 正本があり、開いているタブがない（作業コピー）：正本が最後の保存より新しいときだけ戻すかを尋ねる（D2）。
//   戻すなら正本を読み込み直す。戻さないなら `discardWorkingCopy` し、読み込んだ内容で最初のタブとしてやり直す。
// - 上限を超える（10.8）：共有しない。段階1の動き（保存の調停だけ）にし、一度だけ知らせる。後から開いたタブは、
//   正本が自分の上限を超えるときも共有しない。
// - hub がない（SharedWorker がない、単独）・`replaceProject` がない：共有しない。段階1の動き。
// - `rekeyed`（名前を付けて保存など）：移った先のプロジェクトに参加し直す。別のプロジェクトを読み込んだら、
//   前のプロジェクトを閉じ、権利を放す。
// - 保存（10.11）：`saved` の印の版が適用済みの版と等しければ、未保存の印を消す（`setProjectChanged(false)`）。
//
// 段階2の RPC は hub-link の口を通し、`Reflect.apply` だけで呼ぶ（IE 11 向けの変換、10.1・JN-12）。
// 骨組み：実装まで NotImplementedError を投げる（#991）。

import type {
    HubLimits, HubPortApiStage2, IdentityKind, ProjectEvent, ProjectKey, RequestId, TargetKey
} from '../types.ts';
import type {HubLink} from './hub-link.ts';
import type {EditGateSignal} from './edit-gate.ts';
import type {RestoreChoice} from '../ui/restore-dialog.ts';
import {notImplemented} from '../not-implemented.ts';

/** An asset as scratch-vm's `vm.assets` lists it. */
export interface VmAssetLike {
    assetId: string;
    dataFormat: string;
    assetType: {name: string};
    data: Uint8Array;
}

/** The part of scratch-vm sharing reads. */
export interface ShareVm {
    toJSON(targetId?: string, options?: {allowOptimization?: boolean}): string;
    /** Every asset the loaded project uses. */
    readonly assets?: readonly VmAssetLike[];
}

/** The stage 2 methods of the port, as the tab calls them (every call is a promise). */
export type Stage2Calls = {
    [M in keyof HubPortApiStage2]: (...args: Parameters<HubPortApiStage2[M]>) => Promise<Awaited<ReturnType<HubPortApiStage2[M]>>>;
};

/** The stage 2 methods over hub-link: sent with `Reflect.apply`, waiting while it reconnects, as `link.call`. */
export function stage2Calls(link: HubLink): Stage2Calls {
    return notImplemented(`stage2Calls(${link.tabId})`);
}

/** The project the session shares: the one project-session opened. `close` lets the link forget it (JN-08). */
export interface ShareProject {
    key: ProjectKey;
    kind?: IdentityKind;
    close?(): Promise<void>;
}

export type ShareOutcome =
    | {kind: 'shared'; key: ProjectKey; created: boolean; version: number; targetKeys: TargetKey[]}
    /**
     * `no-hub`: no SharedWorker, or the link works alone. `no-replace-project`: Plus Editor did not pass it.
     * `too-large`: this tab's project.json, or the canon, is over this tab's limit. `failed`: the hub answered an error.
     */
    | {kind: 'alone'; key: ProjectKey | null; reason: 'no-hub' | 'no-replace-project' | 'too-large' | 'failed'};

export interface ShareSessionOptions {
    vm: ShareVm;
    /** Null when the tab works alone. */
    calls: Stage2Calls | null;
    /** `installWorkspaceHub`'s `limits`; normalized with `normalizeLimits`. */
    limits?: Partial<HubLimits>;
    replaceProject?(projectJson: string): Promise<void>;
    setProjectChanged?(changed: boolean): void;
    /** The restore question (ui/restore-dialog.ts). */
    askRestore(info: {changedAt: number | null}): Promise<RestoreChoice>;
    /** workbench's `showNotice`, with the package's wording. */
    notice(message: string): void;
    locale(): string;
    /** The edit gate: the session sends `reload` while it loads the canon. */
    gate?: {update(signal: EditGateSignal): void};
    nextReqId(): RequestId;
    log(message: string, detail?: unknown): void;
}

export interface ShareSession {
    /** Shares `project` (the previous one, if any, is closed and its right let go first). */
    start(project: ShareProject): Promise<ShareOutcome>;
    /** The outcome of the last `start`; null before it. */
    current(): ShareOutcome | null;
    /** The project's events (`rekeyed`, `saved`). */
    onEvents(events: ProjectEvent[]): Promise<void>;
    /** The canon version this tab has applied. */
    appliedVersion(): number;
    /** sync reports a version it applied (its own answer, or a batch it replayed). */
    noteApplied(version: number): void;
    dispose(): Promise<void>;
}

export function createShareSession(options: ShareSessionOptions): ShareSession {
    return notImplemented(`createShareSession(${options.calls ? 'hub' : 'alone'})`);
}

/** The session `installWorkspaceHub` made for `vm` (10.13), once its project was loaded; tests and diagnostics. */
export function shareSessionOf(vm: object): ShareSession | undefined {
    return notImplemented(`shareSessionOf(${typeof vm})`);
}
