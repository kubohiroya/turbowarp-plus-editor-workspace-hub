// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.8 ダイアログ（UI-01〜UI-04）。windows の `confirmDialog` と workbench の `withoutWaitCursor` は偽物。

import {test} from 'node:test';
import {registerHooks} from 'node:module';
import {showStage2Notice, showWaitCursor} from '../../src/ui/notice.ts';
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

test('UI-04 a project-folder save names the folder, not a file, in ja and en', () => {
    const cases = [
        {code: 'save-conflict', detail}, {code: 'target-open-elsewhere', detail}, {code: 'save-busy'}, {code: 'aborted-before-write'}
    ] as const;
    for (const conflict of cases) {
        const ja = conflictWording({...conflict, place: 'folder'}, 'ja').message;
        const en = conflictWording({...conflict, place: 'folder'}, 'en').message;
        assert.match(ja, /作品フォルダ/u, `${conflict.code}: ${ja}`);
        assert.doesNotMatch(ja, /ファイル/u, `${conflict.code}: ${ja}`);
        assert.match(en, /project folder/u, `${conflict.code}: ${en}`);
        assert.doesNotMatch(en, /\bfile\b/u, `${conflict.code}: ${en}`);
        // Without a place, and for a file, the wording is the file's.
        assert.equal(conflictWording(conflict, 'en').message, conflictWording({...conflict, place: 'file'}, 'en').message);
    }
    // The title, the time and the buttons do not change.
    const folder = conflictWording({code: 'save-conflict', detail, place: 'folder'}, 'ja');
    const file = conflictWording({code: 'save-conflict', detail}, 'ja');
    assert.ok(folder.message.includes(detail.savedTitle!) && folder.message.includes(formatSavedAt(detail.savedAt, 'ja')));
    assert.deepEqual({...folder, message: ''}, {...file, message: ''});
});

test('UI-05 host callbacks are independent and missing peers leave confirmation and logs available', async t => {
    const imports: string[] = [];
    const loader = registerHooks({resolve(specifier, context, next) {
        if (specifier.startsWith('@kubohiroya/turbowarp-plus-editor-')) {
            imports.push(specifier);
            throw new Error('optional peer absent');
        }
        return next(specifier, context);
    }});
    t.after(() => loader.deregister());
    const events: string[] = [];
    const document = {defaultView: {
        confirm() { events.push('confirm'); return true; },
        alert() { events.push('alert'); }
    }} as unknown as Document;
    const hub = {document, getLocale: () => 'en', log: (message: string) => { events.push(message); }};
    const until = Promise.resolve();
    const feedback = {
        notice(text: string, timeout?: number) { events.push(text, String(timeout)); },
        waitCursor(work: Promise<void>) { if (work === until) events.push('cursor'); }
    };
    await showStage2Notice({...hub, feedback}, 'done', 250);
    await showWaitCursor({...hub, feedback}, until);
    assert.deepEqual(events, ['done', '250', 'cursor']);
    assert.deepEqual(imports, []);
    await showStage2Notice({...hub, feedback: {waitCursor: feedback.waitCursor}}, 'offline');
    await showWaitCursor(hub, until);
    assert.ok(events.includes('notice: offline'));
    assert.ok(events.includes('the wait cursor could not be shown'));
    assert.equal(await showConflictDialog(document, {code: 'save-conflict', detail}, {locale: 'en'}), 'overwrite');
    await showConflictDialog(document, {code: 'aborted-before-write'}, {locale: 'en'});
    assert.deepEqual(events.slice(-2), ['confirm', 'alert']);
});
