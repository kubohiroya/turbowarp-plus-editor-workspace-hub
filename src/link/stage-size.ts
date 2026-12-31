// SPDX-License-Identifier: MPL-2.0
//
// ステージの寸法：作品としての寸法と、画面に合わせて表示している寸法を分ける。
//
// ステージを広さに合わせる表示では、ウインドウや引き出しの大きさを変えるたびに `vm.setStageSize` が呼ばれる。これを作品の
// 編集として送ると、ほかのウインドウや相手のステージまでこのウインドウの広さに変わり、呼ばれるたびに作品全体を書き出す。
// 実行中のブロックが変えた寸法も、作品の編集ではなくそのウインドウの表示として扱う（捕捉と命令の `running`）。
// 呼ぶ側は3つ目の引数 `{project: {width, height}}` で作品としての寸法を伝える。VM はこの引数を使わない。

export interface StageSize {
    width: number;
    height: number;
}
interface StageRuntime {
    stageWidth?: number;
    stageHeight?: number;
}

const fits = new WeakMap<object, {shown: StageSize; project: StageSize}>();
const shownSize = (runtime: object): StageSize => {
    const {stageWidth, stageHeight} = runtime as StageRuntime;
    return {width: stageWidth as number, height: stageHeight as number};
};
const sameSize = (a: StageSize, b: StageSize) => a.width === b.width && a.height === b.height;

/** The size of the project that a call of `setStageSize` names, when the size it sets only fits the display. */
export function namedProjectSize(args: unknown[]): StageSize | undefined {
    const project = (args[2] as {project?: Partial<StageSize>} | null | undefined)?.project;
    if (typeof project?.width !== 'number' || typeof project.height !== 'number') return undefined;
    return {width: project.width, height: project.height};
}

/** Call it after every `setStageSize`, whoever made the call. */
export function noteStageSize(runtime: object, args: unknown[]): void {
    const project = namedProjectSize(args);
    if (project) fits.set(runtime, {shown: shownSize(runtime), project});
    else fits.delete(runtime);
}

/** The stage size that belongs to the project. A size set in another way since the last fit is the project's. */
export function projectStageSize(runtime: object): StageSize {
    const shown = shownSize(runtime);
    const fit = fits.get(runtime);
    return fit && sameSize(fit.shown, shown) ? {...fit.project} : shown;
}

/**
 * The stage settings Workbench keeps in the project (`vm.setStageSettings`). Without any, the size alone, which the method
 * takes as well: undoing the first settings leaves a project without them, in the size it had.
 */
export function stageSettings(runtime: object): object {
    const {extensionStorage} = runtime as {extensionStorage?: {plusstage?: {settings?: unknown}}};
    const settings = extensionStorage?.plusstage?.settings;
    return settings && typeof settings === 'object' ? {...settings} : projectStageSize(runtime);
}
