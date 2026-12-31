// SPDX-License-Identifier: MPL-2.0
//
// 共同編集の部屋の試験（RM、turbowarp-plus-editor#1073）。hub-core を Node で動かす。

import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import type {HubPortApiRoom, Op, RoomMessage, RoomSide} from '../../../src/types.ts';
import {usesInXml} from '../../../src/worker/room.ts';
import {ok, type TabHarness} from '../../support/hub-harness.ts';
import {api2, changeField, createBlock, op, opsBatches, startEditing, tKey} from '../../support/stage2-hub.ts';

const room = (tab: TabHarness) => tab.api as unknown as HubPortApiRoom;
async function inRoom(t: TestContext, side: RoomSide) {
    const editing = await startEditing(t);
    ok(await room(editing.tabs[0]).joinRoom(editing.key, side));
    const [tab] = editing.tabs;
    return {...editing, tab, send: (baseVersion: number, ops: Op[]) => api2(tab).applyOps({key: editing.key, reqId: tab.reqId(), baseVersion, ops})};
}
const from = (seq: number, ops: Op[]): RoomMessage => ({seq, kind: 'ops', ops, assets: [], by: 'guest'});
const code = (answer: {ok: boolean; error?: {code: string}}) => answer.ok ? 'ok' : answer.error!.code;

test('RM-01 an edit based on a version before several batches of the other person is taken', async t => {
    const {tab, key, send} = await inRoom(t, 'host');
    ok(await room(tab).takeTarget(key, tKey(1)));
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'want', target: tKey(2)}]));
    for (let i = 0; i < 6; i++) ok(await room(tab).roomReceive(key, [from(2 + i, [createBlock(tKey(2), `p${i}`)])]));
    assert.equal(ok(await send(0, [createBlock(tKey(1), 'mine')])).version, 7);
    // 自分側の別の編集が間に入った時は、これまでどおり追い付いてから
    assert.equal(code(await send(0, [createBlock(tKey(1), 'late')])), 'version-gap');
});

const setting = (after: unknown, before: unknown = 30) => ({do: 'setting', key: 'framerate', before, after}) as const;
const sprite = (name: string) => ({name, variables: {}, lists: {}, broadcasts: {}});
const sent = async (tab: TabHarness, key: Parameters<HubPortApiRoom['joinRoom']>[0]) => ok(await room(tab).roomOutbox(key, 0)).messages;

test('RM-02 only the owner edits a target, and nobody changes the whole project by an edit', async t => {
    const {tab, key, send} = await inRoom(t, 'host');
    assert.equal(code(await send(0, [createBlock(tKey(1), 'x')])), 'not-owner', 'nobody has it yet');
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'want', target: tKey(1)}]));
    assert.equal(code(await send(0, [changeField(tKey(1), 'x', 1, 2)])), 'not-owner');
    ok(await room(tab).takeTarget(key, tKey(2)));
    for (const event of [
        {type: 'setting', key: 'framerate', before: 30, after: 60}, {type: 'spriteAdd', key: 's:me:1', sprite: sprite('New'), assets: []},
        {type: 'spriteDelete', key: tKey(2), sprite: {}, assets: []}, {type: 'order', before: [], after: []}, {type: 'state', before: {name: 'a'}, after: {name: 'b'}}
    ]) assert.equal(code(await send(0, [op(tKey(2), event as Op['event'])])), 'not-owner', event.type);
    ok(await send(0, [createBlock(tKey(2), 'y')]));
});

test('RM-03 messages come once and in order: repeated ones are skipped, and after a missing one it waits', async t => {
    const {tab, tabs, key, listeners} = await inRoom(t, 'host');
    const messages = [from(1, [createBlock(tKey(2), 'a')]), from(2, [createBlock(tKey(2), 'b')])];
    assert.equal(ok(await room(tab).roomReceive(key, messages)).received, 2);
    assert.equal(ok(await room(tab).roomReceive(key, messages)).received, 2);
    assert.equal(ok(await room(tab).roomReceive(key, [from(4, [createBlock(tKey(2), 'd')])])).received, 2);
    assert.equal(opsBatches(listeners[1]).length, 2);
    assert.equal(tabs.length, 2);
});

