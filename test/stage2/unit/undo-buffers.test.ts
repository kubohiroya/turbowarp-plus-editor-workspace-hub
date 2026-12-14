// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.2 Undo のバッファ（UB-01〜UB-10）。バッファの扱いはポートの API（`undo`）で、
// 逆向きの op・上限・項目のまとめ方は undo-buffers の関数で確かめる。
// 実装の前に書いた試験で、今は段階2の骨組みの NotImplementedError で失敗する（#991）。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PROJECT_UNDO_KEY, type AppliedBatch, type Op, type OpEvent, type TabId, type TargetKey} from '../../../src/types.ts';
import {createUndoBuffers, invertEntry, invertOp, UNDO_LIMIT} from '../../../src/worker/undo-buffers.ts';
import {ok} from '../../support/hub-harness.ts';
import {
    api2, applyBatch, changeField, createBlock, makeProject, moveBlock, op, opsBatches, startEditing, tKey
} from '../../support/stage2-hub.ts';

const A = tKey(1);
const B = tKey(2);
const TAB = 'tab-u' as TabId;

/** An op without its event's group: the group of the ops the hub makes for an undo is not specified. */
const ungrouped = (o: Op): Op => {
    const {group: _group, ...event} = o.event;
    return {...o, event: event as OpEvent};
};
const batch = (version: number, ops: Op[]): AppliedBatch => ({from: TAB, version, ops, sentAt: 0});

test('UB-01 undo(A) after three groups sends the inverse of the last group, reversed, to every tab and moves it to redo', async t => {
    const {h, storage, tabs: [a], key, listeners: [la, lb]} = await startEditing(t);
    await applyBatch(a, key, 0, [createBlock(A, 'b1', 'g1')]);
    await applyBatch(a, key, 1, [createBlock(A, 'b2', 'g2')]);
    await applyBatch(a, key, 2, [changeField(A, 'b2', 10, 20, 'g3'), moveBlock(A, 'b2', '0,0', '40,50', 'g3')]);
    const answer = ok(await api2(a).undo(key, A, false, a.reqId()));
    assert.equal(answer.applied, true);
    await h.clock.flush();
    const expected = [moveBlock(A, 'b2', '40,50', '0,0'), changeField(A, 'b2', 20, 10)];
    for (const listener of [la, lb]) {
        const last = opsBatches(listener).at(-1)!;
        assert.equal(last.from, 'hub');
        assert.equal(last.version, 4);
        assert.deepEqual(last.ops.map(ungrouped), expected);
    }
    const buffers = await storage.getUndo(key, A);
    assert.deepEqual(buffers?.undo.map(entry => entry.group), ['g1', 'g2']);
    assert.deepEqual(buffers?.redo.map(entry => entry.group), ['g3']);
});

test('UB-02 undo(A, redo) after UB-01 sends the ops that do the group again', async t => {
    const {h, storage, tabs: [a], key, listeners: [, lb]} = await startEditing(t);
    await applyBatch(a, key, 0, [createBlock(A, 'b1', 'g1')]);
    await applyBatch(a, key, 1, [createBlock(A, 'b2', 'g2')]);
    await applyBatch(a, key, 2, [changeField(A, 'b2', 10, 20, 'g3'), moveBlock(A, 'b2', '0,0', '40,50', 'g3')]);
    assert.equal(ok(await api2(a).undo(key, A, false, a.reqId())).applied, true);
    assert.equal(ok(await api2(a).undo(key, A, true, a.reqId())).applied, true);
    await h.clock.flush();
    const last = opsBatches(lb).at(-1)!;
    assert.equal(last.version, 5);
    assert.deepEqual(last.ops.map(ungrouped), [changeField(A, 'b2', 10, 20), moveBlock(A, 'b2', '0,0', '40,50')]);
    const buffers = await storage.getUndo(key, A);
    assert.deepEqual(buffers?.undo.map(entry => entry.group), ['g1', 'g2', 'g3']);
    assert.deepEqual(buffers?.redo, []);
});

test('UB-03 a new edit on A empties the redo of A and leaves the redo of B', async t => {
    const {storage, tabs: [a], key} = await startEditing(t);
    await applyBatch(a, key, 0, [createBlock(A, 'a1', 'g1')]);
    await applyBatch(a, key, 1, [createBlock(B, 'b1', 'g2')]);
    assert.equal(ok(await api2(a).undo(key, A, false, a.reqId())).applied, true);
    assert.equal(ok(await api2(a).undo(key, B, false, a.reqId())).applied, true);
    await applyBatch(a, key, 4, [createBlock(A, 'a2', 'g3')]);
    assert.deepEqual((await storage.getUndo(key, A))?.redo, []);
    assert.equal((await storage.getUndo(key, B))?.redo.length, 1);
    assert.equal(ok(await api2(a).undo(key, A, true, a.reqId())).applied, false);
    assert.equal(ok(await api2(a).undo(key, B, true, a.reqId())).applied, true);
});

