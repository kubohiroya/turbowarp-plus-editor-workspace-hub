// SPDX-License-Identifier: MPL-2.0
//
// 配る形を作る（詳細設計 2.1）：タブ側の ESM `dist/index.js`（comlink は外に置く）と、
// Worker の1つのスクリプト `dist/hub-worker.js`（IIFE、comlink を含む）。
// `--test-page` で、ブラウザーの統合試験（BR）のページ `dist/test-page/` も作る。
//   node scripts/build.ts [--test-page]

import {build} from 'esbuild';
import {mkdirSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const at = (path: string) => root + path;

export async function buildPackage(): Promise<void> {
    await build({
        entryPoints: [at('src/index.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
        external: ['comlink'], outfile: at('dist/index.js'), logLevel: 'warning'
    });
    await build({
        entryPoints: [at('src/worker/entry.ts')], bundle: true, format: 'iife', platform: 'browser', target: 'es2022',
        outfile: at('dist/hub-worker.js'), logLevel: 'warning'
    });
}

/** The page the BR tests open: it loads the package (with comlink) and exposes `window.hubTest`. */
export async function buildTestPage(): Promise<void> {
    await buildPackage();
    mkdirSync(at('dist/test-page'), {recursive: true});
    await build({
        entryPoints: [at('test/browser/page-entry.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
        outfile: at('dist/test-page/page.js'), logLevel: 'warning'
    });
    writeFileSync(at('dist/test-page/index.html'),
        '<!doctype html><meta charset="utf-8"><title>workspace-hub test tab</title><script type="module" src="page.js"></script>\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    await (process.argv.includes('--test-page') ? buildTestPage() : buildPackage());
}