test('RM-04 two ask for the same sprite: the host\'s hub decides once, and the give follows the edits', async t => {
    const {tab, key, send} = await inRoom(t, 'host');
    ok(await room(tab).takeTarget(key, tKey(1)));
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'want', target: tKey(1)}]));
    assert.equal(ok(await room(tab).joinRoom(key, 'host')).room.owners[tKey(1)], 'host');
    ok(await send(0, [createBlock(tKey(1), 'last')]));
    ok(await room(tab).giveTarget(key, tKey(1), true));
    assert.equal(code(await room(tab).giveTarget(key, tKey(1), true)), 'not-owner');
    const {messages} = ok(await room(tab).roomOutbox(key, 0));
    assert.deepEqual(messages.map(each => each.kind === 'owner' ? each.owner : each.kind), ['host', 'wanted', 'ops', 'guest']);
    assert.equal(ok(await room(tab).roomOutbox(key, 3)).messages.length, 1);
});

test('RM-05 a command of the guest is decided at the host, once, and comes back as ops for everybody', async t => {
    const {tab, key, listeners} = await inRoom(t, 'host');
    ok(await room(tab).command(key, 'h1', {do: 'add', key: 's:h:1' as never, sprite: sprite('Cat'), assets: []}));
    const ask: RoomMessage = {seq: 1, kind: 'command', id: 'g1', received: 0, assets: [], command: {do: 'add', key: 's:g:1' as never, sprite: sprite('Cat'), assets: []}};
    ok(await room(tab).roomReceive(key, [ask]));
    ok(await room(tab).roomReceive(key, [ask]));
    const messages = (await sent(tab, key)).filter(each => each.kind === 'ops');
    assert.deepEqual(messages.map(each => [each.by, each.command]), [['host', 'h1'], ['guest', 'g1']]);
    const names = messages.flatMap(each => each.ops.flatMap(({event}) => event.type === 'spriteAdd' ? [(event.sprite as {name: string}).name] : []));
    assert.deepEqual(names, ['Cat', 'Cat2']);
    // 頼んだタブにも、ほかのタブと同じものが届く
    for (const listener of listeners) assert.equal(opsBatches(listener).length, 2);
    const {owners} = ok(await room(tab).joinRoom(key, 'host')).room;
    assert.deepEqual([owners['s:h:1'], owners['s:g:1']], ['host', 'guest']);
});

test('RM-06 a guest does nothing by itself: a command only waits for the host, and without a line it is refused', async t => {
    const {tab, key, listeners} = await inRoom(t, 'guest');
    ok(await room(tab).command(key, 'g1', setting(60)));
    assert.deepEqual(await sent(tab, key), []);
    assert.equal(code(await room(tab).takeTarget(key, tKey(1))), 'offline');
    ok(await room(tab).roomLink(key, true));
    ok(await room(tab).command(key, 'g2', setting(60)));
    assert.deepEqual((await sent(tab, key)).map(each => each.kind), ['command']);
    assert.equal(opsBatches(listeners[0]).length, 0);
});

test('RM-07 blocks written before a rename was seen get the new name after it; those written after do not need it', async t => {
    const {tab, key} = await inRoom(t, 'host');
    ok(await room(tab).takeTarget(key, tKey(1)));
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'want', target: tKey(2)}]));
    ok(await room(tab).command(key, 'h1', {do: 'rename', key: tKey(1), name: 'Dog'}));
    const last = (await sent(tab, key)).at(-1)!.seq;
    const edit = (seq: number, seen: number): RoomMessage => ({...from(seq, [createBlock(tKey(2), `b${seq}`)]), seen} as RoomMessage);
    ok(await room(tab).roomReceive(key, [edit(2, last)]));
    assert.equal((await sent(tab, key)).at(-1)!.seq, last);
    ok(await room(tab).roomReceive(key, [edit(3, last - 1)]));
    const [refs] = (await sent(tab, key)).slice(-1);
    assert.ok(refs.kind === 'ops' && refs.ops[0].event.type === 'refs' && refs.ops[0].event.to === 'Dog');
});

test('RM-08 the host keeps a variable name for the first who asks, until it is made', async t => {
    const {tab, key} = await inRoom(t, 'host');
    const name = {do: 'name', varType: '', name: 'score', scope: tKey(0)} as const;
    ok(await room(tab).command(key, 'h1', name));
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'command', id: 'g1', received: 0, assets: [], command: name}]));
    assert.deepEqual((await sent(tab, key)).map(each => each.kind === 'answer' && [each.id, each.refused]), [['g1', 'name-used']]);
});

