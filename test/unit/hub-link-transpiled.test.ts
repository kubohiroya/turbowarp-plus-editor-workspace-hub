// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.3 hub-link の HL-18。Plus Editor は family のパッケージを IE 11 向けに Babel で変換する。
// Babel は、メソッドへのスプレッド呼び出し `o.m(...a)` を `o.m.apply(o, a)` に書き換える。Comlink の
// remote では `.apply` が `apply` という名前の呼び出しになり、引数が配列1つで送られるので、中の
// Comlink.proxy の関数を複製できない。同じ書き換えをタブ側のソースにかけて、hub につながり続けるかを見る。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import ts from 'typescript';
import {startTab, type TabApi} from '../support/tab-harness.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

/** Babel's lowering of a spread call on a member: `o.m(...a)` becomes `o.m.apply(o, [...a])`. */
const lowerSpreadCalls: ts.TransformerFactory<ts.SourceFile> = context => {
    const {factory} = context;
    const visit = (node: ts.Node): ts.Node => {
        node = ts.visitEachChild(node, visit, context);
        if (!ts.isCallExpression(node) || !node.arguments.some(ts.isSpreadElement)) return node;
        let callee: ts.Expression = node.expression;
        while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
        if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return node;
        return factory.createCallExpression(factory.createPropertyAccessExpression(callee, 'apply'), undefined,
            [callee.expression, factory.createArrayLiteralExpression(node.arguments)]);
    };
    return file => ts.visitNode(file, visit) as ts.SourceFile;
};

/** The tab side bundled from the sources (Comlink outside, as in dist/index.js), with spread calls lowered. */
async function loweredTabSide(): Promise<TabApi & typeof import('../../src/index.ts')> {
    const bundled = await build({
        entryPoints: [root + 'src/index.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false,
        external: ['comlink', '@kubohiroya/*']
    });
    const lowered = ts.transpileModule(bundled.outputFiles[0].text, {
        compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext},
        transformers: {before: [lowerSpreadCalls]}
    }).outputText;
    assert.match(lowered, /\.apply\(/, 'the lowering found the spread calls');
    // Inside the package, so `comlink` resolves to the copy the fake hub uses.
    const directory = mkdtempSync(root + 'test/.lowered-');
    try {
        const file = directory + '/index.mjs';
        writeFileSync(file, lowered);
        return await import(pathToFileURL(file).href);
    } finally {
        rmSync(directory, {recursive: true, force: true});
    }
}

test('HL-18 a tab side whose spread calls a transpiler lowered to apply connects, subscribes and keeps the hub', async t => {
    const api = await loweredTabSide();
    const tab = await startTab(t, {api});
    assert.equal(api.workspaceHubState(tab.page.document)?.kind, 'connected');
    const clipboard = api.sharedScriptClipboard(tab.page.document);
    assert.ok(clipboard);
    await tab.clock.advance(100);
    assert.equal(tab.hub.callsOf('transferSubscribe').length, 1);
    assert.equal(api.workspaceHubState(tab.page.document)?.kind, 'connected', 'the subscription did not drop the tab to alone');
});
