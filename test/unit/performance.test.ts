// SPDX-License-Identifier: MPL-2.0
//
// 性能の計測（#990「性能の計測」、基本設計 11.2）。メモリは未計測で、上限は計測してから決める
// （基本設計 2.2・11.2）。この試験は上限で落とさず、数を記録する（`t.diagnostic`）。
// ID の PF は詳細設計 13章の123件の外で、#990 の性能の項目に当たる。ブラウザーでの計測（PF-01・PF-02）は
// test/browser/performance.test.ts。今は骨組みの NotImplementedError で失敗する。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setFlagsFromString} from 'node:v8';
import {runInNewContext} from 'node:vm';
import type {ProjectEvent} from '../../src/types.ts';
import {startHub} from '../support/hub-harness.ts';
import {fakeListener} from '../support/fake-listener.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

function heapUsed(): number {
    gc();
    gc();
    return process.memoryUsage().heapUsed;
}

test('PF-03 memory of the hub registry with 20 tabs and 500 open projects (recorded; the limit is decided from it)', async t => {
    const h = await startHub(t);
    const before = heapUsed();
    const tabs = [];
    for (let i = 0; i < 20; i++) tabs.push(await h.tab());
    for (const [i, tab] of tabs.entries()) {
        for (let j = 0; j < 25; j++) {
            const {key} = await tab.open({urlProjectId: `${i}-${j}`}, {title: `Project ${i}-${j}`});
            await tab.subscribe(key, fakeListener<ProjectEvent[]>());
        }
    }
    const after = heapUsed();
    const diagnostics = h.core.diagnostics();
    assert.equal(diagnostics.tabs.length, 20);
    assert.equal(diagnostics.projects.length, 500);
    const bytes = after - before;
    t.diagnostic(`PF-03 heapUsed: ${bytes} bytes for 20 tabs / 500 projects / 500 subscriptions (${Math.round(bytes / 500)} bytes per project)`);
    assert.ok(bytes > 0);
});