test('RM-09 an undo the guest asked for is refused when the host changed the same thing meanwhile', async t => {
    const {tab, key} = await inRoom(t, 'host');
    const undo = (seq: number, received: number): RoomMessage => ({seq, kind: 'command', id: `u${seq}`, received, assets: [],
        command: {do: 'undo', ops: [op(tKey(0), {type: 'setting', key: 'framerate', before: 60, after: 30} as Op['event'], '__project__')]}});
    ok(await room(tab).command(key, 'h1', setting(50)));
    ok(await room(tab).roomReceive(key, [undo(1, 0), undo(2, 1)]));
    const messages = await sent(tab, key);
    assert.deepEqual(messages.map(each => each.kind === 'answer' ? each.refused : each.kind), ['ops', 'other-newer', 'ops']);
});

test('RM-15 the stage settings and the stage size are about the same thing: values before, and undo', async t => {
    const {tab, key} = await inRoom(t, 'host');
    const [plain, wide, small] = [{width: 480, height: 360}, {width: 640, height: 360, mode: 'short'}, {width: 200, height: 100}];
    const change = (id: string, name: 'stageSettings' | 'stageSize', before: object, after: object) =>
        room(tab).command(key, id, {do: 'setting', key: name, before, after});
    ok(await change('h1', 'stageSettings', plain, wide));
    // 頼んだ時の前の値が古くても、ホストの値を使う
    ok(await change('h2', 'stageSettings', plain, {...wide, mode: 'expand'}));
    ok(await change('h3', 'stageSize', {width: 640, height: 360}, small));
    ok(await change('h4', 'stageSettings', {...small, mode: 'fixed'}, wide));
    const undo = {type: 'setting', key: 'stageSettings', before: wide, after: plain} as Op['event'];
    ok(await room(tab).command(key, 'h5', {do: 'setting', key: 'stageSize', before: plain, after: small}));
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'command', id: 'u1', received: 4, assets: [], command: {do: 'undo', ops: [op(tKey(0), undo, '__project__')]}}]));
    const messages = await sent(tab, key);
    assert.deepEqual(messages.flatMap(each => each.kind === 'ops' ? each.ops.map(({event}) => event.type === 'setting' && event.before) : []),
        [plain, wide, {width: 640, height: 360}, {...small, mode: 'fixed'}, plain]);
    const answer = messages.at(-1)!;
    assert.equal(answer.kind === 'answer' && answer.refused, 'other-newer');
});

test('RM-10 the variables of a create op are found per block, in nested blocks, after them and with escaped ids', () => {
    const uses = usesInXml('<block type="data_setvariableto" id="a"><value name="VALUE"><shadow type="text" id="s"/><block type="data_variable" id="b">' +
        '<field name="VARIABLE" id="v&amp;&lt;1" variabletype="">in &gt; name</field></block></value><next><block type="x" id="c"/></next>' +
        '<field name="VARIABLE" id="v2">n</field><field name="OTHER">z</field></block>');
    assert.deepEqual([...uses].map(([block, ids]) => [block, ...ids]).sort(), [['a', 'v2'], ['b', 'v&<1']]);
});

test('RM-11 a variable for all sprites is renamed or deleted by anybody, unless blocks of the other person use it', async t => {
    const {tab, key, listeners} = await inRoom(t, 'host');
    const make = {type: 'var_create', varId: 'g1', varName: 'score', varType: '', isLocal: false, isCloud: false} as Op['event'];
    const block = (id: string) => op(tKey(2), {type: 'create', blockId: id, ids: [id], xml: `<block type="data_variable" id="${id}"><field name="VARIABLE" id="g1">score</field></block>`} as Op['event']);
    const ask = (id: string, command: object) => room(tab).command(key, id, command as never).then(ok);
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'want', target: tKey(2)}, from(2, [op(tKey(0), make)]), from(3, [block('b1')])]));
    const count = () => opsBatches(listeners[0]).length;
    const before = count();
    await ask('h1', {do: 'renameVariable', varId: 'g1', name: 'points'});
    await ask('h2', {do: 'deleteVariable', varId: 'g1'});
    assert.equal(count(), before, 'the block of the guest uses it');
    ok(await room(tab).roomReceive(key, [from(4, [op(tKey(2), {type: 'delete', blockId: 'b1', ids: ['b1'], oldXml: ''} as Op['event'])])]));
    await ask('h3', {do: 'deleteVariable', varId: 'g1', check: true});
    await ask('h4', {do: 'deleteVariable', varId: 'g1'});
    assert.equal(opsBatches(listeners[0]).at(-1)!.ops[0].event.type, 'var_delete');
    // 削除を見る前に使い始めたブロック：変数を戻す
    ok(await room(tab).roomReceive(key, [from(5, [block('b2')])]));
    const back = opsBatches(listeners[0]).at(-1)!.ops[0].event;
    assert.ok(back.type === 'var_create' && back.varId === 'g1' && back.varName === 'score');
});

