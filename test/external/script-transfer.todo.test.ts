// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.7 転送のうち TR-05〜TR-09。これらは @kubohiroya/turbowarp-script-transfer の試験で、
// turbowarp-plus-editor#991 で script-transfer（`sharedClipboard` を足す版）へ移す。失敗する試験を
// script-transfer に置くとその CI が止まるため、今はここに todo として記録するだけにする。
// 名前は「ID 前提 / 操作 / 結果」で、詳細設計の表のとおり。

import {test} from 'node:test';

const moves = '（#991 で turbowarp-script-transfer へ移す）';

test.todo(`TR-05 前提: script-transfer に sharedClipboard（available() が真） / 操作: コピー / 結果: hub と、localStorage・BroadcastChannel の両方に書く ${moves}`);
test.todo(`TR-06 前提: 同上 / 操作: 貼り付け・peek / 結果: hub の写しと今の経路の新しい方 ${moves}`);
test.todo(`TR-07 前提: sharedClipboard なし / 操作: 0.3.1 の既存の試験 / 結果: すべて通る ${moves}`);
test.todo(`TR-08 前提: projectTransfer がある / 操作: コピー・貼り付け / 結果: sharedClipboard を使わない ${moves}`);
test.todo(`TR-09 前提: localStorage への書き込みが容量で失敗する大きなスクリプト / 操作: コピー / 結果: hub で別のタブに届く ${moves}`);