test('UB-04 undo(__project__) undoes only the spriteAdd (with a spriteDelete) and leaves A as it was', async t => {
    const {h, storage, tabs: [a], key, listeners: [, lb]} = await startEditing(t);
    await applyBatch(a, key, 0, [createBlock(A, 'a1', 'g1')]);
    const added = `s:${a.tabId}:1` as TargetKey;
    const sprite = JSON.parse(makeProject({sprites: ['C']})).targets[1];
    await applyBatch(a, key, 1, [op(added, {type: 'spriteAdd', key: added, sprite, assets: []}, PROJECT_UNDO_KEY)]);
    const before = await storage.getUndo(key, A);
    assert.equal(ok(await api2(a).undo(key, PROJECT_UNDO_KEY, false, a.reqId())).applied, true);
    await h.clock.flush();
    const last = opsBatches(lb).at(-1)!;
    assert.deepEqual(last.ops.map(ungrouped), [op(added, {type: 'spriteDelete', key: added, sprite, assets: []}, PROJECT_UNDO_KEY)]);
    assert.deepEqual(await storage.getUndo(key, A), before);
    assert.equal(before?.undo.length, 1);
});

test('UB-05 the inverse of every op kind follows 10.10 and inverting twice gives the op back', () => {
    const xml = '<block type="motion_movesteps" id="b1"></block>';
    const sprite = {name: 'C', blocks: {}};
    const cases: [Op, OpEvent][] = [
        [op(A, {type: 'create', blockId: 'b1', xml, ids: ['b1']}), {type: 'delete', blockId: 'b1', oldXml: xml, ids: ['b1']}],
        [op(A, {type: 'delete', blockId: 'b1', oldXml: xml, ids: ['b1']}), {type: 'create', blockId: 'b1', xml, ids: ['b1']}],
        [op(A, {type: 'change', blockId: 'b1', element: 'field', name: 'STEPS', oldValue: 10, newValue: 20}),
            {type: 'change', blockId: 'b1', element: 'field', name: 'STEPS', oldValue: 20, newValue: 10}],
        [op(A, {type: 'move', blockId: 'b1', oldParentId: 'p1', oldInputName: 'SUBSTACK', newParentId: 'p2', newInputName: 'SUBSTACK2'}),
            {type: 'move', blockId: 'b1', oldParentId: 'p2', oldInputName: 'SUBSTACK2', newParentId: 'p1', newInputName: 'SUBSTACK'}],
        [op(A, {type: 'move', blockId: 'b1', oldCoordinate: '0,0', newCoordinate: '10,20'}),
            {type: 'move', blockId: 'b1', oldCoordinate: '10,20', newCoordinate: '0,0'}],
        [op(A, {type: 'var_create', varId: 'v1', varName: 'n', varType: '', isLocal: true, isCloud: false}),
            {type: 'var_delete', varId: 'v1', varName: 'n', varType: '', isLocal: true, isCloud: false}],
        [op(A, {type: 'var_delete', varId: 'v1', varName: 'n', varType: 'list', isLocal: false, isCloud: false}),
            {type: 'var_create', varId: 'v1', varName: 'n', varType: 'list', isLocal: false, isCloud: false}],
        [op(A, {type: 'var_rename', varId: 'v1', oldName: 'n', newName: 'm'}), {type: 'var_rename', varId: 'v1', oldName: 'm', newName: 'n'}],
        [op(A, {type: 'state', before: {x: 0, currentCostume: 0}, after: {x: 10, currentCostume: 1}}),
            {type: 'state', before: {x: 10, currentCostume: 1}, after: {x: 0, currentCostume: 0}}],
        [op(tKey(0), {type: 'monitor', id: 'm1', before: null, after: {x: 5, visible: true}}, PROJECT_UNDO_KEY),
            {type: 'monitor', id: 'm1', before: {x: 5, visible: true}, after: null}],
        [op(tKey(0), {type: 'setting', key: 'framerate', before: 30, after: 60}, PROJECT_UNDO_KEY),
            {type: 'setting', key: 'framerate', before: 60, after: 30}],
        [op(tKey(0), {type: 'order', before: [A, B], after: [B, A]}, PROJECT_UNDO_KEY), {type: 'order', before: [B, A], after: [A, B]}],
        [op(A, {type: 'spriteAdd', key: A, sprite, assets: ['x.svg']}, PROJECT_UNDO_KEY),
            {type: 'spriteDelete', key: A, sprite, assets: ['x.svg']}],
        [op(A, {type: 'spriteDelete', key: A, sprite, assets: ['x.svg']}, PROJECT_UNDO_KEY),
            {type: 'spriteAdd', key: A, sprite, assets: ['x.svg']}]
    ];
    for (const [original, inverseEvent] of cases) {
        const inverse = invertOp(original);
        assert.deepEqual(inverse, {...original, event: inverseEvent}, original.event.type);
        assert.deepEqual(invertOp(inverse), original, `${original.event.type} twice`);
    }
    const entry = {group: 'g1', ops: [createBlock(A, 'b1', 'g1'), changeField(A, 'b1', 10, 20, 'g1')]};
    const inverted = invertEntry(entry);
    assert.equal(inverted.group, 'g1');
    assert.deepEqual(inverted.ops, [invertOp(entry.ops[1]), invertOp(entry.ops[0])]);
});

