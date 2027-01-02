// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.7 編集の権利と入力の門（EG-01〜EG-18）。`createEditGate` を、偽物の窓（`visibilityState`・
// `hasFocus()`・`focus`・`blur`・`visibilitychange`）、時計、タブが分け合う Web Locks、hub の呼び出しの偽物で動かす。
// 画面は使わない（AGENTS.md）。入力がページに届いたかは、門より後に窓に付けた聞き手で見る（門は捕捉の段階で止める）。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {lockNames, type EditGateState, type ProjectKey} from '../../../src/types.ts';
import {BLOCKED_INPUT_EVENTS, createEditGate, type EditGate, type EditGateOptions} from '../../../src/link/edit-gate.ts';
import {FakeClock} from '../../support/fake-clock.ts';
import {
    FakeDesktop, SharedLocks, deferred, gateHub, inputProbe, type Deferred, type FakeGateWindow
} from '../../support/stage2-tab.ts';

const KEY = 'p:gate' as ProjectKey;
const EDIT = lockNames.edit(KEY);

interface Rig {
    gate: EditGate;
    window: FakeGateWindow;
    states: EditGateState[];
    hub: ReturnType<typeof gateHub>;
    /** How many times the gate caught up. */
    catchUps(): number;
}

interface RigSetup {
    name: string;
    desktop: FakeDesktop;
    locks: SharedLocks;
    clock: FakeClock;
    log: string[];
    window?: FakeGateWindow;
    /** Each catch-up waits for the next of these (resolves at once when none is queued). */
    catchUp?: Deferred<void>[];
    /** Each drain waits for the next of these (resolves at once when none is queued). */
    drain?: Deferred<void>[];
    options?: Partial<EditGateOptions>;
}

/** One tab's gate. Every outside call is written to `log` as `<name>:<what>`. */
function rig(setup: RigSetup): Rig {
    const {name, log} = setup;
    const window = setup.window ?? setup.desktop.window(name);
    const hub = gateHub(log, `${name}:`);
    let catchUps = 0;
    const gate = createEditGate({
        key: KEY, window, clock: setup.clock, locks: setup.locks.client(name), hub,
        catchUp: () => {
            catchUps++;
            log.push(`${name}:catchUp`);
            return setup.catchUp?.shift()?.promise ?? Promise.resolve();
        },
        drain: () => {
            log.push(`${name}:drain`);
            return setup.drain?.shift()?.promise ?? Promise.resolve();
        },
        endGesture: () => { log.push(`${name}:endGesture`); },
        ...setup.options
    });
    const states: EditGateState[] = [];
    gate.onState(state => { states.push(state); });
    return {gate, window, states, hub, catchUps: () => catchUps};
}

function world() {
    return {desktop: new FakeDesktop(), locks: new SharedLocks(), clock: new FakeClock(), log: [] as string[]};
}

/** Brings `r` to the front and lets it become editable. */
async function makeEditable(w: ReturnType<typeof world>, r: Rig): Promise<void> {
    w.desktop.focus(r.window);
    await w.clock.advance(10);
    assert.equal(r.gate.state(), 'editable');
}

test('EG-01 coming to the front: waiting, the lock, catching-up up to the worker\'s version, claimEdit, editable', async () => {
    const w = world();
    const caught = deferred();
    const a = rig({name: 'A', ...w, catchUp: [caught]});
    assert.equal(a.gate.state(), 'idle');
    assert.equal(a.gate.editable(), false);

    w.desktop.focus(a.window);
    await w.clock.flush();
    assert.equal(a.gate.state(), 'catching-up');
    assert.equal(w.locks.holder(EDIT), 'A', 'the gate took the edit lock');
    assert.deepEqual(w.log, ['A:catchUp'], 'it catches up before it claims');
    assert.equal(a.gate.editable(), false);

    caught.resolve();
    await w.clock.flush();
    assert.equal(a.gate.state(), 'editable');
    assert.equal(a.gate.editable(), true);
    assert.deepEqual(w.log, ['A:catchUp', 'A:claimEdit']);
    assert.deepEqual(a.states, ['waiting', 'catching-up', 'editable']);
});

