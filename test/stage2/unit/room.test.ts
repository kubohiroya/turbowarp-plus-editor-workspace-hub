// SPDX-License-Identifier: MPL-2.0
//
// 共同編集の部屋の試験（RM、turbowarp-plus-editor#1073）。hub-core を Node で動かす。

import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import type {HubPortApiRoom, Op, RoomMessage, RoomPerson, RoomSide} from '../../../src/types.ts';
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
    ok(await room(tab).giveTarget(key, tKey(1), 'guest'));
    assert.equal(code(await room(tab).giveTarget(key, tKey(1), 'guest')), 'not-owner');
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
    ok(await room(tab).giveTarget(key, tKey(1), 'guest'));
    assert.deepEqual(await wants(), {});
    // ホストが頼む番。自分のものや、ないものは頼まない
    ok(await room(tab).takeTarget(key, tKey(1)));
    ok(await room(tab).takeTarget(key, 'no-such' as never));
    assert.deepEqual(await wants(), {[tKey(1)]: 'host'});
    ok(await room(tab).roomReceive(key, [{seq: 6, kind: 'give', target: tKey(1), to: 'host'}]));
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

/* --- three to five people --- */

const openHost = async (t: TestContext) => {
    const editing = await startEditing(t);
    const [tab] = editing.tabs;
    ok(await room(tab).joinRoom(editing.key, 'host', true));
    const {key} = editing;
    const state = async () => ok(await room(tab).roomState(key)).room;
    const come = async (who?: string) => ok(await room(tab).roomWelcome(key, who)).welcome;
    const outbox = async (person: RoomPerson, ack = 0) => ok(await room(tab).roomOutbox(key, ack, person)).messages;
    return {...editing, tab, state, come, outbox, send: (baseVersion: number, ops: Op[]) => api2(tab).applyOps({key, reqId: tab.reqId(), baseVersion, ops})};
};

test('RM-16 up to four guests come, each with a place of their own; the fifth does not', async t => {
    const {tab, key, state, come} = await openHost(t);
    const all = [await come(), await come(), await come(), await come()];
    assert.deepEqual(all.map(({me}) => me), ['guest', 'guest2', 'guest3', 'guest4']);
    assert.equal(new Set(all.map(each => each.room)).size, 4);
    assert.deepEqual(all[2].people.map(({id}) => id), ['guest', 'guest2']);
    assert.equal(code(await room(tab).roomWelcome(key)), 'full');
    assert.deepEqual((await state())!.people.map(({id}) => id), ['guest', 'guest2', 'guest3', 'guest4']);
});

test('RM-17 the edits of a guest go on to the other guests in the host\'s order, and not back; each confirms for themselves', async t => {
    const {tab, key, come, outbox, send} = await openHost(t);
    ok(await room(tab).takeTarget(key, tKey(0)));
    const [one, two] = [await come(), await come()];
    // 番号は全員で1つ。来る前の分は、作品に入っている
    const start = two.seq;
    assert.ok(one.seq < start);
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'want', target: tKey(1)}, {...from(2, [createBlock(tKey(1), 'a')]), by: 'host'} as RoomMessage], 'guest'));
    ok(await send(1, [createBlock(tKey(0), 'h')]));
    const kinds = (messages: RoomMessage[]) => messages.filter(({seq}) => seq > start).map(each => each.kind === 'ops' ? each.by : each.kind);
    assert.deepEqual(kinds(await outbox('guest')), ['owner', 'none', 'host']);
    assert.deepEqual(kinds(await outbox('guest2')), ['owner', 'guest', 'host'], 'whose they are is known by the line, not by what they say');
    // 1人が受け取っても、もう1人の分は残る
    assert.equal((await outbox('guest2', start + 3)).length, 0);
    assert.deepEqual(kinds(await outbox('guest')), ['owner', 'none', 'host']);
    // 答えは、頼んだ人だけに
    const name = {do: 'name', varType: '', name: 'score', scope: tKey(0)} as const;
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'command', id: 'g2', received: start, assets: [], command: name}], 'guest2'));
    ok(await room(tab).roomReceive(key, [{seq: 3, kind: 'command', id: 'g1', received: start, assets: [], command: name}], 'guest'));
    assert.deepEqual([(await outbox('guest')).at(-2)!.kind, (await outbox('guest2')).at(-1)!.kind], ['none', 'none']);
    const answer = (await outbox('guest')).at(-1)!;
    assert.ok(answer.kind === 'answer' && answer.refused === 'name-used', 'another guest keeps the name');
});

