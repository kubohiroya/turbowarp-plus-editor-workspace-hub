// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.13 性能（PF-04・05）。基本設計 11.1 の上限のうち、段階2にかかるもの。本物の SharedWorker に2つのタブで
// つなぎ、時刻は `performance.timeOrigin + performance.now()`（ページの間で比べられる）で取る。数は `t.diagnostic` で記録する。
// 実装の前は `attachSync` の骨組みの NotImplementedError で止まる。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {Page} from 'playwright';
import {hubPage, inPage, options, percentile, poll, useStage2Browser} from './harness2.ts';

const environment = useStage2Browser();

const gateOf = (page: Page) => inPage(page, api => api.instance('main').sync!.gateState(), null);

test('PF-04 delivering an op to another tab: p95 within 16 ms (basic design 11.1)', options('PF-04', 120_000), async t => {
    const env = environment();
    const context = await env.newContext(t);
    const a = await hubPage(env, context, {urlProjectId: 'pf04', front: true});
    const b = await hubPage(env, context, {urlProjectId: 'pf04'});
    await poll(() => gateOf(a), state => state === 'editable', 5000, 'A editable');
    const edits = await inPage(a, async api => {
        const {ws, sync} = api.instance('main');
        const sent: {value: string; at: number}[] = [];
        for (let i = 0; i < 60; i++) {
            const value = String(100 + i);
            sent.push({value, at: api.epochNow()});
            ws.getBlockById('move-n').setFieldValue(value, 'NUM');
            await api.settle();
            await sync!.idle();
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        return sent;
    }, null);
    const shown = await poll(() => inPage(b, api => api.instance('main').shownChanges.filter(c => c.blockId === 'move-n'), null),
        list => list.some(c => c.value === edits.at(-1)!.value), 5000, 'the last change shown in B');
    const delays = edits.slice(10).map(edit => {
        const arrived = shown.find(c => c.value === edit.value);
        assert.ok(arrived, `B showed ${edit.value}`);
        return arrived.at - edit.at;
    });
    const p95 = percentile(delays, 0.95);
    t.diagnostic(`PF-04 op delivery: p50 ${percentile(delays, 0.5).toFixed(2)} ms, p95 ${p95.toFixed(2)} ms, max ${Math.max(...delays).toFixed(2)} ms (n=${delays.length})`);
    assert.ok(p95 <= 16, `p95 ${p95} ms`);
});

test('PF-05 handing the right to edit over (nothing being sent): within 100 ms', options('PF-05', 120_000), async t => {
    const env = environment();
    const context = await env.newContext(t);
    const a = await hubPage(env, context, {urlProjectId: 'pf05', front: true});
    const b = await hubPage(env, context, {urlProjectId: 'pf05'});
    await poll(() => gateOf(a), state => state === 'editable', 5000, 'A editable');
    const delays: number[] = [];
    let [from, to] = [a, b];
    for (let i = 0; i < 6; i++) {
        await inPage(from, api => api.instance('main').sync!.idle(), null);
        const leftAt = await inPage(from, api => {
            const at = api.epochNow();
            api.setPageFront(false);
            return at;
        }, null);
        await inPage(to, api => api.setPageFront(true), null);
        const gate = await poll(() => inPage(to, api => api.instance('main').gate, null),
            records => records.some(r => r.state === 'editable' && r.at >= leftAt), 5000, 'the right handed over');
        delays.push(gate.find(r => r.state === 'editable' && r.at >= leftAt)!.at - leftAt);
        [from, to] = [to, from];
    }
    t.diagnostic(`PF-05 hand-over of the right to edit: ${delays.map(ms => `${ms.toFixed(1)} ms`).join(', ')}`);
    assert.ok(Math.max(...delays) <= 100, delays.join(', '));
});