test('EG-02 editable and no longer in sight: input stops, the drag ends, the answers are awaited, then releaseEdit and the lock goes', async () => {
    const w = world();
    const drained = deferred();
    const a = rig({name: 'A', ...w, drain: [drained]});
    await makeEditable(w, a);
    const probe = inputProbe(a.window, ['keydown', 'pointerdown']);
    assert.equal(probe.send('keydown'), true, 'editable: input reaches the page');

    w.desktop.hide(a.window);
    await w.clock.advance(50);
    assert.equal(a.gate.state(), 'releasing');
    assert.equal(probe.send('keydown'), false, 'input stopped');
    assert.equal(probe.send('pointerdown'), false);
    assert.ok(w.log.includes('A:endGesture'), 'the drag was ended');
    assert.ok(w.log.includes('A:drain'));
    assert.equal(a.hub.releases, 0, 'not released while answers are pending');
    assert.equal(w.locks.holder(EDIT), 'A');

    drained.resolve();
    await w.clock.flush();
    assert.equal(a.hub.releases, 1);
    assert.equal(w.locks.holder(EDIT), null);
    assert.equal(a.gate.state(), 'idle');
    const order = (entry: string) => w.log.indexOf(entry);
    assert.ok(order('A:endGesture') < order('A:releaseEdit'));
    assert.ok(order('A:drain') < order('A:releaseEdit'));
    assert.deepEqual(a.states.slice(-2), ['releasing', 'idle']);
});

test('EG-03 waiting and no longer in front before the lock: the request is cancelled and the gate is idle', async () => {
    const w = world();
    // Another tab holds the lock and does not let it go.
    void w.locks.client('X').request(EDIT, {}, () => new Promise<void>(() => {}));
    await w.clock.flush();
    const a = rig({name: 'A', ...w});

    w.desktop.focus(a.window);
    await w.clock.flush();
    assert.equal(a.gate.state(), 'waiting');
    assert.equal(w.locks.waiting(EDIT), 1);

    w.desktop.blurAll();
    await w.clock.advance(50);
    assert.equal(a.gate.state(), 'idle');
    assert.equal(w.locks.waiting(EDIT), 0, 'the lock request was aborted');
    assert.equal(a.catchUps(), 0);
    assert.equal(a.hub.claims.length, 0);
    assert.equal(w.locks.holder(EDIT), 'X');
});

test('EG-04 catching-up and no longer in sight: the gate lets go without becoming editable', async () => {
    const w = world();
    const caught = deferred();
    const a = rig({name: 'A', ...w, catchUp: [caught]});
    w.desktop.focus(a.window);
    await w.clock.flush();
    assert.equal(a.gate.state(), 'catching-up');

    w.desktop.hide(a.window);
    await w.clock.advance(50);
    caught.resolve();
    await w.clock.advance(10);
    assert.ok(!a.states.includes('editable'), `never editable: ${a.states.join(' ')}`);
    assert.equal(a.gate.state(), 'idle');
    assert.equal(w.locks.holder(EDIT), null, 'the lock is let go');
    assert.equal(a.hub.claims.length, a.hub.releases, 'every claim (if any) was released');
});

test('EG-05 focus moving from the tab to its window within the 50 ms grace keeps the right', async () => {
    const w = world();
    const a = rig({name: 'A', ...w});
    const child = w.desktop.window('A-stage');
    a.gate.attachWindow(child);
    await makeEditable(w, a);

    w.desktop.blurAll();
    await w.clock.advance(20);
    w.desktop.focus(child);
    await w.clock.advance(200);
    assert.equal(a.gate.state(), 'editable');
    assert.ok(!a.states.includes('releasing'), `kept: ${a.states.join(' ')}`);
    assert.equal(a.hub.releases, 0);
    assert.equal(w.locks.holder(EDIT), 'A');
    const probe = inputProbe(child, ['keydown']);
    assert.equal(probe.send('keydown'), true, 'the window in front takes input');
});

