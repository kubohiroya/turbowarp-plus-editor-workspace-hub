// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.8 共有の始まり（JN-01〜JN-18）。`createShareSession` を、段階2の hub の呼び出しの偽物（直に呼ぶ）と
// 内容を持つ VM の偽物で動かす。JN-11 は入力の門と合わせる。JN-12 は HL-18 と同じく、タブ側を esbuild で束ね、
// スプレッド呼び出しを `.apply` に変換した版で、MessageChannel 越しの段階2の呼び出しを確かめる。

import {applySettings, withSettings} from '../../../src/link/settings.ts';
import {noteStageSize, projectStageSize} from '../../../src/link/stage-size.ts';
import type {ScratchVmLike} from '../../../src/link/capture.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import ts from 'typescript';
import {
    DEFAULT_LIMITS, LIMIT_CEILING_BYTES, type AssetRecordV2, type HubLimits, type OpBatch, type ProjectKey, type ShareAnswer,
    type TargetKey
} from '../../../src/types.ts';
import {BUSY_RETRY_MS, createShareSession, type ShareProject, type ShareSessionOptions} from '../../../src/link/share.ts';
import {normalizeLimits} from '../../../src/link/limits.ts';
import {createEditGate} from '../../../src/link/edit-gate.ts';
import type {RestoreChoice} from '../../../src/ui/restore-dialog.ts';
import {FakeClock} from '../../support/fake-clock.ts';
import {
    FakeDesktop, SharedLocks, Stage2FakeHub, deferred, fakeShareVm, fakeStage2Calls, gateHub, inputProbe, projectJson,
    startStage2Tab, type Deferred, type FakeShareVm, type Stage2TabApi
} from '../../support/stage2-tab.ts';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const K1 = 'p:one' as ProjectKey;
const K2 = 'p:two' as ProjectKey;
const MB = 1024 * 1024;
const KEYS = ['t:0', 't:1'] as TargetKey[];
const CANON = projectJson({sprite: 'FromCanon'});

interface SessionSetup {
    calls?: ReturnType<typeof fakeStage2Calls> | null;
    vm?: FakeShareVm;
    limits?: Partial<HubLimits>;
    /** False: no `replaceProject`. A deferred: each load waits for it. */
    replace?: false | Deferred<void>;
    restore?: RestoreChoice;
    locale?: string;
    gate?: ShareSessionOptions['gate'];
    clock?: FakeClock;
}

/** A share session with spies; `order` has 'replace' and 'changed:<value>' in the order they happened. */
function session(setup: SessionSetup = {}) {
    const calls = setup.calls === undefined ? fakeStage2Calls() : setup.calls;
    const vm = setup.vm ?? fakeShareVm();
    const notices: string[] = [];
    const changed: boolean[] = [];
    const replaced: string[] = [];
    const asked: {changedAt: number | null}[] = [];
    const logs: string[] = [];
    const order: string[] = [];
    let reqId = 0;
    const share = createShareSession({
        vm, calls: calls?.api ?? null, limits: setup.limits,
        ...(setup.replace === false ? {} : {
            replaceProject: async (json: string) => {
                order.push('replace');
                replaced.push(json);
                if (setup.replace) await setup.replace.promise;
            }
        }),
        setProjectChanged: value => {
            order.push(`changed:${value}`);
            changed.push(value);
        },
        askRestore: async info => {
            asked.push(info);
            return setup.restore ?? 'restore';
        },
        notice: message => { notices.push(message); },
        locale: () => setup.locale ?? 'en',
        gate: setup.gate,
        nextReqId: () => ++reqId,
        clock: setup.clock ?? new FakeClock(),
        log: message => { logs.push(message); }
    });
    return {share, calls, vm, notices, changed, replaced, asked, logs, order};
}

/** The canon another tab made: what `shareProject` answers a later tab. */
const laterTab = (patch: Partial<ShareAnswer> = {}) => (): {ok: true} & ShareAnswer => ({
    ok: true, version: 7, snapshotVersion: 7, targetKeys: KEYS, created: false, projectJson: CANON, unsaved: true, workingCopyOnly: false, ...patch
});

