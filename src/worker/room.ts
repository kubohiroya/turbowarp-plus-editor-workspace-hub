// SPDX-License-Identifier: MPL-2.0
//
// 2人での共同編集の部屋（詳細設計 16章）。hub-core が作品ごとに1つ持つ。状態だけを扱い、
// 保存や送信はしない。
//
// 操作の経路は2つだけ。どちらを通るかは `isCommandOp` で決まる。
//
// - 編集：担当のターゲットの中だけで済む操作（ブロック、位置、絵、音、値）。担当は、ホストがその人に任せたしるしで、
//   書く人は1人しかいない。だから手元ですぐに実行し、結果をホストへ送る。
// - 命令：作品全体で1つのものを変える操作（スプライトの追加・削除・名前・並び・重なり順、設定、モニター、それらを
//   元に戻す操作、全部のスプライト用の変数の改名・削除、変数の名前の確保）。手元では何もせずにホストの hub へ頼み（`RoomCommand`）、ホストが順番と結果を決め、
//   頼んだタブを含む全部のタブが、届いた op を同じ順に実行する。
//
// 担当もホストだけが変える：手放すときも、ホストの返事が届くまでは移らない。
// 送り箱は、相手の hub に届ける知らせを番号順にためる。相手が受け取った番号（ack）までを捨てるので、切断中の編集も残る。

import type {
    CommandRefusal, Op, RoomCommand, RoomMessage, RoomMessageBody, RoomSide, RoomState, SettingKey, TabId, TargetKey, UndoKey
} from '../types.ts';

export const otherSide = (side: RoomSide): RoomSide => (side === 'host' ? 'guest' : 'host');

const WHOLE_PROJECT = new Set(['spriteAdd', 'spriteDelete', 'order', 'setting', 'monitor', 'roster', 'refs']);
/** An op about something the whole project has one of: only the host's hub makes it, from a command. */
export const isCommandOp = ({target, event}: Pick<Op, 'target' | 'event'>, stage: TargetKey) => WHOLE_PROJECT.has(event.type) ||
    (event.type === 'state' && event.after.name !== undefined) || (target === stage && (event.type === 'var_rename' || event.type === 'var_delete'));

/** Whether `side` may do `op` as an edit. A variable for all sprites is made after the host kept its name. */
export function mayDo(owners: Record<string, RoomSide | null>, side: RoomSide, op: Pick<Op, 'target' | 'event'>, stage: TargetKey): boolean {
    return !isCommandOp(op, stage) && (op.event.type === 'var_create' || owners[op.target] === side);
}

/** As scratch-vm's `StringUtil.unusedName`. */
function unusedName(name: string, used: Set<string>): string {
    if (!used.has(name)) return name;
    const base = name.replace(/\d+$/, '');
    let i = 2;
    while (used.has(base + i)) i++;
    return base + i;
}

type Decision = {ops: Op[]} | {refused: CommandRefusal};
interface VariableEntry { name: string; type: string; scope: TargetKey; isCloud?: boolean }
type JsonBlock = {fields?: Record<string, unknown[]>; inputs?: Record<string, unknown[]>} | unknown[];
type JsonTarget = {name: string; layerOrder?: number; variables?: Record<string, unknown[]>; lists?: Record<string, unknown[]>; broadcasts?: Record<string, string>;
    blocks?: Record<string, JsonBlock>};

