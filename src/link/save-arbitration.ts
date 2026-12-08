// SPDX-License-Identifier: MPL-2.0
//
// 保存の調停（詳細設計 4.4・4.5）。workbench の `prepareProjectSb3Save` を包む。
// hub が使えないとき（単独のタブ、つなぎ直しが `saveWaitMs` を超えた、`storage-*`）は、調停せずに `inner` の動作のまま。
// 段階1の骨組み：形だけで、呼ぶと NotImplementedError を投げる（#990）。

import type {PrepareProjectSb3Save} from '../types.ts';
import {notImplemented} from '../not-implemented.ts';

export function withSaveArbitration(inner?: PrepareProjectSb3Save): PrepareProjectSb3Save {
    return notImplemented('withSaveArbitration');
}