/** A working copy left after every tab closed; after `discardWorkingCopy` the tab's project becomes the canon. */
function workingCopy(calls: ReturnType<typeof fakeStage2Calls>, unsaved: boolean) {
    let discarded = false;
    calls.answer('discardWorkingCopy', () => { discarded = true; });
    calls.answer('shareProject', () => discarded
        ? {ok: true, version: 0, snapshotVersion: 0, targetKeys: KEYS, created: true, unsaved: false, workingCopyOnly: false}
        : {ok: true, version: 4, snapshotVersion: 4, targetKeys: KEYS, created: false, projectJson: CANON, unsaved, workingCopyOnly: true});
}

const shareRequests = (calls: ReturnType<typeof fakeStage2Calls>) =>
    calls.of('shareProject').map(([request]) => request as {key: ProjectKey; projectJson: string; limits?: Partial<HubLimits>});

test('JN-01 no canon: the loaded project is sent with shareProject, and only the assets the worker lacks', async () => {
    const calls = fakeStage2Calls();
    calls.answer('missingAssets', md5exts => md5exts.filter(md5ext => md5ext === 'bbb.wav'));
    calls.answer('shareProject', () => ({ok: true, version: 0, snapshotVersion: 0, targetKeys: KEYS, created: true, unsaved: false, workingCopyOnly: false}));
    const s = session({calls});
    const outcome = await s.share.start({key: K1, kind: 'url'});

    assert.deepEqual(outcome, {kind: 'shared', key: K1, created: true, version: 0, targetKeys: KEYS});
    assert.ok(s.vm.toJsonCalls.some(args => args[0] === undefined && (args[1] as {allowOptimization?: boolean})?.allowOptimization === false),
        'written out without the ID optimization');
    const [request] = shareRequests(calls);
    assert.equal(request.key, K1);
    assert.deepEqual(JSON.parse(request.projectJson), JSON.parse(s.vm.json));
    assert.deepEqual(request.limits, DEFAULT_LIMITS);
    assert.deepEqual([...(calls.of('missingAssets')[0][0] as string[])].sort(), ['aaa.svg', 'bbb.wav']);
    const puts = calls.of('putAsset').map(([record]) => record as AssetRecordV2);
    assert.deepEqual(puts.map(record => record.md5ext), ['bbb.wav']);
    assert.equal(puts[0].assetType, 'Sound');
    assert.equal(puts[0].dataFormat, 'wav');
    assert.ok(puts[0].data instanceof ArrayBuffer, 'ArrayBuffer, not Blob (R3)');
    assert.equal(puts[0].bytes, 4);
    assert.deepEqual(s.replaced, []);
    assert.deepEqual(s.asked, []);
});

test('JN-02 another tab has the key open: the own content is dropped, the canon is loaded with replaceProject, the unsaved mark follows it', async () => {
    const calls = fakeStage2Calls();
    calls.answer('shareProject', laterTab({unsaved: true}));
    const s = session({calls});
    const outcome = await s.share.start({key: K1, kind: 'file'});

    assert.deepEqual(outcome, {kind: 'shared', key: K1, created: false, version: 7, targetKeys: KEYS});
    assert.deepEqual(s.replaced, [CANON]);
    assert.equal(s.changed.at(-1), true, 'the canon is newer than the last save');
    assert.ok(s.order.indexOf('replace') < s.order.lastIndexOf('changed:true'), s.order.join(' '));
    assert.deepEqual(s.asked, [], 'no question while another tab is open');
    assert.equal(calls.of('discardWorkingCopy').length, 0);
});

test('JN-03 no open tab and a working copy newer than the last save: the tab asks, and "restore" loads the canon', async () => {
    const calls = fakeStage2Calls();
    workingCopy(calls, true);
    const s = session({calls, restore: 'restore'});
    const outcome = await s.share.start({key: K1, kind: 'url'});

    assert.equal(s.asked.length, 1);
    assert.deepEqual(s.replaced, [CANON]);
    assert.equal(calls.of('discardWorkingCopy').length, 0);
    assert.deepEqual(outcome, {kind: 'shared', key: K1, created: false, version: 4, targetKeys: KEYS});
    assert.equal(s.changed.at(-1), true);
});

