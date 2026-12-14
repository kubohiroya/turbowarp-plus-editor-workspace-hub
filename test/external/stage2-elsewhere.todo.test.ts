// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 15.14 ほかのリポジトリの段階2の試験（CV：code-views、WN：windows、PE：Plus Editor）。
// 段階1の PE と同じく、失敗する試験をそのリポジトリに置くと CI が止まるので、ここに todo として記録する。
// 実装の時（turbowarp-plus-editor#991 の段階2）に各リポジトリへ移す。名前は「ID 前提 / 操作 / 結果」で、詳細設計の表のとおり。

import {test} from 'node:test';

const moves = (where: string) => `（#991 の段階2で ${where} へ移す）`;

test.todo(`CV-01 前提: undoProvider あり / 操作: Ctrl+Z・メニューの Undo / 結果: 口の undo(vm, targetId, false) を呼ぶ。Blockly の履歴は使わない ${moves('code-views')}`);
test.todo(`CV-02 前提: undoProvider あり / 操作: hasUndoStack・hasRedoStack / 結果: 口の canUndo の答え ${moves('code-views')}`);
test.todo(`CV-03 前提: undoProvider なし / 操作: Undo / 結果: 今と同じ ${moves('code-views')}`);
test.todo(`CV-04 前提: コードの別窓、undoProvider あり / 操作: 別窓での Undo / 結果: 口を呼ぶ ${moves('code-views')}`);
test.todo(`WN-01 前提: onWindow あり / 操作: 窓を開く / 結果: 準備ができた時に窓を渡す ${moves('windows')}`);
test.todo(`WN-02 前提: WN-01 / 操作: 窓を閉じる / 結果: 戻り値を1回呼ぶ ${moves('windows')}`);
test.todo(`WN-03 前提: onWindow なし / 操作: 窓を開く・閉じる / 結果: 今と同じ ${moves('windows')}`);
test.todo(`PE-09 前提: — / 操作: installExtensionHost / 結果: replaceProject・setProjectChanged・vmModules を渡す ${moves('Plus Editor')}`);
test.todo(`PE-10 前提: — / 操作: attachToWorkspace / 結果: attachWorkspaceHub を呼び、dispose で外す ${moves('Plus Editor')}`);
test.todo(`PE-11 前提: — / 操作: 別窓の結線 / 結果: onWindow を attachWindow につなぐ ${moves('Plus Editor')}`);
test.todo(`PE-12 前提: — / 操作: code-views の結線 / 結果: undoProvider を渡す ${moves('Plus Editor')}`);
test.todo(`PE-13 前提: — / 操作: site/ / 結果: 日本語の文字列がない（feature-ownership） ${moves('Plus Editor')}`);
test.todo(`PE-14 前提: 起動設定に上限がある／ない / 操作: installExtensionHost / 結果: 設定の値を limits に渡す。ないときは渡さない ${moves('Plus Editor')}`);
