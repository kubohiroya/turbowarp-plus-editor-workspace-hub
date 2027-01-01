// SPDX-License-Identifier: MPL-2.0
//
// 共同編集の命令のタブ側（詳細設計 16章）。作品全体で1つのものを変える VM の呼び出し
// （スプライトの追加・複製・削除・改名・並べ替え、設定、モニター）は、部屋では VM を変えずに、ホストへの命令
// （`RoomCommand`）にする。結果は、ほかのタブと同じく hub から届く op を replay.ts が実行して VM に入る。
//
// - 足すスプライトは、VM に入れずに組み立て、書き出してから捨てる（`staged`）。
// - 全部のスプライト用の変数の改名と削除、ステージへ共有したブロックが要る変数の追加も命令にする。
// - 新しい変数・リスト・メッセージの名前は、入力欄で決めた後、ホストに確保してもらってから Blockly に作らせる。
// - 返事を待つ間、同じ操作の二度押しは1つにまとめる（`once`）。同じものへの別の操作は、前の結果が出てから始める（`inOrder`）。
// - 部屋がないとき、反映の途中、実行中の作品からの呼び出しは、元の処理のまま通す。

import type {Work, WorkEnd, WorkHandle} from './co-creation.ts';
import type {CommandRefusal, Md5Ext, RoomCommand, SettingKey, TargetKey} from '../types.ts';
import {
    MONITOR_METHODS, SETTINGS, assetSource, assetsOf, originalsOf, runtimeOf, type AssetSource, type BlocklyLike, type Capture,
    type ScratchVmLike, type TargetLike
} from './capture.ts';
import {namedProjectSize, naming, projectStageSize, setByScript} from './stage-size.ts';

export type CommandEnd = {done: true} | {refused: CommandRefusal};

export interface CommandOptions {
    vm: ScratchVmLike;
    blockly: BlocklyLike;
    capture: Capture;
    /** Whether changes of the whole project go to the host now (there is a room). */
    active(): boolean;
    keyOf(targetId: string): TargetKey | undefined;
    targetOf(key: TargetKey): string | undefined;
    /** A key for a sprite this tab asks to add. */
    newKey(): TargetKey;
    /** Asks the host's hub, after the edits under way. Resolves when this VM has the result. */
    command(command: RoomCommand, assets?: AssetSource[], work?: WorkHandle): Promise<CommandEnd>;
    /** Stops, or allows again, edits of a target whose end was asked for. */
    leaving(key: TargetKey, now: boolean): void;
    /** What the screen shows as under way. */
    begin(work: Work): WorkHandle;
    log(message: string, detail?: unknown): void;
}

