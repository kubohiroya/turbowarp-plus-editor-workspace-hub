# 実現可能性の検証

[turbowarp-plus-editor#987](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987) の記録です。

測定の条件は次のとおりです。

- ブラウザー：Chromium 158（Playwright、ヘッドレス）
- VM：Plus Editor が固定する `kubohiroya/scratch-vm@bf7040f6`
- ブロック画面：`TurboWarp/scratch-blocks#develop-builds`
- 生の結果：`spike/results-chromium.json`

Firefox・WebKit・Electron は CI（`.github/workflows/spike.yml`、GitHub Actions の ubuntu-latest）で測った。結果は下の「環境ごとの結果」にまとめた。

## 判定

| 項目 | 判定 | 根拠 |
|---|---|---|
| SharedWorker と comlink | ✅ Chromium | `Comlink.wrap(worker.port)` と、Worker 側の `onconnect` で expose する形で動く。`Comlink.proxy` を使った購読のコールバックも動く |
| 往復の遅延 | ✅ | RPC の往復は p50 0.1ms、p95 0.2ms。op をタブ A から Worker 経由でタブ B へ届けるまで p95 1.1ms。300 op をまとめて送ると約3ms（第1回、LLK 版 VM） |
| 大きなプロジェクト | ✅ | project.json 4.6MB の structured clone は約12ms。VM の読み込み（約410ms）のほうが支配的 |
| タブの生存検知（Web Locks） | ✅ Chromium | タブを閉じたとき 8〜12ms、ページを移動したとき 7ms、レンダラーのクラッシュで 8〜14ms（3回中3回検知） |
| 受け側のブロック画面の更新 | ✅ 再生方式 | 下の「受け側の更新」を参照 |
| ターゲットの安定キー | ✅ 方式を決めた | 下の「ターゲットの安定キー」を参照 |
| 永続化 | ✅ | SharedWorker から使える：IndexedDB、OPFS の `createWritable`、Web Locks。使えない：`createSyncAccessHandle`（専用 Worker 限定） |
| 同時編集（Yjs） | ⚠️ 修復が必要 | 収束はするが、next が宙に浮く、parent と next が食い違うといった壊れ方をする（`spike/crdt.cjs`）。収束した後に木を検査して修復する処理が必須 |
| Firefox / WebKit / Electron | ✅ 同期と生存検知 | 下の「環境ごとの結果」。WebKit の保存には制約がある |
| Android Chrome | ❌ 未検証 | 実機が必要 |

## 環境ごとの結果

[CI の実行 47586929089](https://github.com/kubohiroya/turbowarp-plus-editor-workspace-hub/actions/runs/47586929089) の結果。

| 環境 | 再生方式の同期 | 3000ブロックでの1件の反映（p95） | 描き直し方式（参考） | タブを閉じたときの検知 | 保存（SharedWorker の中） |
|---|---|---|---|---|---|
| Chromium 153 | ✅ 一致、こだま0件 | 0.9ms | p50 390ms | 34ms | IndexedDB ○、OPFS `createWritable` ○ |
| Firefox 155 | ✅ 一致、こだま0件 | 1ms | p50 547ms | 13ms | IndexedDB ○、OPFS `createWritable` ○ |
| WebKit 26.6 | ✅ 一致、こだま0件 | 1ms | 30秒で届かずタイムアウト | 9ms | IndexedDB は ArrayBuffer ○・Blob ×、OPFS × |
| Electron 43.9（Chromium 150） | ✅ 一致 | 未測定 | 未測定 | 6ms | IndexedDB ○、OPFS `createWritable` ○ |

- WebKit の保存の失敗は、**ページでも同じ**だった。SharedWorker 特有の制約ではない。Playwright の WebKit（Linux）の制約か Safari の挙動かは、Safari の実機で確かめる必要がある。設計上は、**IndexedDB に Blob ではなく ArrayBuffer で保存する**ことで回避できる。
- レンダラーのクラッシュの検知は、ローカルの Chromium 158 で確かめた（3回中3回、5〜14ms）。CI の headless shell では `chrome://crash` でクラッシュが起きず、測れていない。
- `createSyncAccessHandle` は、どの環境でもページと SharedWorker では使えない（専用 Worker 限定）。
- **WebKit では、実行の終盤で SharedWorker が作り直されたとみられる。** Worker 側の待機中のロック要求が、閉じたタブ以外の分まで消え、タブの終了を検知できなかった（再実行でも再現）。実行の最初の測定では 21ms で検知できた。Worker が作り直されても動く設計が必要になる。タブは Worker の作り直しを検知して再登録し、Worker は IndexedDB から状態を戻す。Safari の実機で確かめる必要がある。

## 受け側の更新

GUI と同じ結線を試作で再現した。ブロック画面から `vm.blockListener` へ、VM の `workspaceUpdate` から `clearWorkspaceAndLoadFromXml` へ。この上で、2つの方式を比べた。

| 方式 | 一致 | 3000ブロックでの1件の反映 | 判定 |
|---|---|---|---|
| **再生**：`Blockly.Events.fromJson(json, ws).run(true)`。グループ `remote:*` を付け、送信側へのこだまを防ぐ | VM・ブロック画面とも一致。こだま0件 | p50 0.2ms、p95 0.6ms | **採用** |
| **描き直し**：VM に直接適用してから `vm.emitWorkspaceUpdate()` | 受け側の VM に余分なブロックが残った | p50 290〜345ms | 不採用 |

- 描き直しで発生したブロック画面のイベントを抑止しないと、送信側へ送り返してループする（211件）。再生方式でも、ターゲットの切り替えのたびに GUI が描き直すので、**`workspaceUpdate` の直後のイベントは送らない**抑止が必要。
- 受け側が別のターゲットを表示しているときは、VM のターゲットへ直接 `blocks.blocklyListen` する。そのターゲットに切り替えると、変更が表示されることを確かめた。
- 送信側は、ブロック画面の変更イベント（create・delete・change・move）を `toJson()` で送る。UI イベントとドラッグ中のイベントは送らない。

## Undo バッファ

Undo は、**プロジェクトごと、さらにスプライトごとに Undo バッファを持つ**方針で合意している。workspace-hub では、このバッファを **SharedWorker 側に**、プロジェクト ID とスプライトの安定キーごとに持つ（2026-12-06 決定）。各タブのブロック画面は Undo 履歴を持たず（`Blockly.Events.recordUndo = false`）、Undo / Redo を Worker に依頼する。

### 仕組み（試作）

- **送信側**：ブロック画面の `toJson()` は、Undo に必要な元の状態を送らない。そのため、次を足して直列化する。
  - change：`oldValue`
  - move：`oldParentId`・`oldInputName`・`oldCoordinate`
  - delete：`oldXml`
- **Worker**：受け取った op を、スプライトごとの Undo バッファに積む。1項目は、Blockly のイベントのまとまり（`group`）1つ。まとまりがなければ、1回の送信を1項目にする。新しい編集が来たら、そのスプライトの Redo バッファを空にする。
- **Undo / Redo**：Worker が項目を取り出し、逆向きの op を作る。逆向きの op は、create ↔ delete、change は新旧の値の入れ替え、move は新旧の親・入力・位置の入れ替え。Undo のときは op を逆順に並べる。これを、依頼したタブも含めた全タブへ送る。各タブは、通常の op と同じ経路（再生、または VM への直接適用）で反映する。
- **永続化**：SharedWorker は最後のタブが閉じると終わる。そこで、正本・op の記録・Undo / Redo バッファを IndexedDB に保存し、次に開いたときに戻す。Blob は使わず、ふつうのオブジェクトとして保存する。

### 試作の結果（Chromium 158、ローカル）

| 操作 | 結果 |
|---|---|
| タブ A で、スプライトに4まとまりの編集（作成・値の変更・移動・切り離し）、ステージに1まとまりの編集 | Worker のバッファ：スプライト4項目、ステージ1項目 |
| タブ B から Undo を2回 | 切り離しと移動が戻った。A・B とも反映され、VM は一致 |
| タブ A から Undo | 値の変更が戻った |
| タブ B から Redo | 値の変更がやり直された |
| ステージのブロック | スプライトの Undo の影響を受けない |
| Undo の後に新しい編集 | そのスプライトの Redo バッファが空になった |
| 各タブのブロック画面の Undo 履歴 | 0件（使っていない） |
| 全タブを閉じた後、新しいタブで開く | IndexedDB から戻った。コード・ブロック画面は閉じる前と一致し、Undo も続けて効いた |

### ブロック以外の変更（2026-12-06 追加）

ブロック以外の変更も、同じ Worker のバッファに積む。

| 変更 | 捉え方 | 積むバッファ |
|---|---|---|
| 変数の作成・削除・改名 | Blockly のイベント（`var_create`・`var_delete`・`var_rename`）。JSON に元の状態が含まれるので、そのまま逆向きにできる | ローカル変数はそのスプライト、グローバル変数はステージ |
| スプライトの名前・位置・向き・大きさ・表示・ドラッグ可否・回転方法、コスチュームと音の追加・改名・削除・並べ替え・複製 | VM の公開メソッドを、この VM のインスタンス上で包む。呼ぶ前と後の各スプライトの状態の差分を、`state` 操作として送る。逆向きは前後の入れ替え | そのスプライト |
| スプライトの追加・複製・削除 | 同じく VM の公開メソッドを包み、スプライト全体（`sb3.serialize` の単一ターゲット）を `spriteAdd` / `spriteDelete` 操作として送る | プロジェクトのバッファ（`__project__`） |

- **コスチュームと音のデータ（アセット）は、Worker が持つ。** タブは、プロジェクトを読み込んだ後と、操作を送るときに、Worker にないアセットを送る。別のタブ、または後から開いたタブは、足りないアセットを Worker から受け取って読み込む。
- **スプライトの安定キー：** 追加されたスプライトには、送信元のタブがキーを振る（`s:<タブ>:<番号>`）。すべてのタブがこのキーを使う。

試作の結果（Chromium 158、ローカル）：タブ A で9種類の変更を行った。スプライトの改名、位置と向き、コスチュームの追加・改名・削除、ローカル変数の作成・改名、スプライトの複製・削除。どの時点でも、タブ B の状態（各スプライトの状態・変数・ブロック）は A と一致した。続けて Undo を9回、Redo を2回行った。依頼はタブ A と B に混ぜ、プロジェクトのバッファとスプライトのバッファも混ぜた。各段階で期待した値になり、A と B は一致した。全タブを閉じた後に新しいタブで開くと、状態が一致した。さらに Undo 2回と Redo 5回を行い、Worker にしかないコスチュームのデータも読み込めた。

### 試作で見つかった落とし穴

1. **Blockly の変数の改名・削除は、内部で独自のイベントのまとまりを付けて外す。** そのため、再生したイベントに付けた「別のタブから来た」という印が消える。そのイベントを自分の編集として Worker に送り返し、Redo バッファを消してしまった。変数のイベントは、再生する前に「これから来るはずのイベント」を登録し、届いたら捨てる方式にした。
2. **`addSprite` は、必ず新しいスプライトを表示中にする。** 受け側ですぐ元のスプライトに戻すと、コードエリアの再読み込みで出た `var_create` が後から VM に届く。そのとき元のスプライトが表示中なので、VM は新しいスプライトの変数を元のスプライトに作ってしまった。再読み込みのイベントが出切ってから（`setTimeout` 0 を2回）戻すようにした。
3. **op の記録をすべて再生してプロジェクトを開くと、上の2と同じ競合が起きる。** そこで、Worker は op の記録ではなく、最新のプロジェクトを持つ形にした。すべての op を反映したタブが、静かになった時点で、スナップショット（`vm.toJSON()` と、ターゲット順のキー）を送る。Worker は、その後に新しい op が来ていなければ採用し、記録を切り詰める。Undo の項目は自分のデータを持つので、記録を切り詰めても使える。

### 基本設計で決めること

- **スナップショットの採否の条件。** 今は「Worker の版とタブが知る版が等しい」で判定している。しかし、複数のタブが同時に操作すると、まだ反映していない op を含む版を返すことがある。タブごとに反映済みの版を Worker に知らせ、それで判定する必要がある。
- **Undo バッファの上限。** Blockly の既定は `MAX_UNDO`。
- **ステージ上でのドラッグ。** `postSpriteInfo` は1回のドラッグで何度も呼ばれる。1つの Undo 項目にまとめる区切りを決める。
- **VM の内部モジュールへの依存。** 試作では、`loadCostume`・`loadSound`・`sb3.serialize` を `scratch-vm/src/...` から直接使った。family パッケージは GUI と同じ VM の実体を使う必要があるので、差し込み口から受け取る形にする。
- **`target-undo-history`（code-views）との関係。** Worker のバッファに置き換えるか、併用するか。
- **段階3（同時編集）**：別のタブがその後で同じ対象を変えていたとき、Undo できるかの検査。

## ターゲットの安定キー

- ターゲット ID は、読み込むたびに変わる。
- `extensionStorage` は、使用中の拡張機能のキーしか保存されないので使えない（`spike/target-key.cjs`）。
- 読み込み時のターゲットの並び順は、往復しても保たれる。

このため、正本の project.json の並び順から Worker がキーを振り、各タブが対応表（ターゲット → キー）を持つ方式にする。キーは sb3 に書かない。スプライトの追加・複製は、Worker が新しいキーを振る op として送る。改名と並び替えは、対応表に影響しない。

## 既存の設計との関係

- [OPFS 作品ストレージ](https://github.com/kubohiroya/turbowarp-plus-packages/blob/main/docs/opfs-project-storage.ja.md)（`turbowarp-plus-editor-opfs-project`）は、作品の作業コピーを OPFS に置き、Web Locks で囲むロックファイルで排他する。workspace-hub が永続化を独自に持つと重なる。**基本設計で、保存を opfs-project に任せ、hub は中継と調整に絞る案を第一に検討する。**
- 草案は、OPFS の同期ハンドルを Worker 専用としている。SharedWorker では使えないので、opfs-project が同期ハンドルを使う場合は、専用 Worker を介す必要がある。

## 基本設計へ持ち越す論点

1. 永続化の担当：opfs-project との分担。
2. ブロック以外の変更（コスチューム・音・スプライト・変数）の送り方：スナップショットか差分か。
3. 送る範囲から外すイベント：`workspaceUpdate` 直後の抑止を、GUI の結線順に依存せずに行う方法。
4. Undo バッファの運用：スナップショットの採否、上限、ドラッグのまとめ方、VM 内部への依存、code-views との関係（上の「Undo バッファ」）。
5. Worker が作り直されたときの、タブの再登録と状態の復元（「環境ごとの結果」の WebKit）。
