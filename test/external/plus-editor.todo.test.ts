// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.10 Plus Editor（PE-01〜PE-08）。これらは Plus Editor のリポジトリの試験で、
// turbowarp-plus-editor#991（結線）で Plus Editor へ移す。失敗する試験を Plus Editor に置くと
// その CI が止まるため、今はここに todo として記録するだけにする（`npm run test:pending` は todo として数える）。
// 名前は「ID 前提 / 操作 / 結果」で、詳細設計の表のとおり。

import {test} from 'node:test';

const moves = '（#991 で Plus Editor へ移す）';

test.todo(`PE-01 前提: ビルド / 操作: 出力を調べる / 結果: 固定した版の hub-worker.js が決まった場所にある ${moves}`);
test.todo(`PE-02 前提: createPlusIntegration / 操作: installExtensionHost / 結果: installWorkspaceHub を呼び、dispose が両方を外す ${moves}`);
test.todo(`PE-03 前提: gui-integration / 操作: prepareProjectSb3Save を読む / 結果: withSaveArbitration で包んだもの ${moves}`);
test.todo(`PE-04 前提: project-folder の結線 / 操作: saveWithLock / 結果: withFolderSaveArbitration で包んだもの ${moves}`);
test.todo(`PE-05 前提: scriptTransfer.attach / 操作: 呼ぶ / 結果: sharedClipboard を渡す。Desktop では projectTransfer も今どおり ${moves}`);
test.todo(`PE-06 前提: hub を渡さない統合 / 操作: 既存の試験 / 結果: 単独のタブとして今と同じに通る ${moves}`);
test.todo(`PE-07 前提: site/ / 操作: feature-ownership.test.ts / 結果: 日本語の文字列がない ${moves}`);
test.todo(`PE-08 前提: connect-project-save.cts / 操作: 変換した GUI のコード / 結果: 上書き・名前を付けて保存・ダウンロードで、4つ目の引数に保存先を渡す ${moves}`);