test('JN-04 JN-03 and "open the file\'s content": the working copy is dropped and the tab becomes the first tab with its content', async () => {
    const calls = fakeStage2Calls();
    workingCopy(calls, true);
    const s = session({calls, restore: 'open-file'});
    const outcome = await s.share.start({key: K1, kind: 'url'});

    assert.equal(s.asked.length, 1);
    assert.deepEqual(calls.of('discardWorkingCopy'), [[K1]]);
    assert.deepEqual(s.replaced, [], 'the loaded content stays');
    const requests = shareRequests(calls);
    assert.equal(requests.length, 2);
    assert.deepEqual(JSON.parse(requests[1].projectJson), JSON.parse(s.vm.json));
    const discardAt = calls.calls.findIndex(call => call.method === 'discardWorkingCopy');
    const secondShareAt = calls.calls.map(call => call.method).lastIndexOf('shareProject');
    assert.ok(discardAt < secondShareAt);
    assert.deepEqual(outcome, {kind: 'shared', key: K1, created: true, version: 0, targetKeys: KEYS});
});

test('JN-05 the working copy is the same as the last save: no question, the loaded content starts', async () => {
    const calls = fakeStage2Calls();
    workingCopy(calls, false);
    const s = session({calls});
    const outcome = await s.share.start({key: K1, kind: 'url'});

    assert.deepEqual(s.asked, []);
    assert.deepEqual(s.replaced, []);
    assert.equal(outcome.kind, 'shared');
    assert.ok(!s.changed.includes(true), 'nothing unsaved');
});

test('JN-06 over the limit: not shared, stage 1 arbitration only, the user is told once', async () => {
    const calls = fakeStage2Calls();
    const s = session({calls, vm: fakeShareVm(projectJson({pad: 6 * MB}))});
    const outcome = await s.share.start({key: K1, kind: 'file'});

    assert.deepEqual(outcome, {kind: 'alone', key: K1, reason: 'too-large'});
    assert.equal(s.share.current()?.kind, 'alone');
    assert.equal(calls.of('shareProject').length, 0, 'no canon is made');
    assert.equal(calls.of('putAsset').length, 0);
    assert.equal(s.notices.length, 1);
    await s.share.start({key: K1, kind: 'file'});
    assert.equal(s.notices.length, 1, 'once');
});

test('JN-13 limits of 0, negative, not a number or over the ceiling become the default or the ceiling, with a log', async () => {
    const logged: unknown[] = [];
    const log = (message: string, detail?: unknown) => { logged.push([message, detail]); };
    assert.deepEqual(normalizeLimits(undefined, log), DEFAULT_LIMITS);
    assert.deepEqual(normalizeLimits({}, log), DEFAULT_LIMITS);
    assert.deepEqual(normalizeLimits({projectJsonBytes: MB}, log), {projectJsonBytes: MB, assetBytes: DEFAULT_LIMITS.assetBytes});
    assert.equal(logged.length, 0, 'valid values are not logged');

    assert.deepEqual(normalizeLimits({projectJsonBytes: 0, assetBytes: -5}, log), DEFAULT_LIMITS);
    assert.equal(logged.length, 2);
    assert.deepEqual(normalizeLimits({projectJsonBytes: Number.NaN, assetBytes: 'big' as unknown as number}, log), DEFAULT_LIMITS);
    assert.equal(logged.length, 4);
    assert.deepEqual(normalizeLimits({projectJsonBytes: 80 * MB, assetBytes: Number.POSITIVE_INFINITY}, log),
        {projectJsonBytes: LIMIT_CEILING_BYTES, assetBytes: LIMIT_CEILING_BYTES});
    assert.equal(logged.length, 6);

    const s = session({limits: {projectJsonBytes: 0, assetBytes: 80 * MB}});
    await s.share.start({key: K1, kind: 'url'});
    assert.deepEqual(shareRequests(s.calls!)[0].limits, {projectJsonBytes: DEFAULT_LIMITS.projectJsonBytes, assetBytes: LIMIT_CEILING_BYTES});
    assert.ok(s.logs.length >= 2, 'the corrections are logged');
});

