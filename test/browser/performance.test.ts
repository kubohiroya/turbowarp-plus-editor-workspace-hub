// SPDX-License-Identifier: MPL-2.0
//
// 性能の計測（#990「性能の計測」）。基本設計 11.1 の上限の案のうち、段階1にかかるものを試験にする。
// ID の PF は詳細設計 13章の123件の外。op の配信、3000ブロックでの反映、編集の権利の受け渡しは段階2なので、
// 段階2の詳細設計が固まってから足す。Worker の作り直しからの復旧（3秒）は BR-04、メモリは
// test/unit/performance.test.ts（PF-03）。数は `t.diagnostic` で記録する。今は NotImplementedError で失敗する。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {call, newTabId, poll, useBrowser} from './harness.ts';

const environment = useBrowser();

const percentile = (values: number[], q: number) => {
    const sorted = [...values].sort((x, y) => x - y);
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};

test('PF-01 an RPC round trip to the hub: p95 within 5 ms (basic design 11.1)', async t => {
    const env = environment();
    const page = await env.tab(await env.newContext(t));
    await call(page, 'start');
    await call(page, 'observe');
    await call(page, 'roundTrips', 20);
    const times = await call(page, 'roundTrips', 200);
    const p50 = percentile(times, 0.5);
    const p95 = percentile(times, 0.95);
    t.diagnostic(`PF-01 round trip: p50 ${p50.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms, max ${Math.max(...times).toFixed(2)} ms (n=${times.length})`);
    assert.ok(p95 <= 5, `p95 ${p95} ms`);
});

test('PF-02 detecting a closed tab: within 1 s every time (basic design 11.1)', async t => {
    const env = environment();
    const browserContext = await env.newContext(t);
    const watcher = await env.tab(browserContext);
    await call(watcher, 'start');
    await call(watcher, 'observe');
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
        const known = new Set((await call(watcher, 'diagnostics')).tabs.map(tab => tab.tabId));
        const page = await env.tab(browserContext);
        await call(page, 'start');
        const id = newTabId((await call(watcher, 'diagnostics')).tabs, known);
        assert.ok(id);
        const closedAt = Date.now();
        await page.close();
        const signals = await poll(() => call(watcher, 'diagnostics').then(d => d.tabSignals.filter(s => s.tabId === id && s.dropped)),
            list => list.length > 0, 5000, 'the closed tab dropped');
        delays.push(signals[0].at - closedAt);
    }
    t.diagnostic(`PF-02 closed tab detected after ${delays.map(ms => `${ms} ms`).join(', ')}`);
    assert.ok(Math.max(...delays) <= 1000, delays.join(', '));
});
