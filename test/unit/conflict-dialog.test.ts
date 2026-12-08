// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.8 ダイアログ（UI-01〜UI-03）。windows の `confirmDialog` と workbench の `withoutWaitCursor` は偽物。
// 今は骨組みの NotImplementedError で失敗する（#990）。

import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {SaveConflictDetail, TabId} from '../../src/types.ts';
import {conflictWording, formatSavedAt} from '../../src/ui/messages.ts';
import {showConflictDialog} from '../../src/ui/conflict-dialog.ts';
import {FakeDialog, fakePage} from '../support/tab-harness.ts';

const detail: SaveConflictDetail = {
    savedBy: 'tab-b' as TabId, savedAt: Date.UTC(2026, 11, 8, 5, 42, 0), savedTitle: 'Maze game (tab B)', savedByOpen: true
};
const japanese = /[぀-ヿ一-鿿]/;

test('UI-01 the conflict dialog uses the package\'s ja and en wording, with the saving tab\'s title and time', async () => {
    const wordings = ['ja', 'en'].map(locale => ({locale, wording: conflictWording({code: 'save-conflict', detail}, locale)}));
    for (const {locale, wording} of wordings) {
        assert.ok(wording.message.includes(detail.savedTitle!), `${locale}: ${wording.message}`);
        assert.ok(wording.message.includes(formatSavedAt(detail.savedAt, locale)), `${locale}: ${wording.message}`);
        assert.ok(wording.title && wording.cancelLabel && wording.closeLabel && wording.overwriteLabel);
    }
    const [ja, en] = wordings.map(({wording}) => wording);
    assert.match(ja.message, japanese);
    assert.doesNotMatch(en.message, japanese);
    assert.notEqual(ja.cancelLabel, en.cancelLabel);

    const dialog = new FakeDialog();
    const {document} = fakePage();
    await showConflictDialog(document, {code: 'save-conflict', detail}, {locale: 'ja', deps: dialog});
    assert.equal(dialog.confirms.length, 1);
    const [{title, message, confirmLabel, cancelLabel, closeLabel}] = dialog.confirms;
    assert.deepEqual({title, message, confirmLabel, cancelLabel, closeLabel}, {
        title: ja.title, message: ja.message, confirmLabel: ja.overwriteLabel, cancelLabel: ja.cancelLabel, closeLabel: ja.closeLabel
    });
});

test('UI-02 Esc or the x does the same as "don\'t save"', async () => {
    const dialog = new FakeDialog();
    const {document} = fakePage();
    dialog.confirmAnswers.push(false);
    assert.equal(await showConflictDialog(document, {code: 'save-conflict', detail}, {locale: 'en', deps: dialog}), 'cancel');
    dialog.confirmAnswers.push(false);
    assert.equal(await showConflictDialog(document, {code: 'target-open-elsewhere', detail}, {locale: 'en', deps: dialog}), 'cancel');
    dialog.confirmAnswers.push(true);
    assert.equal(await showConflictDialog(document, {code: 'save-conflict', detail}, {locale: 'en', deps: dialog}), 'overwrite');
    // The default (cancel) button is "don't save" in both two-choice cases.
    assert.equal(dialog.confirms[0].cancelLabel, conflictWording({code: 'save-conflict', detail}, 'en').cancelLabel);
    assert.equal(dialog.confirms[1].cancelLabel, conflictWording({code: 'target-open-elsewhere', detail}, 'en').cancelLabel);
});

test('UI-03 inside the wait cursor the dialog is shown outside it', async () => {
    const dialog = new FakeDialog();
    const {document} = fakePage();
    await showConflictDialog(document, {code: 'save-conflict', detail}, {locale: 'en', deps: dialog});
    await showConflictDialog(document, {code: 'save-busy'}, {locale: 'en', deps: dialog});
    assert.equal(dialog.confirms.length, 1);
    assert.equal(dialog.notices.length, 1);
    assert.deepEqual(dialog.insideWithoutWaitCursor, [true, true]);
});