test('JN-14 the canon was made under A\'s limit and is over B\'s: B does not share (as JN-06)', async () => {
    const calls = fakeStage2Calls();
    calls.answer('shareProject', laterTab({projectJson: projectJson({pad: 2 * MB})}));
    const s = session({calls, limits: {projectJsonBytes: MB}});
    const outcome = await s.share.start({key: K1, kind: 'url'});

    assert.deepEqual(outcome, {kind: 'alone', key: K1, reason: 'too-large'});
    assert.deepEqual(s.replaced, [], 'the canon is not loaded');
    assert.deepEqual(s.changed, []);
    assert.equal(s.notices.length, 1);
});

test('JN-07 shared and `rekeyed` (Save As matched another project): the tab follows the canon it moved to', async () => {
    const calls = fakeStage2Calls();
    const canon2 = projectJson({sprite: 'OtherCanon'});
    calls.answer('shareProject', request => request.key === K2
        ? {ok: true, version: 3, snapshotVersion: 3, targetKeys: KEYS, created: false, projectJson: canon2, unsaved: false, workingCopyOnly: false}
        : {ok: true, version: 0, snapshotVersion: 0, targetKeys: KEYS, created: true, unsaved: false, workingCopyOnly: false});
    const s = session({calls});
    await s.share.start({key: K1, kind: 'file'});

    await s.share.onEvents([{type: 'rekeyed', key: K1, to: K2}]);
    assert.equal(shareRequests(calls).at(-1)?.key, K2);
    assert.deepEqual(s.replaced, [canon2]);
    assert.deepEqual(s.share.current(), {kind: 'shared', key: K2, created: false, version: 3, targetKeys: KEYS});
});

test('JN-08 shared and another project is loaded: the previous subscription and right go, then the new project starts', async () => {
    const calls = fakeStage2Calls();
    const s = session({calls});
    let closed = 0;
    const first: ShareProject = {key: K1, kind: 'url', close: async () => { closed++; }};
    await s.share.start(first);

    const outcome = await s.share.start({key: K2, kind: 'url'});
    assert.equal(closed, 1, 'the previous project was closed (its subscription with it)');
    assert.deepEqual(calls.of('releaseEdit'), [[K1]]);
    assert.deepEqual(shareRequests(calls).map(request => request.key), [K1, K2]);
    assert.equal(outcome.kind, 'shared');
    assert.equal(s.share.current()?.key, K2);
});

test('JN-09 no SharedWorker: not shared, a tab alone as today', async () => {
    const s = session({calls: null});
    const outcome = await s.share.start({key: K1, kind: 'url'});
    assert.deepEqual(outcome, {kind: 'alone', key: K1, reason: 'no-hub'});
    assert.deepEqual(s.replaced, []);
    assert.deepEqual(s.notices, []);
    assert.deepEqual(s.changed, []);
});

test('JN-10 no replaceProject from Plus Editor: a later tab does not share and works as in stage 1', async () => {
    const calls = fakeStage2Calls();
    calls.answer('shareProject', laterTab());
    const s = session({calls, replace: false});
    const outcome = await s.share.start({key: K1, kind: 'file'});
    assert.deepEqual(outcome, {kind: 'alone', key: K1, reason: 'no-replace-project'});
    // Without the means to load a canon, the tab does not make one either.
    assert.equal(calls.of('shareProject').length, 0);
    assert.deepEqual(s.changed, []);
});

test('JN-11 input while the canon is being loaded again is stopped (catching-up)', async () => {
    const clock = new FakeClock();
    const desktop = new FakeDesktop();
    const window = desktop.window('A');
    const locks = new SharedLocks();
    const gate = createEditGate({
        key: K1, window, clock, locks: locks.client('A'), hub: gateHub([]),
        catchUp: async () => {}, drain: async () => {}, endGesture: () => {}
    });
    desktop.focus(window);
    await clock.advance(10);
    assert.equal(gate.state(), 'editable');
    const probe = inputProbe(window, ['keydown', 'pointerdown']);

    const loading = deferred();
    const calls = fakeStage2Calls();
    calls.answer('shareProject', laterTab());
    const s = session({calls, replace: loading, gate});
    const started = s.share.start({key: K1, kind: 'file'});
    await clock.flush();
    assert.deepEqual(s.replaced, [CANON]);
    assert.equal(gate.state(), 'catching-up');
    assert.equal(probe.send('keydown'), false);
    assert.equal(probe.send('pointerdown'), false);

    loading.resolve();
    await started;
    await clock.advance(10);
    assert.equal(gate.state(), 'editable');
    assert.equal(probe.send('keydown'), true);
});

