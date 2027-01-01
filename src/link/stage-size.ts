// SPDX-License-Identifier: MPL-2.0
//
// ステージの寸法：作品としての寸法と、画面に合わせて表示している寸法を分ける。
//
// ステージを広さに合わせる表示では、ウインドウや引き出しの大きさを変えるたびに `vm.setStageSize` が呼ばれる。これを作品の
// 編集として送ると、ほかのウインドウや相手のステージまでこのウインドウの広さに変わり、呼ばれるたびに作品全体を書き出す。
// 呼ぶ側は3つ目の引数 `{project: {width, height}}` で作品としての寸法を伝える。VM はこの引数を使わない。
// 伝えない呼び出しは、人が入力欄（TurboWarp の「高度な設定」）で変えたときだけ編集とする。ほかは拡張機能などのブロックが変えた
// 実行の結果で、そのウインドウの表示として扱う。待ってから変えるブロックは、スクリプトの処理の外や終わった後に呼ぶので、
// 実行中かどうかでは見分けられない。

export interface StageSize {
    width: number;
    height: number;
}
interface StageRuntime {
    stageWidth?: number;
    stageHeight?: number;
    sequencer?: {activeThread?: unknown};
    getTargetForStage?(): unknown;
    on?(event: string, listener: () => void): unknown;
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

/** True while the page handles what a person does in a field. The event is there only during its dispatch. */
function typing(): boolean {
    const {event} = globalThis as {event?: Event};
    return event?.isTrusted === true && (event.target as Element | null)?.localName === 'input';
}

/** True for a call of `setStageSize` that a block made, now or after waiting: it changes what this window shows, not the project. */
export function setByScript(runtime: object, args: unknown[]): boolean {
    const {sequencer, getTargetForStage} = runtime as StageRuntime;
    if (sequencer?.activeThread) return true;
    // 作品を開く前の呼び出しは、GUI の準備
    return !namedProjectSize(args) && !typing() && !!getTargetForStage?.call(runtime);
}

/** The arguments of `setStageSize` with the size of the project named. */
export const naming = (args: unknown[], project: StageSize): unknown[] => [args[0], args[1], {project}];

const cleared = new WeakSet<object>();

/** Call it after every `setStageSize`, whoever made the call. */
export function noteStageSize(runtime: object, args: unknown[]): void {
    const project = namedProjectSize(args);
    if (project) fits.set(runtime, {shown: shownSize(runtime), project});
    else fits.delete(runtime);
    if (cleared.has(runtime)) return;
    cleared.add(runtime);
    // 前の作品の寸法を、次に開く作品のものにしない
    (runtime as StageRuntime).on?.('RUNTIME_DISPOSED', () => fits.delete(runtime));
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