test('EG-06 the window in front closes: it leaves the unit, and with no window in sight the right goes', async () => {
    const w = world();
    const a = rig({name: 'A', ...w, window: w.desktop.window('A', {visible: false})});
    const child = w.desktop.window('A-code');
    const detach = a.gate.attachWindow(child);
    w.desktop.focus(child);
    await w.clock.advance(10);
    assert.equal(a.gate.state(), 'editable', 'a window of the unit in front gives the right');

    w.desktop.close(child);
    detach();
    await w.clock.advance(60);
    assert.equal(a.gate.state(), 'idle');
    assert.equal(a.hub.releases, 1);
    assert.equal(w.locks.holder(EDIT), null);

    // The detached window no longer counts.
    child.document.focused = true;
    child.document.visibilityState = 'visible';
    child.dispatchEvent(new Event('focus'));
    await w.clock.advance(60);
    assert.equal(a.gate.state(), 'idle');
});

test('EG-07 without the right, pointer, keys, wheel, clipboard and drag and drop do not reach the page, in the tab and its window', async () => {
    const w = world();
    // Another tab holds the right.
    void w.locks.client('X').request(EDIT, {}, () => new Promise<void>(() => {}));
    const a = rig({name: 'A', ...w});
    const child = w.desktop.window('A-stage');
    a.gate.attachWindow(child);
    await w.clock.flush();
    assert.equal(a.gate.state(), 'idle');
    const types = ['pointerdown', 'pointerup', 'mousedown', 'click', 'keydown', 'keyup', 'wheel', 'copy', 'cut', 'paste',
        'dragstart', 'dragover', 'drop'];
    for (const type of types) assert.ok((BLOCKED_INPUT_EVENTS as readonly string[]).includes(type), `${type} is blocked`);
    for (const window of [a.window, child]) {
        const probe = inputProbe(window, types);
        for (const type of types) assert.equal(probe.send(type), false, `${window.name}: ${type} stopped`);
        assert.deepEqual(probe.reached, []);
    }
});

test('EG-08 another tab has the right: the click that brings the tab to the front is stopped; the next click after the right reaches the page', async () => {
    const w = world();
    const b = rig({name: 'B', ...w});
    await makeEditable(w, b);
    const a = rig({name: 'A', ...w});
    const probe = inputProbe(a.window, ['pointerdown', 'mousedown', 'click']);

    w.desktop.focus(a.window);
    assert.equal(probe.send('pointerdown'), false);
    assert.equal(probe.send('mousedown'), false);
    assert.equal(probe.send('click'), false, 'the first click is stopped (D3)');

    await w.clock.advance(100);
    assert.equal(a.gate.state(), 'editable');
    assert.equal(probe.send('pointerdown'), true);
    assert.equal(probe.send('click'), true, 'the next click reaches the page');
});

test('EG-09 A editable with an op in flight, B comes to the front: B takes input only after A\'s answer and the catch-up', async () => {
    const w = world();
    const inFlight = deferred();
    const a = rig({name: 'A', ...w, drain: [inFlight]});
    const b = rig({name: 'B', ...w});
    await makeEditable(w, a);
    const probe = inputProbe(b.window, ['keydown']);

    w.desktop.focus(b.window);
    await w.clock.advance(100);
    assert.equal(a.gate.state(), 'releasing');
    assert.equal(b.gate.state(), 'waiting');
    assert.equal(probe.send('keydown'), false, 'B takes no input yet');
    assert.equal(b.catchUps(), 0);

    inFlight.resolve();
    await w.clock.advance(10);
    assert.equal(a.gate.state(), 'idle');
    assert.equal(b.gate.state(), 'editable');
    assert.equal(probe.send('keydown'), true);
    const order = (entry: string) => w.log.indexOf(entry);
    assert.ok(order('A:releaseEdit') >= 0 && order('A:releaseEdit') < order('B:catchUp'), w.log.join(' '));
    assert.ok(order('B:catchUp') < order('B:claimEdit'));
});