test('RM-12 a guest who comes gets the project as it is and goes on from there; one with work of their own does not', async t => {
    const host = await startEditing(t);
    const [tab] = host.tabs;
    const {key} = host;
    ok(await room(tab).joinRoom(key, 'host', true));
    ok(await room(tab).takeTarget(key, tKey(1)));
    const edit = async (id: string, baseVersion: number) =>
        ok(await api2(tab).applyOps({key, reqId: tab.reqId(), baseVersion, ops: [createBlock(tKey(1), id)]}));
    await edit('early', 0);
    // 参加者が来る前の分は、送り箱にためない：作品に入っている
    assert.deepEqual(await sent(tab, key), []);
    const {welcome} = ok(await room(tab).roomWelcome(key));
    assert.equal(welcome.batches.flat().length, 1);
    await edit('during', 1);

    const fresh = await startEditing(t);
    ok(await room(fresh.tabs[0]).roomAdopt(fresh.key, welcome));
    const state = ok(await room(fresh.tabs[0]).roomState(fresh.key)).room!;
    assert.deepEqual([state.side, state.id, state.received, state.owners[tKey(1)]], ['guest', welcome.room, welcome.seq, 'host']);
    const later = await sent(tab, key);
    assert.deepEqual(later.map(message => message.seq), [welcome.seq + 1]);
    assert.equal(ok(await room(fresh.tabs[0]).roomReceive(fresh.key, later)).received, welcome.seq + 1);
    const caught = ok(await api2(fresh.tabs[0]).catchUp(fresh.key, -1));
    assert.deepEqual(caught.batches.flatMap(batch => batch.ops).map(({event}) => event.type === 'create' && event.blockId), ['early', 'during']);

    const own = await startEditing(t);
    ok(await api2(own.tabs[0]).applyOps({key: own.key, reqId: own.tabs[0].reqId(), baseVersion: 0, ops: [createBlock(tKey(1), 'mine')]}));
    assert.equal(code(await room(own.tabs[0]).roomAdopt(own.key, welcome)), 'unsaved');
    assert.equal(ok(await room(own.tabs[0]).roomState(own.key)).room, null);

    // つながっている間は、ほかの人を入れない
    ok(await room(tab).roomLink(key, true));
    assert.equal(code(await room(tab).roomWelcome(key)), 'full');
    ok(await room(tab).roomLink(key, false));
    assert.notEqual(ok(await room(tab).roomWelcome(key)).welcome.room, welcome.room);
});

