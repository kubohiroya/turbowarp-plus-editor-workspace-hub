// SPDX-License-Identifier: MPL-2.0
//
// 担当でないターゲットの編集だけを止める（詳細設計 16章）。見る・動かす・拡大する・実行するは残す。
//
// - ブロック画面：scratch-blocks の読み取り専用（`options.readOnly`）を、開いたままの画面で切り替える。移動・削除・
//   入力欄・右クリックのメニュー・キーボードはこれで止まる。足りない所だけを補う：
//   - 読み取り専用の間に描いたブロックは押しても反応しない（クリックでの実行もできない）ので、描く間だけ外す。
//   - ブロックの一覧からのドラッグは止まらないので、一覧のスクロールにする。
//   - 「変数を作る」「ブロックを作る」のボタンは、押しても何もしない。
// - VM：名前・位置・コスチューム・音・変数の値・削除などのメソッドを、担当でないターゲットには行わない。ブロック画面の
//   外（スプライトの情報、ペイント、バックパック）からの編集はここで止まる。
// 反映（相手の編集を当てる）は止めない。

import type {TargetKey} from '../types.ts';
import {runtimeOf, type BlocklyLike, type ScratchVmLike, type TargetLike} from './capture.ts';

interface BlockLike { initSvg?(): void }
interface FlyoutLike { isScrollable(): boolean; isDragTowardWorkspace(delta: unknown): boolean }
interface LockableWorkspace {
    options: {readOnly?: boolean};
    newBlock(prototypeName: string, id?: string): BlockLike;
    getFlyout?(): FlyoutLike | null;
    getButtonCallback?(key: string): unknown;
}

/**
 * Makes a workspace read-only while `locked()` holds, read at each use. Works on a workspace already open, whether it
 * is the code area or a code window. Returns the undo of it. After `locked()` changed, the caller lets the workspace be
 * built again (comments bind their handlers when they are drawn).
 */
export function lockWorkspace(workspace: object, locked: () => boolean): () => void {
    const ws = workspace as LockableWorkspace;
    const {options} = ws;
    const before = options.readOnly;
    let drawing = 0;
    Object.defineProperty(options, 'readOnly', {configurable: true, enumerable: true, get: () => before || (!drawing && locked()), set() {}});

    const restores: (() => void)[] = [];
    const override = <O extends object>(owner: O, name: keyof O, make: (original: any) => unknown) => {
        const own = Object.getOwnPropertyDescriptor(owner, name);
        const original = owner[name];
        if (typeof original !== 'function') return;
        owner[name] = make(original) as O[keyof O];
        restores.push(() => {
            if (own) Object.defineProperty(owner, name, own);
            else delete owner[name];
        });
    };
    override(ws, 'newBlock', original => function (this: unknown, ...args: unknown[]) {
        const block = Reflect.apply(original, this, args) as BlockLike;
        const init = block.initSvg;
        if (typeof init === 'function') {
            block.initSvg = function () {
                drawing++;
                try {
                    Reflect.apply(init, this, []);
                } finally {
                    drawing--;
                }
            };
        }
        return block;
    });
    // ボタンは作られた時の処理を持ち続けるので、押した時に確かめる
    override(ws, 'getButtonCallback', original => function (this: unknown, ...args: unknown[]) {
        const press = Reflect.apply(original, this, args) as ((...rest: unknown[]) => unknown) | null;
        return press && ((...rest: unknown[]) => (locked() ? undefined : press(...rest)));
    });
    const flyout = ws.getFlyout?.();
    if (flyout) {
        override(flyout, 'isScrollable', original => function (this: unknown) {
            return locked() || Reflect.apply(original, this, []);
        });
        override(flyout, 'isDragTowardWorkspace', original => function (this: unknown, ...args: unknown[]) {
            return !locked() && Reflect.apply(original, this, args);
        });
    }
    return () => {
        for (const restore of restores) restore();
        Object.defineProperty(options, 'readOnly', {configurable: true, enumerable: true, writable: true, value: before});
    };
}

export interface TargetLockOptions {
    vm: ScratchVmLike;
    blockly: BlocklyLike;
    /** The code area of this VM, when there is one. */
    workspace(): object | undefined;
    keyOf(targetId: string): TargetKey | undefined;
    mayEdit(key: TargetKey): boolean;
    /** Called when who edits what may have changed. Returns the unsubscribe. */
    onChange(listener: () => void): () => void;
    /** True while an edit of the other person, or of another tab, is applied. */
    replaying(): boolean;
}

