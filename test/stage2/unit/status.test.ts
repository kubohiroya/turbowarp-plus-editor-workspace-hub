// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.11 表示（SU-01〜SU-06、10.14）。帯は小さな DOM の偽物に出し、作業コピーの確認は段階1と同じ
// ダイアログの偽物（FakeDialog）で、知らせは共有の始まり（share.ts）の `notice` で見る。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {ProjectKey, TargetKey} from '../../../src/types.ts';
import {createStatusBand, type StatusBand} from '../../../src/ui/status.ts';
import {askRestoreWorkingCopy} from '../../../src/ui/restore-dialog.ts';
import {formatSavedAt} from '../../../src/ui/messages.ts';
import {createShareSession} from '../../../src/link/share.ts';
import {FakeClock} from '../../support/fake-clock.ts';
import {FakeDialog, fakePage} from '../../support/tab-harness.ts';
import {fakeDom, fakeShareVm, fakeStage2Calls, projectJson, visibleText} from '../../support/stage2-tab.ts';

const japanese = /[぀-ヿ一-鿿]/;
const BAND_JA = {
    'not-editor': '別のタブで編集中です。クリックすると、このタブで編集します',
    'catching-up': 'ほかのタブの変更を反映しています…',
    reconnecting: '接続し直しています。少しの間、編集できません'
} as const;
const JOINED_JA = 'このプロジェクトは別のタブでも開いています。変更は自動で同期されます';
const TOO_LARGE_JA = 'このプロジェクトは大きいため、ほかのタブと同期しません';
const K1 = 'p:one' as ProjectKey;

function band(locale: string): {band: StatusBand; clock: FakeClock; dom: ReturnType<typeof fakeDom>} {
    const clock = new FakeClock();
    const dom = fakeDom();
    return {band: createStatusBand({document: dom.document, container: dom.element, clock, locale: () => locale}), clock, dom};
}

function noticeSession(locale: string, answer: 'joined' | 'too-large') {
    const calls = fakeStage2Calls();
    if (answer === 'joined') {
        calls.answer('shareProject', () => ({ok: true, version: 2, snapshotVersion: 2, targetKeys: ['t:0', 't:1'] as TargetKey[], created: false,
            projectJson: projectJson({sprite: 'Canon'}), unsaved: false, workingCopyOnly: false}));
    }
    const notices: string[] = [];
    let reqId = 0;
    const share = createShareSession({
        vm: fakeShareVm(answer === 'too-large' ? projectJson({pad: 6 * 1024 * 1024}) : projectJson()),
        calls: calls.api, replaceProject: async () => {}, setProjectChanged: () => {},
        askRestore: async () => 'restore', notice: message => { notices.push(message); }, locale: () => locale,
        nextReqId: () => ++reqId, clock: new FakeClock(), log: () => {}
    });
    return {share, notices};
}

test('SU-01 the band\'s three states use the package\'s ja and en wording', async () => {
    const texts: Record<string, string[]> = {};
    for (const locale of ['ja', 'en']) {
        const {band: b, clock, dom} = band(locale);
        const seen: string[] = [];
        b.update('idle', true, true);
        assert.equal(b.current()?.kind, 'not-editor');
        seen.push(b.current()!.text);
        b.update('catching-up', true);
        await clock.advance(300);
        assert.equal(b.current()?.kind, 'catching-up');
        seen.push(b.current()!.text);
        b.update('reconnecting', true);
        assert.equal(b.current()?.kind, 'reconnecting');
        seen.push(b.current()!.text);
        assert.ok(visibleText(dom.container).includes(seen[2]), 'the band shows its text');
        texts[locale] = seen;
    }
    assert.deepEqual(texts.ja, [BAND_JA['not-editor'], BAND_JA['catching-up'], BAND_JA.reconnecting]);
    for (const text of texts.en) {
        assert.ok(text.length > 0);
        assert.doesNotMatch(text, japanese);
    }
    assert.equal(new Set(texts.en).size, 3);
});

test('SU-02 catching up shorter than 300 ms shows no band', async () => {
    const {band: b, clock, dom} = band('ja');
    b.update('idle', false);
    b.update('waiting', true);
    b.update('catching-up', true);
    assert.equal(b.current(), null);
    await clock.advance(299);
    assert.equal(b.current(), null);
    b.update('editable', true);
    await clock.advance(1000);
    assert.equal(b.current(), null);
    assert.equal(visibleText(dom.container), '');
});

test('SU-03 a band is shown; the tab comes to the front and becomes editable: the band goes', async () => {
    const {band: b, clock, dom} = band('ja');
    b.update('idle', true, true);
    assert.equal(b.current()?.text, BAND_JA['not-editor']);
    assert.ok(visibleText(dom.container).includes(BAND_JA['not-editor']));

    b.update('waiting', true);
    b.update('catching-up', true);
    await clock.advance(50);
    b.update('editable', true);
    assert.equal(b.current(), null);
    assert.equal(visibleText(dom.container), '');
});

test('SU-07 no right and no other tab found to hold it: no band; once one is found, the band is shown', () => {
    const {band: b, dom} = band('ja');
    b.update('idle', true);
    assert.equal(b.current(), null);
    b.update('idle', true, true);
    assert.equal(b.current()?.kind, 'not-editor');
    b.update('idle', true, false);
    assert.equal(b.current(), null);
    assert.equal(visibleText(dom.container), '');
});

test('SU-04 the restore question closed with Esc or the x does the same as the default "restore"', async () => {
    const changedAt = Date.UTC(2026, 11, 14, 8, 30, 0);
    const dialog = new FakeDialog();
    const {document} = fakePage();
    // windows' confirmDialog resolves false for the default button, x and Esc alike.
    dialog.confirmAnswers.push(false);
    assert.equal(await askRestoreWorkingCopy(document, {changedAt, locale: 'ja', deps: dialog}), 'restore');
    const [options] = dialog.confirms;
    assert.equal(options.cancelLabel, '戻す', 'restore is the default button');
    assert.equal(options.confirmLabel, 'ファイルの内容で開く');
    assert.equal(options.message, `保存していない変更が残っています（${formatSavedAt(changedAt, 'ja')}）。変更を戻しますか？`);
    assert.deepEqual(dialog.insideWithoutWaitCursor, [true]);

    dialog.confirmAnswers.push(true);
    assert.equal(await askRestoreWorkingCopy(document, {changedAt, locale: 'en', deps: dialog}), 'open-file');
    assert.doesNotMatch(dialog.confirms[1].message, japanese);
});

test('SU-05 a later tab loaded the canon: the notice is shown once', async () => {
    const {share, notices} = noticeSession('ja', 'joined');
    await share.start({key: K1, kind: 'file'});
    assert.deepEqual(notices, [JOINED_JA]);
    // The same project shared again (after a reconnect): no second notice.
    await share.start({key: K1, kind: 'file'});
    assert.deepEqual(notices, [JOINED_JA]);
});

test('SU-06 too large to share: the notice is shown once', async () => {
    const {share, notices} = noticeSession('ja', 'too-large');
    await share.start({key: K1, kind: 'file'});
    assert.deepEqual(notices, [TOO_LARGE_JA]);
    await share.start({key: K1, kind: 'file'});
    assert.deepEqual(notices, [TOO_LARGE_JA]);
});