/** A VM behind the extension loader: it refuses to be written out until `vm.loadProject` has ended. */
function loadingVm() {
    const vm = fakeShareVm();
    const toJSON = vm.toJSON;
    const load = {busy: true};
    vm.toJSON = (...args) => {
        if (load.busy) throw Object.assign(new Error('Wait for project loading to finish before saving'), {code: 'PROJECT_BUSY'});
        return toJSON(...args);
    };
    return {vm, load};
}

test('JN-15 the project is still loading when sharing starts: it is written out once the load has ended', async () => {
    const clock = new FakeClock();
    const {vm, load} = loadingVm();
    const s = session({vm, clock});
    const started = s.share.start({key: K1, kind: 'url'});
    await clock.advance(BUSY_RETRY_MS * 20);
    assert.equal(s.share.current(), null, 'neither shared nor given up');
    assert.equal(shareRequests(s.calls!).length, 0);

    vm.json = projectJson({sprite: 'EditedWhileWaiting'});
    load.busy = false;
    await clock.advance(BUSY_RETRY_MS);
    assert.equal((await started).kind, 'shared');
    assert.deepEqual(shareRequests(s.calls!).map(request => JSON.parse(request.projectJson)), [JSON.parse(vm.json)]);
    assert.deepEqual(s.logs, []);
    assert.equal(clock.pending(), 0);

    // Any other error still ends the start at once.
    vm.toJSON = () => { throw new Error('broken'); };
    assert.deepEqual(await s.share.start({key: K2, kind: 'url'}), {kind: 'alone', key: K2, reason: 'failed'});
    assert.equal(s.logs.length, 1);
});

test('JN-16 another project is loaded, or the tab ends, while sharing waits for a load: the wait stops', async () => {
    const clock = new FakeClock();
    const {vm, load} = loadingVm();
    const s = session({vm, clock});
    const outcomes: unknown[] = [];
    s.share.listen({started: outcome => { outcomes.push(outcome); }});
    let closed = 0;
    void s.share.start({key: K1, kind: 'url', close: async () => { closed++; }});
    await clock.advance(BUSY_RETRY_MS * 2);
    const second = s.share.start({key: K2, kind: 'url'});
    await clock.advance(BUSY_RETRY_MS * 2);
    assert.equal(closed, 1);
    load.busy = false;
    await clock.advance(BUSY_RETRY_MS);
    assert.equal((await second).kind, 'shared');
    assert.deepEqual(shareRequests(s.calls!).map(request => request.key), [K2], 'the first project is never shared');
    assert.equal(outcomes.length, 1, 'only the second start is reported');

    load.busy = true;
    void s.share.start({key: K1, kind: 'url'});
    await clock.advance(BUSY_RETRY_MS * 2);
    await s.share.dispose();
    await clock.advance(BUSY_RETRY_MS * 2);
    assert.equal(clock.pending(), 0);
});

/** Babel's lowering of a spread call on a member: `o.m(...a)` becomes `o.m.apply(o, [...a])` (as HL-18). */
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

type LoweredStage2 = Stage2TabApi & typeof import('../../../src/index.ts') & typeof import('../../../src/link/share.ts');