test('EG-10 the holder silent 3 s and B waiting 5 s: B steals the lock; the holder catches up when it is back', async () => {
    const w = world();
    // A's sent ops never get their answer: it holds the lock while it releases (a tab that does not respond).
    const never = deferred();
    const a = rig({name: 'A', ...w, drain: [never]});
    const b = rig({name: 'B', ...w});
    await makeEditable(w, a);
    const aCatchUps = a.catchUps();

    w.desktop.focus(b.window, {deliverBlur: false});
    await w.clock.advance(3000);
    assert.equal(b.gate.state(), 'waiting');
    // The worker found the holder silent for 3 s (editorSilentMs) and reports no editor.
    b.gate.update({type: 'editor', editor: null});
    await w.clock.advance(1900);
    assert.equal(b.gate.state(), 'waiting', 'not before B waited 5 s');
    assert.ok(!w.locks.requests.some(request => request.endsWith(' steal')));

    await w.clock.advance(200);
    assert.ok(w.locks.requests.includes(`B ${EDIT} steal`), w.locks.requests.join(', '));
    assert.equal(w.locks.holder(EDIT), 'B');
    assert.deepEqual(b.hub.claims, [{steal: true}]);
    assert.equal(b.gate.state(), 'editable');

    // A's lock was stolen: when it runs again it catches up to the version the new editor makes.
    await w.clock.advance(10);
    assert.equal(a.catchUps(), aCatchUps + 1);
    assert.notEqual(a.gate.state(), 'editable');
});

test('EG-11 editable and the worker is lost: reconnecting stops input; after the reconnect it enters from catching-up', async () => {
    const w = world();
    const a = rig({name: 'A', ...w});
    await makeEditable(w, a);
    const probe = inputProbe(a.window, ['keydown']);

    a.gate.update({type: 'link', state: {kind: 'reconnecting', reason: 'no-answer', since: w.clock.now()}});
    assert.equal(a.gate.state(), 'reconnecting');
    assert.equal(probe.send('keydown'), false);

    a.gate.update({type: 'link', state: {kind: 'connected', epoch: 'epoch-2' as never}});
    await w.clock.advance(10);
    assert.deepEqual(a.states.slice(-3), ['reconnecting', 'catching-up', 'editable']);
    assert.equal(a.catchUps(), 2);
    assert.equal(a.hub.claims.length, 2, 'claimEdit again');
    assert.equal(probe.send('keydown'), true);
});

test('EG-12 the tab with the right closes or crashes: the lock is let go and the waiting tab gets it', async () => {
    for (const how of ['close', 'crash'] as const) {
        const w = world();
        const a = rig({name: 'A', ...w});
        const b = rig({name: 'B', ...w});
        await makeEditable(w, a);
        // B comes to the front while A, about to go, does not run its events.
        w.desktop.focus(b.window, {deliverBlur: false});
        await w.clock.advance(100);
        assert.equal(b.gate.state(), 'waiting', how);

        if (how === 'close') {
            w.desktop.close(a.window);
            a.gate.dispose();
        } else {
            w.locks.crash('A');
        }
        await w.clock.advance(10);
        assert.equal(w.locks.holder(EDIT), 'B', how);
        assert.equal(b.gate.state(), 'editable', how);
    }
});

test('EG-13 the only tab, in sight without the focus (a frame beside the focused page): it takes the free right and input reaches the page', async () => {
    const w = world();
    const a = rig({name: 'A', ...w});
    await w.clock.advance(10);
    assert.equal(w.desktop.focused(), null);
    assert.equal(a.gate.state(), 'editable');
    assert.equal(a.gate.heldElsewhere(), false);
    assert.equal(inputProbe(a.window, ['pointerdown']).send('pointerdown'), true, 'the first click is not lost');
    await w.clock.advance(5000);
    assert.deepEqual(a.states, ['catching-up', 'editable'], 'it keeps the right');
});

test('EG-14 the focus leaves the tab and nobody waits: it keeps the right; hidden, it lets go', async () => {
    const w = world();
    const a = rig({name: 'A', ...w});
    await makeEditable(w, a);
    w.desktop.blurAll();
    await w.clock.advance(5000);
    assert.equal(a.gate.state(), 'editable');
    assert.equal(a.hub.releases, 0);

    w.desktop.hide(a.window);
    await w.clock.advance(60);
    assert.equal(a.gate.state(), 'idle');
    assert.equal(w.locks.holder(EDIT), null);
});