test('RM-18 a target goes from guest to guest; only the one who asks or has it ends an asking', async t => {
    const {tab, key, state, come} = await openHost(t);
    for (let i = 0; i < 3; i++) await come();
    const say = async (person: RoomPerson, ...messages: RoomMessage[]) => ok(await room(tab).roomReceive(key, messages, person));
    await say('guest', {seq: 1, kind: 'want', target: tKey(1)});
    await say('guest2', {seq: 1, kind: 'want', target: tKey(1)});
    await say('guest3', {seq: 1, kind: 'want', target: tKey(1)}, {seq: 2, kind: 'unwant', target: tKey(1)});
    assert.deepEqual((await state())!.wants, {[tKey(1)]: 'guest2'});
    await say('guest2', {seq: 2, kind: 'give', target: tKey(1), to: 'guest3'});
    assert.equal((await state())!.owners[tKey(1)], 'guest', 'not theirs to give');
    await say('guest', {seq: 2, kind: 'give', target: tKey(1), to: 'guest2'});
    const now = (await state())!;
    assert.deepEqual([now.owners[tKey(1)], now.wants], ['guest2', {}]);
    await say('guest2', {seq: 3, kind: 'give', target: tKey(1), to: 'guest4'});
    assert.equal((await state())!.owners[tKey(1)], null, 'nobody of that name is there');
});

test('RM-19 one guest leaves or is let out: their targets are free, the others go on, and the last one ends it', async t => {
    const {tab, key, state, come, outbox} = await openHost(t);
    for (const [i, person] of (['guest', 'guest2', 'guest3'] as const).entries()) {
        await come();
        ok(await room(tab).roomLink(key, true, person));
        ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'want', target: tKey(i)}], person));
    }
    ok(await room(tab).roomReceive(key, [{seq: 2, kind: 'end'}], 'guest2'));
    let now = (await state())!;
    assert.deepEqual([now.ending, now.owners[tKey(1)], now.people.map(({id}) => id)], [null, null, ['guest', 'guest3']]);
    const last = (await outbox('guest2')).at(-1)!;
    assert.equal(last.kind, 'end');
    const others = (await outbox('guest')).slice(-3);
    assert.deepEqual(others.map(each => each.kind), ['none', 'owner', 'people']);
    // 外した人の、途中だった編集は入れない
    ok(await room(tab).roomRemove(key, 'guest3'));
    const {version} = ok(await api2(tab).claimEdit(key));
    ok(await room(tab).roomReceive(key, [from(2, [createBlock(tKey(2), 'late')]), {seq: 3, kind: 'end'}], 'guest3'));
    assert.equal(ok(await api2(tab).claimEdit(key)).version, version);
    now = (await state())!;
    assert.deepEqual([now.people.map(({id}) => id), now.owners[tKey(2)]], [['guest'], null]);
    assert.equal(code(await room(tab).roomRemove(key, 'guest3')), 'unknown-project');
    ok(await room(tab).roomReceive(key, [{seq: 2, kind: 'end'}], 'guest'));
    assert.equal((await state())!.ending, 'agreed');

    // 最後の1人を外したら、すべてホストのもの
    const other = await openHost(t);
    await other.come();
    ok(await room(other.tab).roomReceive(other.key, [{seq: 1, kind: 'want', target: tKey(1)}], 'guest'));
    ok(await room(other.tab).roomRemove(other.key, 'guest'));
    assert.deepEqual(Object.values((await other.state())!.owners), ['host', 'host', 'host']);
});

test('RM-23 a guest who was let out hears it, answers and is alone at once, in whatever order the receipt and the answer come', async t => {
    for (const receiptFirst of [true, false]) {
        const host = await openHost(t);
        await host.come();
        const welcome = await host.come();
        const {tabs: [tab], key} = await startEditing(t);
        ok(await room(tab).roomAdopt(key, welcome));
        ok(await room(tab).roomLink(key, true));
        ok(await room(host.tab).roomLink(host.key, true, 'guest2'));
        ok(await room(host.tab).roomRemove(host.key, 'guest2'));
        const {received} = ok(await room(tab).roomReceive(key, await host.outbox('guest2', welcome.seq)));
        const receipt = async () => ok(await room(host.tab).roomOutbox(host.key, received, 'guest2'));
        if (receiptFirst) await receipt();
        const answer = ok(await room(tab).roomOutbox(key, 0)).messages;
        assert.deepEqual(answer.map(each => each.kind), ['end']);
        const {received: ack} = ok(await room(host.tab).roomReceive(host.key, answer, 'guest2'));
        ok(await room(tab).roomOutbox(key, ack));
        assert.equal(ok(await room(tab).roomState(key)).room, null);
        assert.equal(code(await room(host.tab).roomReceive(host.key, [{seq: 2, kind: 'end'}], 'guest2')), 'unknown-project', 'the host has forgotten them');
    }
});

