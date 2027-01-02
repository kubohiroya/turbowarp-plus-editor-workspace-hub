// SPDX-License-Identifier: MPL-2.0
//
// 段階2の試験のページが `window.hub2Test` に出す口の型（詳細設計 15章の CP・RP・BR-11〜19・PF-04・05）。
// Node 側（Playwright）とページ側の両方が使う。`vm`・`ws` は固定版の scratch-vm と scratch-blocks の実物で、
// 型を持たないので `any` にする。試験は `inPage` で、ページの中でこれらを直接操作する。

import type {EditGateState, LinkState, Op, ProjectKey, RoomSide, RoomState} from '../../../src/types.ts';
import type {ShareOutcome} from '../../../src/link/share.ts';
import type {CoCreationRoom} from '../../../src/link/room-port.ts';
import type {SyncHandle} from '../../../src/link/sync.ts';

/** The small project every instance loads (page2-entry `smallProject`), or a large one for RP-08. */
export interface ProjectSpec {
    /** Adds this many `looks_say` blocks (stacks of 10, ids `b0`…) to Sprite1 (RP-08: 3000). */
    sayBlocks?: number;
}

/** One block of a target, without what differs between VMs (the id is the key of the record it is in). */
export interface BlockSummary {
    opcode: string;
    parent: string | null;
    next: string | null;
    topLevel: boolean;
    shadow: boolean;
    fields: Record<string, unknown>;
    inputs: Record<string, [string | null, string | null]>;
}

export interface TargetSummary {
    name: string;
    isStage: boolean;
    x?: number;
    y?: number;
    direction?: number;
    size?: number;
    visible?: boolean;
    draggable?: boolean;
    rotationStyle?: string;
    currentCostume: number;
    costumes: {name: string; md5ext: string}[];
    sounds: {name: string; md5ext: string}[];
    /** `id → [name, type, value]` without broadcasts. */
    variables: Record<string, [string, string, unknown]>;
    blocks: Record<string, BlockSummary>;
}

/** What should be the same in two tabs that share a project. */
export interface VmSummary {
    /** Original targets in the runtime's order (the sprite list), stage first. */
    targets: TargetSummary[];
    monitors: Record<string, {visible: boolean; x: number; y: number; mode: string}>;
    settings: {framerate: number; interpolation: boolean; stageWidth: number; stageHeight: number; runtimeOptions: unknown;
        /** What the project saved now has of the stage settings. */
        stage: unknown};
}

export interface WorkspaceSummary {
    editingTarget: string | null;
    blockIds: string[];
    undo: number;
    redo: number;
}

/** One call the in-page hub (`loopback`) got, in the order they came. */
export type LoopbackEntry =
    | {kind: 'applyOps'; from: string; at: number; baseVersion: number; ops: Op[]}
    | {kind: 'answer'; from: string; at: number; version: number}
    | {kind: 'putAsset'; from: string; at: number; md5ext: string}
    | {kind: 'getAsset'; from: string; at: number; md5ext: string}
    | {kind: 'missingAssets'; from: string; at: number; md5exts: string[]}
    | {kind: 'snapshot'; from: string; at: number; version: number}
    | {kind: 'catchUp'; from: string; at: number; fromVersion: number}
    | {kind: 'shareProject'; from: string; at: number}
    | {kind: 'claimEdit'; from: string; at: number}
    | {kind: 'releaseEdit'; from: string; at: number}
    | {kind: 'undo'; from: string; at: number}
    | {kind: 'deliver'; to: string; at: number; version: number};

export interface GateRecord {
    state: EditGateState;
    /** `performance.timeOrigin + performance.now()`: comparable between pages. */
    at: number;
    /** Costume names of every target at that moment (BR-13). */
    costumes: string[];
}

/** One VM with its Blockly workspace wired as the GUI wires them (blocks.jsx), in this page. */
export interface PageInstance {
    name: string;
    vm: any;
    ws: any;
    storage: any;
    /** The original target named `name` (`Stage`, `Sprite1`, …). */
    target(name: string): any;
    sync?: SyncHandle;
    gate: GateRecord[];
    /** Target ids code-views' `refreshExternalBlockViews` was called with, per call (RP-10). */
    refreshed: string[][];
    /** The stand-in of a code window (code-views): its own workspace, wired to one target's `blocklyListen`. */
    codeWindow?: {ws: any; targetId: string};
    /** Field changes the workspace showed, with the time (PF-04). */
    shownChanges: {blockId: string; value: unknown; at: number}[];
    /** Whether the unit is in front (loopback instances; a BR page uses `setPageFront`). */
    front: boolean;
}

