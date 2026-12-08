// SPDX-License-Identifier: MPL-2.0
//
// 詳細設計 13.9 BR のうち Electron の環境の分。Desktop は段階1の対象外（Q16、2026-12-08 合意）なので、
// Electron では今は試験しない。段階2の前に S2（Desktop の2つの窓が同じ Worker につながるか）を
// Desktop のヘッドレスの CI で確かめるときに、ここを試験にする。ブラウザー（Chromium・Firefox・WebKit）の
// 分は test/browser/ にある。名前は「ID/環境 前提 / 操作 / 結果」。

import {test} from 'node:test';

const deferred = '（Desktop は段階1の対象外、Q16。S2 と一緒に段階2の前に行う）';

test.todo(`BR-01/Electron 前提: Electron の1つの窓の中の2つのタブ / 操作: 始める / 結果: 同じ epoch ${deferred}`);
test.todo(`BR-10/Electron 前提: Electron / 操作: ハンドルを Worker に渡す / 結果: Worker を作り直した後も、つなぎ直したタブがハンドルを戻し、同じファイルが同じキーになる（S1） ${deferred}`);