test('UB-06 a 1025th entry drops the oldest and the buffer stays at 1024', () => {
    assert.equal(UNDO_LIMIT, 1024);
    const buffers = createUndoBuffers();
    for (let i = 0; i <= 1024; i++) buffers.record(batch(i + 1, [createBlock(A, `b${i}`, `g${i}`)]));
    const undo = buffers.buffer(A).undo;
    assert.equal(undo.length, 1024);
    assert.equal(undo[0].group, 'g1');
    assert.equal(undo.at(-1)!.group, 'g1024');
});

test('UB-07 three ops of one drag:* group are one entry', () => {
    const buffers = createUndoBuffers();
    const group = `drag:${TAB}:1`;
    const moves = [10, 20, 30].map(x => op(A, {type: 'state', before: {x: x - 10}, after: {x}, group}));
    moves.forEach((move, i) => buffers.record(batch(i + 1, [move])));
    const undo = buffers.buffer(A).undo;
    assert.equal(undo.length, 1);
    assert.equal(undo[0].group, group);
    assert.deepEqual(undo[0].ops, moves);
});

test('UB-08 ops without a group make one entry per send', () => {
    const buffers = createUndoBuffers();
    const first = [op(A, {type: 'state', before: {x: 0}, after: {x: 1}}), op(A, {type: 'state', before: {y: 0}, after: {y: 1}})];
    const second = [op(A, {type: 'state', before: {size: 100}, after: {size: 50}})];
    buffers.record(batch(1, first));
    buffers.record(batch(2, second));
    const undo = buffers.buffer(A).undo;
    // まとまりのない送信の項目は `batch:<版>`（types.ts の UndoEntry）。
    assert.deepEqual(undo.map(entry => entry.group), ['batch:1', 'batch:2']);
    assert.deepEqual(undo.map(entry => entry.ops), [first, second]);
});

test('UB-09 undo of an entry whose blocks are gone drops it, answers applied: false and keeps the other entries', async t => {
    const {h, storage, tabs: [a], key, listeners: [, lb]} = await startEditing(t);
    await applyBatch(a, key, 0, [createBlock(A, 'b1', 'g1')]);
    await applyBatch(a, key, 1, [createBlock(A, 'b2', 'g2')]);
    // ほかの編集で、A のブロックごとスプライトが消える（その項目は __project__ のバッファに入る）。
    const sprite = {...JSON.parse(makeProject({sprites: ['A']})).targets[1], blocks: {
        b1: {opcode: 'motion_movesteps', next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: true, x: 0, y: 0},
        b2: {opcode: 'motion_movesteps', next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: true, x: 0, y: 0}
    }};
    await applyBatch(a, key, 2, [op(A, {type: 'spriteDelete', key: A, sprite, assets: []}, PROJECT_UNDO_KEY)]);
    await h.clock.flush();
    const sent = opsBatches(lb).length;
    assert.equal(ok(await api2(a).undo(key, A, false, a.reqId())).applied, false);
    await h.clock.flush();
    assert.equal(opsBatches(lb).length, sent);
    const buffers = await storage.getUndo(key, A);
    assert.deepEqual(buffers?.undo.map(entry => entry.group), ['g1']);
    assert.deepEqual(buffers?.redo, []);
    // ほかの項目は残る：スプライトを戻せば、A の残りの項目も戻せる。
    assert.equal(ok(await api2(a).undo(key, PROJECT_UNDO_KEY, false, a.reqId())).applied, true);
    assert.equal(ok(await api2(a).undo(key, A, false, a.reqId())).applied, true);
});

test('UB-10 undo sent twice with the same reqId undoes once', async t => {
    const {h, storage, tabs: [a], key, listeners: [, lb]} = await startEditing(t);
    await applyBatch(a, key, 0, [createBlock(A, 'b1', 'g1')]);
    await applyBatch(a, key, 1, [createBlock(A, 'b2', 'g2')]);
    await h.clock.flush();
    const sent = opsBatches(lb).length;
    const reqId = a.reqId();
    assert.equal(ok(await api2(a).undo(key, A, false, reqId)).applied, true);
    assert.equal(ok(await api2(a).undo(key, A, false, reqId)).applied, true);
    await h.clock.flush();
    assert.equal(opsBatches(lb).length, sent + 1);
    const buffers = await storage.getUndo(key, A);
    assert.equal(buffers?.undo.length, 1);
    assert.equal(buffers?.redo.length, 1);
});
