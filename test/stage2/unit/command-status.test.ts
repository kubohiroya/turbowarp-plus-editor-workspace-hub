// SPDX-License-Identifier: MPL-2.0
//
// 命令の待ちと結果の表示（CS、詳細設計 16章）。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {CommandRefusal, RoomState, TargetKey} from '../../../src/types.ts';
import {roomViewOf, type Work} from '../../../src/link/co-creation.ts';
import {createCommandStatus} from '../../../src/ui/command-status.ts';
import {FakeClock} from '../../support/fake-clock.ts';
import {FakeElement, fakeDom, visibleText} from '../../support/stage2-tab.ts';

const room = (linked = true, side: 'host' | 'guest' = 'guest'): RoomState =>
    ({id: null, side, me: side, people: [], owners: {}, stage: 't:0' as TargetKey, giving: [], wants: {}, ending: null, linked, bridge: null, waiting: 0, received: 0});

function setup(locale = 'ja', side: 'host' | 'guest' = 'guest') {
    const clock = new FakeClock();
    const dom = fakeDom();
    const view = roomViewOf({});
    view.set(room(true, side));
    const tile = new FakeElement('div');
    const notices: [string, number][] = [];
    const cursor = {now: 0, times: 0};
    const status = createCommandStatus({
        document: dom.document, container: dom.element, clock, locale: () => locale, view,
        tileOf: work => work.sprite ? tile as unknown as HTMLElement : undefined,
        waitCursor(until) {
            cursor.now++;
            cursor.times++;
            void until.then(() => { cursor.now--; });
        },
        notice: (text, timeout) => { notices.push([text, timeout]); }
    });
    return {clock, dom, view, tile, notices, cursor, status};
}
const rename: Work = {what: 'rename', name: 'Cat', to: 'Dog', sprite: true};

test('CS-01 nothing for a short wait, then the cursor and the dimmed tile, then the line; all gone at the end', async () => {
    const {clock, view, tile, cursor, status, dom} = setup();
    const short = view.begin({...rename});
    await clock.advance(140);
    short.end({done: true});
    await clock.advance(2000);
    assert.equal(cursor.times, 0);

    const work = view.begin({...rename});
    await clock.advance(150);
    assert.deepEqual([cursor.now, tile.style.opacity, tile.getAttribute('aria-busy'), status.current()], [1, '0.5', 'true', null]);
    await clock.advance(850);
    assert.equal(visibleText(dom.container), 'ホストの返事を待っています…');
    work.end({refused: 'gone'});
    await clock.flush();
    assert.deepEqual([cursor.now, tile.style.opacity, tile.getAttribute('aria-busy'), visibleText(dom.container)], [0, '', null, '']);
    assert.equal(clock.pending(), 0);
});

test('CS-02 overlapping works keep one cursor to the last; a cut line lets it go, and it comes back with the line', async () => {
    const {clock, view, cursor, status} = setup();
    const one = view.begin({...rename});
    const two = view.begin({what: 'setting'});
    await clock.advance(200);
    one.end({done: true});
    await clock.flush();
    assert.deepEqual(cursor, {now: 1, times: 1});
    view.set(room(false));
    await clock.flush();
    assert.deepEqual([cursor.now, status.current()?.text], [0, '接続が切れています。つながったら続けます']);
    view.set(room(true));
    await clock.flush();
    assert.equal(cursor.now, 1);
    // 失敗で終わっても、片付けても、カーソルは残らない
    two.end();
    await clock.flush();
    assert.deepEqual([cursor.now, status.current()], [0, null]);
    view.begin({what: 'setting'});
    await clock.advance(200);
    status.dispose();
    await clock.flush();
    assert.deepEqual([cursor.now, clock.pending()], [0, 0]);
});

test('CS-03 the bar has a share only while images and sounds are sent', async () => {
    const {clock, view, status} = setup('en');
    const work = view.begin({what: 'add'});
    work.command('c1');
    await clock.advance(1000);
    const at = async (sent: number, total: number, id = 'c1') => {
        view.progress(id, sent, total);
        await clock.flush();
        return [status.current()?.kind, status.current()?.share];
    };
    assert.deepEqual(await at(5, 10, 'other'), ['waiting', null]);
    assert.deepEqual(await at(0, 200), ['sending', null]);
    assert.deepEqual(await at(50, 200), ['sending', 0.25]);
    assert.deepEqual(await at(200, 200), ['waiting', null]);
});

test('CS-04 the snackbar: every refusal with its reason, a guest\'s renames and deletions with the name they got, nothing for a drag', async () => {
    const {view, notices, clock} = setup();
    const end = (work: Work, result: Parameters<ReturnType<typeof view.begin>['end']>[0]) => {
        notices.length = 0;
        view.begin(work).end(result);
        return notices.map(([text]) => text);
    };
    assert.deepEqual(end({...rename}, {done: true, name: 'Dog2'}), ['「Cat」の名前を「Dog2」に変えました。']);
    assert.equal(notices[0][1], 4000);
    assert.deepEqual(end({what: 'deleteVariable', name: 'a', varType: 'list'}, {done: true}), ['リスト「a」を削除しました。']);
    assert.deepEqual(end({what: 'setting'}, {done: true}), []);
    assert.deepEqual(end({what: 'front'}, {refused: 'offline'}), []);
    assert.deepEqual(end({what: 'deleteVariable', name: 'a', varType: ''}, {refused: 'in-use'}), ['変数「a」を削除できませんでした。ほかの人のスプライトで使われています。']);
    // すぐ後の成功が、読む前の失敗を消さない
    const [both] = end({what: 'delete', name: 'Cat'}, {done: true});
    assert.ok(both.startsWith('変数「a」を') && both.endsWith('「Cat」を削除しました。'));
    await clock.advance(6000);
    assert.deepEqual(end({what: 'delete', name: 'Cat'}, {done: true}), ['「Cat」を削除しました。']);

    const host = setup('ja', 'host');
    host.view.begin({...rename}).end({done: true});
    assert.deepEqual(host.notices, []);
});

test('CS-05 each language is its own: no Japanese in English, no missing word', () => {
    const whats: Work['what'][] = ['add', 'copy', 'delete', 'rename', 'move', 'setting', 'monitor', 'undo', 'name', 'renameVariable', 'deleteVariable', 'addVariable', 'join'];
    const whys: CommandRefusal[] = ['offline', 'not-owner', 'other-newer', 'gone', 'name-used', 'in-use', 'full', 'unsaved'];
    for (const locale of ['ja', 'en']) {
        const {view, notices} = setup(locale);
        for (const what of whats) for (const refused of whys) view.begin({what, name: 'x', to: 'y', varType: ''}).end({refused});
        for (const what of whats) view.begin({what, name: 'x', to: 'y', varType: ''}).end({done: true});
        assert.ok(notices.length >= whats.length * whys.length);
        for (const [text] of notices) {
            assert.equal(/[぀-ヿ一-鿿]/.test(text), locale === 'ja', text);
            if (locale === 'ja') assert.doesNotMatch(text.replace(/[「」]|x|y/g, ''), /[A-Za-z]/);
            assert.doesNotMatch(text, /undefined/);
        }
    }
});