test('EG-15 two tabs side by side: the focused one gets the right, the other knows that it is held, and takes it back once free', async () => {
    const w = world();
    const a = rig({name: 'A', ...w});
    await w.clock.advance(10);
    const b = rig({name: 'B', ...w});
    await w.clock.advance(1000);
    assert.equal(a.gate.state(), 'editable', 'neither has the focus: the first one keeps the right');
    assert.equal(b.gate.state(), 'idle');
    assert.equal(b.gate.heldElsewhere(), true);

    w.desktop.focus(b.window);
    await w.clock.advance(300);
    assert.equal(b.gate.state(), 'editable');
    assert.equal(b.gate.heldElsewhere(), false);
    assert.equal(a.gate.state(), 'idle');
    assert.equal(a.gate.heldElsewhere(), true);
    assert.equal(a.hub.releases, 1);
    await w.clock.advance(2000);
    assert.equal(b.hub.releases, 0, 'the tab in sight does not take the right from the focused one');

    w.desktop.hide(b.window);
    await w.clock.advance(400);
    assert.equal(a.gate.state(), 'editable', 'the free right is taken again');
    assert.equal(a.gate.heldElsewhere(), false);
});

test('EG-16 the focus arrives while the free lock is being tried: one request holds the lock', async () => {
    const w = world();
    const a = rig({name: 'A', ...w});
    w.desktop.focus(a.window);
    await w.clock.advance(1000);
    assert.equal(a.gate.state(), 'editable');
    assert.equal(a.hub.claims.length, 1);
    assert.equal(w.locks.waiting(EDIT), 0);
    w.desktop.hide(a.window);
    await w.clock.advance(60);
    assert.equal(w.locks.holder(EDIT), null);
});

test('EG-17 the tab that made the canon: input reaches the page while the free right is taken', async () => {
    const w = world();
    const caught = deferred();
    const window = w.desktop.window('A');
    w.desktop.focus(window);
    const a = rig({name: 'A', ...w, window, catchUp: [caught], options: {fresh: true}});
    const probe = inputProbe(a.window, ['pointerdown', 'click', 'keydown']);
    assert.equal(a.gate.state(), 'waiting');
    assert.equal(a.gate.starting(), true);
    assert.equal(probe.send('pointerdown'), true, 'waiting for the free lock');
    await w.clock.flush();
    assert.equal(a.gate.state(), 'catching-up');
    assert.equal(probe.send('click'), true, 'catching up');
    a.gate.update({type: 'reload', active: true});
    assert.equal(probe.send('keydown'), false, 'not while the canon is loaded into the VM');
    a.gate.update({type: 'reload', active: false});

    caught.resolve();
    await w.clock.flush();
    assert.equal(a.gate.state(), 'editable');
    assert.equal(a.gate.starting(), false);
    assert.equal(await a.gate.started(), true);

    w.desktop.hide(a.window);
    await w.clock.advance(60);
    assert.equal(a.gate.state(), 'idle');
    assert.equal(probe.send('click'), false, 'only the first time');
});

test('EG-18 the tab that made the canon, but another tab already has the right: input stops as soon as that is known', async () => {
    const w = world();
    void w.locks.client('X').request(EDIT, {}, () => new Promise<void>(() => {}));
    await w.clock.flush();
    for (const front of [true, false]) {
        const window = w.desktop.window(front ? 'A' : 'B');
        if (front) w.desktop.focus(window);
        else w.desktop.blurAll();
        const tab = rig({name: front ? 'A' : 'B', ...w, window, options: {fresh: true}});
        await w.clock.flush();
        assert.equal(tab.gate.state(), front ? 'waiting' : 'idle');
        assert.equal(tab.gate.starting(), false);
        assert.equal(await tab.gate.started(), false);
        assert.equal(inputProbe(tab.window, ['pointerdown']).send('pointerdown'), false);
        tab.gate.dispose();
    }
});
