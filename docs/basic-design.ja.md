# 基本設計

- 対象：[turbowarp-plus-editor#988](https://github.com/kubohiroya/turbowarp-plus-editor/issues/988)（エピック [#992](https://github.com/kubohiroya/turbowarp-plus-editor/issues/992)）
- 議論：[#988 のコメント](https://github.com/kubohiroya/turbowarp-plus-editor/issues/988#issuecomment-7499019102)。Plus Editor の `docs/` からのリンクは、合意のあとで張る。
- 状態：#988 で合意を求めた9点（Q1・Q2・Q3・Q5・Q6・Q8・Q12・Q13・Q17）は、2026-12-07 に推奨案どおり合意した。Q14 は Scratch GUI の差分として、入れる前に別途承認を得る。そのほかの未決の点は、詳細設計（#989）で決める（12章）。
- 根拠：[#987 の検証](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987) の報告と[結論](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7499016007)、[docs/feasibility.ja.md](feasibility.ja.md)。本文では報告を「R番号」で示す（一覧は末尾）。

## 1. 目的と範囲

同じブラウザーで開いた複数のプロジェクトの編集状態を SharedWorker にまとめ、各タブをその状態を操作する UI にする。#986 の方針を引き継ぐ。

- scratch-vm の実行（描画・音を含む）は各タブに残す。
- SharedWorker は調整役にする。プロジェクト登録簿、正本、アセットの共有キャッシュ、永続化を担う。
- タブと Worker の間は comlink で通信する。

実行の方式（Scratch 方式と TurboWarp Plus 方式）とアクターの状態は、#987 の中で決めたが、この設計の対象の外に置く（「4.3 関係するパッケージ」）。

## 2. 前提

### 2.1 検証で確かめたこと

| 前提 | 根拠 |
|---|---|
| SharedWorker と comlink が Chromium・Firefox・WebKit・Electron で動く | R1・R3 |
| 別のタブの変更は、再生方式で VM とブロック画面に反映できる。こだまは出ない | R2・R3 |
| 再生したイベントは `recordUndo = false` にすれば、受け側の Undo バッファに入らない | 訂正 |
| SharedWorker から使える保存は IndexedDB と OPFS の `createWritable`。WebKit では IndexedDB の Blob と OPFS が使えない | R1・R3 |
| タブの終了は、`pagehide` の知らせ・Web Lock・ハートビートの組み合わせで全環境で検知できる | R6・R7 |
| Worker が作り直されても、保存してから答える・依頼に番号を付けることで、変更は失われず二重にもならない | R6 |
| 1人の利用者が入力できるのは前面の1つのタブだけ。入力の門で順番を保てる | R5・R7 |

### 2.2 確かめていないこと

| 項目 | 設計での扱い |
|---|---|
| Safari・Android Chrome の実機 | SharedWorker がなければ、単独のタブとして動く（8章）。WebKit の制約（Blob・OPFS・閉じたときの Worker の終了）は、起きる前提で設計する |
| 実際のタブ切り替え | 画面を使う検証は依頼を受けてから行う。ヘッドレスでは合図を模して試す |
| メモリの使用量 | 未計測。#990 の性能テストで測る（11章） |
| family パッケージの中でのイベントの聞き方 | #989 で確かめる |

## 3. パッケージと置き場所

**決定**：`turbowarp-plus-editor-workspace-hub`（MPL-2.0、family の独立リポジトリ [kubohiroya/turbowarp-plus-editor-workspace-hub](https://github.com/kubohiroya/turbowarp-plus-editor-workspace-hub)）。R2 と #987 本文で合意済み。

- 実装本体とテストは workspace-hub に置く。
- Plus Editor には、版の固定と `plusIntegration()` への結線、結線を確かめる最小のテストだけを置く（AGENTS.md）。
- 利用者に見せる文言（入力を止めている表示、つなぎ直しの表示など）は workspace-hub が持つ。Plus Editor の `site/` には書かない。
- 試作の `spike/` は製品に入れない。製品のコードは `src/` に新しく書く。

## 4. 構成要素と責務

### 4.1 構成図

```mermaid
flowchart LR
  subgraph TabA["タブ A（Plus Editor）"]
    GA["Scratch GUI"] --- VA["scratch-vm（実行・描画・音）"]
    WA["Plus Editor の結線<br/>site/plus-integration.ts"] --> CA["hub-link<br/>同期アダプター<br/>入力の門"]
    CA --- VA
    XA["別窓（ステージ・コード）"] -. attachWindow .-> CA
  end
  subgraph TabB["タブ B（Plus Editor）"]
    GB["Scratch GUI"] --- VB["scratch-vm"]
    WB["Plus Editor の結線"] --> CB["hub-link<br/>同期アダプター<br/>入力の門"]
    CB --- VB
  end
  CA <-- "comlink（RPC＋購読）" --> H["SharedWorker：hub<br/>登録簿・正本・Undo・アセット"]
  CB <-- "comlink" --> H
  ST["turbowarp-script-transfer"] -- "Worker の経路" --> H
  H --> DB[("IndexedDB")]
  CA -. "Web Lock（tab・edit）" .- L(("Web Locks"))
  CB -.- L
```

### 4.2 責務表

| 構成要素 | 置き場所 | 責務 | 段階 | 根拠 |
|---|---|---|---|---|
| hub（SharedWorker） | workspace-hub | プロジェクト登録簿。タブ登録簿と生存の判定。起動ごとの識別子（epoch）。保存の調停。依頼番号の記録。IndexedDB への永続化 | 1 | R1・R6 |
| 〃（正本） | workspace-hub | 編集の結果だけの正本、op の記録、スプライトごと・プロジェクトごとの Undo／Redo バッファ、アセットの共有キャッシュ（md5ext）、ターゲットの安定キー | 2 | R2・R4・R8 |
| hub-link（タブ側の接続） | workspace-hub | SharedWorker の起動、comlink の接続、ハートビート、つなぎ直し、送り直し、購読と `releaseProxy`、`pagehide` の知らせ、Web Lock `tab:<id>` の保持 | 1 | R1・R6 |
| 同期アダプター（タブ側） | workspace-hub | ブロック画面のイベントと VM の公開メソッドから op を作る。届いた op を再生する（`recordUndo = false`、`remote:*` のまとまり）。短い形の入力の値に決まった ID を付ける。編集の結果だけのスナップショットを作る。`workspaceUpdate` 直後のイベントを送らない | 2 | R2・R4・R8・決定 |
| 入力の門（edit gate） | workspace-hub | 編集の権利（Web Lock `edit:<project>`）の取得と受け渡し。権利のない間の入力の停止。タブと別窓のまとまり | 2 | R5・R7 |
| スクリプト転送 | `turbowarp-script-transfer` | Worker への RPC の経路を加える。SharedWorker がなければ今の経路（BroadcastChannel・localStorage）を使う | 1 | #986 |
| 別窓 | `turbowarp-plus-editor-windows` | 窓の準備ができたことを知らせる口を持つ。workspace-hub の `attachWindow` へは Plus Editor が結線する | 2 | R7 |
| Plus Editor の結線 | Plus Editor `site/` | 版の固定。`installExtensionHost`・`attachToWorkspace`・`scriptTransfer` への結線。別窓の口と `attachWindow` の結線。文言は持たない | 1・2 | AGENTS.md |
| Scratch GUI | フォーク | 段階1・2では変更しない | — | 5章 |

### 4.3 関係するパッケージ

| パッケージ | 関係 |
|---|---|
| `turbowarp-plus-editor-code-views`（`target-undo-history`） | スプライトごとの Undo 履歴を持つ。段階2で Worker のバッファとの関係を決める（Q8） |
| `turbowarp-plus-editor-project-folder`・GUI の保存 | 利用者が明示するファイルへの保存はこれまでどおり。hub は調停だけを行う（7章） |
| `turbowarp-plus-editor-opfs-project`（草案、未実装） | 作業コピーを OPFS に置く別の保存方式。hub の保存とは目的が違う（7章、Q3） |
| `turbowarp-plus-editor-workbench`（`debugger-breakpoints`） | ブレークポイントはタブごとに持つ（Q15） |
| `turbowarp-plus-editor-actor-state` | 別の流れ。正本の `meta["turbowarp-plus"]` を共有しない（文書は `extensionStorage` に入る、R16） |
| 実行の方式（置き場所は未決） | hub は「編集の結果だけ」を守る。方式の切り替え・停止での値の戻し・別窓での実行は、別のパッケージに置く（Q13） |

## 5. 使う差し込み口

### 5.1 既存の口で足りるもの

| 口 | 使い方 | 段階 |
|---|---|---|
| `installExtensionHost(vm, options)` | VM ごとに一度、プロジェクトを読み込む前に hub-link を起動する。`options.vmModules` の `loadCostume`・`loadSound` を受け取る（Plus Editor の `site/gui-integration` がすでに渡している） | 1・2 |
| `attachToWorkspace({vm, locale, document, getBlockly, ...})` | 同期アダプターと入力の門をつなぐ。VM が替わるたびに外して付け直す。戻り値の `dispose()` で購読を解放する | 2 |
| `scriptTransfer` | `turbowarp-script-transfer` の新しい版を固定するだけ。口の形は変えない | 1 |
| `prepareProjectSb3Save`（`connect-project-save` が呼ぶ） | 保存の前に hub に問い合わせ、古い版での上書きを止める（`assertCurrent`・`commit`） | 1 |
| `projectFileOpened` | 開いたファイルからプロジェクトを同定する材料を受け取る（Q1。受け取れる値は #989 で確かめる） | 1 |
| `createBrowserHost`（windows、Plus Editor の `desktop-panel-host.ts` が呼ぶ） | 開いた窓を `attachWindow` に渡す | 2 |

- スナップショットとスプライトの書き出しは、VM の内部モジュール `sb3.serialize` の代わりに公開メソッド `vm.toJSON(targetId, {allowOptimization: false})` を使う（固定版の VM `bf7040f6` の `toJSON (optTargetId, serializationOptions)`）。
- 以上から、**段階1と段階2の範囲では、新しい口は要らない見込み**。

### 5.2 まだ決まっていない捕捉

| 対象 | 問題 | 推奨 |
|---|---|---|
| コスチュームの選択 | GUI が `vm.editingTarget.setCostume` を直接呼ぶので、公開メソッドの包みでは捉えられない（R8） | ターゲットのインスタンスの `setCostume` を包み、スレッドの実行中でない呼び出しを編集として送る。#989 の試作で確かめる。足りなければ口を検討する（Q10） |
| 重なり順の変更、モニターの表示 | 捉え方を確かめていない（R8） | 同上 |
| `workspaceUpdate` 直後のイベント | GUI の結線の順番に頼らずに抑止する方法が未定（R2） | 同期アダプターが `workspaceUpdate` を聞き、ブロック画面の読み込みが終わるまで送らない。#989 で確かめる（Q11） |

### 5.3 Scratch GUI の差分が要る候補（別途承認が要る）

段階1・2には要らない。実行の方式の流れで、TurboWarp Plus 方式のドラッグを止めるときに要る（R12）。

- GUI は、ドラッグを始めた時点で VM を通さずにスプライトを最前面へ移す（`src/containers/stage.jsx` の `onStartDrag` の `target.goToFront()`）。
- ドラッグできるかは `useEditorDragStyle || target.draggable` で決まり、`useEditorDragStyle` は Redux の表示モードから決まる。外から変えられない。

最小の差分の案（`src/containers/stage.jsx` だけ。このファイルはすでに `getHostIntegration` を import している）：

```diff
 const attachStageInput = getHostIntegration()?.attachStageInput;
+const canStartStageDrag = getHostIntegration()?.canStartStageDrag;
 ...
         // Do not start drag unless in editor drag mode or target is draggable
         if (!(this.props.useEditorDragStyle || target.draggable)) return;
+        if (canStartStageDrag && !canStartStageDrag(this.props.vm, target)) return;
```

- 口がなければ、本家と同じ動作になる。
- **この差分は案です。** 実行の方式の詳細設計で必要と決まったときに、AGENTS.md の手順で全差分を示し、承認を得てから入れる。

## 6. データモデル

### 6.1 段階1

| 記録 | 内容 |
|---|---|
| プロジェクトの項目 | プロジェクトのキー（Q1）、開いているタブ、最後に保存した版の印（どのタブが、いつ、どの読み込みから保存したか） |
| タブの項目 | タブ ID、epoch、最後のハートビート、開いているプロジェクト。メモリだけに持ち、保存しない |

### 6.2 段階2

| 記録 | 内容 | 根拠 |
|---|---|---|
| 正本 | 編集の結果だけの project.json。再生で変わる値（位置・向き・大きさ・表示・コスチュームの番号・音量・重なり順・変数とリストの値）は、最後の編集で決まった値を持つ | 決定・R8 |
| 〃の ID | 短い形の入力の値を、ブロックと入力の名前から作った ID のブロックに書き換える。ID の最適化はしない | R8 |
| ターゲットの安定キー | 正本の並び順から Worker が振る。追加したスプライトには新しいキーを振る。sb3 には書かない | R2・R4 |
| op の記録 | 版、送ったタブ、依頼番号、op の並び。採用したスナップショットで切り詰める | R4・R6 |
| op の種類 | `block`（Blockly の JSON と、Undo に要る元の値）、`var`、`state`（スプライトの状態の前後）、`spriteAdd`・`spriteDelete`、`setting` | R4・R10 |
| Undo／Redo バッファ | スプライトのキーごとと `__project__`。1項目は Blockly のまとまり1つ、なければ1回の送信 | 訂正・R4 |
| アセット | md5ext をキーに、ArrayBuffer で持つ。プロジェクトの間で重複を除く | R3・R4 |
| 適用済みの依頼番号 | タブごとの最後の番号。送り直しを二重に適用しない | R6 |

### 6.3 SB3 との相互変換

- 正本の project.json は、そのまま SB3 の project.json として読める形を保つ。書き換えた入力の値も、通常のシャドウブロックである。
- ファイルへの保存は、編集の権利を持つタブの VM から、今までどおり（最適化を含めて）行う。
- 安定キー・op の記録・Undo バッファは SB3 に書かない。
- 実行の方式の設定（`meta["turbowarp-plus"].runMode`）を SB3 に書いてよいかは未決（Q13）。
- CRDT は段階1・2で使わない（9章）。

## 7. 永続化

**決定：IndexedDB を使い、OPFS は使わない。**

| 比較 | IndexedDB | OPFS |
|---|---|---|
| 5MB の書き込み・読み込み（Chromium、SharedWorker） | 17ms・12ms | 36ms・11ms |
| 50MB の書き込み・読み込み | 57ms・88ms | 258ms・59ms |
| SharedWorker での同期ハンドル | — | 使えない（専用 Worker 限定） |
| WebKit | ArrayBuffer ○、Blob × | × |

根拠：R1・R3。保存は ArrayBuffer と通常のオブジェクトだけにし、Blob は使わない。

### 7.1 既存の保存経路との関係

| 経路 | 関係 |
|---|---|
| ファイルへの保存（GUI の保存、File System Access） | 変えない。保存の前に `prepareProjectSb3Save` で hub に問い合わせる。同じプロジェクトを別のタブがより新しい内容で保存していたら、上書きせずに知らせる（段階1） |
| 作品フォルダ（project-folder） | 変えない。調停は上と同じ口で行う |
| TurboWarp の復元ポイント | 変えない。各タブで今までどおり動く |
| hub の IndexedDB | 作業中の状態の写しで、ファイルの保存の代わりではない。段階2では、全タブを閉じた後に開き直すと、この写しから戻る（R4） |
| opfs-project（草案） | 作業コピーと Git の層で、目的が違う。hub は opfs-project に保存を任せない。opfs-project が入ったときは、ファイルへの保存と同じく調停の対象にする（Q3） |

- 変更は、IndexedDB に保存してから答え、ほかのタブへ送る（R6）。
- Web Lock の名前は `tab:`・`edit:` に workspace-hub の接頭辞を付け、opfs-project のロックとぶつからないようにする（#989）。

## 8. 環境ごとの扱い

| 環境 | 扱い | 根拠 |
|---|---|---|
| Chromium・Firefox | そのまま使う | R3 |
| WebKit（Safari） | IndexedDB に ArrayBuffer で保存する。タブの終了はロックに頼らない。タブを閉じると Worker も終わることがあるので、つなぎ直し（約2秒）を前提にする | R3・R6・R7 |
| SharedWorker がない環境 | hub を起動しない。各タブは今と同じ単独のタブとして動く。スクリプト転送は今の経路に戻る。起動に失敗したとき、最初の答えが来ないときも同じ | #986 |
| Desktop（Electron） | 調停役は SharedWorker に置く。メインプロセスには置かない。Electron 43.9 で同期・終了の検知（6〜9ms）・IndexedDB を確かめた | R3・R6 |

- BroadcastChannel とリーダー選出の代替は作らない。4つの環境で SharedWorker が成り立ったため。
- Desktop では、複数の窓が同じオリジンとセッションを使う必要がある。今の Desktop の窓の作り方で同じ Worker につながるかは未確認（Q16）。

## 9. 段階の範囲

| 段階 | 範囲 | 含めないもの | Scratch GUI の差分 |
|---|---|---|---|
| 1 | 登録簿。タブの生存（`pagehide`・Web Lock・ハートビート）。保存の調停。hub の永続化。スクリプト転送の Worker の経路と、従来の経路への後退 | 編集内容の同期 | なし |
| 2 | 同じプロジェクトを複数のタブで開く。入力を受けるタブを1つに限り、編集の権利を前面のタブへ受け渡す。再生方式の同期。ブロック以外の変更。Worker の Undo。編集の結果だけの正本。アセットの共有。Worker の作り直しからの復旧。別窓のまとまり | 同時編集 | なし（見込み。5.2 で口が要ると分かれば別途承認） |
| 3 | 同時編集（CRDT） | — | 未定 |

- 段階2の編集の権利は、#986 の「閉じたとき、明示的に切り替えたとき」ではなく、R5 の「前面のタブへ受け渡す」形にする（Q5、合意済み）。
- 段階3は**保留する**（Q12、合意済み）。1人の利用者の編集は段階2の入力の門で順番どおりに届く（R5）。同時編集が要るのは、複数の人や端末で編集する場合である。Yjs を使う場合は、収束後のブロック木の検査と修復が必須になる（R1・R2）。

## 10. 既定値と切り戻し

| 対象 | 既定 | 切り戻し |
|---|---|---|
| 段階1 | 有効（AGENTS.md） | Plus Editor の結線のコミットを戻す。口に渡さなければ、各タブは今と同じ単独のタブで動く |
| 段階2 | 有効（AGENTS.md、Q17） | [詳細設計 10.17](detailed-design.ja.md#1017-既定値と切り戻し) の手順で段階2の結線だけを外し、保存の調停と共有クリップボードを残す |
| SharedWorker がない・起動に失敗 | 自動で単独のタブに戻る | — |
| 実行の方式 | Scratch 方式（合意済みの例外、R10） | — |

- 段階1の結線に戻すと、hub は IndexedDB の作業コピーを読み込まない。保存の調停などの記録は引き続き使う。保持期間は詳細設計 6章を参照。
- 正本は SB3 と相互に変換でき、ファイルへの保存は今の経路のまま。切り戻してもファイルは影響を受けない。
- 確認：Plus Editor の最小テストで「結線されていること」と「外すと単独のタブに戻ること」を確かめる（#990）。

## 11. 非機能要件

### 11.1 遅延と検知

| 指標 | 実測 | 上限の案 |
|---|---|---|
| RPC 1回の往復 | p50 0.1ms、p95 0.2ms（Chromium、R1） | p95 5ms |
| 別のタブへの op の配信 | p50 0.1ms、p95 1.1ms。300 op をまとめて 3.7ms（R1） | p95 16ms（1フレーム） |
| 3000ブロックでの1件の反映 | p95 0.6〜1ms（Chromium・Firefox・WebKit、R2・R3） | p95 16ms |
| 編集の権利の受け渡し | 送信中の 600ms に加えて 5〜40ms（R5） | 送信の完了から 100ms |
| 閉じたタブの検知 | `pagehide` 0〜144ms、ロック 6〜144ms（R3・R6） | 1秒 |
| クラッシュの検知 | ロック 5〜29ms（Chromium、R1〜R3）。WebKit はハートビート頼み | ハートビートの時間切れ（既定30秒） |
| Worker の作り直しからの復旧 | 2.1〜2.7秒（R6） | 3秒 |
| ハートビートの途切れの判断 | 2.4〜2.8秒（試験の設定、R6） | 間隔1秒・時間切れ2秒（Q7） |

### 11.2 規模

| 指標 | 確かめた範囲 | 案 |
|---|---|---|
| project.json | 4.6MB（3万ブロック）。structured clone 11.6ms、VM の読み込み 410ms（R1） | 段階2の目安を 5MB とし、それを超えたら警告を出して単独のタブで開く |
| 保存の量 | 1回 50MB まで（R1） | アセットを含め 1プロジェクト 50MB を目安。超える場合は #990 で測る |
| Worker が持つ正本の大きさ | 最適化しない分大きくなる（R8） | 計測は #990 |
| メモリ | 未計測 | 誰も購読していないプロジェクトはメモリから外し、IndexedDB だけに残す。上限は #990 で測ってから決める |

### 11.3 障害時の振る舞い

| 障害 | 振る舞い | 根拠 |
|---|---|---|
| Worker が終わる・作り直される | タブは epoch の変化か時間切れで気づき、つなぎ直す。登録・購読をし直し、追い付く。答えのない依頼は送り直し、番号で二重の適用を防ぐ | R6 |
| タブのクラッシュ | ロックの解放で検知し、購読を破棄して `releaseProxy` を呼ぶ。編集の権利もブラウザーが解放する | R1・R6 |
| 裏に回ったタブ | タイマーが遅れる（Chrome は隠れて5分後から1分に1回）。前面に戻ったときにすぐハートビートを送り、追い付く | R6 |
| 閉じるタブが送る途中だった変更 | 送り切れずに失われることがある（Q6） | R5 |
| IndexedDB の容量不足・保存の失敗 | 未検証。依頼を失敗として返し、タブは単独のタブに戻る案。#989 で決める | — |

## 12. 論点と決定

「合意済み」は、#988 で 2026-12-07 に推奨案どおり合意したもの。その案を決定とする。★ は、入れる前に別途承認が要るもの。それ以外は #989 で決める。

| # | 論点 | 推奨案（合意済みのものは決定） | 根拠 |
|---|---|---|---|
| Q1 合意済み | プロジェクトの同定（どのタブが同じプロジェクトを開いているか） | ファイルのハンドル（`isSameEntry`）、作品フォルダ、URL のプロジェクト ID の順で同定する。どれもないときは、開くたびに別のプロジェクトとして扱う | 試作は固定の ID だった |
| Q2 合意済み | 段階1の「保存の一元化」の形 | Worker がファイルに書くのではなく、タブが保存する前に hub が調停する（`prepareProjectSb3Save`） | 7.1 |
| Q3 合意済み | opfs-project との分担 | hub は保存を任せず、作業中の状態の写しだけを持つ。opfs-project も調停の対象にする | R2、feasibility の「既存の設計との関係」 |
| Q4 | hub の IndexedDB の保持と削除 | 最後のタブを閉じてから一定期間（例：7日）保持し、その後消す | — |
| Q5 合意済み | 編集の権利の受け渡し | 前面のタブへ自動で受け渡す（R5 の形） | R5・R7 |
| Q6 合意済み | 入力を止めている間・つなぎ直しの間の表示 | 表示で知らせ、つなぎ直しの間は入力を止める。閉じるタブの送り途中の変更は、`pagehide` で送れた分だけ残す | R5・R6 |
| Q7 | ハートビートの値 | 間隔1秒、時間切れ2秒、タブを失ったと判断するのは30秒 | R6 |
| Q8 合意済み | `target-undo-history` との関係 | hub が有効なときは Worker のバッファを正とし、code-views は口を通して Worker に Undo を頼む | 訂正・R4 |
| Q9 | Undo バッファの上限、ステージ上のドラッグのまとめ方 | 上限は Blockly の `MAX_UNDO` に合わせる。`startDrag` から `stopDrag` までを1項目にする | R4 |
| Q10 | GUI が直接行う変更の捕捉 | 5.2 の案を #989 の試作で確かめる | R8 |
| Q11 | `workspaceUpdate` 直後の抑止 | 5.2 の案 | R2 |
| Q12 合意済み | 段階3（同時編集） | 保留する。段階2の結果を見て、複数の人や端末での編集が要るときに再開する | R1・R2・R5 |
| Q13 合意済み | 実行の方式の置き場所と `meta["turbowarp-plus"]` | 新しいパッケージに置く（名前は要合意）。`meta` は TurboWarp と Scratch で開き直したときに保たれるかを確かめてから使う | R9・R10 |
| Q14 ★ | TurboWarp Plus 方式のドラッグの止め方 | 5.3 の差分の案。承認を得てから入れる | R12 |
| Q15 | ブレークポイントの共有 | 共有しない（タブごと）。同じ ID のブロックが戻れば印も効く | R8 |
| Q16 | Desktop の窓が同じ Worker につながるか | SharedWorker を使う前提で、Desktop のヘッドレスの CI で確かめる | R3 |
| Q17 合意済み | 段階2を既定で有効にするか | 有効にする（AGENTS.md）。切り戻しは結線を戻す | AGENTS.md |

## 13. 根拠の一覧

| 略 | コメント |
|---|---|
| R1 | [検証の報告（第1回）](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7447432277) |
| R2 | [検証の報告（第2回）：family 側](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7447641896) |
| R3 | [検証の報告（第3回）：Firefox・WebKit・Electron](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7448268782) |
| 訂正 | [訂正：Undo は合意済み](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7448330314) |
| R4 | [報告4：ブロック以外の変更の Undo](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7448873455) |
| R5 | [報告5：入力を受けるタブを1つに限る](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7449164690) |
| R6 | [報告6：ハートビートと Worker の作り直し](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7449562443) |
| R7 | [報告7：別窓とタブのまとまり](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7455356028) |
| 決定 | [決定：再生の状態の扱い](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7455742870) |
| R8 | [報告8：再生とデバッグ](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7455932835) |
| R9 | [報告9：実行ごとに別のメモリ](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7458120113) |
| R10 | [報告10：実行の方式の切り替え](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7458940246) |
| R12 | [報告12：TurboWarp Plus 方式のドラッグ](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7471820260) |
| R16 | [報告16：アクターの状態のブロック](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7479394640) |
