// SPDX-License-Identifier: MPL-2.0
//
// 編集の結果だけの値の追跡（詳細設計 10.6・10.7、試作 spike/www/edited-state.js を読み直して書いた）と、
// 短い形の入力の値の ID（試作 spike/www/primitives.js）。
//
// 正本は、実行で変わった値ではなく、最後の編集の値を持つ。タブは op を通すたびにここを更新し、スナップショットと
// 最初の `shareProject` では、VM の書き出しをここの値で置き換えてから送る。
// 重なり順（layerOrder）は置き換えない：書き出しの値はレンダラーの順で、op の値は実行の順（10.5）なので混ぜない。

import {withSettings} from './settings.ts';
import type {Op, TargetKey} from '../types.ts';
import type {ScratchVmLike} from './capture.ts';

export interface EditedState {
    /** Starts over from a project.json and the keys of its targets, in order. */
    reset(projectJson: string, targetKeys: TargetKey[]): void;
    /** An op this tab sent or received. */
    track(op: Op): void;
    /** `projectJson` (this VM's export) with the values of the last edit in place of what a run changed. */
    apply(projectJson: string, targetKeys: TargetKey[]): string;
}

/** Fields of a target in project.json that a run can change and an edit sets (`state`). */
const FIELDS = ['x', 'y', 'direction', 'size', 'visible', 'draggable', 'rotationStyle', 'currentCostume', 'volume'] as const;

interface Edited {
    fields: Record<string, unknown>;
    /** Variables and lists by id: the value the last edit gave. */
    values: Record<string, unknown>;
}

type JsonTarget = {
    variables?: Record<string, unknown[]>;
    lists?: Record<string, unknown[]>;
    [field: string]: unknown;
};
type JsonProject = {targets: JsonTarget[]; monitors?: {id: string; visible?: boolean}[]; [field: string]: unknown};

const copy = (value: unknown): unknown => (Array.isArray(value) ? value.slice() : value);

function fromTarget(target: JsonTarget): Edited {
    const fields: Record<string, unknown> = {};
    for (const field of FIELDS) if (field in target) fields[field] = target[field];
    const values: Record<string, unknown> = {};
    for (const [id, v] of Object.entries(target.variables ?? {})) values[id] = copy(v[1]);
    for (const [id, v] of Object.entries(target.lists ?? {})) values[id] = copy(v[1]);
    return {fields, values};
}

export function createEditedState(): EditedState {
    const byKey = new Map<TargetKey, Edited>();
    // モニターの表示：実行（「変数を表示する」）ではなく編集の値
    const monitorsShown = new Map<string, boolean>();
    return {
        reset(projectJson, targetKeys) {
            byKey.clear();
            monitorsShown.clear();
            const project = JSON.parse(projectJson) as JsonProject;
            project.targets.forEach((target, i) => {
                if (targetKeys[i]) byKey.set(targetKeys[i], fromTarget(target));
            });
            for (const monitor of project.monitors ?? []) monitorsShown.set(monitor.id, !!monitor.visible);
        },
        track({target, event}) {
            const edited = byKey.get(target);
            switch (event.type) {
            case 'state':
                if (!edited) return;
                for (const field of FIELDS) if (field in event.after) edited.fields[field] = (event.after as Record<string, unknown>)[field];
                for (const [id, value] of Object.entries(event.after.values ?? {})) edited.values[id] = copy(value);
                return;
            case 'spriteAdd':
                byKey.set(event.key, fromTarget(event.sprite as JsonTarget));
                return;
            case 'spriteDelete':
                byKey.delete(event.key);
                return;
            case 'var_create':
                if (edited) edited.values[event.varId] = event.varType === 'list' ? [] : 0;
                return;
            case 'var_delete':
                if (edited) delete edited.values[event.varId];
                return;
            case 'monitor':
                if (event.after === null) monitorsShown.delete(event.id);
                else if (typeof event.after.visible === 'boolean') monitorsShown.set(event.id, event.after.visible);
                return;
            default:
            }
        },
        apply(projectJson, targetKeys) {
            const project = JSON.parse(projectJson) as JsonProject;
            project.targets.forEach((target, i) => {
                const edited = byKey.get(targetKeys[i]);
                if (!edited) return;
                for (const [field, value] of Object.entries(edited.fields)) if (field in target) target[field] = value;
                for (const kind of ['variables', 'lists'] as const) {
                    for (const [id, v] of Object.entries(target[kind] ?? {})) if (id in edited.values) v[1] = copy(edited.values[id]);
                }
            });
            for (const monitor of project.monitors ?? []) {
                const shown = monitorsShown.get(monitor.id);
                if (shown !== undefined) monitor.visible = shown;
            }
            return JSON.stringify(project);
        }
    };
}