test('RM-13 a target of the other is asked for: the host keeps who asks, until it is given, kept or not wanted any more', async t => {
    const {tab, key} = await inRoom(t, 'host');
    const wants = async () => ok(await room(tab).roomState(key)).room!.wants;
    const said = async () => (await sent(tab, key)).flatMap(message => message.kind === 'wanted' ? [[message.target, message.by]] : []);
    ok(await room(tab).takeTarget(key, tKey(1)));
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'want', target: tKey(1)}, {seq: 2, kind: 'want', target: tKey(1)}]));
    assert.deepEqual(await wants(), {[tKey(1)]: 'guest'});
    assert.deepEqual(await said(), [[tKey(1), 'guest']], 'said once');
    ok(await room(tab).dropWant(key, tKey(1)));
    assert.deepEqual(await wants(), {});
    ok(await room(tab).roomReceive(key, [{seq: 3, kind: 'want', target: tKey(1)}, {seq: 4, kind: 'unwant', target: tKey(1)}]));
    assert.deepEqual([await wants(), (await said()).map(([, by]) => by)], [{}, ['guest', null, 'guest', null]]);
    ok(await room(tab).roomReceive(key, [{seq: 5, kind: 'want', target: tKey(1)}]));
    ok(await room(tab).giveTarget(key, tKey(1), true));
    assert.deepEqual(await wants(), {});
    // ホストが頼む番。自分のものや、ないものは頼まない
    ok(await room(tab).takeTarget(key, tKey(1)));
    ok(await room(tab).takeTarget(key, 'no-such' as never));
    assert.deepEqual(await wants(), {[tKey(1)]: 'host'});
    ok(await room(tab).roomReceive(key, [{seq: 6, kind: 'give', target: tKey(1), toOther: true}]));
    const {wants: now, owners} = ok(await room(tab).roomState(key)).room!;
    assert.deepEqual([now, owners[tKey(1)]], [{}, 'host']);

    const guest = await inRoom(t, 'guest');
    assert.equal(code(await room(guest.tab).dropWant(guest.key, tKey(1))), 'offline');
    ok(await room(guest.tab).roomLink(guest.key, true));
    ok(await room(guest.tab).roomReceive(guest.key, [{seq: 1, kind: 'owner', target: tKey(1), owner: 'host'}, {seq: 2, kind: 'wanted', target: tKey(1), by: 'guest'}]));
    assert.deepEqual(ok(await room(guest.tab).roomState(guest.key)).room!.wants, {[tKey(1)]: 'guest'});
    ok(await room(guest.tab).dropWant(guest.key, tKey(1)));
    assert.equal((await sent(guest.tab, guest.key)).at(-1)!.kind, 'unwant');
});

test('RM-14 it ends for both after what each still had to send; without a line at once, and its guest does not fit the next room', async t => {
    const roomNow = async (each: {tab: TabHarness; key: Parameters<HubPortApiRoom['joinRoom']>[0]}) => ok(await room(each.tab).roomState(each.key)).room;
    const host = await inRoom(t, 'host');
    ok(await room(host.tab).takeTarget(host.key, tKey(1)));
    ok(await room(host.tab).roomLink(host.key, true));
    ok(await host.send(0, [createBlock(tKey(1), 'last')]));
    ok(await room(host.tab).endRoom(host.key));
    ok(await room(host.tab).endRoom(host.key));
    assert.equal((await roomNow(host))!.ending, 'asked');
    const out = await sent(host.tab, host.key);
    assert.deepEqual(out.map(each => each.kind), ['owner', 'ops', 'end']);

    const guest = await inRoom(t, 'guest');
    ok(await room(guest.tab).roomLink(guest.key, true));
    ok(await room(guest.tab).roomReceive(guest.key, out));
    // 答えが届いたと分かるまでは、部屋を残す
    assert.equal((await roomNow(guest))!.ending, 'agreed');
    const back = await sent(guest.tab, guest.key);
    assert.deepEqual(back.map(each => each.kind), ['end']);
    ok(await room(host.tab).roomReceive(host.key, back));
    assert.equal(await roomNow(host), null);
    ok(await room(guest.tab).roomOutbox(guest.key, back.at(-1)!.seq));
    assert.equal(await roomNow(guest), null);
    // どちらも、担当に関係なく編集できる
    ok(await host.send(1, [createBlock(tKey(2), 'alone')]));
    ok(await guest.send(1, [createBlock(tKey(2), 'alone')]));
    for (const each of [host, guest]) assert.equal(each.listeners[0].calls.flat().filter(event => event.type === 'room').at(-1)!.room, null);

    // 答える前に線が切れた：待たない
    ok(await room(host.tab).joinRoom(host.key, 'host', true));
    const first = ok(await room(host.tab).roomWelcome(host.key)).welcome.room;
    ok(await room(host.tab).roomLink(host.key, true));
    ok(await room(host.tab).endRoom(host.key));
    ok(await room(host.tab).roomLink(host.key, false));
    assert.equal(await roomNow(host), null);
    ok(await room(host.tab).joinRoom(host.key, 'host', true));
    assert.notEqual(ok(await room(host.tab).roomWelcome(host.key)).welcome.room, first);
    ok(await room(host.tab).endRoom(host.key));
    assert.equal(await roomNow(host), null);
    assert.equal(code(await room(host.tab).endRoom(host.key)), 'unknown-project');
});