/** The variables each block of a project.json target uses, by id. */
function usesInJson(blocks: Record<string, JsonBlock>): Map<string, Set<string>> {
    const uses = new Map<string, Set<string>>();
    for (const [blockId, block] of Object.entries(blocks)) {
        const ids = new Set<string>();
        // 短い形：[12 か 13, 名前, ID, …]
        const short = (value: unknown) => {
            if (Array.isArray(value) && (value[0] === 12 || value[0] === 13) && typeof value[2] === 'string') ids.add(value[2]);
        };
        if (Array.isArray(block)) {
            short(block);
        } else {
            for (const field of Object.values(block.fields ?? {})) if (typeof field[1] === 'string') ids.add(field[1]);
            for (const input of Object.values(block.inputs ?? {})) input.forEach(short);
        }
        if (ids.size) uses.set(blockId, ids);
    }
    return uses;
}
const unescape = (text: string) => text.replace(/&(lt|gt|quot|apos|amp|#(\d+));/g, (_, name: string, code?: string) =>
    (code ? String.fromCodePoint(Number(code)) : ({lt: '<', gt: '>', quot: '"', apos: "'", amp: '&'} as Record<string, string>)[name]));
/** The same for the XML of a `create` op: each field belongs to the block it is in (the worker has no DOM). */
export function usesInXml(xml: string): Map<string, Set<string>> {
    const uses = new Map<string, Set<string>>();
    const open: string[] = [];
    for (const [tag, close, name, attributes, empty] of xml.matchAll(/<(\/?)([a-zA-Z]+)((?:\s+[\w:-]+=(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g)) {
        const isBlock = name === 'block' || name === 'shadow';
        if (close) {
            if (isBlock) open.pop();
            continue;
        }
        const id = /\sid=(?:"([^"]*)"|'([^']*)')/.exec(attributes);
        const value = id && unescape(id[1] ?? id[2]);
        if (isBlock && !empty) open.push(value ?? '');
        else if (name === 'field' && value && tag) {
            const block = open.at(-1) ?? '';
            uses.set(block, (uses.get(block) ?? new Set()).add(value));
        }
    }
    return uses;
}

/** The variables the blocks an op writes use. */
function usesOf({event}: Op): Map<string, Set<string>> {
    const {xml, name, blockId, newValue} = event as unknown as {xml?: string; name?: string; blockId: string; newValue?: unknown};
    if (event.type === 'create') return usesInXml(xml ?? '');
    return event.type === 'change' && (name === 'VARIABLE' || name === 'LIST') ? new Map([[blockId, new Set([String(newValue)])]]) : new Map();
}

/** What the host's hub knows of the whole project, to decide commands. */
export class HostView {
    readonly names: Record<string, string> = {};
    /** Back to front, the stage first. */
    layers: TargetKey[] = [];
    private readonly stage: TargetKey;
    private readonly variables = new Map<string, VariableEntry>();
    /** Deleted variables: blocks written before the deletion was seen may still use one. */
    private readonly gone = new Map<string, VariableEntry>();
    /** The variables each block uses, by target. */
    private readonly uses = new Map<TargetKey, Map<string, Set<string>>>();
    /** Names kept for a variable about to be made. */
    private kept: (VariableEntry & {by: RoomSide})[] = [];
    /** Settings and monitors since the room began: what a later undo goes back to. */
    private readonly values = new Map<string, unknown>();
    /** Who changed each thing last, and in which message to the guest. */
    private readonly changed = new Map<string, {by: RoomSide; seq: number}>();
    /** Renames: blocks written before one was seen still have the old name. */
    private readonly renames: {version: number; seq: number; op: Op}[] = [];

    constructor(projectJson: string, keys: TargetKey[]) {
        const targets = (JSON.parse(projectJson) as {targets: JsonTarget[]}).targets;
        this.stage = keys[0];
        targets.forEach((target, i) => { if (keys[i]) this.addTarget(keys[i], target); });
        this.layers = keys.map((key, i) => ({key, at: targets[i]?.layerOrder ?? 0})).sort((x, y) => x.at - y.at).map(({key}) => key);
    }

    private addTarget(key: TargetKey, target: JsonTarget): void {
        this.names[key] = target.name;
        this.uses.set(key, usesInJson(target.blocks ?? {}));
        for (const [id, v] of Object.entries(target.variables ?? {})) this.variables.set(id, {name: String(v[0]), type: '', scope: key, isCloud: !!v[2]});
        for (const [id, v] of Object.entries(target.lists ?? {})) this.variables.set(id, {name: String(v[0]), type: 'list', scope: key});
        for (const [id, name] of Object.entries(target.broadcasts ?? {})) this.variables.set(id, {name, type: 'broadcast_msg', scope: key});
    }

    /** Follows an op, in the host's order. */
    note(op: Op): void {
        const {target, event} = op;
        switch (event.type) {
        case 'spriteAdd':
            this.addTarget(event.key, event.sprite as JsonTarget);
            if (!this.layers.includes(event.key)) this.layers.push(event.key);
            break;
        case 'spriteDelete':
            delete this.names[event.key];
            this.uses.delete(event.key);
            this.layers = this.layers.filter(key => key !== event.key);
            for (const [id, variable] of [...this.variables]) if (variable.scope === event.key) this.variables.delete(id);
            break;
        case 'state':
            if (event.after.name !== undefined) this.names[target] = event.after.name;
            break;
        case 'create':
        case 'change':
            for (const [block, ids] of usesOf(op)) this.uses.get(target)?.set(block, ids);
            break;
        case 'delete':
            for (const id of (event as {ids?: string[]}).ids ?? [event.blockId as string]) this.uses.get(target)?.delete(id);
            break;
        case 'roster':
            this.layers = [...event.layers];
            break;
        case 'setting':
            // 「ステージ」設定は寸法も決め、寸法だけを変えると設定も変わる：もう一方の前の値は、もう正しくない
            if (event.key === 'stageSettings') this.values.delete('setting:stageSize');
            if (event.key === 'stageSize') this.values.delete('setting:stageSettings');
            this.values.set(`setting:${event.key}`, event.after);
            break;
        case 'monitor':
            this.values.set(subjectOf(op)!, event.after);
            break;
        case 'var_create':
        case 'var_rename': {
            const name = String(event.type === 'var_create' ? event.varName : event.newName);
            const known = this.variables.get(event.varId);
            const entry = {name, type: String((event as {varType?: string}).varType ?? known?.type ?? ''), scope: known?.scope ?? target,
                isCloud: event.type === 'var_create' ? event.isCloud : known?.isCloud};
            this.gone.delete(event.varId);
            this.variables.set(event.varId, entry);
            this.kept = this.kept.filter(each => each.name !== name || each.type !== entry.type);
            break;
        }
        case 'var_delete':
            if (target === this.stage) this.gone.set(event.varId, {name: event.varName, type: event.varType, scope: target, isCloud: event.isCloud});
            this.variables.delete(event.varId);
            break;
        default:
        }
    }

    noteChange(ops: Op[], by: RoomSide, seq: number): void {
        for (const op of ops) {
            const subject = subjectOf(op);
            if (subject) this.changed.set(subject, {by, seq});
        }
    }

    /** What `by` asked, as the ops everybody does; `received`: the last message of this hub the guest's had then. */
    decide(command: RoomCommand, by: RoomSide, owners: Record<string, RoomSide | null>, keys: TargetKey[], received: number, group: string): Decision {
        const mine = (key: TargetKey) => owners[key] === by;
        const project = (op: Omit<Op, 'undoKey'>): Op => ({...op, undoKey: '__project__'});
        switch (command.do) {
        case 'add': {
            if (keys.includes(command.key)) return {refused: 'gone'};
            const sprite = {...command.sprite as JsonTarget};
            sprite.name = this.freeName(sprite.name);
            const at = command.behind ? this.layers.indexOf(command.behind) : -1;
            this.layers.splice(at < 1 ? this.layers.length : at, 0, command.key);
            return {ops: [project({target: command.key, event: {type: 'spriteAdd', key: command.key, sprite, assets: command.assets, group}})]};
        }
        case 'delete':
            if (!keys.includes(command.key)) return {refused: 'gone'};
            if (!mine(command.key)) return {refused: 'not-owner'};
            return {ops: [project({target: command.key, event: {type: 'spriteDelete', key: command.key, sprite: command.sprite, assets: command.assets, group}})]};
        case 'rename': {
            if (!keys.includes(command.key)) return {refused: 'gone'};
            if (!mine(command.key)) return {refused: 'not-owner'};
            const before = this.names[command.key];
            const name = this.freeName(command.name, command.key);
            return {ops: name === before ? [] : [{target: command.key, event: {type: 'state', before: {name: before}, after: {name}, group}}]};
        }
        case 'front':
            if (!keys.includes(command.key)) return {refused: 'gone'};
            if (!mine(command.key)) return {refused: 'not-owner'};
            this.layers = [...this.layers.filter(key => key !== command.key), command.key];
            return {ops: []};
        case 'move': {
            if (!keys.includes(command.key)) return {refused: 'gone'};
            const after = keys.filter(key => key !== command.key);
            const at = command.before ? after.indexOf(command.before) : -1;
            after.splice(at < 1 ? after.length : at, 0, command.key);
            return {ops: [project({target: this.stage, event: {type: 'order', before: [...keys], after, group}})]};
        }
        case 'setting':
            return {ops: [project({target: this.stage, event: {type: 'setting', key: command.key,
                before: this.settingBefore(command.key, command.before), after: command.after, group}})]};
        case 'monitor':
            return {ops: [project({target: this.stage, event: {type: 'monitor', id: command.id, before: command.before, after: command.after, group}})]};
        case 'undo':
            return this.decideUndo(command.ops, by, owners, received);
        case 'name': {
            const {name, varType: type, scope} = command;
            if (this.nameUsed(name, type, scope, by)) return {refused: 'name-used'};
            this.kept.push({name, type, scope, by});
            return {ops: []};
        }
        case 'renameVariable': {
            const {varId, name} = command;
            const variable = this.variables.get(varId);
            if (variable?.scope !== this.stage) return {refused: 'gone'};
            if (this.usedByOther(varId, by, owners)) return {refused: 'in-use'};
            if (this.nameUsed(name, variable.type, this.stage, by, varId)) return {refused: 'name-used'};
            return {ops: [{target: this.stage, event: {type: 'var_rename', varId, oldName: variable.name, newName: name, group}}]};
        }
        case 'deleteVariable': {
            const {varId} = command;
            const variable = this.variables.get(varId);
            if (variable?.scope !== this.stage) return {refused: 'gone'};
            if (this.usedByOther(varId, by, owners)) return {refused: 'in-use'};
            return {ops: command.check ? [] : [{target: this.stage, event: {type: 'var_delete', ...this.fieldsOf(varId, variable), group}}]};
        }
        case 'addVariable': {
            const {varId, varType} = command;
            if (this.variables.has(varId)) return {ops: []};
            if (command.join) {
                const meets = (each: VariableEntry) => each.scope === this.stage && each.type === varType && each.name === command.name;
                if ([...this.variables.values()].some(meets)) return {ops: []};
                // 相手がこの名前で作っている途中：できてから、同じものを使う
                if (this.kept.some(each => each.by !== by && meets(each))) return {refused: 'name-used'};
            }
            const used = [...this.variables.values(), ...this.kept].filter(each => each.type === varType).map(each => each.name);
            const variable = {name: unusedName(command.name, new Set(used)), type: varType, scope: this.stage};
            return {ops: [{target: this.stage, event: {type: 'var_create', ...this.fieldsOf(varId, variable), group}}]};
        }
        }
    }

    private decideUndo(ops: Op[], by: RoomSide, owners: Record<string, RoomSide | null>, received: number): Decision {
        const out: Op[] = [];
        for (const op of ops) {
            const subject = subjectOf(op);
            const last = subject ? this.changed.get(subject) : undefined;
            if (last && last.by !== by && last.seq > received) return {refused: 'other-newer'};
            const {event} = op;
            if (event.type !== 'spriteAdd' && (event.type === 'spriteDelete' || event.type === 'state') && owners[op.target] !== by) return {refused: 'not-owner'};
            if (event.type === 'var_rename' || event.type === 'var_delete') {
                if (this.usedByOther(event.varId, by, owners)) return {refused: 'in-use'};
            }
            if (event.type === 'var_rename' || event.type === 'var_create') {
                const known = this.variables.get(event.varId);
                const name = event.type === 'var_rename' ? event.newName : event.varName;
                if (this.nameUsed(name, event.type === 'var_create' ? event.varType : known?.type ?? '', this.stage, by, event.varId)) return {refused: 'name-used'};
            }
            if (event.type === 'spriteAdd') {
                const sprite = event.sprite as JsonTarget;
                out.push({...op, event: {...event, sprite: {...sprite, name: this.freeName(sprite.name)}}});
            } else if (event.type === 'state' && event.after.name !== undefined) {
                out.push({...op, event: {...event, before: {name: this.names[op.target]}, after: {name: this.freeName(event.after.name, op.target)}}});
            } else {
                out.push(op);
            }
        }
        return {ops: out};
    }

    /** The name first at the host stays; the later one gets a number. */
    private freeName(name: string, own?: TargetKey): string {
        return unusedName(name, new Set(Object.entries(this.names).filter(([key]) => key !== own).map(([, used]) => used)));
    }
    /** The names the guest before had asked for are free. */
    guestLeft(): void {
        this.kept = this.kept.filter(each => each.by === 'host');
    }
    private nameUsed(name: string, type: string, scope: TargetKey, by: RoomSide, own?: string): boolean {
        const meets = (each: VariableEntry) => each.name === name && each.type === type &&
            (scope === this.stage || each.scope === this.stage || each.scope === scope);
        return [...this.variables].some(([id, each]) => id !== own && meets(each)) || this.kept.some(each => each.by !== by && meets(each));
    }
    private usedByOther(varId: string, by: RoomSide, owners: Record<string, RoomSide | null>): boolean {
        return [...this.uses].some(([key, blocks]) => owners[key] === otherSide(by) && [...blocks.values()].some(ids => ids.has(varId)));
    }
    private readonly fieldsOf = (varId: string, {name, type, isCloud}: VariableEntry) =>
        ({varId, varName: name, varType: type, isLocal: false, isCloud: !!isCloud});
    /**
     * Variables made without asking (blocks from a backpack, another package) whose name another one has: they get a
     * free name, everywhere.
     */
    sameNames(ops: Op[]): Op[] {
        const found: Op[] = [];
        for (const {event} of ops) {
            if (event.type !== 'var_create') continue;
            const made = this.variables.get(event.varId);
            if (!made) continue;
            const others = [...this.variables].filter(([id, each]) => id !== event.varId && each.type === made.type &&
                (made.scope === this.stage || each.scope === this.stage || each.scope === made.scope)).map(([, each]) => each.name);
            if (!others.includes(made.name)) continue;
            found.push({target: made.scope, event: {type: 'var_rename', varId: event.varId, oldName: made.name, newName: unusedName(made.name, new Set(others))}});
        }
        return found;
    }
    /** Variables that were deleted while `ops` (noted already) began to use them: they come back. */
    missedDeletions(ops: Op[]): Op[] {
        const found = new Set<string>();
        for (const op of ops) for (const ids of usesOf(op).values()) for (const id of ids) if (this.gone.has(id)) found.add(id);
        return [...found].map(varId => ({target: this.stage, event: {type: 'var_create', ...this.fieldsOf(varId, this.gone.get(varId)!)}}));
    }

    /** The stage settings are one value: with and without settings of their own they have different fields. */
    private settingBefore(key: SettingKey, before: unknown): unknown {
        const subject = `setting:${key}`;
        return key === 'stageSettings' ? this.values.get(subject) ?? before : this.valueBefore(subject, before);
    }

    /** The keys of `before` as the host has them, when somebody changed them in this room. */
    private valueBefore(subject: string, before: unknown): unknown {
        if (!this.values.has(subject)) return before;
        const now = this.values.get(subject);
        const parts = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
        if (!parts(now) || !parts(before)) return now;
        return Object.fromEntries(Object.keys(before).map(key => [key, key in now ? now[key] : before[key]]));
    }

    /** The order and the drawing order after the ops decided, for every tab to take as they are. */
    roster(keys: TargetKey[]): Op {
        this.layers = this.layers.filter(key => keys.includes(key));
        return {target: keys[0], undoKey: '__project__', event: {type: 'roster', order: [...keys], layers: [...this.layers]}};
    }

    noteRename(op: Op, version: number, seq: number): void {
        const refs = refsOf(op, this.stage);
        if (refs) this.renames.push({version, seq, op: refs});
    }
    /** The renames whoever wrote `ops` had not seen: their blocks need the new names. */
    missedRenames(ops: Op[], seen: {version: number} | {seq: number}): Op[] {
        if (!ops.some(({event}) => event.type === 'create' || event.type === 'change')) return [];
        return this.renames.filter(each => 'version' in seen ? each.version > seen.version : each.seq > seen.seq).map(({op}) => op);
    }
}

/** The op that gives blocks with an old name the new one; undefined when `op` renames nothing other targets show. */
function refsOf({target, event}: Op, stage: TargetKey): Op | undefined {
    if (event.type === 'state' && event.after.name !== undefined && event.before.name !== undefined) {
        return {target: stage, undoKey: '__project__', event: {type: 'refs', of: 'sprite', from: event.before.name, to: event.after.name}};
    }
    if (event.type === 'var_rename' && target === stage) {
        return {target: stage, undoKey: '__project__', event: {type: 'refs', of: 'variable', from: event.varId, to: String(event.newName)}};
    }
    return undefined;
}

/** `op` without a change of the drawing order. */
export function withoutLayer(op: Op): Op {
    if (op.event.type !== 'state' || op.event.after.layerOrder === undefined) return op;
    const {layerOrder: _after, ...after} = op.event.after;
    const {layerOrder: _before, ...before} = op.event.before;
    return {...op, event: {...op.event, before, after}};
}

/** What an op of the whole project is about. */
export function subjectOf({target, event}: Op): string | undefined {
    switch (event.type) {
    // 「ステージ」設定とステージの寸法は同じもの：相手が後から変えた方を、取り消しで戻さない
    case 'setting': return `setting:${event.key === 'stageSettings' ? 'stageSize' : event.key}`;
    case 'monitor': return `monitor:${event.id}`;
    case 'order': return 'order';
    case 'spriteAdd':
    case 'spriteDelete': return `sprite:${event.key}`;
    case 'state': return event.after.name === undefined ? undefined : `sprite:${target}`;
    case 'var_create':
    case 'var_rename':
    case 'var_delete': return `variable:${event.varId}`;
    default: return undefined;
    }
}

export class Room {
    readonly side: RoomSide;
    readonly owners: Record<string, RoomSide | null> = {};
    readonly stage: TargetKey;
    /** Targets the guest lets go, until the host says who has them. */
    readonly giving = new Set<TargetKey>();
    /** Who asks for a target the other has: the host's hub decides, as for the owners. */
    readonly wants = new Map<TargetKey, RoomSide>();
    private outbox: RoomMessage[] = [];
    private lastSent = 0;
    /** The last message of the other hub this one has applied. */
    received = 0;
    /** Only at the host. */
    readonly host: HostView | null;
    /** The bridge tab, while the other side answers. A guest asks nothing without it. */
    bridge: TabId | null = null;
    /** The stay of the guest (`RoomState.id`). */
    id: string | null = null;
    /** The host waits for a guest: what is done now will be in the project the guest gets. */
    alone = false;
    ending: RoomState['ending'] = null;
    /** The guest's undos the host has not answered. */
    readonly undoing = new Map<string, {undoKey: UndoKey; redo: boolean}>();
    /** The version each message of the other hub got here. */
    private readonly arrived: {version: number; seq: number}[] = [];

    constructor(side: RoomSide, keys: TargetKey[], host: HostView | null) {
        this.side = side;
        this.stage = keys[0];
        this.host = host;
        for (const key of keys) this.owners[key] = null;
    }

    send(body: RoomMessageBody): number {
        this.lastSent++;
        if (!this.alone) this.outbox.push({...body, seq: this.lastSent});
        return this.lastSent;
    }

    /** What the other hub has not confirmed yet. Forgets everything up to `ack`. */
    waiting(ack: number): RoomMessage[] {
        this.outbox = this.outbox.filter(message => message.seq > ack);
        return this.outbox;
    }

    state(): RoomState {
        return {id: this.id, side: this.side, owners: {...this.owners}, stage: this.stage, giving: [...this.giving], wants: Object.fromEntries(this.wants), ending: this.ending, waiting: this.outbox.length, received: this.received,
            linked: this.bridge !== null, bridge: this.bridge};
    }

    /** At the host: a new guest comes in, with nothing said yet. Returns the last message the project has. */
    welcome(id: string): number {
        this.id = id;
        this.alone = false;
        this.outbox = [];
        this.received = 0;
        this.arrived.length = 0;
        for (const key of Object.keys(this.owners)) if (this.owners[key] === 'guest') this.owners[key] = null;
        this.wants.clear();
        this.host!.guestLeft();
        return this.lastSent;
    }

    /** Ends it, after the other hub has what waits here. True when there is nothing to wait for. */
    end(): boolean {
        if (!this.bridge) return true;
        if (!this.ending) {
            this.ending = 'asked';
            this.send({kind: 'end'});
        }
        return false;
    }
    /** The other hub ends it, or answers. True when that was the answer. */
    hearEnd(): boolean {
        if (this.ending) return true;
        this.ending = 'agreed';
        this.send({kind: 'end'});
        return false;
    }
    /** Nothing more comes: the answer arrived, or the line is gone. */
    get over(): boolean {
        return !!this.ending && (!this.bridge || (this.ending === 'agreed' && !this.outbox.length));
    }

    noteArrived(version: number, seq: number): void {
        this.arrived.push({version, seq});
    }
    /** The last message of the other hub a tab at `version` had. */
    seenAt(version: number): number {
        return this.arrived.findLast(each => each.version <= version)?.seq ?? 0;
    }

    /** The sprites `ops` add belong to `side`; the deleted ones to nobody. */
    noteSprites(ops: Op[], side: RoomSide): void {
        for (const {event} of ops) {
            if (event.type === 'spriteAdd') this.owners[event.key] = side;
            else if (event.type === 'spriteDelete') {
                delete this.owners[event.key];
                this.giving.delete(event.key);
                this.wants.delete(event.key);
            }
        }
    }

    /** "I'll do it": the host decides; a guest asks the host. */
    take(target: TargetKey, by: RoomSide = this.side): void {
        if (this.side === 'guest') this.send({kind: 'want', target});
        else if (this.owners[target] === null) this.assign(target, by);
        else if (this.owners[target] === otherSide(by) && !this.wants.has(target)) this.want(target, by);
    }
    dropWant(target: TargetKey): void {
        if (!this.wants.has(target)) return;
        if (this.side === 'guest') this.send({kind: 'unwant', target});
        else this.want(target, null);
    }
    private want(target: TargetKey, by: RoomSide | null): void {
        this.hearWant(target, by);
        this.send({kind: 'wanted', target, by});
    }
    private hearWant(target: TargetKey, by: RoomSide | null): void {
        if (by && target in this.owners) this.wants.set(target, by);
        else this.wants.delete(target);
    }
    /** Lets an own target go: to the other person, or to nobody. The host decides; a guest asks. False when it is not this side's. */
    give(target: TargetKey, toOther: boolean): boolean {
        if (this.owners[target] !== this.side || this.giving.has(target)) return false;
        if (this.side === 'guest') {
            this.giving.add(target);
            this.send({kind: 'give', target, toOther});
        } else {
            this.assign(target, toOther ? 'guest' : null);
        }
        return true;
    }
    private assign(target: TargetKey, owner: RoomSide | null): void {
        this.owners[target] = owner;
        this.wants.delete(target);
        this.send({kind: 'owner', target, owner});
    }

    /** Applies what the other hub said about owners. */
    hear(message: RoomMessage): void {
        if (message.kind === 'want') {
            this.take(message.target, 'guest');
        } else if (message.kind === 'give') {
            if (this.owners[message.target] === 'guest') this.assign(message.target, message.toOther ? 'host' : null);
        } else if (message.kind === 'unwant') {
            this.dropWant(message.target);
        } else if (message.kind === 'wanted') {
            this.hearWant(message.target, message.by);
        } else if (message.kind === 'owner') {
            this.giving.delete(message.target);
            this.wants.delete(message.target);
            if (message.target in this.owners) this.owners[message.target] = message.owner;
        }
    }
}