/** What a VM target offers for the ids of its input values. */
export interface VmTargetLike {
    blocks: {getBlock(id: string): {inputs: Record<string, {block: string | null; shadow: string | null}>} | undefined};
}

/** The original targets of a VM, in the order project.json lists them. */
export function originalTargets(vm: ScratchVmLike): VmTargetLike[] {
    const runtime = vm.runtime as {targets: (VmTargetLike & {isOriginal: boolean})[]};
    return runtime.targets.filter(target => target.isOriginal);
}

/**
 * The project of `vm` as the canon keeps it (10.4, 10.7): `vm.toJSON(undefined, {allowOptimization: false})`, the
 * edited values, and the short form of input values rewritten as blocks with the ids this VM uses.
 */
export function canonProjectJson(vm: ScratchVmLike, edited: EditedState, targetKeys: TargetKey[]): string {
    const toJSON = vm.toJSON as (targetId?: string, options?: {allowOptimization?: boolean}) => string;
    const json = edited.apply(Reflect.apply(toJSON, vm, [undefined, {allowOptimization: false}]), targetKeys);
    return JSON.stringify(withSettings(expandPrimitives(JSON.parse(json) as {targets: unknown[]}, vm), vm));
}

/** Rewrites the short form of input values (`[4, "10"]`) of a project as blocks, with the ids `vm` uses for them. */
export function expandPrimitives(project: {targets: unknown[]}, vm: ScratchVmLike): {targets: unknown[]} {
    return expandPrimitivesOf(project, originalTargets(vm));
}

/** Primitive types of the short form → opcode and field (sb3 serialization). */
const PRIMITIVES: Record<number, [string, string]> = {
    4: ['math_number', 'NUM'], 5: ['math_positive_number', 'NUM'], 6: ['math_whole_number', 'NUM'],
    7: ['math_integer', 'NUM'], 8: ['math_angle', 'NUM'], 9: ['colour_picker', 'COLOUR'], 10: ['text', 'TEXT'],
    11: ['event_broadcast_menu', 'BROADCAST_OPTION'], 12: ['data_variable', 'VARIABLE'], 13: ['data_listcontents', 'LIST']
};

/** `expandPrimitives` with the VM targets given in the order of `project.targets` (a whole project or one sprite). */
export function expandPrimitivesOf<P extends {targets: unknown[]}>(project: P, targets: VmTargetLike[]): P {
    project.targets.forEach((target, index) => {
        const blocks = (target as {blocks?: Record<string, unknown>}).blocks ?? {};
        const vmBlocks = targets[index]?.blocks;
        for (const [blockId, block] of Object.entries(blocks)) {
            // 配列は最上位の単独の値で、ID はすでにキーにある
            if (Array.isArray(block) || !block || typeof block !== 'object') continue;
            const inputs = (block as {inputs?: Record<string, unknown[]>}).inputs ?? {};
            for (const [name, input] of Object.entries(inputs)) {
                // [1, 影] / [2, ブロック] / [3, ブロック, 影]
                for (let k = 1; k < input.length; k++) {
                    const value = input[k];
                    if (!Array.isArray(value) || !PRIMITIVES[value[0] as number]) continue;
                    const shadow = input[0] === 1 || (input[0] === 3 && k === 2);
                    const vmInput = vmBlocks?.getBlock(blockId)?.inputs[name];
                    const id = vmInput ? (shadow ? vmInput.shadow : vmInput.block) : null;
                    if (!id || id in blocks) continue;
                    const [type, text, refId] = value as [number, unknown, unknown];
                    const [opcode, field] = PRIMITIVES[type];
                    blocks[id] = {
                        opcode, next: null, parent: blockId, inputs: {}, shadow, topLevel: false,
                        fields: {[field]: type >= 11 ? [text, refId] : [text, null]}
                    };
                    input[k] = id;
                }
            }
        }
    });
    return project;
}
