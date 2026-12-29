// SPDX-License-Identifier: MPL-2.0
//
// 段階2のブラウザーの試験の補助：`node scripts/build.ts --test-page` が作った dist/test-page2/（固定版の scratch-vm と
// scratch-blocks を読むページ）と本物の dist/hub-worker.js を小さな HTTP サーバーで配り、Playwright のヘッドレスの
// ブラウザー（環境変数 BROWSER、既定 chromium）で開く。試験ごとに新しいブラウザーのコンテキストを使う。
// 画面を使う操作（実際のマウス・ウィンドウの表示・OS のフォーカス）はしない。前面はページの中で模す（AGENTS.md）。

import {after, before, type TestContext} from 'node:test';
import {createReadStream, existsSync, statSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import {extname, normalize} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, firefox, webkit, type Browser, type BrowserContext, type Page} from 'playwright';
import {runContext, skipReason} from '../../browser/applicability.ts';
import type {Hub2Page} from './page2-api.ts';

export const context = runContext();
/** The node:test options of a test with this id (skip where applicability.ts says so). */
export const options = (id: string, timeout = 60_000) => ({skip: skipReason(id, context), timeout});

const dist = fileURLToPath(new URL('../../../dist/', import.meta.url));
const page2 = dist + 'test-page2/';
const types: Record<string, string> = {'.html': 'text/html', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.cur': 'image/x-icon', '.json': 'application/json', '.wasm': 'application/wasm'};

/** The file a request path names: the worker at the path Plus Editor serves it from, the rest from dist/test-page2/. */
function fileOf(path: string): string | undefined {
    if (path === '/static/workspace-hub/test/hub-worker.js') return dist + 'hub-worker.js';
    const relative = normalize(decodeURIComponent(path === '/' ? '/index.html' : path)).replace(/^[/\\]+/, '');
    if (relative.startsWith('..')) return undefined;
    const file = page2 + relative;
    return existsSync(file) && statSync(file).isFile() ? file : undefined;
}

export interface Stage2Environment {
    base: string;
    browser: Browser;
    newContext(t: TestContext): Promise<BrowserContext>;
    /** Opens the stage 2 page. `noSharedWorker` deletes SharedWorker first; `query` reaches the worker URL. */
    tab(browserContext: BrowserContext, options?: {query?: string; noSharedWorker?: boolean}): Promise<Page>;
}

export function useStage2Browser(): () => Stage2Environment {
    let server: Server | undefined;
    let environment: Stage2Environment | undefined;
    before(async () => {
        if (!existsSync(page2 + 'page2.js') || !existsSync(page2 + 'vendor.js') || !existsSync(dist + 'hub-worker.js')) {
            throw new Error('dist/test-page2 is missing: run `node scripts/build.ts --test-page` first');
        }
        server = createServer((request, response) => {
            const file = fileOf((request.url ?? '/').split('?')[0]);
            if (!file) {
                response.writeHead(404).end();
                return;
            }
            response.writeHead(200, {'content-type': types[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store'});
            createReadStream(file).pipe(response);
        });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
        const browser = await {chromium, firefox, webkit}[context.browser].launch();
        environment = {
            base, browser,
            async newContext(t) {
                const created = await browser.newContext();
                t.after(() => created.close());
                return created;
            },
            async tab(browserContext, tabOptions = {}) {
                const page = await browserContext.newPage();
                if (tabOptions.noSharedWorker) {
                    await page.addInitScript(() => { delete (globalThis as {SharedWorker?: unknown}).SharedWorker; });
                }
                await page.goto(`${base}/${tabOptions.query ? `?${tabOptions.query}` : ''}`);
                await page.waitForFunction(() => 'hub2Test' in globalThis);
                return page;
            }
        };
    });
    after(async () => {
        await environment?.browser.close();
        await new Promise(resolve => server ? server.close(resolve) : resolve(undefined));
    });
    return () => {
        if (!environment) throw new Error('the browser environment is not ready');
        return environment;
    };
}

/**
 * Runs `body(api, arg)` in the page, with `api` the page's `window.hub2Test`. `body` is sent as its source, so it may
 * use only `api`, `arg` and the page's globals (`Blockly`), not anything of the test file. Errors thrown in the page
 * (a NotImplementedError of a stage 2 skeleton among them) reject with their name and message.
 */
export async function inPage<A, R>(page: Page, body: (api: Hub2Page, arg: A) => R | Promise<R>, arg: A): Promise<Awaited<R>> {
    return await page.evaluate(async ([source, value]) => {
        const run = new Function('api', 'arg', `return (${source})(api, arg);`) as (api: unknown, arg: unknown) => unknown;
        return await run((globalThis as unknown as {hub2Test: unknown}).hub2Test, value);
    }, [body.toString(), arg] as [string, unknown]) as Awaited<R>;
}

/** Polls `read` (in real time) until `done` holds; returns the last value. */
export async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs: number, what: string): Promise<T> {
    const end = Date.now() + timeoutMs;
    for (;;) {
        const value = await read();
        if (done(value)) return value;
        if (Date.now() > end) throw new Error(`poll: ${what} did not happen within ${timeoutMs}ms (last: ${JSON.stringify(value)})`);
        await new Promise(resolve => setTimeout(resolve, 25));
    }
}

export const percentile = (values: number[], q: number) => {
    const sorted = [...values].sort((x, y) => x - y);
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};

/** One page with the small project loaded in each named instance and the instances on the in-page hub (CP, RP). */
export async function loopbackPage(env: Stage2Environment, t: TestContext, names: string[], spec?: {sayBlocks?: number},
    instanceOptions?: {ownListener?: boolean}): Promise<Page> {
    const page = await env.tab(await env.newContext(t));
    await inPage(page, async (api, arg) => {
        for (const name of arg.names) {
            await api.createInstance(name, arg.instanceOptions);
            await api.loadProject(name, arg.spec);
        }
    }, {names, spec, instanceOptions});
    // The stage 2 part starts here: every test meets the skeleton first through attachSync.
    await inPage(page, (api, arg) => api.loopback(arg), names);
    return page;
}

/** A page with one instance `main` on the real worker: install, attach, load the project with this url id (BR, PF). */
export async function hubPage(env: Stage2Environment, browserContext: BrowserContext,
    options: {urlProjectId?: string; opfsFile?: string; confirm?: boolean; noSharedWorker?: boolean; front?: boolean;
        toolbox?: string}): Promise<Page> {
    const page = await env.tab(browserContext, {noSharedWorker: options.noSharedWorker});
    await inPage(page, async (api, arg) => {
        await api.createInstance('main', {toolbox: arg.toolbox});
        await api.start(arg);
    }, {toolbox: options.toolbox, urlProjectId: options.urlProjectId, opfsFile: options.opfsFile, confirm: options.confirm});
    await inPage(page, async (api, arg) => {
        await api.attach();
        await api.loadProject('main');
        if (arg) api.setPageFront(true);
    }, options.front ?? false);
    return page;
}
