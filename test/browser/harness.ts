// SPDX-License-Identifier: MPL-2.0
//
// BR の試験の補助：パッケージと試験のページを esbuild で作り、小さな HTTP サーバーで配り、
// Playwright のヘッドレスのブラウザー（環境変数 BROWSER、既定 chromium）でタブを開く。
// 試験ごとに新しいブラウザーのコンテキストを使う（SharedWorker と保存が試験の間で混ざらない）。

import {after, before, type TestContext} from 'node:test';
import {createReadStream, existsSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import {fileURLToPath} from 'node:url';
import {chromium, firefox, webkit, type Browser, type BrowserContext, type Page} from 'playwright';
import {isNotImplemented, NotImplementedError} from '../../src/not-implemented.ts';
import type {HubTestApi} from './page-api.ts';
import {runContext} from './applicability.ts';

export const context = runContext();
const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
const routes: Record<string, string> = {
    '/': 'test-page/index.html',
    '/page.js': 'test-page/page.js',
    '/static/workspace-hub/test/hub-worker.js': 'hub-worker.js'
};

export interface BrowserEnvironment {
    base: string;
    browser: Browser;
    /** A new browser context for this test, closed after it. */
    newContext(t: TestContext): Promise<BrowserContext>;
    /** Opens the test page. `query` reaches the worker URL (test timings); `noSharedWorker` deletes SharedWorker first. */
    tab(browserContext: BrowserContext, options?: {query?: string; noSharedWorker?: boolean}): Promise<Page>;
}

/** Registers the file's before and after hooks; the environment is ready inside the tests. */
export function useBrowser(): () => BrowserEnvironment {
    let server: Server | undefined;
    let environment: BrowserEnvironment | undefined;
    before(async () => {
        // Built once before the files run (`npm run test:browser`), so that files running at once do not rebuild it.
        if (!existsSync(dist + 'test-page/page.js') || !existsSync(dist + 'hub-worker.js')) {
            throw new Error('dist/test-page is missing: run `node scripts/build.ts --test-page` first');
        }
        server = createServer((request, response) => {
            const file = routes[(request.url ?? '/').split('?')[0]];
            if (!file || !existsSync(dist + file)) {
                response.writeHead(404).end();
                return;
            }
            response.writeHead(200, {'content-type': file.endsWith('.html') ? 'text/html' : 'text/javascript', 'cache-control': 'no-store'});
            createReadStream(dist + file).pipe(response);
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
            async tab(browserContext, options = {}) {
                const page = await browserContext.newPage();
                if (options.noSharedWorker) {
                    await page.addInitScript(() => { delete (globalThis as {SharedWorker?: unknown}).SharedWorker; });
                }
                await page.goto(`${base}/${options.query ? `?${options.query}` : ''}`);
                await page.waitForFunction(() => 'hubTest' in globalThis);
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
 * Calls `window.hubTest[method]` in the page. A NotImplementedError thrown in the page arrives as a plain Error
 * whose message carries the name and the marker; it is thrown again here as a NotImplementedError.
 */
export async function call<M extends keyof HubTestApi>(page: Page, method: M, ...args: Parameters<HubTestApi[M]>):
    Promise<Awaited<ReturnType<HubTestApi[M]>>> {
    try {
        return await page.evaluate(
            ([name, rest]) => (globalThis as unknown as {hubTest: Record<string, (...a: unknown[]) => unknown>}).hubTest[name](...rest),
            [method, args] as [string, unknown[]]) as Awaited<ReturnType<HubTestApi[M]>>;
    } catch (error) {
        if (isNotImplemented(error)) {
            const message = String((error as Error).message).split('\n').find(line => line.includes('not-implemented: ')) ?? '';
            const what = message.replace(/^.*not-implemented: /, '').replace(/ \(turbowarp-plus-editor#990\).*$/, '');
            throw new NotImplementedError(`in the page, hubTest.${method}: ${what}`);
        }
        throw error;
    }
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

/** The tab id of the tab that appeared in the diagnostics since `known`. */
export function newTabId(tabs: {tabId: string}[], known: Set<string>): string | undefined {
    return tabs.map(tab => tab.tabId).find(id => !known.has(id));
}
