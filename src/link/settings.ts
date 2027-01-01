// SPDX-License-Identifier: MPL-2.0
//
// VM の設定（フレームレートなど）は、VM が書き出す project.json に入らない。正本には `meta` に添え、読み込むときに戻す。
// 添えないと、設定を変えた記録がスナップショットに置き換わった後に開いたタブで、設定が既定値に戻る。
// 「ステージ」設定（Workbench の `setStageSettings`）は `extensionStorage` として project.json に入るので、添えない。

import {SETTINGS, SETTING_METHODS, type ScratchVmLike} from './capture.ts';

const FIELD = 'twPlusSettings';
const NOT_ADDED = ['storeProjectOptions', 'stageSettings'];

/** JSON has no Infinity (`maxClones` without a limit). */
const INFINITE = '\u0000Infinity';
export const toText = (value: unknown): string => JSON.stringify(value, (_, each) => each === Infinity ? INFINITE : each);
export const fromText = <T>(text: string): T =>
    JSON.parse(text, text.includes('\\u0000Infinity') ? (_, each) => each === INFINITE ? Infinity : each : undefined) as T;

/** Adds the settings of `vm` to a project written out for the canon. */
export function withSettings<P extends object>(project: P, vm: ScratchVmLike): P {
    const settings: Record<string, unknown> = {};
    for (const [method, [key, read]] of Object.entries(SETTINGS)) {
        if (NOT_ADDED.includes(key) || typeof (vm as unknown as Record<string, unknown>)[method] !== 'function') continue;
        settings[key] = read(vm.runtime as never);
    }
    const {meta} = project as {meta?: object};
    return {...project, meta: {...meta, [FIELD]: toText(settings)}};
}

/** Gives `vm`, which has just loaded `projectJson`, the settings that came with it. */
export function applySettings(vm: ScratchVmLike, projectJson: string): void {
    const text = (JSON.parse(projectJson) as {meta?: Record<string, unknown>}).meta?.[FIELD];
    if (typeof text !== 'string') return;
    const methods = vm as unknown as Record<string, ((...args: unknown[]) => void) | undefined>;
    for (const [key, value] of Object.entries(fromText<Record<string, unknown>>(text))) {
        const name = SETTING_METHODS[key];
        const setting = name ? SETTINGS[name] : undefined;
        if (!setting || value === undefined || value === null) continue;
        if (toText(setting[1](vm.runtime as never)) === toText(value)) continue;
        if (key === 'stageSize') {
            const {width, height} = value as {width: number; height: number};
            methods[name]?.(width, height, {project: {width, height}});
        } else {
            methods[name]?.(value);
        }
    }
}
