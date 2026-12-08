// SPDX-License-Identifier: MPL-2.0
//
// 配る形を作る（詳細設計 2.1）：タブ側の ESM `dist/index.js`（comlink と、ダイアログが初めて使うときに読む
// family の任意の peer 依存は外に置く）、その型 `dist/types/`、Worker の1つのスクリプト `dist/hub-worker.js`
// （IIFE、comlink を含む）。`--test-page` で、ブラウザーの統合試験（BR）のページ `dist/test-page/` も作る。
//   node scripts/build.ts [--test-page]

import {build} from 'esbuild';
import {execFileSync} from 'node:child_process';
import {mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {PACKAGE_VERSION} from '../src/version.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const at = (path: string) => root + path;

/** Loaded by the conflict dialog on first use (optional peers Plus Editor has); never bundled. */
const PEERS = ['@kubohiroya/turbowarp-plus-editor-windows', '@kubohiroya/turbowarp-plus-editor-workbench/busy-cursor'];

function checkVersion(): void {
    const version = (JSON.parse(readFileSync(at('package.json'), 'utf8')) as {version: string}).version;
    if (version !== PACKAGE_VERSION) {
        throw new Error(`src/version.ts says ${PACKAGE_VERSION} but package.json says ${version}: make them the same`);
    }
}

/** Declarations for the ESM entry, with the relative `.ts` specifiers of the sources turned into `.js`. */
function buildTypes(): void {
    rmSync(at('dist/types'), {recursive: true, force: true});
    const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    execFileSync(process.execPath, [tsc, '-p', at('tsconfig.build.json')], {stdio: 'inherit'});
    const rewrite = (dir: string) => {
        for (const name of readdirSync(dir)) {
            const path = `${dir}/${name}`;
            if (statSync(path).isDirectory()) rewrite(path);
            else if (name.endsWith('.d.ts')) {
                const text = readFileSync(path, 'utf8');
                writeFileSync(path, text.replace(/((?:from|import)\s*\(?\s*['"])(\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1$2.js$3'));
            }
        }
    };
    rewrite(at('dist/types'));
}

export async function buildPackage(): Promise<void> {
    checkVersion();
    await build({
        entryPoints: [at('src/index.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
        external: ['comlink', ...PEERS], outfile: at('dist/index.js'), logLevel: 'warning'
    });
    await build({
        entryPoints: [at('src/worker/entry.ts')], bundle: true, format: 'iife', platform: 'browser', target: 'es2022',
        outfile: at('dist/hub-worker.js'), logLevel: 'warning', legalComments: 'inline'
    });
    buildTypes();
}

/** The page the BR tests open: it loads the package (with comlink) and exposes `window.hubTest`. */
export async function buildTestPage(): Promise<void> {
    await buildPackage();
    mkdirSync(at('dist/test-page'), {recursive: true});
    await build({
        entryPoints: [at('test/browser/page-entry.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
        external: PEERS, outfile: at('dist/test-page/page.js'), logLevel: 'warning'
    });
    writeFileSync(at('dist/test-page/index.html'),
        '<!doctype html><meta charset="utf-8"><title>workspace-hub test tab</title><script type="module" src="page.js"></script>\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    await (process.argv.includes('--test-page') ? buildTestPage() : buildPackage());
}