type Fn = (...args: unknown[]) => unknown;
const RESERVED_NAMES = ['_mouse_', '_stage_', '_edge_', '_myself_', '_random_'];
/** Another person is making a variable of this name: how often and how long to wait for it. */
const NAME_TRIES = 20;
const NAME_WAIT_MS = 150;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Turns the calls into commands. Attach it after the capture, and before the target lock. */
export function attachCommands(options: CommandOptions): {dispose(): void} {
    const {vm, blockly, capture} = options;
    const runtime = runtimeOf(vm);
    const restores: (() => void)[] = [];
    const running = () => !!runtime.sequencer?.activeThread;
    const asks = () => options.active() && !capture.suppressed;

    const wrap = (owner: object, name: string, make: (original: Fn) => Fn) => {
        const members = owner as Record<string, unknown>;
        const original = members[name];
        if (typeof original !== 'function') return;
        const own = Object.prototype.hasOwnProperty.call(owner, name);
        const wrapper = make(original as Fn);
        members[name] = wrapper;
        restores.push(() => {
            if (members[name] !== wrapper) return;
            if (own) members[name] = original;
            else delete members[name];
        });
    };
    /** `asked` answers in place of the VM's method, or returns `PASS`. */
    const PASS = Symbol('pass');
    const replace = (owner: object, name: string, asked: (args: unknown[], original: Fn, self: unknown) => unknown) =>
        wrap(owner, name, original => function (this: unknown, ...args: unknown[]) {
            if (asks()) {
                const answer = asked(args, original, this);
                if (answer !== PASS) return answer;
            }
            return Reflect.apply(original, this, args);
        });
    /** Runs one thing the person asked for, shown as under way until it ends. */
    const during = async (work: Work, run: (handle: WorkHandle) => Promise<WorkEnd>): Promise<boolean> => {
        const handle = options.begin(work);
        let end: WorkEnd | undefined;
        try {
            end = await run(handle);
        } finally {
            handle.end(end);
        }
        return 'done' in end;
    };
    const ask = (work: Work, command: RoomCommand, assets: AssetSource[] = []) => during(work, handle => options.command(command, assets, handle));

    const under: {same(subject: unknown): boolean; result: unknown}[] = [];
    /** The same thing pressed again while it is under way: the first answers. */
    function once<T>(same: (subject: unknown) => boolean, subject: unknown, run: () => {result: T; ended: Promise<unknown>}): T {
        const first = under.find(each => each.same(subject));
        if (first) return first.result as T;
        const {result, ended} = run();
        const entry = {same, result};
        under.push(entry);
        const drop = () => { under.splice(under.indexOf(entry), 1); };
        ended.then(drop, drop);
        return result;
    }
    const tails = new Map<string, {detail: string; ended: Promise<unknown>}>();
    /** Changes of one thing: each sees the result of the one before. The same change twice in a row is one. */
    function inOrder(subject: string, detail: unknown, run: () => Promise<unknown> | undefined): void {
        const last = tails.get(subject);
        const text = JSON.stringify(detail, (_key, value: unknown) => value instanceof Map ? [...value] : value) ?? '';
        if (last?.detail === text) return;
        const going = last ? last.ended.then(run) : run();
        if (!going) return;
        const entry = {detail: text, ended: going.catch(error => options.log('commands: a change was not asked for', error))};
        tails.set(subject, entry);
        void entry.ended.then(() => { if (tails.get(subject) === entry) tails.delete(subject); });
    }
    const nameOf = (target: TargetLike) => (target.getName as () => string).call(target);
    const spriteOf = (id: unknown): {target: TargetLike; key: TargetKey} | undefined => {
        const target = runtime.getTargetById(id as string);
        const key = target && !target.isStage ? options.keyOf(target.id) : undefined;
        return target && key ? {target, key} : undefined;
    };

    /* --- sprites --------------------------------------------------------------------------------------------- */

    /** Asks to add a sprite that is not in the VM, drops the draft, and shows the sprite once it is there. */
    async function add(draft: TargetLike, handle: WorkHandle, behind?: TargetKey): Promise<WorkEnd> {
        const key = options.newKey();
        const assets = assetsOf(draft);
        let sprite: unknown;
        // 書き出しはターゲットを VM から探すので、同期の区間だけ入れる
        runtime.targets.push(draft);
        try {
            sprite = capture.serializeSprite(draft);
        } finally {
            runtime.targets.splice(runtime.targets.indexOf(draft), 1);
            (draft.dispose as Fn).call(draft);
        }
        const end = await options.command({do: 'add', key, sprite, assets: [...assets.keys()] as Md5Ext[], ...(behind ? {behind} : {})},
            [...assets.values()].map(assetSource), handle);
        const id = 'done' in end && options.targetOf(key);
        if (id) {
            // Blockly は変数の通知を後で出し、VM はそれを「その時に表示しているスプライト」のものとして受け取る。
            // 続けて2つ表示すると前のスプライトの変数が次に入るので、表示を替える前に届けておく
            (blockly.Events as {fireNow_?(): void}).fireNow_?.();
            (vm.setEditingTarget as Fn).call(vm, id);
        }
        return end;
    }
    const bytesOf = (input: unknown) => input instanceof ArrayBuffer ? new Uint8Array(input) :
        ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : null;
    const sameInput = (a: unknown, b: unknown) => {
        const [one, two] = [bytesOf(a), bytesOf(b)];
        return one && two ? one.length === two.length && one.every((byte, i) => byte === two[i]) : a === b;
    };
    const addInput = async (input: unknown, original: Fn, handle: WorkHandle): Promise<WorkEnd> => {
        const drafts: TargetLike[] = [];
        const staged = Object.create(vm) as Record<string, unknown>;
        staged.installTargets = async (targets: (TargetLike | null)[], extensions: {extensionIDs: unknown; extensionURLs: unknown}) => {
            await (vm._loadExtensions as Fn).call(vm, extensions.extensionIDs, extensions.extensionURLs);
            drafts.push(...targets.filter((target): target is TargetLike => !!target));
        };
        const release = capture.hold();
        let reading: unknown;
        try {
            reading = Reflect.apply(original, staged, [input]);
        } finally {
            release();
        }
        await reading;
        let end: WorkEnd = {done: true};
        for (const draft of drafts) end = await add(draft, handle);
        return end;
    };
    replace(vm, 'addSprite', ([input], original) => once(other => sameInput(input, other), input, () => {
        const result = during({what: 'add'}, handle => addInput(input, original, handle)).then(() => undefined);
        return {result, ended: result};
    }));
    replace(vm, 'duplicateSprite', ([id]) => {
        const sprite = spriteOf(id);
        if (!sprite) return PASS;
        const subject = `copy:${sprite.key}`;
        return once(other => other === subject, subject, () => {
            const result = during({what: 'copy', name: nameOf(sprite.target), sprite: true}, async handle =>
                add(await (sprite.target.duplicate as () => Promise<TargetLike>).call(sprite.target), handle, sprite.key)).then(() => undefined);
            return {result, ended: result};
        });
    });
    replace(vm, 'deleteSprite', ([id]) => {
        const sprite = spriteOf(id);
        if (!sprite) return PASS;
        const {target, key} = sprite;
        const subject = `delete:${key}`;
        return once(other => other === subject, subject, () => {
            const assets = assetsOf(target);
            const file = (vm.exportSprite as Fn).call(vm, id, 'uint8array') as Promise<unknown>;
            file.catch(error => options.log('commands: a sprite was not kept for restoring', error));
            // 頼んだ後の編集は、消えるスプライトに書くことになるので止める
            const command: RoomCommand = {do: 'delete', key, sprite: capture.serializeSprite(target), assets: [...assets.keys()]};
            const asked = ask({what: 'delete', name: nameOf(target), sprite: true}, command, [...assets.values()].map(assetSource));
            options.leaving(key, true);
            void asked.then(done => { if (!done) options.leaving(key, false); });
            return {result: () => file.then(data => (vm.addSprite as Fn).call(vm, data)), ended: asked};
        });
    });
    replace(vm, 'renameSprite', ([id, name]) => {
        const sprite = spriteOf(id);
        if (!sprite) return PASS;
        if (typeof name === 'string' && name && !RESERVED_NAMES.includes(name)) {
            inOrder(`rename:${sprite.key}`, name, () => {
                const before = nameOf(sprite.target);
                if (before === name) return undefined;
                return during({what: 'rename', name: before, to: name, sprite: true}, async handle => {
                    const end = await options.command({do: 'rename', key: sprite.key, name}, [], handle);
                    return 'done' in end ? {done: true, name: nameOf(sprite.target)} : end;
                });
            });
        }
        return undefined;
    });
    replace(vm, 'reorderTarget', ([from, to]) => {
        const clamp = (index: unknown) => Math.min(Math.max(index as number, 0), runtime.targets.length - 1);
        const [oldIndex, newIndex] = [clamp(from), clamp(to)];
        if (oldIndex === newIndex) return false;
        const targets = [...runtime.targets];
        const [moved] = targets.splice(oldIndex, 1);
        const key = options.keyOf(moved.id);
        if (!key) return false;
        targets.splice(newIndex, 0, moved);
        const next = targets.slice(newIndex + 1).find(target => target.isOriginal);
        const before = (next && options.keyOf(next.id)) ?? null;
        inOrder('order', [key, before], () => ask({what: 'move', name: nameOf(moved), sprite: true}, {do: 'move', key, before}));
        return true;
    });

    /* --- settings and monitors ------------------------------------------------------------------------------- */

    for (const [method, [key, read]] of Object.entries(SETTINGS)) {
        replace(vm, method, (args, original, self) => {
            // 画面に合わせただけの寸法は、このウインドウの表示：尋ねずに変え、ずれるモニターも送らない
            const project = key === 'stageSize' ? namedProjectSize(args) : undefined;
            // ブロックが変えた寸法は実行の結果：尋ねずに、このウインドウだけで変える
            if (key === 'stageSize' && setByScript(runtime, args)) {
                return capture.suppress(() => Reflect.apply(original, self, naming(args, projectStageSize(runtime))));
            }
            if (project && same(project, read(runtime))) return capture.suppress(() => Reflect.apply(original, self, args));
            inOrder(`setting:${key}`, [method, args], () => {
                const now = read(runtime);
                let before: unknown = now;
                let after: unknown = args[0];
                if (key === 'stageSize') {
                    after = project ?? {width: args[0], height: args[1]};
                } else if (key === 'storeProjectOptions') {
                    after = true;
                } else if (key !== 'stageSettings' && after && typeof after === 'object') {
                    // 変えた項目だけ：2人が別々の項目を変えたら、両方が残る
                    before = Object.fromEntries(Object.keys(after).map(name => [name, (now as Record<string, unknown>)[name]]));
                }
                if (!same(before, after)) return ask({what: 'setting'}, {do: 'setting', key: key as SettingKey, before, after});
                // 作品の寸法はそのままでも、表示はブロックが変えていることがある
                if (key === 'stageSize') capture.suppress(() => Reflect.apply(original, self, args));
                return undefined;
            });
            return undefined;
        });
    }
    for (const method of MONITOR_METHODS) {
        replace(runtime, method, ([arg]) => {
            if (running()) return PASS;
            const id = typeof arg === 'string' ? arg : String((arg as {get?(key: string): unknown})?.get?.('id') ?? (arg as {id?: unknown})?.id);
            const subject = `monitor:${id}`;
            // 前の変更の返事がまだ：その結果が出てから比べる
            if (tails.has(subject)) {
                inOrder(subject, [method, arg], () => {
                    const later = capture.monitorChange(method, arg);
                    return later?.known ? ask({what: 'monitor'}, {do: 'monitor', id: later.id, before: later.before, after: later.after}) : undefined;
                });
                return true;
            }
            const change = capture.monitorChange(method, arg);
            if (!change) return PASS;
            if (change.known) inOrder(subject, [method, arg], () => ask({what: 'monitor'}, {do: 'monitor', id: change.id, before: change.before, after: change.after}));
            return change.known;
        });
    }

    /* --- names of variables, lists and messages ---------------------------------------------------------------- */

    type Prompted = (text: string | null, others?: string[], more?: {scope?: string; isCloud?: boolean}) => void;
    type Variables = {createVariable?: Fn; renameVariable?: Fn};
    type VariableMap = {prototype: object};
    const names = blockly as unknown as {prompt: Fn; Variables?: Variables; VariableMap?: VariableMap};
    const forAll = (varId: string) => Object.prototype.hasOwnProperty.call(runtime.getTargetForStage()?.variables ?? {}, varId);

    const global = (varId: string) => runtime.getTargetForStage()?.variables[varId];

    /** Asks until the name another person is making a variable with is there or free. */
    async function untilFree(command: () => Promise<CommandEnd>, there: () => boolean): Promise<WorkEnd> {
        for (let i = 0; i < NAME_TRIES; i++) {
            const end = await command();
            if ('done' in end || there()) return {done: true};
            // 相手がこの名前で作っている途中なら、届くのを待つ
            if (end.refused !== 'name-used' || i === NAME_TRIES - 1) return end;
            await new Promise(resolve => setTimeout(resolve, NAME_WAIT_MS));
        }
        return {refused: 'name-used'};
    }
    /** Whether the name is this person's to use: kept by the host, or there already (then Blockly itself says so). */
    const keepName = (varType: string, name: string, scope: TargetKey, there: () => boolean) => during({what: 'name', name, varType},
        handle => untilFree(() => options.command({do: 'name', varType, name, scope}, [], handle), there));
    /** Runs `call`, whose prompt's answer waits for the host. */
    function prompting(call: () => unknown, varType: string, localScope: (more?: {scope?: string}) => boolean, cloud: (more?: {isCloud?: boolean}) => boolean): unknown {
        const prompt = names.prompt;
        names.prompt = (message: unknown, text: unknown, answered: unknown, ...rest: unknown[]) => {
            const answer: Prompted = (value, others, more) => {
                const typed = varType === 'broadcast_msg' ? value : value?.trim();
                const local = localScope(more);
                const owner = local ? vm.editingTarget as TargetLike | null : runtime.getTargetForStage();
                const scope = owner && options.keyOf(owner.id);
                if (!typed || !scope || !asks()) return (answered as Prompted)(value, others, more);
                const name = cloud(more) && !typed.startsWith('☁ ') ? `☁ ${typed}` : typed;
                const all = () => (runtime.getAllVarNamesOfType as (type: string) => string[]).call(runtime, varType);
                void keepName(varType, name, scope, () => all().includes(name)).then(kept => {
                    if (kept) (answered as Prompted)(value, local ? others : all(), more);
                });
            };
            return Reflect.apply(prompt, blockly, [message, text, answer, ...rest]);
        };
        try {
            return call();
        } finally {
            names.prompt = prompt;
        }
    }
    if (names.Variables) {
        replace(names.Variables, 'createVariable', (args, original, self) => prompting(() => Reflect.apply(original, self, args),
            (args[2] as string | undefined) ?? '', more => more?.scope === 'local', more => !!more?.isCloud));
        replace(names.Variables, 'renameVariable', (args, original, self) => {
            const variable = args[1] as {type?: string; isLocal?: boolean; isCloud?: boolean; getId(): string};
            // 全部のスプライト用：入力が決まった後の `renameVariableById` を命令にする
            if (forAll(variable.getId())) return PASS;
            return prompting(() => Reflect.apply(original, self, args), variable.type ?? '', () => !!variable.isLocal, () => !!variable.isCloud);
        });
    }

    // 貼り付け：ない変数・リスト・メッセージを先に作ってもらう。同じ名前のものがあれば、Blockly はそれを使う
    const workspaces = (blockly as unknown as {WorkspaceSvg?: {prototype: object}}).WorkspaceSvg;
    type VariableSpace = {getVariableById(id: string): unknown; getVariable(name: string, type: string): unknown};
    if (workspaces) {
        replace(workspaces.prototype, 'paste', ([given], original, self) => {
            const space = self as VariableSpace;
            const missing = (xml: Element) => [...xml.querySelectorAll('field[id][variabletype]')].flatMap(field => {
                const [varId, varType, name] = [field.getAttribute('id')!, field.getAttribute('variabletype')!, field.textContent ?? ''];
                return !name || space.getVariableById(varId) || space.getVariable(name, varType) ? [] : [{varId, varType, name}];
            });
            const xml = (given as Element).cloneNode(true) as Element;
            if (!missing(xml).length) return PASS;
            const shown = vm.editingTarget;
            void (async () => {
                for (let [next] = missing(xml); next; [next] = missing(xml)) {
                    const {varId, varType, name} = next;
                    if (!await during({what: 'addVariable', name, varType}, handle =>
                        untilFree(() => options.command({do: 'addVariable', varId, varType, name, join: true}, [], handle), () => !!space.getVariable(name, varType)))) return;
                    // 1つ作っても増えなければ、同じことを繰り返さない
                    if (missing(xml)[0]?.varId === varId) return options.log('commands: a pasted variable did not come', name);
                }
                if (vm.editingTarget === shown) Reflect.apply(original, self, [xml]);
            })();
            return undefined;
        });
    }

    if (names.VariableMap) {
        replace(names.VariableMap.prototype, 'renameVariableById', ([id, name]) => {
            if (!forAll(id as string)) return PASS;
            const varId = id as string;
            inOrder(`variable:${varId}`, name, () => {
                const variable = global(varId);
                if (!variable || variable.name === name) return undefined;
                return ask({what: 'renameVariable', name: variable.name, to: name as string, varType: variable.type}, {do: 'renameVariable', varId, name: name as string});
            });
            return undefined;
        });
        // 確認の後。使っている自分のブロックは、ホストに聞いてから普通の編集として消す
        replace(names.VariableMap.prototype, 'deleteVariableInternal_', ([variable, uses]) => {
            const varId = (variable as {getId(): string}).getId();
            if (!forAll(varId)) return PASS;
            const events = blockly.Events as {setGroup(group: string | boolean): void};
            const {name, type} = global(varId)!;
            inOrder(`variable:${varId}`, null, () => during({what: 'deleteVariable', name, varType: type}, async handle => {
                const free = await options.command({do: 'deleteVariable', varId, check: true}, [], handle);
                if ('refused' in free) return free;
                events.setGroup(true);
                try {
                    for (const block of uses as {workspace: unknown; dispose(heal: boolean, animate: boolean): void}[]) if (block.workspace) block.dispose(true, false);
                } finally {
                    events.setGroup(false);
                }
                return options.command({do: 'deleteVariable', varId}, [], handle);
            }));
            return undefined;
        });
    }
    // スプライトだけの変数を使うブロックをステージへ：VM が同じ ID で作る前に、ホストに作ってもらう
    replace(vm, 'shareBlocksToTarget', async (args, original, self) => {
        const from = args[2] ? runtime.getTargetById(args[2] as string) : undefined;
        if (from && !from.isStage && runtime.getTargetById(args[1] as string)?.isStage) {
            const list = Array.isArray(args[0]) ? args[0] : (args[0] as {blocks?: unknown}).blocks;
            const text = JSON.stringify(list ?? args[0]);
            for (const [id, variable] of Object.entries(from.variables) as [string, {name: string; type: string}][]) {
                const varId = `StageVarFromLocal_${id}`;
                if (!text.includes(JSON.stringify(id)) || forAll(varId)) continue;
                if (!await ask({what: 'addVariable', name: variable.name, varType: variable.type}, {do: 'addVariable', varId, varType: variable.type, name: `Stage: ${variable.name}`})) return undefined;
            }
        }
        return Reflect.apply(original, self, args);
    });

    return {
        dispose() {
            for (const restore of restores.splice(0).reverse()) restore();
        }
    };
}