/** VM methods that edit one target, by the argument that names it; -1: the target shown. */
const GUARDED: Record<string, number> = {
    renameSprite: 0, deleteSprite: 0, setVariableValue: 0, reorderCostume: 0, reorderSound: 0,
    addCostume: 2, addSound: 1, shareBlocksToTarget: 1, shareBlocksToTargetWithReceipt: 1, shareCostumeToTarget: 1, shareSoundToTarget: 1,
    addCostumeFromLibrary: -1, duplicateCostume: -1, deleteCostume: -1, renameCostume: -1, updateSvg: -1, updateBitmap: -1,
    duplicateSound: -1, deleteSound: -1, renameSound: -1, updateSoundBuffer: -1
};
/** The callers wait for these. */
const ASYNC = new Set(['addCostume', 'addSound', 'addCostumeFromLibrary', 'addBackdrop', 'duplicateCostume', 'duplicateSound',
    'shareBlocksToTarget', 'shareBlocksToTargetWithReceipt', 'shareCostumeToTarget', 'shareSoundToTarget']);

/** Locks the code area and the VM of `options.vm` for targets of the other person. Attach it after the capture. */
export function attachTargetLock(options: TargetLockOptions): {dispose(): void} {
    const {vm, blockly} = options;
    const members = vm as Record<string, unknown>;
    const runtime = runtimeOf(vm);
    const shown = () => vm.editingTarget as TargetLike | null | undefined;
    const locked = (target: TargetLike | null | undefined) => {
        const key = target && options.keyOf(target.id);
        // キーがまだないのは、このタブがいま足しているスプライト
        return !!key && !options.mayEdit(key);
    };
    const restores: (() => void)[] = [];

    const guard = (name: string, refused: (args: unknown[]) => boolean) => {
        const original = members[name];
        if (typeof original !== 'function') return;
        const own = Object.prototype.hasOwnProperty.call(vm, name);
        const wrapper = function (this: unknown, ...args: unknown[]) {
            if (!options.replaying() && refused(args)) return ASYNC.has(name) ? Promise.resolve() : undefined;
            return Reflect.apply(original as (...rest: unknown[]) => unknown, this, args);
        };
        members[name] = wrapper;
        restores.push(() => {
            if (members[name] !== wrapper) return;
            if (own) members[name] = original;
            else delete members[name];
        });
    };
    for (const [name, at] of Object.entries(GUARDED)) {
        guard(name, args => locked(at >= 0 && args[at] !== undefined ? runtime.getTargetById(args[at] as string) : shown()));
    }
    guard('addBackdrop', () => locked(runtime.getTargetForStage()));
    guard('postSpriteInfo', () => locked((vm._dragTarget as TargetLike | null | undefined) ?? shown()));
    // 作品の中で「ドラッグできる」スプライトは、遊ぶときに動かせるように残す（結果は相手に送られない）
    guard('startDrag', args => {
        const target = runtime.getTargetById(args[0] as string);
        return locked(target) && !target!.draggable;
    });

    let unlock = () => {};
    let attached: object | undefined;
    let was = false;
    const review = () => {
        const ws = options.workspace();
        if (ws !== attached) {
            unlock();
            attached = ws;
            unlock = ws ? lockWorkspace(ws, () => locked(shown())) : () => {};
        }
        const now = locked(shown());
        if (now === was) return;
        was = now;
        if (!shown() || !ws) return;
        // 途中の操作と開いている入力欄を閉じ、描き直す
        (ws as {cancelCurrentGesture?(): void}).cancelCurrentGesture?.();
        (blockly as {hideChaff?(): void}).hideChaff?.();
        // 閉じて決まった値を VM に届けてから描き直す
        (blockly.Events as {fireNow_?(): void}).fireNow_?.();
        (vm.emitWorkspaceUpdate as (() => void) | undefined)?.call(vm);
    };
    const off = options.onChange(review);
    // 表示を切り替えた時は VM が描き直す。その前に、新しいターゲットに合わせておく
    const onWorkspaceUpdate = () => { was = locked(shown()); };
    const emitter = vm as unknown as {on(name: string, f: () => void): void; removeListener(name: string, f: () => void): void};
    emitter.on('workspaceUpdate', onWorkspaceUpdate);
    review();
    return {
        dispose() {
            off();
            emitter.removeListener('workspaceUpdate', onWorkspaceUpdate);
            unlock();
            for (const restore of restores.splice(0).reverse()) restore();
        }
    };
}
