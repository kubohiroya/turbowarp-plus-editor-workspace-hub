// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import type {attachCapture} from '../../../src/link/capture.ts';
import type {TabId, TargetKey} from '../../../src/types.ts';
import {inPage, options, useStage2Browser} from './harness2.ts';

const environment = useStage2Browser();

test('CP-27 capture respects other VM owners through failures, disposal and reconnect', options('CP-27'), async t => {
    const page = await environment().tab(await environment().newContext(t));
    // Exercise the public peer exports when provided. Standalone CI uses transparent owners in the same order.
    const workbench = process.env.WORKBENCH_ROOT;
    const peer = workbench && createRequire(resolve(workbench, 'package.json'));
    const {outputFiles} = await build({
        stdin: {resolveDir: process.cwd(), contents: `
            export {attachCapture} from './src/link/capture.ts';
            ${peer ? `
                export {keepRestorationSilent} from ${JSON.stringify(peer.resolve('@kubohiroya/turbowarp-plus-editor-workbench/project-restoration'))};
                export {limitDragSelection} from ${JSON.stringify(peer.resolve('@kubohiroya/turbowarp-plus-editor-workbench/stage-drag'))};
            ` : ''}
        `},
        format: 'iife', globalName: 'captureTest', bundle: true, write: false as const
    });
    await page.addScriptTag({content: outputFiles[0].text});
    const states = await inPage(page, async api => {
        const {captureTest: hooks, Blockly} = globalThis as unknown as {
            captureTest: {
                attachCapture: typeof attachCapture;
                keepRestorationSilent?(vm: object): () => void;
                limitDragSelection?(vm: object, allowed: () => boolean): () => void;
            };
            Blockly: {Events: object; Xml: object};
        };
        async function setup(name: string) {
            await api.createInstance(name);
            const {vm, target} = api.instance(name);
            const native = [vm.stopDrag, vm.addSprite];
            function forward(key: string) {
                const original = vm[key];
                vm[key] = function (...args: unknown[]) { return original.apply(this, args); };
                return () => { vm[key] = original; };
            }
            const releaseRestore = hooks.keepRestorationSilent?.(vm) ?? forward('addSprite');
            const releaseDrag = hooks.limitDragSelection?.(vm, () => false) ?? forward('stopDrag');
            await api.loadProject(name);
            const owners = [vm.stopDrag, vm.addSprite];
            const counts = () => ['workspaceUpdate', 'targetsUpdate'].map(event => vm.listenerCount(event));
            const initial = counts();
            const ops: string[] = [];
            const keys = new Set<string>(vm.runtime.targets.map((item: {id: string}) => item.id));
            let checks = 0;
            const connect = () => hooks.attachCapture({
                vm, blockly: Blockly, tabId: name as TabId,
                keyOf: id => keys.has(id) ? id as TargetKey : undefined,
                addKey(id) { keys.add(id); return id as TargetKey; },
                mayCapture() { checks++; return true; }, emit: op => ops.push(op.event.type)
            });
            const capture = connect();
            const finish = () => {
                const intact = owners[0] === vm.stopDrag && owners[1] === vm.addSprite;
                releaseDrag();
                releaseRestore();
                return {ops, initial, final: counts(), intact, restored: native[0] === vm.stopDrag && native[1] === vm.addSprite};
            };
            return {vm, target, capture, connect, finish, checks: () => checks, forward};
        }
        const a = await setup('a');
        const b = await setup('b');
        const sprite = a.target('Sprite1');
        a.vm.startDrag(sprite.id);
        for (const x of [10, 20]) a.vm.postSpriteInfo({x, force: true});
        a.vm.stopDrag(sprite.id);
        await a.capture.suppress(() => a.vm.addSprite(api.spriteJson('a', 'Remote')));
        await a.capture.suppress(() => a.vm.renameCostume(0, 'remote'));
        let failed = false;
        try { await a.vm.addSprite('invalid'); } catch { failed = true; }
        await a.vm.addSprite(api.spriteJson('a', 'Added'));
        const releaseLater = a.forward('startDrag');
        const later = a.vm.startDrag;
        a.capture.dispose();
        a.capture.dispose();
        const before = a.checks();
        a.vm.startDrag(sprite.id);
        a.vm.stopDrag(sprite.id);
        const detached = a.vm.startDrag === later && before === a.checks();
        releaseLater();
        a.vm.renameCostume(0, 'offline');
        const next = a.connect();
        a.vm.renameCostume(0, 'online');
        next.dispose();
        const first = a.finish();
        await b.vm.addSprite(api.spriteJson('b', 'StillConnected'));
        b.capture.dispose();
        return {detached, failed, first, second: b.finish()};
    }, null);
    assert.ok(states.failed);
    assert.ok(states.detached);
    assert.deepEqual(states.first.ops, ['state', 'spriteAdd', 'state']);
    assert.deepEqual(states.second.ops, ['spriteAdd']);
    for (const state of [states.first, states.second]) {
        assert.ok(state.intact && state.restored);
        assert.deepEqual(state.final, state.initial);
    }
});