/** The tab side with the stage 2 modules, bundled (Comlink outside, as dist/index.js) and with spread calls lowered. */
async function loweredStage2TabSide(): Promise<LoweredStage2> {
    const bundled = await build({
        stdin: {
            contents: [
                "export * from './src/index.ts';",
                "export {createShareSession, shareSessionOf, stage2Calls} from './src/link/share.ts';",
                "export {createEditGate} from './src/link/edit-gate.ts';",
                "export {documentHub} from './src/link/context.ts';"
            ].join('\n'),
            resolveDir: root, sourcefile: 'stage2-entry.ts', loader: 'ts'
        },
        bundle: true, format: 'esm', platform: 'neutral', write: false, external: ['comlink', '@kubohiroya/*']
    });
    const lowered = ts.transpileModule(bundled.outputFiles[0].text, {
        compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext},
        transformers: {before: [lowerSpreadCalls]}
    }).outputText;
    assert.match(lowered, /\.apply\(/, 'the lowering found the spread calls');
    // Inside the package, so `comlink` resolves to the copy the fake hub uses.
    const directory = mkdtempSync(root + 'test/.lowered-stage2-');
    try {
        const file = directory + '/index.mjs';
        writeFileSync(file, lowered);
        return await import(pathToFileURL(file).href);
    } finally {
        rmSync(directory, {recursive: true, force: true});
    }
}

test('JN-17 `rekeyed` arrives while the previous project is still being closed: the tab follows the canon it moved to', async () => {
    const calls = fakeStage2Calls();
    calls.answer('shareProject', request => (request as {key: ProjectKey}).key === K2
        ? laterTab({unsaved: false})()
        : {ok: false, error: {code: 'unknown-project', message: 'moved away'}});
    const s = session({calls});
    const closing = deferred<void>();
    await s.share.start({key: 'p:zero' as ProjectKey, kind: 'none', close: () => closing.promise});
    const started = s.share.start({key: K1, kind: 'folder'});
    await new Promise(resolve => setImmediate(resolve));
    const moved = s.share.onEvents([{type: 'rekeyed', key: K1, to: K2}]);
    closing.resolve();
    await Promise.all([started, moved]);

    assert.equal(s.share.current()?.kind, 'shared');
    assert.equal(s.share.current()?.key, K2);
    assert.deepEqual(s.replaced, [CANON]);
});

test('JN-18 the settings go with the canon, and into a VM that loads it; an older canon without them changes nothing', () => {
    const vmWith = (framerate: number, maxClones: number, size = [480, 360]) => {
        const runtime = {frameLoop: {framerate}, interpolationEnabled: false, runtimeOptions: {maxClones}, compilerOptions: {enabled: true}, stageWidth: size[0], stageHeight: size[1]};
        const called: unknown[][] = [];
        const method = (name: string) => (...args: unknown[]) => { called.push([name, ...args]); };
        return {called, vm: {runtime, ...Object.fromEntries(['setFramerate', 'setInterpolation', 'setRuntimeOptions', 'setCompilerOptions', 'setStageSize'].map(name => [name, method(name)]))} as unknown as ScratchVmLike};
    };
    const canon = JSON.stringify(withSettings({targets: [], meta: {semver: '3.0.0'}}, vmWith(47, Infinity, [640, 360]).vm));
    assert.equal(JSON.parse(canon).meta.semver, '3.0.0');
    const fresh = vmWith(30, 300);
    applySettings(fresh.vm, canon);
    assert.deepEqual(fresh.called, [['setFramerate', 47], ['setRuntimeOptions', {maxClones: Infinity}], ['setStageSize', 640, 360, {project: {width: 640, height: 360}}]]);
    const old = vmWith(30, 300);
    applySettings(old.vm, JSON.stringify({targets: [], meta: {semver: '3.0.0'}}));
    assert.deepEqual(old.called, []);
});