test('RM-20 a guest who lost the room comes back to the own place with the own targets; somebody else gets another', async t => {
    const {tab, key, state, come} = await openHost(t);
    const first = await come('browser-1');
    ok(await room(tab).roomLink(key, true, 'guest'));
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'want', target: tKey(1)}], 'guest'));
    assert.equal((await come('browser-1')).me, 'guest2', 'while the first is connected, it is somebody else');
    ok(await room(tab).roomLink(key, false, 'guest'));
    assert.equal((await come('browser-2')).me, 'guest3');
    const back = await come('browser-1');
    assert.deepEqual([back.me, back.owners[tKey(1)], back.room === first.room], ['guest', 'guest', false]);
    assert.equal((await state())!.people.find(({id}) => id === 'guest')!.received, 0);
});

test('RM-21 the host ends it for all: it waits for those who are connected only', async t => {
    const {tab, key, state, come} = await openHost(t);
    for (const person of ['guest', 'guest2', 'guest3'] as const) {
        await come();
        if (person !== 'guest3') ok(await room(tab).roomLink(key, true, person));
    }
    ok(await room(tab).endRoom(key));
    ok(await room(tab).roomReceive(key, [{seq: 1, kind: 'end'}], 'guest'));
    assert.equal((await state())!.ending, 'asked');
    assert.equal(code(await room(tab).roomWelcome(key)), 'full', 'nobody comes into a room that ends');
    ok(await room(tab).roomLink(key, false, 'guest2'));
    assert.equal(await state(), null);
});

test('RM-22 five hubs with lines that stop and go have the same project, each edit once, and know the same owners', async t => {
    const host = await openHost(t);
    const names = ['guest', 'guest2', 'guest3', 'guest4'] as const;
    const guests: (Awaited<ReturnType<typeof startEditing>> & {tab: TabHarness; person: RoomPerson})[] = [];
    for (const person of names) {
        const welcome = await host.come();
        const editing = await startEditing(t);
        ok(await room(editing.tabs[0]).roomAdopt(editing.key, welcome));
        ok(await room(editing.tabs[0]).roomLink(editing.key, true));
        ok(await room(host.tab).roomLink(host.key, true, person));
        guests.push({...editing, tab: editing.tabs[0], person});
    }
    const received = async (each: typeof guests[number]) => ok(await room(each.tab).roomState(each.key)).room!.received;
    const carry = async (each: typeof guests[number]) => {
        const there = ok(await room(host.tab).roomState(host.key)).room!.people.find(({id}) => id === each.person)!.received!;
        ok(await room(host.tab).roomReceive(host.key, ok(await room(each.tab).roomOutbox(each.key, there)).messages, each.person));
        ok(await room(each.tab).roomReceive(each.key, await host.outbox(each.person, await received(each))));
    };
    const settle = async () => { for (let i = 0; i < 3; i++) for (const each of guests) await carry(each); };
    const people = [{...host, person: 'host' as const}, ...guests];
    for (const [i, each] of people.entries()) {
        ok(await room(each.tab).command(each.key, `add${i}`, {do: 'add', key: `s:${i}` as never, sprite: sprite('Cat'), assets: []}));
    }
    await settle();
    // 決まった順でなく運ぶ（乱数は固定）
    let seed = 7;
    const random = (n: number) => (seed = seed * 48271 % 2147483647) % n;
    const made: string[] = [];
    for (let i = 0; i < 120; i++) {
        const at = random(5);
        const each = people[at];
        const {version} = ok(await api2(each.tab).claimEdit(each.key));
        ok(await api2(each.tab).applyOps({key: each.key, reqId: each.tab.reqId(), baseVersion: version, ops: [createBlock(`s:${at}` as never, `b${i}`)]}));
        made.push(`b${i}`);
        if (random(3) === 0) await carry(guests[random(4)]);
    }
    await settle();
    const states = [];
    for (const each of people) {
        const caught = ok(await api2(each.tab).catchUp(each.key, -1));
        const blocks = caught.batches.flatMap(batch => batch.ops).flatMap(({target, event}) => event.type === 'create' ? [`${target} ${event.blockId}`] : []);
        const names = caught.batches.flatMap(batch => batch.ops).flatMap(({event}) => event.type === 'spriteAdd' ? [(event.sprite as {name: string}).name] : []);
        const {owners, waiting} = ok(await room(each.tab).roomState(each.key)).room!;
        states.push({blocks: blocks.sort(), names, owners: Object.entries(owners).filter(([, owner]) => owner).sort()});
        if (each.person !== 'host') ok(await room(each.tab).roomOutbox(each.key, Infinity));
        else assert.ok(waiting >= 0);
    }
    assert.equal(states[0].blocks.length, made.length);
    assert.equal(states[0].owners.length, 5);
    assert.deepEqual(states[0].names, ['Cat', 'Cat2', 'Cat3', 'Cat4', 'Cat5']);
    for (const each of states) assert.deepEqual(each, states[0]);
});