export interface Hub2Page {
    /**
     * A new VM and workspace; `vm.start()` as the GUI does. Loads nothing. With `ownListener` the workspace is wired
     * as code-views' `attachCodeWorkspace` wires it: through its own listener that wraps `vm.blockListener`, and
     * recorded for the `isCodeWorkspace` that `loopback` passes.
     */
    createInstance(name: string, options?: {ownListener?: boolean; toolbox?: string}): Promise<void>;
    instance(name: string): PageInstance;
    /** Loads the small project (Stage, Sprite1, Sprite2) into the instance and waits for the workspace. */
    loadProject(name: string, spec?: ProjectSpec): Promise<void>;
    /** Creates an SVG costume asset in the instance's storage; returns what `vm.addCostume` takes. */
    svgCostume(name: string, costumeName: string, color: string, padBytes?: number): {md5ext: string; costume: unknown};
    /** Creates a short WAV sound asset in the instance's storage; returns what `vm.addSound` takes. */
    wavSound(name: string, soundName: string): {sound: unknown};
    /** The JSON of a sprite (sprite3 `sprite.json`) with one costume of this instance and a local variable. */
    spriteJson(name: string, spriteName: string): string;
    /** Opens the stand-in of a code window on `targetName` (CP-20, RP-10). */
    openCodeWindow(name: string, targetName: string): void;
    summary(name: string): VmSummary;
    workspace(name: string): WorkspaceSummary;
    epochNow(): number;
    /** Waits for Blockly's queued events (setTimeout 0, twice) and microtasks. */
    settle(): Promise<void>;

    /* --- CP and RP: an in-page hub in place of the worker --- */
    /** Attaches the sync of each instance, in order, to one in-page hub (the first shares, the next get the canon). */
    loopback(names: string[], options?: {key?: string}): Promise<void>;
    setFront(name: string, front: boolean): void;
    loopbackLog(): LoopbackEntry[];
    /** Holds the answers of `applyOps` until `releaseAnswers` (CP-19). */
    holdAnswers(): void;
    releaseAnswers(): void;
    /** Drops the next `count` deliveries to `name` (a version gap, RP-07). */
    dropDeliveries(name: string, count: number): void;
    /** The hub sends `ops` as a batch from `hub` to `name` (and records it for catchUp); resolves with the version. */
    pushBatch(name: string, ops: Op[]): number;
    /** Replay times of `name` (ms from delivery to `whenApplied`), for the batches pushed so far (RP-08). */
    replayTimes(name: string): Promise<number[]>;
    /** The stable key the in-page hub gave the target at `index` of the canon (`t:<index>`). */
    canonKey(index: number): string;

    /* --- BR and PF: the real worker, one instance `main` per page --- */
    /** installWorkspaceHub for `main` with GUI state of this page (the url project id), omitting the stage 2 ports for rollback. */
    start(options?: {urlProjectId?: string; opfsFile?: string; confirm?: boolean; stage1Only?: boolean}): Promise<LinkState | undefined>;
    /** attachSync for `main` through the document's link. */
    attach(): Promise<void>;
    /**
     * Imitates this page coming to the front or leaving it (visibilityState, hasFocus, focus, blur, visibilitychange).
     * `shown` with `front` false: in sight without the focus (a window beside the focused one, a frame).
     */
    setPageFront(front: boolean, shown?: boolean): void;
    /** Saves `main` through withSaveArbitration, writing project.json to the OPFS file when there is one. */
    save(): Promise<{ok: boolean; error?: string; written?: VmSummary}>;
    /** Saves `main` to another OPFS file, then sets the handle as the GUI does after the write. `overwrite` answers the dialog. */
    saveAs(opfsFile: string, overwrite?: boolean): Promise<{ok: boolean; error?: string; written?: VmSummary}>;
    dialogs(): string[];
    projectChanged(): boolean | undefined;
    replaced(): number;
    key(): ProjectKey | undefined;
    shareOutcome(): ShareOutcome | null;
    /** Stops the worker through its test hook (`test-hooks=1`). */
    stopWorker(): Promise<void>;
    linkState(): LinkState | undefined;
    /* --- co-creation: `main` in a room --- */
    /** Joins the room (the first tab of a person starts it) and lets this tab see its state. */
    coJoin(side: RoomSide, open?: boolean): Promise<RoomState>;
    coState(): RoomState | null;
    coTake(targetName: string): Promise<void>;
    coGive(targetName: string, toOther: boolean): Promise<{ok: boolean}>;
    /** Locks the open code window by its own target, as code-views would. */
    coLockCodeWindow(): void;
    /** Makes this the bridge tab: texts go out through `window.coRelay`, and come in through `coReceive`. */
    coBridge(): void;
    coUnbridge(): void;
    coReceive(text: string): void;
    /** One of several lines of this tab, with the handing over and the bridge: texts go out through `window.coRelay(text, line)`. */
    coLine(line: number): void;
    coLineReceive(text: string, line: number): void;
    /** Makes the room through the port, with everything in the host's hands. */
    coHost(): Promise<void>;
    /** Hands the project over through the port, over the same relay: at the host, or at a guest without a room. */
    coHandover(guest: boolean): void;
    coPort(): CoCreationRoom | undefined;
    /** Why things this tab asked for were not done, so far. */
    coRefusals(): string[];
    /** What the screen says of the commands. `sent`: the largest progress seen, in bytes. */
    coStatus(): {cursor: number; notices: string[]; line: string; dimmed: string[]; sent: [number, number]};
    /** The GUI's list of sprites, imitated: one tile per sprite. */
    coTiles(): void;
    /** Undo or redo of a target (or `__project__`): whether it was done, or why not. */
    coUndo(targetName: string, redo?: boolean): Promise<boolean | string>;
    /** Costumes that come from another tab take this long to load here. */
    delayCostumes(ms: number): void;
    /** Starts counting input that reaches `main`'s workspace element and the document (capturing listeners). */
    countInput(): void;
    inputCounts(): Record<string, number>;
}