test('JN-20 the canon carries the size of the project, not the size a window fits the stage to', () => {
    const vmWith = () => {
        const runtime = {stageWidth: 480, stageHeight: 360};
        const called: unknown[][] = [];
        const setStageSize = (width: number, height: number, ...rest: unknown[]) => {
            called.push([width, height]);
            Object.assign(runtime, {stageWidth: width, stageHeight: height});
            noteStageSize(runtime, [width, height, ...rest]);
        };
        return {called, runtime, setStageSize, vm: {runtime, setStageSize} as unknown as ScratchVmLike};
    };
    const project = {width: 640, height: 360};
    const writer = vmWith();
    writer.setStageSize(360, 658, {project});
    assert.deepEqual(projectStageSize(writer.runtime), project);
    const canon = JSON.stringify(withSettings({targets: []}, writer.vm));

    const plain = vmWith();
    applySettings(plain.vm, canon);
    assert.deepEqual(plain.called, [[640, 360]]);
    // このウインドウも別の広さに合わせている：作品としての寸法は同じなので、変えない
    const fitted = vmWith();
    fitted.setStageSize(900, 500, {project});
    applySettings(fitted.vm, canon);
    assert.deepEqual(fitted.called, [[900, 500]]);
    // 合わせた後に別の方法で変えた寸法は、作品のもの
    Object.assign(writer.runtime, {stageWidth: 200, stageHeight: 100});
    assert.deepEqual(projectStageSize(writer.runtime), {width: 200, height: 100});
});

test('JN-21 the stage settings of Workbench are in the project itself, and not added to its meta', () => {
    const settings = {width: 640, height: 360, mode: 'short'};
    const vm = {runtime: {stageWidth: 640, stageHeight: 360, extensionStorage: {plusstage: {settings}}}, setStageSize() {}, setStageSettings() {}};
    const {meta} = withSettings({targets: []}, vm as unknown as ScratchVmLike) as unknown as {meta: {twPlusSettings: string}};
    assert.deepEqual(JSON.parse(meta.twPlusSettings), {stageSize: {width: 640, height: 360}});
});

test('JN-12 a tab side lowered for IE 11 keeps the stage 2 RPC working: sharing, an op and undo', async t => {
    const api = await loweredStage2TabSide();
    const clock = new FakeClock();
    const hub = new Stage2FakeHub({now: () => clock.now()});
    t.after(() => hub.close());
    const tab = await startStage2Tab(t, {hub, clock, api});
    assert.equal(api.workspaceHubState(tab.page.document)?.kind, 'connected');
    const link = tab.link();
    const calls = api.stage2Calls(link);

    const opened = await link.openProject({identity: {urlProjectId: '77'}, loadSeq: 1}, () => {});
    assert.ok(opened.ok);
    const key = opened.project.key;
    const shared = await calls.shareProject({key, projectJson: projectJson(), reqId: link.nextReqId(), limits: {projectJsonBytes: MB}});
    assert.ok(shared.ok, JSON.stringify(shared));
    assert.equal(shared.created, true);
    const claimed = await calls.claimEdit(key);
    assert.ok(claimed.ok);
    const batch: OpBatch = {key, reqId: link.nextReqId(), baseVersion: 0, ops: [
        {target: shared.targetKeys[1], event: {type: 'state', before: {x: 0}, after: {x: 10}}}
    ]};
    const applied = await calls.applyOps(batch);
    assert.deepEqual(applied, {ok: true, version: 1});
    const undone = await calls.undo(key, shared.targetKeys[1], false, link.nextReqId());
    assert.deepEqual(undone, {ok: true, applied: true});

    // Each call arrived as itself with its own arguments, not as a call of `apply` with one array.
    assert.deepEqual(hub.callsOf('applyOps').map(call => call.args), [[batch]]);
    assert.equal(hub.callsOf('undo')[0]?.args.length, 4);
    assert.equal(hub.calls.filter(call => (call.method as string) === 'apply').length, 0);
    assert.equal(api.workspaceHubState(tab.page.document)?.kind, 'connected', 'the stage 2 calls did not drop the tab to alone');
});

test('JN-19 the canon has the project information from before the first save: a later tab keeps that of the file it opened', async () => {
    const info = (title: string, json: string) => JSON.stringify({...JSON.parse(json), turboWarpPlusProject: {schemaVersion: 1, title}});
    const calls = fakeStage2Calls();
    calls.answer('shareProject', laterTab({projectJson: info('Project', CANON)}));
    const s = session({calls});
    s.vm.json = info('F', s.vm.json);
    await s.share.start({key: K1, kind: 'file'});
    assert.deepEqual(s.replaced.map(json => JSON.parse(json)), [JSON.parse(info('F', CANON))]);
});
