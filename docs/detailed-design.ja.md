# 詳細設計

- 対象：[turbowarp-plus-editor#989](https://github.com/kubohiroya/turbowarp-plus-editor/issues/989)（エピック [#992](https://github.com/kubohiroya/turbowarp-plus-editor/issues/992)）
- 前段：[基本設計](basic-design.ja.md)（#988、2026-12-07 合意）。本書の「基本設計 n章」はこの文書の章を指す。
- 状態：段階1を実装とテストを書ける粒度で定める。2026-12-08 に次の3点を合意した：保存の競合のダイアログは「保存しない」（既定）と「上書きして保存」の2択にする（4.5）、保存の口に4つ目の引数で保存先を渡す（4.4）、Desktop は段階1の対象外にする（Q16）。段階3は保留（Q12）。2026-12-15：段階1の実装（0.1.1）の後、段階2を10章と15章に書き、10.15 の7点を推奨案どおり合意した（D6 は上限を設定できる形にした）。段階2の試験（#15）を先に書き、同日に実装した。Plus Editor の結線とヘッドレスでの確認結果は [#991](https://github.com/kubohiroya/turbowarp-plus-editor/issues/991) に記録した。Desktop 専用のコードの別窓は対象外（D7）。
- 型の下書き：`src/types.ts`（本書と同時に作る。comlink の API・op・永続化の記録・エラーの型を持つ）。
- 根拠：[#987 の検証](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987) の報告（R番号、一覧は末尾）、[docs/feasibility.ja.md](feasibility.ja.md)、`spike/` の試作。family パッケージの口の名前と形は、Plus Editor が固定している版の `node_modules` で確かめた。

## 1. 範囲

| 段階 | 本書での扱い | 中身 |
|---|---|---|
| 1 | すべて決める | 登録簿、タブの生存、保存の調停、hub の永続化、スクリプト転送の Worker の経路、Plus Editor の結線 |
| 2 | 10章で決める（10.15 は 2026-12-15 合意）。テストケースは15章 | 共有の始まり、op の形式と捕捉、反映、正本、アセット、編集の権利、Undo、保存との関係、復旧、表示、Plus Editor とほかのパッケージの口 |
| 3 | 書かない | 保留（Q12） |
| 共同編集 | 16章 | 2〜5人がそれぞれのブラウザーで1つの作品を作る部屋。通信路と画面は別のパッケージが持つ |

段階1で利用者に見えるものは、保存の競合を知らせるダイアログ（4.5）だけである。ほかは今と同じに見える。

## 2. 構成

### 2.1 モジュール

| ファイル（`src/`） | 動く場所 | 責務 | 段階 |
|---|---|---|---|
| `types.ts` | 両方 | 型と定数（ロック名、DB 名、既定の時間） | 1 |
| `worker/hub-core.ts` | Worker | 登録簿・生存の判定・同定・保存の調停・転送の記録。ブラウザーの API に直接触れない（時計・ロック・保存を引数で受ける）ので、Node で試験できる | 1 |
| `worker/storage.ts` | Worker | IndexedDB。スキーマ、移行、書き込みの直列化、容量不足の扱い | 1 |
| `worker/entry.ts` | Worker | `onconnect` でポートごとに API を作って `Comlink.expose` する。`hub-core` に本物の時計・ロック・保存を渡す | 1 |
| `link/hub-link.ts` | タブ | SharedWorker の起動、comlink の接続、ハートビート、つなぎ直し、送り直し、`pagehide`、タブのロック | 1 |
| `link/project-session.ts` | タブ | VM ごとのプロジェクトの記録。読み込み・同定の変化を hub に伝え、保存の印の写しを持つ | 1 |
| `link/save-arbitration.ts` | タブ | `prepareProjectSb3Save` を包む | 1 |
| `link/folder-save.ts` | タブ | 作品フォルダの `saveWithLock` を包む | 1 |
| `link/transfer-channel.ts` | タブ | スクリプト転送に渡す `SharedScriptClipboard` | 1 |
| `ui/conflict-dialog.ts`・`ui/messages.ts` | タブ | 保存の競合のダイアログと文言（ja・en） | 1 |
| 段階2のモジュール | 両方 | 10.2 | 2 |

- 配る形は2つ。タブ側は ESM（`dist/index.js`）。Worker は comlink を含めた1つのスクリプト（`dist/hub-worker.js`、IIFE）。
- Worker を1つのファイルにするのは、Plus Editor の GUI のビルドが webpack 4 で、`new SharedWorker(new URL(..., import.meta.url))` の形を扱えないため。Blob の URL も使わない。タブごとに URL が変わり、同じ Worker につながらない。
- `spike/` のコードは製品に入れない（基本設計 3章）。上の各ファイルは試作の該当部分（`hub.js`・`hub-link.js`・`edit-gate.js`・`non-block.js`・`primitives.js`・`edited-state.js`）を読み直して新しく書く。

### 2.2 依存

| 依存 | 用途 |
|---|---|
| `comlink` 4.4 | RPC。タブ側は Plus Editor のビルドが解決する。Worker 側は `hub-worker.js` に含める |
| `@kubohiroya/turbowarp-plus-editor-windows` | 競合のダイアログ（`confirmDialog`）。family 共通の枠を使う |
| `@kubohiroya/turbowarp-plus-editor-workbench` の `busy-cursor` | ダイアログを待ちカーソルの外で出す（`withoutWaitCursor`）。保存は待ちカーソルの中で呼ばれる |

## 3. comlink の API

### 3.1 接続の形

- Worker は、つながったポートごとに API のオブジェクトを1つ作る（`onconnect = e => Comlink.expose(createPortApi(core), e.ports[0])`）。
- タブは最初に `hello` を呼ぶ。以後、そのポートでの呼び出しは、そのタブからのものとして扱う。引数にタブ ID を繰り返さない。取り違えを防ぐため。
- `hello` の前の呼び出しは `not-registered` を返す。
- SharedWorker の名前は `tw-plus-workspace-hub/p<プロトコル番号>`。プロトコルの違うタブは別の Worker を使う。
- Worker のファイルの URL には、パッケージの版を含める（8.3）。版の違う Plus Editor のタブは別の Worker を使う。古い版の Worker に新しい版のタブがつながることはない。

### 3.2 メソッド（段階1）

型は `src/types.ts` の `HubPortApi`。

| メソッド | 引数 | 戻り値 | 失敗 | 送り直し |
|---|---|---|---|---|
| `hello` | `{protocol, tabId, clientVersion}` | `{protocol, epoch, workerVersion, persistent}` | `protocol-mismatch` | 何度でもよい。同じ Worker で2度目は、ロックを待ち直さない |
| `heartbeat` | `{tabId, visible, editing?}` | `{epoch, known}` | — | 何度でもよい |
| `bye` | — | なし | — | 待たない |
| `openProject` | `{identity, loadSeq, title?, resume?}` | `{key, kind, baseSaveSeq, lastSave, otherTabs, created}` | `not-registered` | 同じ `loadSeq` なら同じ答え |
| `updateIdentity` | `key, identity, 'late' \| 'saved-as'` | `openProject` と同じ | `unknown-project` | 同じ答え |
| `closeProject` | `key` | なし | — | 何度でもよい |
| `subscribe` | `key, Comlink.proxy(listener)` | `{id}` | `unknown-project` | 2度目は1度目を解放する |
| `unsubscribe` | `id` | なし | — | 何度でもよい |
| `beginSave` | `{key, baseSaveSeq, target, reqId, force?}` | `{ticket, recordKey}` | `save-conflict`・`save-busy`・`target-open-elsewhere` | `reqId` で同じ答え |
| `commitSave` | `{ticket, key, recordKey, target, baseSaveSeq, reqId, title?}` | `{mark}` | なし（書き込みの失敗はログに残して成功を返す。4.4） | `reqId` で二重に記録しない |
| `abortSave` | `ticket` | なし | — | 何度でもよい |
| `transferPut` | `{time, script}, reqId` | `{persisted}` | `too-large` | `reqId` で二重にしない |
| `transferGet` | — | `{time, script}` または `null` | — | — |
| `transferSubscribe` | `Comlink.proxy(listener)` | `{id}` | — | 2度目は1度目を解放する |
| `diagnostics` | — | タブ・プロジェクト・終了の合図の一覧 | — | 試験用 |

#989 の本文の例との対応：`save` は `beginSave`・`commitSave`・`abortSave` の3つに分けた。GUI の保存は「準備・書き込み・確定」の3段で、書き込みはタブが行うため（Q2）。`transfer` は `transferPut`・`transferGet`・`transferSubscribe`。`applyOps` と編集の権利は段階2（10章）。`acquireEditLock` は Worker の API にしない。Web Lock は取ったものが持つので、Worker が取るとタブが閉じても解放されない。タブが `edit:` のロックを取り、Worker には `claimEdit`・`releaseEdit` で知らせる（R5）。

### 3.3 戻り値とエラーの規約

- 想定内の失敗は、投げずに値で返す（`{ok: false, error: {code, message, detail?}}`）。comlink は投げた Error の `name`・`message`・`stack` しか運ばないため、`code` や `detail` が失われる。
- 投げるのは不具合のときだけ。タブは、投げられたら記録して、そのタブを単独のタブに戻す。
- `message` は記録用の英語。利用者に見せる文言は、タブ側の `ui/messages.ts` が `code` から作る。
- エラーの一覧は `HubErrorCode`。段階1で使うのは `protocol-mismatch`・`not-registered`・`unknown-project`・`save-conflict`・`save-busy`・`target-open-elsewhere`・`stale-ticket`・`too-large`・`storage-quota`・`storage-failed`・`storage-blocked`。

### 3.4 購読と `releaseProxy` の規約

1. タブは、聞き手を `Comlink.proxy(fn)` で包んで `subscribe` に渡す。聞き手は値を返さない。
2. Worker は聞き手を呼ぶとき、**答えを待たない**（`void listener(events)`）。拒否は捕まえて捨てる。死んだタブへの呼び出しは答えが来ないため、待つと Worker が止まる。
3. 解放するのは Worker 側。`listener[releaseProxy]()` を呼ぶと、両端のポートが閉じる。解放する時：`unsubscribe`、同じタブと対象での2度目の `subscribe`、`closeProject`、タブの終了（5.3）。
4. タブは、自分が作った `Comlink.proxy` を解放しない。つなぎ直したときは、古いポートの聞き手は使えなくなるので、同じ関数を新しく包んで購読し直す。
5. 1回の呼び出しで送るのは、イベントの配列。まとめて送る（#986 の注意、R1 の 300 op で 3.7ms）。
6. 送るのは structured clone できる値だけ。関数は送らない。
7. 解放した後も、送り途中の呼び出しの約束は残る（comlink の内部）。量と回収のされ方は、`hub-core` の単体試験で確かめる（12章 S3）。

### 3.5 依頼番号と送り直し

- 状態を変える依頼（`beginSave`・`commitSave`・`transferPut`、段階2の `applyOps`・`undo`）には、タブごとに1から増える `reqId` を付ける。タブ ID は読み込みごとに新しいので、番号は1から始めてよい（試作は固定の ID だったので時刻から始めた）。
- Worker は、プロジェクトの記録の `seen[タブ ID]` に、適用した最後の番号を保存する。同じか小さい番号は、適用せずに前の答えを返す（R6）。
- 答えのないまま Worker が失われた依頼は、つなぎ直した後に同じ番号で送り直す（`hub-link` の `lost` の約束、試作 `hub-link.js`）。
- 変更は、保存してから答え、ほかのタブへ送る（R6）。

## 4. プロジェクトの同定と版（段階1）

### 4.1 同定（Q1）

タブは、読み込んだプロジェクトの出どころを `ProjectIdentity` として送る。

| 材料 | タブ側での取り方（Plus Editor が渡す読み取り） | 照合 |
|---|---|---|
| ファイルのハンドル | GUI の Redux の `scratchGui.tw.fileHandle`（workbench の `catalogEnvironment.readFile` と同じ所） | Worker で `isSameEntry` |
| 作品フォルダ | `projectFolderDirectory(vm)`（`site/project-folder-host.ts` が既に公開） | Worker で `isSameEntry` |
| URL のプロジェクト ID | Redux の `scratchGui.projectState.projectId`。既定の `'0'` と `null` は送らない | 文字列の一致 |

- Worker は、ファイル、フォルダ、URL の順に、知っているプロジェクトと照合する。最初に一致したものを使う。
- どれもなければ、新しいキー（`p:` と UUID）を作る。同じものを開き直しても別のプロジェクトになる（Q1 の合意）。
- ハンドルは Worker のメモリにだけ持ち、IndexedDB には保存しない（S1 の結果、2026-12-08 合意）。ハンドルで照合する相手は、開いているタブが登録したプロジェクトだけになる。URL の ID は IndexedDB の記録とも照合する。
- Worker を作り直したとき、つなぎ直したタブは、自分のプロジェクトのキーと同定（ハンドルを含む）を送り直す。Worker は記録をキーで読み、ハンドルをメモリに戻す。つなぎ直しの前に別のタブが同じファイルを開いて別のキーになっていたら、つなぎ直したタブはハンドルで一致したキーへ移る（`updateIdentity` と同じ扱い。基点は移った先の今の版）。
- **S1 の結果**：ハンドルを comlink で Worker に渡し、Worker が別のタブのハンドルと `isSameEntry` で比べられることを、Chromium 153・158、Electron 43、Firefox 155 で確かめた。ハンドルを IndexedDB から読み出すと Chromium 153 が終了したので、保存しない（[feasibility.ja.md](feasibility.ja.md) の S1）。Firefox と Safari には `showOpenFilePicker` がなく、ハンドルは来ない。その場合は URL の ID か新しいプロジェクトになる。

### 4.2 同定が後から変わるとき

GUI は、ファイルを読み込んだ後にハンドルを設定する。名前を付けて保存したときもハンドルが替わる。タブは GUI の状態の変化を聞き、変わったら `updateIdentity` を呼ぶ。

| 理由 | 起きる時 | Worker の扱い |
|---|---|---|
| `late` | 読み込みの後。キーの変わらない保存を確定した後 | hub がもう知っている同じファイル（フォルダ）なら、何も変えない。違えば新しい材料で照合し直す。一致したプロジェクトがあれば、そのキーへ移り、基点（`baseSaveSeq`）はその時点の版にする。仮のキーの記録は消し、`rekeyed` を送る |
| `saved-as` | 保存を確定した直後（4.4） | 保存を記録したプロジェクト（`recordKey`）へ移る。基点はその保存の版 |

**保存でキーを変えるのは、同じプロジェクトのほかのタブが前のファイルに残るときだけ（0.3.1）**：次のどちらかなら、プロジェクトがそのまま保存先のファイルになる。キーが変わらないので、共有（10章）も部屋（16章）も続く。

- プロジェクトがまだファイルもフォルダも持たない。開いているすべてのタブが、そのファイルのプロジェクトになる。
- 開いているタブが、保存したタブだけである。前のファイルは、次に開いたとき別のプロジェクトになる。

書き込みの間に別のタブが前のファイルを開いたら、保存は新しいファイルのプロジェクトに記録し、保存したタブだけが移る。

タブのキーが替わったら、タブは共有も移った先で始め直す（10.3）。hub が `rekeyed` を送らない `saved-as` でも行う。

### 4.3 版と基点

段階1では、編集内容を同期しない。版は**保存の世代**だけを数える。

| 値 | 持つ所 | 意味 |
|---|---|---|
| `saveSeq` | プロジェクトの記録 | そのプロジェクト（ファイル・フォルダ）に、hub が知る保存が何回あったか |
| `baseSaveSeq` | タブの記録 | そのタブの内容が、どの世代から始まったか。読み込んだ時と、自分の保存を確定した時に更新する |
| `lastSave` | プロジェクトの記録 | 最後の保存（どのタブが、いつ、どの題名で） |

**競合の判定**：保存を始めるとき、`baseSaveSeq < saveSeq` なら競合とする。別のタブが、このタブの読み込みより後に保存したことを意味する。そのまま書くと、別のタブの保存を古い内容で上書きする。

- 同じタブが続けて保存しても、基点が進むので競合にならない。
- 競合したタブがファイルを読み込み直すと、基点が今の版になり、競合しなくなる。
- 段階1は、hub の外での書き込み（別のアプリ、別のブラウザー）を検知しない。必要なら、ハンドルの `getFile().lastModified` を読み込み時と保存時に比べる方法を、段階1の後で検討する（Q16 が成り立たないときの補いにもなる）。

### 4.4 保存の調停の手順

GUI の保存は、Plus Editor のビルドが `sb3-downloader.jsx` に入れた結線（`scripts/site/connect-project-save.cts`）から `getHostIntegration()?.prepareProjectSb3Save(vm, serialize, current)` を呼ぶ。答えの `{assertCurrent, serialize, commit}` を、書き込みの前後で使う。失敗したときに呼ばれる口はない。

**保存先を渡す（Plus Editor の結線の変更、2026-12-08 合意）**：今の口には保存先がない。名前を付けて保存か上書きかを区別できないと、別のファイルへの保存を競合と誤る。そこで `connect-project-save.cts` が、4つ目の引数として保存先を渡す（`{kind: 'handle', handle}` または `{kind: 'download', filename}`）。Scratch GUI のリポジトリは変えない。workbench の `prepareProjectSb3Save` は4つ目の引数を読まないので、影響しない。4つ目の引数がない場合（古い結線）は、GUI のハンドルがあればそれを保存先とみなし、なければダウンロードとみなす。

```mermaid
sequenceDiagram
  participant G as GUI の保存
  participant W as withSaveArbitration（タブ）
  participant H as hub
  participant I as workbench の準備
  G->>W: prepare(vm, serialize, current, target)
  W->>H: beginSave({key, baseSaveSeq, target, reqId})
  alt 競合・保存中・別のタブのファイル
    H-->>W: {ok:false, error}
    W->>W: ダイアログ（4.5）
    W-->>G: AbortError（GUI は何も出さない）
  else ok
    H-->>W: {ticket, recordKey}
    W->>I: inner(vm, serialize, current)
    W-->>G: {assertCurrent, serialize, commit}
    G->>W: assertCurrent()（同期。写しの saveSeq で判定）
    G->>G: 書き込み
    G->>W: commit()
    W->>I: inner.commit()
    W--)H: commitSave(...)（待たない。保存してから記録）
    H--)W: 'saved' を他のタブへ
  end
```

| 保存先 | 調停 | 確定で記録する所 |
|---|---|---|
| 今のファイル（ハンドルが同定と同じ） | 競合と保存中を調べる | このプロジェクト。`saveSeq` を1進め、このタブの基点にする |
| 別のファイルで、ほかのタブが開いていない | 保存中だけを調べる（キーが変わるなら調べない） | キーが変わらないなら、このプロジェクト（4.2）。それ以外は、そのファイルのプロジェクト（なければ作る）。GUI がハンドルを替えたら `saved-as` で移る |
| 別のファイルで、ほかのタブが開いている | `target-open-elsewhere` | — |
| ダウンロード | 調べない | 記録しない（ダウンロード先は追えない） |
| 作品フォルダ | 4.6 | このプロジェクト |

- `assertCurrent` は GUI から同期で呼ばれる。RPC はできないので、購読で受けた `saved` の写しで判定する。別のタブの確定から写しが届くまでの間（R1 で配信 p95 1.1ms）は判定できないが、その間は `save-busy` が守る（ほかのタブは券を持てない）。
- 券（ticket）は、確定・中止・同じタブの次の `beginSave`・タブの終了・`saveTicketTtlMs`（既定2分、案）のどれかで消える。書き込みに失敗すると `commit` は呼ばれないので、時間切れが要る。
- `commitSave` は、券が見つからなくても記録する（Worker が作り直された場合）。基点が今の版と同じなら普通に記録する。古ければ、`overwroteNewer` の印を付けて記録し、`saved` を送る。書き込みはもう済んでいるので、記録しないとファイルと hub が食い違う。
- `commitSave` は、IndexedDB への書き込みが失敗しても `storage-*` を返さない。記録を Worker のメモリに持ち、ログに残して成功を返す。ファイルはもう保存済みで、失敗を返すと「保存できなかった」と誤解させるため。メモリの版で、Worker が生きている間の競合は正しく検知できる。Worker が作り直されたときは、つなぎ直したタブが `resume` で版を送り直す。すべてのタブを閉じた後は、記録が1つ前の版のまま残ることがある。
- `commitSave` に添える題名は、保存した後に GUI が作品に付ける題名にする（0.3.2）。GUI は `commit` の後に、保存先のファイル名から題名を付け替える。そのため、今のファイルと違うファイルへの保存では、ファイル名から GUI と同じ決まりで題名を作る。`readTitle()` の値を送ると、競合のダイアログに付け替える前の「Project」などが出る。
- 「プロジェクトのコピーを保存」（`useProjectFormat` を渡さない経路）は、口を呼ばない。調停も記録もしない。今のファイルを上書きしないので問題ない。
- **hub が使えないときは、調停せずに保存する。** 単独のタブ、つなぎ直しが `saveWaitMs`（既定3秒、案）を超えたとき、hub が `storage-*` を返したとき。今の動作と同じで、後退はない。hub のせいで保存できない、という状態を作らない。

### 4.5 競合のダイアログ（利用者に見える）

- `@kubohiroya/turbowarp-plus-editor-windows` の `confirmDialog` を使う。`withoutWaitCursor` の中で出す。
- 文言は `ui/messages.ts`（ja・en）。Plus Editor の `site/` には書かない（AGENTS.md）。

| 場合 | 内容（案） | ボタン（案） |
|---|---|---|
| `save-conflict` | 別のタブ（題名）が、このファイルに新しい内容を保存しています（時刻）。このまま保存すると、その内容が失われます | 「保存しない」（既定）・「上書きして保存」 |
| `save-busy` | 別のタブがこのファイルを保存しています | 「閉じる」 |
| `target-open-elsewhere` | このファイルは別のタブで開いています | 「保存しない」（既定）・「上書きして保存」 |
| `assertCurrent` で競合に気づいた | 別のタブが保存したため、保存をやめました | 「閉じる」（書き込みの直前なので、選ばせない） |

- 作品フォルダの保存（4.6）では、「このファイル」を「この作品フォルダ」と言い換えた文言にする（`ConflictCase` の `place: 'folder'`、英語は "this project folder"）。調停は保存先の種類（`SaveTarget` の `kind`）から決める。

- 「上書きして保存」は `force: true` で `beginSave` をやり直す。この2択は 2026-12-08 に合意した（基本設計 7.1 の「上書きせずに知らせる」は、既定の選択を「保存しない」にすることで満たす）。
- 基本設計 7.1 は「上書きせずに知らせる」とした。上書きを選べるようにするかは、利用者の判断が要る（#989 のコメントで確認する）。

### 4.6 作品フォルダの保存

作品フォルダの保存は `prepareProjectSb3Save` を通らない。project-folder は保存を `host.saveWithLock?.(save)` で包む（`project-folder/src/index.ts`）。Plus Editor の `site/project-folder-host.ts` はここに `withGitMutationLock` を渡している。

- `withFolderSaveArbitration(inner)` で、この `saveWithLock` を包む。中で `beginSave`（保存先はフォルダ）を呼び、`inner(save)` を走らせ、結果の `status` が `'saved'` なら確定、`'unchanged'` なら中止する。投げたら中止する。
- `saveWithLock` は VM を受け取らない。ブラウザーではタブごとに編集する VM は1つなので、そのタブのプロジェクトの記録を使う。フォルダの同定がなければ、そのまま `inner` を呼ぶ。
- 競合で止めたときに project-folder がどう表示するか（`fail`）は、実装の前に確かめる（S5）。

## 5. タブのライフサイクル

### 5.1 接続

1. `installWorkspaceHub` が初めて呼ばれたとき、文書ごとに1つの `hub-link` を作る。2度目以降は同じものを使う（言語の切り替えで、GUI は同じ VM のまま口を外して付け直す。`tw-plus-extension-host.ts` の注記）。
2. `SharedWorker` か `navigator.locks` がなければ、単独のタブ（`alone`）になる。以後、何もしない。
3. タブ ID を `crypto.randomUUID()` で作る。保存しない（タブを複製すると sessionStorage も写るため）。
4. Web Lock `tw-plus-workspace-hub:tab:<タブ ID>` を、ページの終わりまで持つ。`hello` より先に取る。Worker が同じ名前を待つと、タブの終了で通知が来る。
5. `new SharedWorker(workerUrl, {name})` のポートを `Comlink.wrap` し、`hello` を送る。最初の答えが `firstConnectTimeoutMs`（既定5秒、案）で来なければ、単独のタブになる（基本設計 8章）。
6. 答えを受けたら、ハートビートを始め、`pagehide`・`pageshow`・`visibilitychange`・Worker の `error` を聞く。

### 5.2 ハートビートとつなぎ直し（Q7）

試作の `hub-link.js` の形を使う（R6）。

- 1秒ごとに `heartbeat` を送る。一度に1つだけ。表示されたら（`visibilitychange`）すぐ送る。
- つなぎ直す条件：2秒以内に答えがない（`no-answer`）、epoch が変わった（`new-worker`）、`known: false`（`forgotten`）、Worker の `error` イベント（`worker-error`）、Worker のロックを得た（`worker-gone`）、`pageshow` で `persisted`（`pageshow`）。
- Worker の終了は、Worker のロックで検知する（0.1.1、HC-40・HL-19）。Worker は始めるときに `worker:<epoch>` のロックを取り、終わるまで持つ。`hello` の答えに `workerLock: true` があれば、タブはそのロックを待つ。得たら Worker は終わっているので、ハートビートを待たずにつなぎ直す。ハートビートだけでは、気づくまでに最大で「間隔＋時間切れ」（約3秒）かかり、つなぎ直しを足すと基本設計 11.1 の上限3秒を超えることがあった（BR-04 が Firefox の CI で失敗）。ロックを持たない Worker（0.1.0、Web Locks がない）では、ハートビートだけで検知する。
- `worker-gone` のつなぎ直しでは、`hello` を待つ時間を 250ms・500ms・1秒と短くし、その後は `answerTimeoutMs` にする（HL-20）。Firefox は、閉じた直後に作った `new SharedWorker()` を閉じかけの Worker につなぐことがあり、その `hello` は答えない。CI の計測では、検知は 8ms だったが、この待ちで2秒かかっていた。
- 置き換えた古いポートからの遅れた答えと時間切れは無視する。
- つなぎ直しの手順：新しいポートで `hello` → 開いている各プロジェクトを `openProject`（`resume` に前のキーと基点を入れる）→ 購読し直す → 転送の写しを合わせる（7章）→ 答えのない依頼を送り直す。
- 段階1では、つなぎ直しの間に入力を止めない。同期する編集がないため。表示もしない。入力を止めて表示するのは段階2（Q6）。

### 5.3 タブの終了の検知と回収

次のどれか最初に来たもので、タブがなくなったと判断する（R6・R7）。

| 合図 | 来る場合 | 環境 |
|---|---|---|
| `bye`（`pagehide`） | 普通に閉じた、移動した | すべて（Chromium 0〜1ms、Firefox 12〜144ms、WebKit 3〜4ms）。ただし Firefox では届かないことがある（試作の Worker 作り直し後、#5 の CI）。そのときはロックで検知する |
| タブのロックの解放 | クラッシュを含む | Chromium・Firefox。WebKit は Worker の作り直しの後に来ない |
| ハートビートの途切れ（30秒） | ほかの2つが来ない | すべて |

回収の手順（`dropTab`）：

1. 生きているタブの一覧から外す。2度目以降の合図は記録だけする。
2. そのタブの購読をすべて `releaseProxy` で解放する。
3. 開いていたプロジェクトから外す。ほかのタブへ `tabs` を送る。最後のタブなら `lastClosedAt` を保存する。
4. そのタブの保存の券を消す。
5. 段階2：編集中と記録していれば、記録を消す。権利そのもの（Web Lock）はブラウザーが解放する。

ただ止まっていただけのタブ（裏に回ってタイマーを遅らされた）は、次のハートビートで `known: false` を受け、つなぎ直す（R6）。

**WebKit**：タブを閉じると Worker も終わることがある（R7）。残ったタブは約2秒でつなぎ直す。新しい Worker は閉じたタブを知らないので、回収は要らない。

### 5.4 ロック名の規約

family の既存の名前（`tw-plus-git-mutation`、`tw-plus-publication:<key>`、`tw-plus-pair-workspaces`）に合わせ、`tw-plus-workspace-hub:` を頭に付ける。opfs-project のロックとはぶつからない（基本設計 7.1）。

| 名前 | 持つもの | 段階 |
|---|---|---|
| `tw-plus-workspace-hub:tab:<タブ ID>` | タブ（ページの終わりまで）。Worker が待つ | 1 |
| `tw-plus-workspace-hub:worker:<epoch>` | Worker（終わるまで）。タブが待つ | 1（0.1.1） |
| `tw-plus-workspace-hub:edit:<プロジェクトのキー>` | 編集の権利を持つタブ | 2 |

### 5.5 プロジェクトの読み込みとの関係

- `project-session` は VM ごとの記録を WeakMap に持つ。口の付け直し（言語の切り替え）では消さない。消すと基点が今の版に変わり、競合を見落とすため。
- `vm.runtime` の `PROJECT_LOADED` で、前のプロジェクトを閉じ、新しいプロジェクトを開く（`loadSeq` を1進める）。
- GUI の状態が変わるたびに同定の材料を読み直し、変わっていれば `updateIdentity` を呼ぶ（4.2）。
- hub に登録するのは、`installExtensionHost` に来る VM だけ。この口は GUI の `tw-security-manager.jsx` から編集用の VM について呼ばれる。プレビュー用の VM（`createPreviewVm`）は通らない。

## 6. 永続化のスキーマ

### 6.1 段階1（DB 版 1）

DB 名は `tw-plus-workspace-hub`。

| ストア | キー | 中身 | 索引 |
|---|---|---|---|
| `meta` | `'schema'`・`'lastCleanup'` | スキーマの版、作った時刻、最後の掃除の時刻 | — |
| `projects` | `key`（keyPath） | `ProjectRecordV1`：同定（種類、URL の ID。ハンドルは持たない）、`saveSeq`、`lastSave`、`seen`、作成・最後に開いた・最後に閉じた時刻 | `urlProjectId`、`lastOpenedAt` |
| `transfer` | `'latest'` | 最新の転送 `{time, script}` と大きさ | — |

- ハンドルは記録に入れない（S1）。記録を書く前に、メモリの記録からハンドルを外す。
- 書き込みはプロジェクトごとに直列にする（試作 `persist` の連鎖）。
- 保存してから答える（R6）。
- Blob は使わない（R3）。

### 6.2 段階2（DB 版 2、見直し前提）

| ストア | キー | 中身 |
|---|---|---|
| `projects` | `key` | 版 1 に、`version`・`snapshotVersion`・`targetKeys`・`assets` を足す（`ProjectRecordV2`） |
| `snapshots` | `key` | 編集の結果だけの project.json（SB3 と同じ形、短い形の入力に固定 ID、R8） |
| `ops` | `[key, version]` | スナップショットの後の op のまとまり |
| `undo` | `[key, undoKey]` | Undo と Redo の項目 |
| `assets` | `md5ext` | ArrayBuffer のデータ。プロジェクトの間で重複を除く |

アセットの重複除去：キーを `md5ext`（`assetId.dataFormat`）にする。同じ中身は1つだけ持つ。どのプロジェクトが使っているかは、各プロジェクトの記録の `assets` に持つ。掃除のときに、どの記録からも指されないアセットを消す（参照の数え直し。数を持ち歩かないので、途中で落ちても食い違わない）。

### 6.3 移行

- `onupgradeneeded` で、古い版から1つずつ順に上げる（0→1、1→2）。消す移行はしない。
- 記録には `v` を持たせる。読むときに古い `v` を見つけたら、その場で新しい形にして書き戻す。
- **別の版の Worker との共存**：版の違う Plus Editor は別の Worker を使うが、DB は同じ。新しい版が DB の版を上げると、古い Worker に `versionchange` が来る。古い Worker は接続を閉じ、メモリだけで動く（`persistent: false`）。段階1の記録は小さく、困らない。段階2では、その Worker につながるタブを単独のタブに戻す。
- DB の版が自分の知る版より新しい（`VersionError`）ときも、メモリだけで動く。
- IndexedDB が開けないとき（プライベートな閲覧など）も、メモリだけで動く。Worker が生きている間は調停が効く。

### 6.4 保持と削除（Q4）

| 対象 | 消す条件 | 根拠 |
|---|---|---|
| プロジェクトの記録（段階1） | どのタブも開いておらず、最後に開いてから30日（案） | 記録は数百バイトで、残しても害がない。ただ、増え続けないようにする |
| 作業コピー（段階2） | どのタブも開いておらず、最後に閉じてから7日（基本設計 Q4 の例） | 全タブを閉じた後に開き直すと戻る（R4）。ファイルへの保存の代わりではない（基本設計 7.1） |
| アセット（段階2） | どの記録からも指されない | 6.2 |
| 容量が足りないとき | 開いていないものから、閉じた時刻の古い順に早めに消し、1度だけやり直す | 9章 |

- 掃除は、Worker の起動時と、プロジェクトを閉じた後に行う。1日に1度まで（`meta.lastCleanup`）。
- 開いているプロジェクトは消さない。
- 切り戻した後も DB は残るが、読まれないだけで害はない（基本設計 10章）。消すときは DB ごと消す（`indexedDB.deleteDatabase('tw-plus-workspace-hub')`）。試験と復旧の手順に書く。

## 7. スクリプト転送との統合

### 7.1 今の形

- パッケージは `@kubohiroya/turbowarp-script-transfer`（Plus Editor の固定は 0.3.1）。`turbowarp-plus-editor-script-transfer` という名前のパッケージはない。
- Web では、クリップボードを `BroadcastChannel` と localStorage（名前 `tw-plus-script-clipboard-v1`）でタブ間に渡す（`createScriptClipboard`）。新しい方（`time` が大きい方）を採る。
- Desktop では、Plus Editor が `projectTransfer`（`createProjectJSONTransfer`、OS のクリップボード）を渡す。このときは上の仕組みを使わない。

### 7.2 変更

- **script-transfer**：`ScriptTransferContext` に任意の `sharedClipboard?: SharedScriptClipboard` を足す。型は script-transfer が定める（workspace-hub に依存しない）。新しい版を出す。口（GUI の `scriptTransfer`）の形は変えない。
- **workspace-hub**：`sharedScriptClipboard(document)` で、その文書の `hub-link` から作った実装を返す。単独のタブなら `undefined`。
- **Plus Editor**：`site/plus-integration.ts` の `scriptTransfer.attach` で、`sharedClipboard` を渡す。

### 7.3 切り替えの条件と後退

| 場面 | 書く | 読む |
|---|---|---|
| hub につながっている | hub（`transferPut`）と、今の経路（localStorage・BroadcastChannel）の両方 | hub の写しと今の経路のうち、新しい方 |
| つなぎ直し中・単独のタブ・`sharedClipboard` なし | 今の経路だけ | 今の経路だけ |
| `projectTransfer` がある（Desktop） | `projectTransfer` だけ。`sharedClipboard` は使わない | 同じ |

- 両方に書くので、hub が途中で使えなくなっても、ほかのタブは今の経路で受け取れる。後退のための切り替えの処理が要らない。
- hub の利点：localStorage の容量（約5MB）を超える大きなスクリプトも渡せる。今は localStorage への書き込みが失敗すると、別のタブに届かない（`catch` で無視している）。
- メニューは開いた瞬間に中身を名指しする（`peek()` は同期）。そのため `latest()` は、購読で受けた写しを同期で返す。
- つなぎ直したら、今の経路の最新と hub の最新を比べ、新しい方を hub と写しにそろえる。
- 大きさの上限は script-transfer の `MAX_BYTES` に合わせる。超えたら `too-large`。

## 8. Plus Editor の結線

AGENTS.md に従い、Plus Editor には版の固定と結線だけを置く。文言は置かない。`site/` の結線は、パッケージの関数を呼んで GUI の状態の読み取りを渡すだけにする（`feature-ownership.test.ts` の検査を通る形）。

### 8.1 版の固定

| パッケージ | 変更 |
|---|---|
| `@kubohiroya/turbowarp-plus-editor-workspace-hub` | 新しく固定する（完全な版） |
| `@kubohiroya/turbowarp-script-transfer` | `sharedClipboard` を足した版へ上げる |

### 8.2 結線

| Plus Editor のファイル | 口 | 渡すもの | 段階 |
|---|---|---|---|
| `site/plus-integration.ts` | `installExtensionHost` | `installWorkspaceHub(vm, {document, workerUrl, readFileHandle, readFolderHandle, readUrlProjectId, readTitle, subscribe, getLocale})`。戻り値の `dispose` を、今の `installExtensionHost` の戻り値の `dispose` と合わせる。読み取りは Redux（`ReduxStore`）と `projectFolderDirectory(vm)` から作る | 1 |
| `site/plus-integration.ts` | `scriptTransfer.attach` | `sharedClipboard: sharedScriptClipboard(context.document)` | 1 |
| `site/gui-integration/index.ts` | `prepareProjectSb3Save` | 今の再輸出を `withSaveArbitration(prepareProjectSb3Save)` に替える | 1 |
| `site/project-folder-host.ts` | `saveWithLock` | `withFolderSaveArbitration(__TW_PLUS_PROJECT_SAVE_LOCK__)` | 1 |
| `scripts/site/connect-project-save.cts` | 既存の結線 | `prepare(vm, serialize, current, target)` の4つ目の引数（4.4） | 1 |
| `scripts/site/webpack.config.cts` | 既存の copy | `dist/hub-worker.js` を出力にコピーする（8.3） | 1 |
| `site/plus-integration.ts` | `installExtensionHost` | 段階2：`options.vmModules` の `loadCostume`・`loadSound` を渡す | 2 |
| `site/plus-integration.ts` | `attachToWorkspace` | 段階2：`attachWorkspaceHub({vm, getBlockly, document})`。`attachTargetUndoHistory` に hub の Undo の口を渡す（Q8） | 2 |
| `site/editor-layout/desktop-panel-host.ts` | `createBrowserHost` | 段階2：窓の準備ができたら `attachWindow`（R7） | 2 |

### 8.3 Worker のファイル

- `scripts/site/webpack.config.cts` の `copy-webpack-plugin` で、`dist/hub-worker.js` を `static/workspace-hub/<版>/hub-worker.js` にコピーする。
- 結線は `new URL('static/workspace-hub/<版>/hub-worker.js', document.baseURI)` を渡す。版はビルドが `DefinePlugin` で埋める。
- 同じオリジンの普通の URL であること。Desktop でこの URL から SharedWorker を作れるかは S2 で確かめる。

### 8.4 Plus Editor の試験

最小限にする（AGENTS.md）。13章の PE-01〜PE-08。機能の振る舞いは workspace-hub と script-transfer の試験で確かめる。

### 8.5 切り戻し

- 上の結線のコミットを戻す。口に何も渡さなければ、各タブは今と同じ単独のタブで動く。
- workspace-hub の中にも、単独のタブに落ちる道がある（SharedWorker がない、最初の答えが来ない、プロトコルが違う）。
- 確認：PE-06。

## 9. エラーと復旧

| 障害 | 振る舞い | 根拠 |
|---|---|---|
| SharedWorker・Web Locks がない | 単独のタブ。保存は調停せず、転送は今の経路 | 基本設計 8章 |
| 最初の答えが来ない | 5秒（案）で単独のタブ。そのページでは再試行しない | 基本設計 8章 |
| Worker が終わる・作り直される | タブは条件（5.2）で気づき、つなぎ直す。`resume` で同じキーと基点を取り戻す。新しい Worker は IndexedDB から記録を読む。答えのない依頼は同じ番号で送り直す | R6（2.1〜2.7秒） |
| つなぎ直しの間の保存 | 3秒（案）待つ。つながらなければ調停せずに保存する | 4.4 |
| 保存の確定の途中で Worker が失われた | 送り直した `commitSave` を、券がなくても記録する（4.4） | R6 |
| ファイルへの書き込みの失敗 | GUI が今までどおり知らせる。`commit` が呼ばれないので、券は時間切れか次の保存で消える。hub の版は変わらない | 4.4 |
| IndexedDB の書き込みの失敗 | メモリの記録は保ち、次の変更でまた書く。`diagnostics` に記録する。保存の調停は続ける | — |
| 容量不足（`QuotaExceededError`） | 6.4 の掃除をして1度だけやり直す。だめなら、段階1は転送の記録を保存しない（`persisted: false`）。段階2は基本設計 11.3 の案どおり、そのプロジェクトの依頼を失敗として返し、タブを単独のタブに戻す | 基本設計 11.3 |
| 新しい版の Worker が DB の版を上げた | メモリだけで動く（6.3） | — |
| hub の不具合（投げられた例外） | タブは記録して、単独のタブに戻る | 3.3 |
| タブのクラッシュ | ロックの解放か30秒の途切れで回収する（5.3） | R1・R6 |

## 10. 段階2

段階2では、同じプロジェクトを複数のタブで開き、編集を同期する。入力を受けるのは前面の1タブだけにする（基本設計 9章、Q5）。この章は、段階1の実装（0.1.1）と、固定版の VM・GUI・family パッケージの読み直し（2026-12-15）をもとに、試作の形を見直したものである。10.15 の点は 2026-12-15 に合意した。段階1と同じ手順で、テストを実装より先に書く（#990）。

### 10.1 段階1の実装から見直したこと

| 分かったこと | 段階2への反映 |
|---|---|
| Plus Editor のビルドは family パッケージを IE 11 向けに変換する。Comlink の remote へのスプレッド呼び出しは `.apply` になり、壊れる（#9） | 段階2の RPC も `Reflect.apply` だけで呼ぶ。変換した版での試験（HL-18 と同じ形）を段階2の呼び出しにも置く（JN-12） |
| Firefox は、止まった直後の Worker に新しいポートをつなぐことがある（#10） | 段階2の追い付き（`catchUp`）も、つなぎ直しの後に1度だけ行う。答えを待つ時間は段階1の値を使う |
| 同じファイルを開いたタブは、段階1でも同じキーになる（E2E、2026-12-15） | 段階2の「同じプロジェクト」はこのキーで決める（10.3） |
| 段階1の保存の競合は「保存の世代」で決まる | 同期しているタブどうしは中身が同じなので、競合にしない。保存の印に正本の版を持たせる（10.11） |
| GUI は、ブロック画面を読み直したあと聞き手を付け直し、読み直しのイベントはその後に `setTimeout` で届く（`blocks.jsx:508-542`、`events.js:176-200`） | `workspaceUpdate` の直後のまとまりを送らない仕組み（Q11）は必須。まとまりで判定し、時間では判定しない（10.5） |
| コスチュームの選択、別のスプライトへのコスチュームのコピー、スプライトの複製、モニター、ドラッグの始めの最前面への移動、設定は、PROJECT_CHANGED を出さない。`reorderCostume` などは `targetsUpdate` を出さない | VM のイベントでは捉えない。公開メソッドとターゲットの `setCostume` を包み、前後の差分を取る（10.5） |
| 固定版の scratch-blocks の `MAX_UNDO` は効いていない（`workspace.js:559` の `unshift()` に引数がない） | hub のバッファの上限（1024）は hub が守る（10.10） |
| `vm.loadProject` を直接呼べば GUI は追従するが、Redux の読み込みの状態・未保存の印・題名・ファイルのハンドルは変わらない | 正本の読み込みは Plus Editor が渡す口で行い、未保存の印を合わせる（10.4・10.13） |
| code-views の `attachTargetUndoHistory` は `clearUndo` だけを包む。コードの別窓は `createCodeSession` が `workspace.undo` を置き換える | Undo を hub に頼む口を code-views に足す（10.10） |
| windows の `createBrowserHost` は、開いた窓のフォーカスも窓そのものも外に出さない | 開いた窓を知らせる口を windows に足す（10.9） |

### 10.2 モジュール

| ファイル（`src/`） | 動く場所 | 責務 |
|---|---|---|
| `worker/canon.ts` | Worker | 正本（編集の結果だけの project.json）、op の記録、版、ターゲットの安定キー、スナップショットの採否、追い付きの答え |
| `worker/undo-buffers.ts` | Worker | スプライトごとと `__project__` の Undo／Redo、逆向きの op、上限 |
| `worker/assets.ts` | Worker | アセットの記録、参照の数え直し |
| `link/share.ts` | タブ | 共有の始まり（10.4）。最初のタブの書き出し、後から開いたタブの読み込み直し、大きすぎるときの単独動作 |
| `link/capture.ts` | タブ | 編集から op を作る（10.5）。ブロックのイベント、公開メソッドの包み、`setCostume`、ドラッグ |
| `link/replay.ts` | タブ | 届いた op を VM とブロック画面に反映する（10.6） |
| `link/edited-state.ts` | タブ | 編集の結果だけの値の追跡（試作 `edited-state.js`）と、短い形の入力の値の ID（試作 `primitives.js`） |
| `link/edit-gate.ts` | タブ | 編集の権利と入力の門（10.9） |
| `link/sync.ts` | タブ | 上の5つをまとめ、送信の直列化、追い付き、スナップショット、Undo の依頼、状態の帯を受け持つ。共有の始まりは `share.ts` のセッション（VM ごとに1つ、読み込みのたびに `installWorkspaceHub` が始める）を `listen` して使い、自分では `shareProject` を呼ばない。門は `edit-gate.ts` の `startVmEditGate` で、共有するプロジェクトごとに VM に1つ作る。イベントは project-session の購読を共に使う（購読はタブとプロジェクトごとに1つ、3.4） |
| `ui/status.ts`・`ui/restore-dialog.ts` | タブ | 状態の表示と、作業コピーを戻すかの確認（10.14） |

`spike/` のコードは段階1と同じく製品に入れず、読み直して書く。

段階2でポートの API に足すメソッド（型は `src/types.ts` の `HubPortApiStage2`）。段階1と同じく、状態を変える依頼には `reqId` を付け、Worker は同じ依頼を二度適用しない（3.5）。

| メソッド | 引数 | 戻り値 | 失敗 |
|---|---|---|---|
| `shareProject` | `{key, projectJson, reqId, limits?}` | `{version, snapshotVersion, targetKeys, created, unsaved, workingCopyOnly}`（正本があれば最後のスナップショット `projectJson` も。`targetKeys` はその並び） | `too-large`・`unknown-project` |
| `applyOps` | `OpBatch` | `{version}` | `not-editor`・`version-gap`（`catchUp` してから送り直す）・`storage-quota` |
| `undo` | `key, undoKey, redo, reqId` | `{applied}` | `not-editor` |
| `snapshot` | `key, projectJson, targetKeys, version, limits?` | `{taken}` | — |
| `catchUp` | `key, fromVersion` | `CatchUp`（`log` か `reload`、10.7） | `unknown-project` |
| `missingAssets` | `md5exts` | Worker にないもの | — |
| `putAsset` | `AssetRecordV2, reqId, limits?` | `{persisted}` | `too-large`・`storage-quota` |
| `getAsset` | `md5ext` | `AssetRecordV2` か `null` | — |
| `claimEdit` | `key, {steal?}` | `{version}` | `unknown-project` |
| `releaseEdit` | `key` | なし | — |
| `discardWorkingCopy` | `key` | なし（作業コピーを捨てる、10.4） | — |

購読の `ProjectEvent` は、段階1で用意した `ops`・`editor` を使う。Undo の結果も `ops` として送る。`saved` の `SaveMark` に `version` を足す（10.11）。

### 10.3 同じプロジェクト

- 段階1のキー（4.1）が同じタブを、同じプロジェクトとして同期する。キーが同じになるのは、同じファイルのハンドル（Chromium・Edge・Desktop）、同じ作品フォルダ、同じ URL のプロジェクト ID のとき。
- Firefox・Safari でファイルを読み込んだ場合と、保存していない新しいプロジェクトは、タブごとに別のキーになり、同期しない（段階1と同じ）。「このプロジェクトを新しいタブで開く」操作は段階2に入れない（10.15 の D1）。
- 名前を付けて保存などでキーが替わったとき（4.2 の `rekeyed`）は、移った先のプロジェクトに参加し直す。移った先に別のタブがいれば、そのタブの正本に合わせる（10.4 の後から開いたタブと同じ）。
- ほかのタブが開いているファイルへ、ダイアログで選んで上書きしたタブは、正本に合わせない。保存した内容が画面から消えるため。共有せずに1人で続ける（`alone`、理由 `overwrote`）。

### 10.4 共有の始まりと、後から開いたタブ

段階1の `openProject` の答えに、正本の有無と版を足す（`share`）。

| 場面 | タブの動き | Worker の動き |
|---|---|---|
| 正本がない（最初のタブ） | 読み込んだ VM の内容を、ID の最適化なし（`vm.toJSON(undefined, {allowOptimization: false})`）で書き出し、短い形の入力の値を自分の VM の ID のブロックに書き換えて送る（`shareProject`）。アセットは Worker にないものだけ送る | 正本にし、版 0、ターゲットのキー（並び順で `t:0`、`t:1`…）を返す |
| 正本があり、ほかのタブが開いている | 自分が読み込んだ内容は捨て、正本を受け取って VM に読み込み直す（Plus Editor の `replaceProject`、10.13）。足りないアセットは先に Worker から受け取る。適用済みの版は `snapshotVersion` にし、その後の記録を `catchUp(key, snapshotVersion)` で反映する | 最後のスナップショット（`projectJson`）とその版（`snapshotVersion`）・その並びのキー、今の版（`version`）、未保存かを返す |
| 正本があり、開いているタブがない（作業コピーが残っている） | 正本が最後の保存より新しいときだけ、戻すかを尋ねる（10.15 の D2）。戻さないなら、読み込んだ内容で最初のタブとしてやり直す | 戻さないと答えたら、作業コピーを捨てる |
| project.json が上限（既定 5MB、10.8 の後の「大きさの上限」）を超える | 共有しない。段階1の動き（保存の調停だけ）にし、一度だけ知らせる（10.14） | 正本を作らない |

- `PROJECT_LOADED` は `vm.loadProject` が終わる前に届く。Plus Editor の拡張ローダーは、終わるまで `vm.toJSON` を `PROJECT_BUSY` で断る。タブは 50ms ごとに試し直し、断られなくなってから書き出す。待つ間に別のプロジェクトを読み込むか、タブを閉じたら、待つのをやめる。ほかの誤りでは待たず、共有しない。
- 正本を読み込み直す間、タブは入力を受けない（10.9 の `catching-up`）。
- 作品情報（題名・説明・作者など、`project.json` の `turboWarpPlusProject`）の変更は共有しない。正本には最初のタブの情報が残るので、正本を読み込むタブは自分の作品情報を保つ。作業コピーを復元するときは、正本のものを使う（0.3.1）。
- 読み込み直しの後、未保存の印は「正本が最後の保存より新しいか」に合わせる（10.11）。
- 作業コピーを戻せるのは、Worker がキーを照合できるプロジェクトだけになる。ハンドルは IndexedDB に保存しないので（S1）、ファイルと作品フォルダは、Worker が生きている間（どれかのタブが開いている間）だけ照合できる。全タブを閉じた後に照合できるのは URL の ID のプロジェクトだけ（10.15 の D2）。

### 10.5 op の形式と捕捉

型は `src/types.ts` の `Op`・`OpBatch`・`AppliedBatch`（試作の形を保つ）。

**ブロックと変数**

- 捕捉の場所：ターゲットごとの `blocks.blocklyListen` を、この VM のターゲットで包む。ブロック画面と、コードの別窓（code-views）のどちらの編集も、ここを通る。`vm.blockListener` 自体は置き換えない（GUI が付け外しに同じ関数を使うため、置き換えると聞き手が二重になる）。この場所で足りるかは S7 で確かめる。
- 送らないもの：UI とドラッグ中のイベント、`remote:*`（反映中）と `rebuild:*`（読み直し）のまとまり、編集の権利がない間のイベント（`releasing` 中を除く）。
- 権利がない間に増えたスプライト：権利を得た時（`editable`）に、その時の内容で `spriteAdd` を送り、キーを振る。入力は門が止めるが、読み込みの途中だった追加や、プログラムからの追加は通る。キーがないままだと、そのスプライトの後の編集が送れず、Undo も効かず、スナップショットも送れない。
- `rebuild:*`：`vm.prependListener('workspaceUpdate', …)` で、GUI の聞き手より先に Blockly のまとまりを `rebuild:<番号>` にする。読み直しのイベントは後から `setTimeout` で届くが、まとまりはイベントを作った時に決まるので、届いた時に判定できる（Q11）。
- `toJson()` に、Undo に要る元の値（change の `oldValue`、move の `oldParentId`・`oldInputName`・`oldCoordinate`、delete の `oldXml`）を足す。

**ブロック以外**（VM の公開メソッドを、この VM のインスタンスで包む。呼ぶ前と後のターゲットの状態の差分を `state` にする）

| 操作 | 包むもの | op | Undo のバッファ |
|---|---|---|---|
| スプライトの名前・位置・向き・大きさ・表示・回転方法 | `renameSprite`・`postSpriteInfo` | `state` | そのスプライト |
| ステージ上のドラッグ | `startDrag` から `stopDrag` までを1つにする。途中の `postSpriteInfo` は送らない。始めの `goToFront`（GUI が VM を通さずに呼ぶ）は、`stopDrag` の時点の重なり順の差分として含める。重なり順は `runtime.executableTargets` の並びから取る（レンダラーのない試験のページでも同じ値になる） | `state`（まとまり `drag:<タブ>:<番号>`） | そのスプライト |
| コスチュームの選択 | 各ターゲットの `setCostume` を包む。スレッドの実行中（`runtime.sequencer.activeThread` がある）と反映中は送らない（Q10） | `state`（`currentCostume`） | そのターゲット |
| コスチューム・背景の追加・複製・削除・改名・並べ替え・画像の編集 | `addCostume`・`addCostumeFromLibrary`・`addBackdrop`・`duplicateCostume`・`deleteCostume`・`renameCostume`・`reorderCostume`・`updateSvg`・`updateBitmap` | `state`（`costumes`）。新しいアセットは op より先に送る | そのターゲット |
| 音の追加・複製・削除・改名・並べ替え・編集 | `addSound`・`duplicateSound`・`deleteSound`・`renameSound`・`reorderSound`・`updateSoundBuffer` | `state`（`sounds`） | そのターゲット |
| 別のスプライトへのコピー | `shareCostumeToTarget`・`shareSoundToTarget`・`shareBlocksToTarget(WithReceipt)` | 受け取ったターゲットの `state`、ブロックは届いたブロックのイベント | 受け取ったターゲット |
| スプライトの追加・複製・削除 | `addSprite`・`duplicateSprite`・`deleteSprite`。スプライト全体を `vm.toJSON(id, {allowOptimization: false})` で書き出す。新しいキーは `s:<タブ>:<番号>` | `spriteAdd`・`spriteDelete` | `__project__` |
| スプライトの並べ替え | `reorderTarget` | `order`（キーの並び） | `__project__` |
| 変数の値（スライダー） | `setVariableValue`（GUI のスライダーだけが呼ぶ。ブロックの実行は VM の内部で値を変えるので通らない）。実行中でも送る（Scratch 方式） | `state`（`values`） | そのターゲット |
| モニターの位置・表示・モード・大きさ | `runtime.requestUpdateMonitor`・`requestAddMonitor`・`requestShowMonitor`・`requestHideMonitor`・`requestRemoveMonitor` を包む。値（`value`）だけの更新は実行が毎フレーム行うので送らない。ブロックの実行中（`sequencer.activeThread` がある）の表示・非表示は実行の結果なので送らない | `monitor`（前後の差分、`value` を除く） | `__project__` |
| プロジェクトの設定 | `setFramerate`・`setInterpolation`・`setRuntimeOptions`・`setCompilerOptions`・`setStageSize`・`setStageSettings`（Workbench が足す）・`storeProjectOptions` | `setting` | `__project__` |

**op の決まり**（型は `src/types.ts`）

- `target` は、その op が属するターゲットのキー。プロジェクト全体の op（`setting`・`monitor`・`order`）は、`target` をステージのキーにし、`undoKey` を `__project__` にする。`spriteAdd`・`spriteDelete` は、そのスプライトのキーを `target` に、`undoKey` を `__project__` にする。
- `setting` の `key`（`SettingKey`）は、`framerate`・`interpolation`・`runtimeOptions`・`compilerOptions`・`stageSize`（`{width, height}`）・`stageSettings`・`storeProjectOptions`（`before` は null、`after` は true）。
- `stageSettings` は Workbench の「ステージ」設定の全体。設定のない作品では `{width, height}` だけになる（最初の適用を取り消すと、設定のない元の寸法に戻る）。適用に伴う `setStageSize` は別に送らない。取り消せるかを決めるときは `stageSize` と同じものとして扱う。
- ステージを画面の広さに合わせるための `setStageSize` は、作品の編集ではない。呼ぶ側は `vm.setStageSize(幅, 高さ, {project: {width, height}})` のように、作品としての寸法を3つ目の引数で伝える（VM は使わない）。op と正本には作品としての寸法だけを入れ、それが変わらなければ何も送らない（`src/link/stage-size.ts`）。
- ブロックが呼んだ `setStageSize` も編集ではない。実行中の呼び出し（`sequencer.activeThread` がある）に加え、3つ目の引数がなく、人が入力欄を操作している最中（`window.event`）でもない呼び出しは、待ってから変えたブロックのものとみなす。モニターの表示と同じく実行の結果なので送らず、作品としての寸法は前のままにする。共同編集でも尋ねずにそのウインドウだけで変える。
- 設定は `vm.toJSON` の結果に入らない。正本（最初の書き出しとスナップショット）では、`storeProjectOptions` と `stageSettings` を除く設定を `meta.twPlusSettings` に添え、正本を読み込んだ後に VM へ戻す（`src/link/settings.ts`、BR-22）。`stageSettings` は `extensionStorage.plusstage` として `vm.toJSON` の結果に入る。
- `monitor` の記録（`MonitorRecord`）は、ランタイムのモニターの記録から `value` を除き、ターゲットの ID（タブごとに違う）の代わりに `target`（キー）を持つ。スプライトのモニターの ID `<ターゲット ID>_<残り>` は `<キー>_<残り>` で送る。変更では、変わったフィールドと `target` だけを持つ。
- `TargetState.layerOrder` は `runtime.executableTargets` の中の位置（ステージが 0）。レンダラーの順ではない。
- モジュールの間で使う型（`AssetSource`・`SyncPort`・`SyncHandle`・`FrontSource`）も `src/types.ts` に置く。

- 実行の方式は Scratch 方式だけにする（Q13 の TurboWarp Plus 方式は別のパッケージ）。実行で変わった値は送らず、実行したタブに残す。ステージ上のドラッグとスライダーは、実行中でも編集として送る（試作の Scratch 方式と同じ）。
- ターボモードと高画質ペンはタブごとの表示の設定で、送らない。
- モニターの捕捉と並べ替えで足りるかは S6 で確かめる。

**まとめる単位と時**

- 1つのマイクロタスクの間の op を、1回の `applyOps` にまとめる。
- タブの送信は直列にする。前の答えが来てから次を送る。
- 1回の上限は 4MB（アセットは別に送るので、op だけの大きさ）。超えたら分けて送る。

### 10.6 op の反映

1. まとまりの版が適用済み以下なら飛ばす。間が抜けていれば `catchUp` で追い付く。
2. 各 op を編集の結果だけの値の追跡に通す。
3. `state`・`spriteAdd`・`spriteDelete`・`order`・`monitor`・`setting` は VM に直接反映する。包んだメソッドに捉えさせない印（反映中）を立てる。足りないアセットは先に受け取り、`vmModules.loadCostume`・`loadSound` で読み込む。
4. 表示中のターゲットのブロックと変数は、`Blockly.Events.fromJson(e, ws).run(true)` で再生する。まとまりは `remote:<版>`、`recordUndo = false`。
5. 表示していないターゲットは、`target.blocks.blocklyListen(e)` または変数のメソッドで VM に反映する。
6. `addSprite` は新しいスプライトを表示中にするので、ブロック画面の読み直しのイベントが出切ってから（`setTimeout` 0 を2回）元の表示に戻す（feasibility の落とし穴2）。
7. 変数の改名・削除は Blockly が独自のまとまりを付けるので、再生する前に「来るはずのイベント」を登録し、届いたら捨てる（落とし穴1）。
8. コードの別窓には、code-views の `refreshExternalBlockViews(vm, targets)` で知らせる。
9. 適用済みの版を進める。静かになって 100ms 後に、編集の権利を持つタブがスナップショットを送る。

### 10.7 正本・スナップショット・キー

- 正本は、編集の結果だけの project.json（再生で変わる値は最後の編集の値、10.5）。短い形の入力の値は ID 付きのブロックに書き換えてある。
- スナップショット：編集の権利を持つタブが、静かになったときに送る。Worker は、その版より後の op が来ていなければ採用し、op の記録を切り詰める。Undo の項目は自分のデータを持つので、切り詰めても使える。
- ターゲットのキー：正本の並び順から Worker が振る。追加したスプライトは送ったタブが振ったキー。各タブは対応表（ターゲット ID → キー）を持つ。sb3 には書かない。
- 追い付き（`catchUp`）：タブの版が記録の範囲内（スナップショットの版以上）なら `log`（その版より後のまとまりと、今の版）を返す。切り詰められていたら `reload` を返す。`reload` の `version` はスナップショットの版、`projectJson`・`targetKeys` はスナップショットのもの、`batches` はその後のまとまりすべて。タブはスナップショットを読み込み直し（10.4 と同じ口）、その版を適用済みにしてから、`batches` を順に反映する。自分が送ったまとまりも、読み込み直した VM にはないので反映する。
- `shareProject` の答えも同じ形にする：`projectJson` は最後のスナップショット、`snapshotVersion` はその版、`targetKeys` はその並びのキー、`version` は今の版。正本を作った時は `snapshotVersion = version = 0`。

### 10.8 アセット

- キーは `md5ext`。ArrayBuffer で持ち、Blob は使わない（R3）。
- タブは、op より先に Worker にないアセット（`missingAssets` の答え）を送る（`putAsset`）。受け側は、自分の VM のストレージにないものを `getAsset` で受け取る。
- 参照の数は持たない。掃除のときに、どの正本からも指されないアセットを消す（6.2）。
- 1つのアセットは上限（既定 10MB）まで。超えるものを含む編集は、送らずにそのタブを単独に戻し、知らせる（10.14）。

**大きさの上限**（D6、2026-12-15 に設定できる形に変えた）

| 上限 | 既定 | 天井 | 判定する所 |
|---|---|---|---|
| `projectJsonBytes`：共有する project.json | 5MB | 50MB | タブ（読み込んだ時）と Worker（`shareProject`・`snapshot`） |
| `assetBytes`：アセット1つ | 10MB | 50MB | タブ（送る前）と Worker（`putAsset`） |

- 値は `installWorkspaceHub` の `limits`（`HubLimits`）で受ける。Plus Editor は起動設定から渡す（10.13）。渡さなければ既定値。
- 天井は基本設計 11.2 で確かめた1回の保存の量（50MB）。天井を超える値、0 以下、数でない値は、天井か既定値に直し、ログに残す。
- タブは `shareProject`・`snapshot`・`putAsset` に自分の上限を添える。Worker は添えられた上限と天井の小さい方で判定する。設定の違うタブが同じプロジェクトを開いたときは、共有を始めたタブの上限で正本を作り、後から開いたタブは正本の大きさが自分の上限を超えていれば共有しない（JN-06 と同じ扱い）。

### 10.9 編集の権利と入力の門（Q5）

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> waiting: まとまりのどれかの窓が前面
  idle --> catching_up: 前面でないが見えていて、edit ロックが空いていた
  waiting --> idle: 権利を得る前に前面でなくなった（要求を取り消す）
  waiting --> catching_up: edit ロックを得た
  catching_up --> editable: Worker の版まで反映し、まだ前面か見えている（claimEdit・入力を受ける）
  catching_up --> releasing: editable と同じ条件
  editable --> releasing: 前面でない状態が 50ms 続き、どの窓も見えないか、ほかのタブが待っている（入力を止める・ドラッグを終える）
  releasing --> idle: 送り途中の op とアセットの答えが来た（releaseEdit・ロックを放す）
  editable --> reconnecting: Worker を失った（入力を止めて表示する、Q6）
  reconnecting --> catching_up: つなぎ直した
```

状態は `src/types.ts` の `EditGateState`。試作（`spike/www/edit-gate.js`）から変えたのは次の点。

- **前面の判定**：タブと、そのタブが開いた窓（ステージ・コードの別窓）をまとまりとして扱う。まとまりのどれかが `visibilityState === 'visible'` かつ `hasFocus()` なら前面。どの窓にもフォーカスがない状態が 50ms 続いたら、前面でないとする。
- **見えているだけの間**：`hasFocus()` は、ほかの窓やアドレスバーを操作している間のほか、親のページを操作している間の iframe でも偽になる。前面でないことを、ほかのタブが編集中であることとはみなさない。まとまりのどれかの窓が見えていれば、空いているロックを `ifAvailable` で取り、持っている権利は保つ。250ms ごとに、権利がなければ取れるかを試し、あれば `navigator.locks.query()` で待っているタブがないかを見て、いれば放す（前面でなくなった 50ms 後にも一度見る）。前面のタブだけが待ち行列に入るので、見えているだけのタブが前面のタブから権利を取ることはない。
- **開いた窓**：windows の `createBrowserHost` に、開いた窓を知らせる口（`onWindow(listener)`、窓が使えるようになった時と閉じた時）を足す。Plus Editor がこれを `attachWindow` に結線する（10.13）。Desktop のコードの別窓は Electron の窓で、段階2の対象外（10.16）。
- **取得**：前面になったら `navigator.locks.request(edit 名, {signal})`。得たら Worker の版まで反映してから入力を受ける（`catching-up` → `editable`）。
- **解放**：どの窓も見えなくなったか、前面でない間にほかのタブが待っていたら、入力を止め、ドラッグを終え、送り途中の op とアセットの答えを待ってから `releaseEdit` し、ロックを放す。
- **入力の門**：権利がない間（権利が空いていれば、見えているタブはすぐに得る）は、ポインター・キー・ホイール・クリップボード・ドラッグ＆ドロップを、ページに届く前に止める。前面にするためのクリックも止める（10.14 の表示で知らせる）。
- **共有を始めたタブの最初の権利**（0.3.8）：正本を作ったばかりのタブ（`created`）は、ほかに編集中のタブが知られていない。初めての権利を取る間（`waiting`・`catching-up`）も入力を通し、編集を捕捉する。画面が重い間に押したクリックは、この短い間にまとめて届くため、止めると失われる。
  - その間の op は、`editable` になってから送る。権利を得られなければ送らず、正本を読み直して消す。
  - 終わるのは、`editable` になったとき、ロックをほかのタブが持つと分かったとき（ロックの要求の後に `navigator.locks.query()` で確かめる）、どの窓も見えなくなったとき、Worker を失ったとき。その後は、ほかのタブと同じ扱いになる。正本を読み込み直す間は、今までどおり止める。
- **持ち主が応答しないとき**（10.15 の D4）：Worker が持ち主のハートビートの途切れ（3秒）を記録し、前面のタブが5秒以上待っていたら、`steal: true` でロックを取る。持ち主の送り途中の op は失われる。持ち主が戻ったら、版の食い違いを `catchUp` で直す。
- **Worker を失ったとき**：`reconnecting` の間は入力を止め、表示で知らせる（Q6）。つなぎ直したら `catching-up` から入り直す。

### 10.10 Undo（Q8・Q9）

- hub が有効で共有しているとき、Undo と Redo は Worker のバッファで行う。各タブのブロック画面は Undo の履歴を持たない（読み直しのたびに `clearUndo`、反映は `recordUndo = false`）。
- **バッファ**：ターゲットのキーごとと `__project__`。1項目は、Blockly のまとまり1つ、`drag:*` 1つ、または1回の送信。新しい編集で、そのバッファの Redo を空にする。上限は各 1024 項目で、超えたら古い方から捨てる（Q9。固定版の scratch-blocks は上限を守らないので hub が守る）。
- **逆向きの op**：create ↔ delete、change と move と `state`・`monitor`・`setting`・`order` は前後の入れ替え、`spriteAdd` ↔ `spriteDelete`。項目の中は逆順に並べる。Worker が作り、全タブに通常の op として送る。
- **頼み方**：ブロック画面の Undo（Ctrl+Z・右クリックのメニュー・ドラッグの取り消し）は、code-views の新しい口 `undoProvider` を通す。code-views は、口があれば `workspace.undo` をその口に向け、なければ今の動作のまま（10.16）。表示中のターゲットのキーのバッファを使う。
- **Undo できないとき**：対象のブロックやスプライトがもうない（ほかの編集で消えた）ときは、その項目を飛ばさずに捨て、何もしない。段階2は1人の利用者の編集なので、順番は入力の門で保たれる。

### 10.11 ファイルへの保存との関係

- ファイルへの保存は、編集の権利を持つタブから行う（入力の門により、ほかのタブでは保存の操作ができない）。
- 保存の印（`SaveMark`）に、保存した時の正本の版（`version`）を足す。保存を確定したら、Worker は `saved` を送る。各タブは、適用済みの版がその版と等しければ、未保存の印を消す（Plus Editor の `setProjectChanged(false)`、10.13）。
- 同期しているタブどうしでは、段階1の競合（`save-conflict`）を出さない。タブは共有中、`beginSave` に適用済みの版（`appliedVersion`）を添える。Worker は、それが正本の版と等しければ、基点を今の保存の世代とみなす。
- 共有していないタブ（上限を超えた、単独に戻った、`overwrote`）は、段階1と同じ調停を受ける。その保存の印には版を付けない。正本と中身が違うので、共有しているタブは基点を進めず、次の保存で `save-conflict` になる。

### 10.12 Worker の作り直しと復旧

- 変更は IndexedDB に保存してから答え、ほかのタブへ送る（R6）。`applyOps`・`undo`・`putAsset` は `reqId` で二重に適用しない。
- つなぎ直したタブは、段階1の手順（同定の送り直し）の後、`catchUp(key, 適用済みの版)` で追い付く。編集中だったタブは `claimEdit` し直す。
- 作り直しの前に送った op の答えがないときは、同じ `reqId` で送り直す。新しい Worker が `not-editor` と答えたら（まだ `claimEdit` し直していない）、門が `editable` に戻るのを待って同じ `reqId` で送り直す。門が権利を放したら送らない。
- 権利を持たないタブも、つなぎ直した後に1度 `catchUp` する。権利を持っていたタブは門が `catching-up` で追い付くので、重ねない。

### 10.13 Plus Editor の結線（段階2で足すもの）

| 口 | 渡すもの | 用途 |
|---|---|---|
| `installExtensionHost` の `installWorkspaceHub` | 段階1の読み取りに加え、`vmModules`（`loadCostume`・`loadSound`）、`replaceProject(json)`、`setProjectChanged(changed)`、起動設定に上限がある場合のみ `limits`（PE-14） | 正本の読み込み（GUI の復元ポイントと同じく `vm.quit()`・`vm.loadProject`。ファイルのハンドルと題名は変えない）と未保存の印 |
| `attachToWorkspace` | `attachWorkspaceHub({vm, getBlockly, document, isCodeWorkspace})` | code-views でブロック画面を判定し、編集の捕捉・反映と入力の制御を行う |
| windows の `onWindow` | `attachWindow(vm, window)` | 開いた窓をまとまりに入れ、閉じるときに戻り値の関数で外す |
| code-views の `undoProvider` | workspace-hub の `undoProvider(vm)` | Undo を hub に頼む |

- `replaceProject` と `setProjectChanged` は、GUI の action creator を `site/` が渡す（project-folder の `markSaved` と同じ形、`scripts/site/webpack.config.cts`）。文言は持たない。
- Scratch GUI は変えない。

### 10.14 利用者に見えるもの

文言はすべて workspace-hub が持つ（ja・en）。

| 場面 | 表示 | 形 |
|---|---|---|
| ほかのタブが権利を持っていて、権利のないタブが表示されている（並べた別のブラウザーの窓など）。ロックを取れなかったか、譲ったか、取られたときだけ | 「別のタブで編集中です。クリックすると、このタブで編集します」 | ブロック画面とステージの上の薄い帯。前面になったら消す |
| 追い付き・読み込み直しが 300ms を超えた | 「ほかのタブの変更を反映しています…」 | 同じ帯 |
| Worker につなぎ直している | 「接続し直しています。少しの間、編集できません」 | 同じ帯 |
| 後から開いたタブが正本を読み込んだ | 「このプロジェクトは別のタブでも開いています。変更は自動で同期されます」 | workbench の `showNotice`（一度だけ） |
| 作業コピーを戻すか（D2） | 題「保存していない変更」。「保存していない変更が残っています（日時は `ShareAnswer.changedAt`）。変更を戻しますか？」 戻す（既定。Esc・× も同じ）／ファイルの内容で開く | 段階1の競合と同じ family のダイアログ |
| 大きすぎて共有しない | 「このプロジェクトは大きいため、ほかのタブと同期しません」 | `showNotice` |

### 10.15 合意した点（2026-12-15）

| # | 論点 | 推奨 |
|---|---|---|
| D1 | 同期する範囲 | 段階1のキーが同じタブだけ（10.3）。新しいタブで開く操作は入れない |
| D2 | 全タブを閉じた後の作業コピー | 最後の保存より新しい作業コピーが残っていたら、開いた時に戻すかを尋ねる。戻すを既定にする。照合できるのは URL の ID のプロジェクトと、Worker が生きている間のファイル・作品フォルダ。作業コピーは閉じてから7日で消す（Q4） |
| D3 | 権利のないタブの表示 | 10.14 の帯。前面にするための最初のクリックは止める。帯もクリックを止めるのも、ほかのタブが権利を持っているときだけ（10.9） |
| D4 | 持ち主が応答しないとき | 3秒の途切れと5秒の待ちで、自動で取る（10.9） |
| D5 | ほかのパッケージの口 | code-views に `undoProvider`、windows に `onWindow` を足す（10.16）。どちらも口がなければ今の動作 |
| D6 | 大きさの上限 | 既定は project.json 5MB、アセット1つ 10MB。超えたら共有しない。**上限は設定できる**（`limits`、天井 50MB。10.8） |
| D7 | Desktop | 段階2も対象外。S2 の結果で見直す |

### 10.16 ほかのリポジトリ

| リポジトリ | 変更 | 試験 |
|---|---|---|
| `turbowarp-plus-editor-code-views` | `attachTargetUndoHistory` と `createCodeSession` に `undoProvider?: {undo(vm, targetId, redo): Promise<boolean>, canUndo(vm, targetId, redo): boolean}` を足す。口があれば `workspace.undo`・`hasUndoStack`・`hasRedoStack` をそれに向ける | CV-01〜04 |
| `turbowarp-plus-editor-windows` | `createBrowserHost` に `onWindow?: (window: Window) => () => void` を足す。同じオリジンの窓が使えるようになった時に呼び、戻り値を閉じた時に呼ぶ | WN-01〜03 |
| Plus Editor | 版の固定と 10.13 の結線 | PE-09〜13 |

Desktop（Electron）の窓は段階2の対象外（D7）。

### 10.17 既定値と切り戻し

段階2は既定で有効（Q17）。編集の同期だけを止めるときは、Workspace Hub 0.2.5 の固定を維持し、Plus Editor の `site/plus-integration.ts` で次のように段階1の結線に戻す。

1. `plusWorkspaceHub` から `installWorkspaceHub` に渡す引数のうち、`replaceProject`・`setProjectChanged`・`vmModules` を外す。`replaceProject` がないと正本の作成・読み込みを行わない（JN-10）。保存の調停と共有クリップボードの結線は残す。
2. `attachToWorkspace` で `attachWorkspaceHub` と `listenPanelWindows` 経由の `attachWindow` を外す。`attachTargetUndoHistory({vm, getBlockly})` に戻し、タブ内で Undo する。不要になった import と型宣言も外す。
3. ビルドし直す。切り替え前に各作品をファイルに保存し、旧ビルドのタブと別窓をすべて閉じる。新しいビルドで同じ作品を2タブで開き、一方の編集と Undo が他方に届かず、同じファイルへの古い内容の上書きには確認が出ることを確かめる。
4. 再び有効にするときは 10.13 の結線を戻し、同じ手順でビルドとタブの切り替えを行う。段階1の間の変更は作業コピーに反映されない。復元の確認が出たら、どちらを残すかを選ぶ。段階1で保存したファイルを使う場合は「ファイルの内容で開く」を選ぶ。

BR-19 は同じオリジン・同じ URL の ID で段階2 → 段階1 → 段階2と結線を替え、保持期間内の未保存の作業コピーを復元できることを確かめる。ファイルの保存の調停は BR-05、共有クリップボードは BR-08 で確かめる。

0.1.x への版の変更だけでは切り戻せない。0.1.1 は `attachWorkspaceHub`・`attachWindow`・`undoProvider` を公開していない。上記の結線を外したうえで旧版に戻す場合、旧 Worker は DB 版 2 を開けずメモリだけで動く（DB-06）。hub をすべて外す手順は 8.5 を参照。

## 11. 未決の論点の決定

| # | 論点 | 決定 | 根拠 |
|---|---|---|---|
| Q4 | IndexedDB の保持と削除 | 段階1の記録は、開いていない状態で30日（案）。段階2の作業コピーは、閉じてから7日。開いているものは消さない。アセットは参照がなくなったら消す。容量不足のときは古い順に早めに消す。掃除は起動時と閉じた後、1日に1度まで（6.4） | 記録は小さい。作業コピーはファイルの代わりではない（基本設計 7.1）。R4 |
| Q7 | ハートビートの値 | 間隔1秒、答えの時間切れ2秒、タブを失ったと判断するのは30秒。編集中と数えなくなるのは3秒（段階2）。最初の接続は5秒（案）。表示されたらすぐ送り、Worker の `error` ですぐつなぎ直す | R6 の CI で検知 2.1〜2.8秒、基本設計 11.1 の上限3秒に収まる。5秒と `error` は未計測の案 |
| Q9 | Undo の上限、ドラッグのまとめ方 | 各バッファ（スプライトごとと `__project__`）1024項目。固定版の scratch-blocks の `MAX_UNDO` と同じ。超えたら古い方から捨てる。バイト数の上限は #990 で測ってから決める。ドラッグは `startDrag` から `stopDrag` までを1項目にする。`stopDrag` が来ないまま権利を手放すときは、その時点で閉じる | `MAX_UNDO=1024`（`blockly_compressed_vertical.js`）。R4。VM の `startDrag`・`stopDrag`・`postSpriteInfo` |
| Q10 | GUI が直接行う変更の捕捉 | コスチュームの選択：元のターゲットのインスタンスの `setCostume` を包む（読み込み時と `targetsUpdate` のたびに、まだ包んでいないもの）。`vm.runtime.sequencer.activeThread` が `null` で、反映中でないときだけ編集として送る。スプライトの並べ替え：`reorderTarget` を包む。モニター：`runtime.requestUpdateMonitor` を包む案。並べ替えとモニターは段階2の初めに試作で確かめる（S6）。足りなければ口を検討し、別途承認を得る | GUI は `costume-tab.jsx` で `vm.editingTarget.setCostume` を直接呼ぶ。`activeThread` はスレッドの実行中だけ設定され、終わると `null` に戻る（`sequencer.js`）。コンパイルされたスレッドも同じ所で動く。R8 |
| Q11 | `workspaceUpdate` 直後のイベントの抑止 | 試作の方法を使う。`vm.prependListener('workspaceUpdate', …)` で、GUI の聞き手より先に Blockly のまとまりを `rebuild:<番号>` にし、マイクロタスクで外す。同期アダプターは、このまとまりのイベントを送らない。さらに、権利のないタブの変更は送らない（R5） | 読み込みのイベントは同期で作られ、まとまりはその時に決まる。GUI の聞き手の順番に頼らない。試作でこだま0件（R2・R3） |
| Q15 | ブレークポイントの共有 | 共有しない。タブごとに持つ | 止まったブロックを別のタブで消しても、エラーにならない。Undo で同じ ID が戻れば、印もまた効く（R8） |
| Q16 | Desktop の窓が同じ Worker につながるか | **決定（2026-12-08 合意）**：Desktop は段階1の対象外にする（今と同じ動き）。段階2の前にS2 を Desktop のヘッドレスの CI で行う：2つの窓で epoch が同じか、Worker の URL から SharedWorker を作れるか（`file:` のオリジンでは作れないおそれがある）。窓ごとに別の Worker になっても、今より悪くはならない（調停が窓の中だけになる） | R3（Electron 43.9 で1つの窓の中の同期を確認）。Desktop の窓の作り方は未確認 |

## 12. 試作で確かめること

| # | 内容 | 環境 | 段階 |
|---|---|---|---|
| S1 | 済み（2026-12-08）：ハンドルを comlink で SharedWorker に渡せる。Worker で `isSameEntry` が動く。IndexedDB への保存は Chromium 153 で落ちるので使わない（4.1） | Chromium・Electron | 1（実装の前） |
| S2 | Desktop の2つの窓が同じ Worker につながる（Q16） | Electron（ヘッドレスの CI） | 1 |
| S3 | `releaseProxy` の後、答えのない呼び出しが Worker に溜まらない | Node（単体） | 1 |
| S4 | bfcache から戻ったページ（`pageshow` の `persisted`）で、ロックとつなぎ直しが正しく動く | Chromium・Firefox | 1 |
| S5 | 作品フォルダの保存を止めたときの project-folder の表示 | Chromium | 1 |
| S6 | スプライトの並べ替えとモニターの捕捉（Q10、10.5） | Chromium | 2 |
| S7 | ブロックの捕捉を各ターゲットの `blocks.blocklyListen` で行い、ブロック画面とコードの別窓の両方を捉えられるか。`vm.blockListener` は置き換えない（10.5） | Chromium | 2 |
| S8 | `vm.quit()`・`vm.loadProject` で正本を読み込み直したとき、GUI のファイルのハンドル・題名・モニターの配置が保たれ、未保存の印を合わせられるか（10.4・10.13） | Chromium | 2 |

## 13. 段階1のテストケース

置き場所：HC・ST・HL・PS・SA・FS・TR-01〜04・UI・BR は workspace-hub。TR-05〜09 は script-transfer（`test/shared-clipboard.test.mjs`）。PE は Plus Editor（13.10）。workspace-hub の ID のそろいの検査は、ほかのリポジトリの ID を数えない。HC・ST・HL・PS・SA・FS・TR・UI は Node（時計・ロック・ポートは偽物、IndexedDB は fake-indexeddb）。BR はヘッドレスのブラウザー（Chromium・Firefox・WebKit、Electron）。画面を使う試験は含めない（AGENTS.md）。

### 13.1 hub-core（HC）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| HC-01 | 新しいタブ | `hello` | epoch を返す。タブを登録し、タブのロックを1回だけ待つ |
| HC-02 | 登録済みのタブ | 同じ Worker に `hello` をもう一度 | ロックを待ち直さない。生きているタブのまま |
| HC-03 | プロトコルの違うタブ | `hello` | `protocol-mismatch` |
| HC-04 | `hello` していないポート | `openProject` | `not-registered` |
| HC-05 | 登録済み | `heartbeat` | 最後の時刻を更新し、`{epoch, known: true}` |
| HC-06 | 2つのタブが同じプロジェクトを購読 | 片方が `bye` | 合図 `bye` で外す。その購読を `releaseProxy`。残りのタブに `tabs`（1） |
| HC-07 | 登録済み | タブのロックが与えられる（タブの終了） | 合図 `lock` で外す |
| HC-08 | 登録済み | 30秒ハートビートがない | 合図 `silence` で外す。後のハートビートは `known: false` |
| HC-09 | `bye` で外したタブ | ロックの合図も来る | 合図は記録するが、2度は外さない |
| HC-10 | 券を持つタブ | タブを外す | 券が消え、別のタブが `beginSave` できる |
| HC-11 | 材料のない同定 | `openProject` を2回 | 毎回 `created: true`、別のキー、`kind: 'none'` |
| HC-12 | タブ A がファイル F を開いている | タブ B が F の別のハンドル（`isSameEntry` が真）で `openProject` | 同じキー、`baseSaveSeq` は今の版、`otherTabs: 1` |
| HC-13 | ファイルとフォルダの両方を持つ同定 | `openProject` | ファイルで照合する。フォルダだけが一致する記録とは結び付けない |
| HC-14 | URL の ID だけの同定が2つ | 同じ ID で `openProject` | 同じキー |
| HC-15 | Worker の作り直しの後 | `resume` 付きで `openProject` | 前のキーと、`resume` の基点を返す（今の版にしない） |
| HC-16 | 仮のキーで開いたタブ | `updateIdentity('late')` で既存の F に一致 | F のキーへ移り、基点は F の今の版。仮の記録は消え、`rekeyed` を送る |
| HC-17 | 最後の1タブが開いている | `closeProject` | `lastClosedAt` を保存する |
| HC-18 | 基点と版が同じ | 今のファイルへ `beginSave` | 券を返す |
| HC-19 | 別のタブが保存して版が進んだ | 古い基点のタブが `beginSave` | `save-conflict`。`detail` に保存したタブ・時刻・題名・まだ開いているか |
| HC-20 | HC-19 の状態 | `force: true` で `beginSave` | 券を返す |
| HC-21 | 生きている別のタブが券を持つ | `beginSave` | `save-busy`。持ち主が消えた後は券を返す |
| HC-22 | 券を発行してから2分 | 別のタブが `beginSave` | 券を返す（前の券は時間切れ） |
| HC-23 | 券を持つ | `commitSave` | 版を1進め、保存してから答える。ほかの購読者に `saved`。IndexedDB への書き込みが失敗しても、版を進めて成功を返し、ログに残す |
| HC-24 | `commitSave` を適用済み | 同じ `reqId` で送り直す | 版は1しか進まない。前の答えを返す |
| HC-25 | Worker の作り直しで券がない | `commitSave`（基点が今の版） | 記録する |
| HC-26 | 券がなく、基点が古い | `commitSave` | `overwroteNewer` 付きで記録し、`saved` を送る |
| HC-27 | 保存先がダウンロード | `beginSave`・`commitSave` | 調べない。券は `null`。何も記録しない |
| HC-28 | 保存先が、どのタブも開いていない別のファイル G | `beginSave`・`commitSave` | 調べない。G のプロジェクトを作って版を進める。タブのプロジェクトの版は変えない |
| HC-29 | 保存先が、別のタブが開いているファイル G | `beginSave` | `target-open-elsewhere` |
| HC-30 | 券を持つ | `abortSave` | 券が消える。版は変わらない |
| HC-31 | 購読済み | 同じプロジェクトをもう一度 `subscribe` | 前の聞き手を `releaseProxy` し、新しい方だけに送る |
| HC-32 | 購読済み | `unsubscribe` | `releaseProxy` し、以後送らない |
| HC-33 | 聞き手の1つが拒否する | `commitSave` | ほかの聞き手には届き、答えも返る |
| HC-34 | 答えを返さない聞き手 | `commitSave` | 聞き手を待たずに答える |
| HC-35 | 転送の記録がある | より新しい `transferPut` | 保存し、ほかのタブの聞き手に送る |
| HC-36 | 転送の記録がある | より古い `time` の `transferPut` | 記録を替えない |
| HC-37 | — | 上限を超える `transferPut` | `too-large` |
| HC-38 | 転送を保存した後に Worker を作り直す | `transferGet` | IndexedDB から返す |
| HC-39 | `transferPut` を適用済み | 同じ `reqId` で送り直す | 二重に送らない |
| HC-40 | — | 始める・止める | Worker のロック（`worker:<epoch>`）を始めてから止めるまで持ち、`hello` で `workerLock: true` を返す |
| HC-41 | 2つのタブが同じ URL の作品 | A が初めてファイルに保存 | キーは変わらない。同じファイルを後から開いたタブも同じキー |
| HC-42 | A だけが F を開いている | G に別名で保存 | キーは変わらない。G を開いたタブは同じキー、F を開いたタブは別のキー |
| HC-43 | A と B が F を開いている | A が G に別名で保存 | A だけが別のキーへ移る。F のキーは残る |
| HC-44 | HC-42 の書き込みの間に B が F を開く | A が確定 | 保存は G のプロジェクトに記録し、A だけが移る |

### 13.2 保存層（ST）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| ST-01 | DB がない | 開く | 版1のストアと索引、`meta.schema` ができる |
| ST-02 | — | `ProjectRecordV1` を書いて読む | `seen` と同定を含めて同じ値 |
| ST-03 | メモリの記録がハンドルを持つ | 記録を書いて読む | 書いた記録にハンドルは入らない。種類と版は保つ（S1） |
| ST-04 | 同じプロジェクトへの書き込みが3つ続く | 書き込む | 呼んだ順に書かれる |
| ST-05 | `QuotaExceededError` が出る | 書き込む | 掃除して1度やり直す。だめなら `storage-quota` |
| ST-06 | 開いている DB | 別の接続が版を上げる（`versionchange`） | 接続を閉じ、メモリだけで動く。`persistent: false` |
| ST-07 | DB の版が知らない新しい版 | 開く | `VersionError` を捕まえ、メモリだけで動く |
| ST-08 | IndexedDB が開けない | Worker を始める | メモリだけで動き、`hello` が `persistent: false` |
| ST-09 | 31日開いていない記録と、開いている古い記録 | 掃除 | 前者だけ消す |
| ST-10 | 今日すでに掃除した | 起動とプロジェクトを閉じる | 掃除しない |
| ST-11 | 知らない `v` の記録 | 読む | 落ちずに記録し、その記録を使わない |

### 13.3 hub-link（HL）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| HL-01 | `SharedWorker` がない | 始める | `alone('no-shared-worker')`。ロックを取らない |
| HL-02 | `navigator.locks` がない | 始める | `alone('no-web-locks')` |
| HL-03 | Worker が答えない | 始める | 5秒で `alone('first-connect-timeout')`。再試行しない |
| HL-04 | プロトコルが違う | 始める | `alone('protocol-mismatch')` |
| HL-05 | — | 始める | タブのロックを `hello` より先に取る |
| HL-06 | つながっている | 時間を進める | 1秒ごとに送り、一度に1つだけ |
| HL-07 | Worker が答えなくなる | 2秒たつ | `reconnecting('no-answer')` |
| HL-08 | — | 違う epoch の答え | `reconnecting('new-worker')` |
| HL-09 | — | `known: false` の答え | `reconnecting('forgotten')` |
| HL-10 | — | Worker の `error` イベント | すぐ `reconnecting('worker-error')` |
| HL-11 | つなぎ直した後 | 古いポートから遅れた答えが来る | 無視する。2度目のつなぎ直しは起きない |
| HL-12 | 隠れていた | `visibilitychange` で表示 | すぐハートビートを送る |
| HL-13 | 答えのない `commitSave` | Worker を失い、つなぎ直す | 同じ `reqId` で1回送り直す |
| HL-14 | 開いたプロジェクトと購読がある | つなぎ直す | `hello` → `openProject(resume)` → 購読 → 転送の写しの順 |
| HL-15 | — | `pagehide` | `bye` を送り、待たない |
| HL-16 | bfcache から戻る | `pageshow`（`persisted`） | `reconnecting('pageshow')` から接続し直す |
| HL-17 | つながっている | `dispose` | 購読を外し、プロジェクトを閉じ、時計を止め、ロックを放す |
| HL-18 | 利用側がスプレッド呼び出しを `.apply` に変換したタブ側（Babel の IE 11 向けなど） | 始めて、転送を購読する | つながったままで、`transferSubscribe` が届く（Comlink の remote にスプレッドで呼ばない） |
| HL-19 | Worker のロックを持つ Worker（`workerLock: true`） | Worker がロックを放す（終わる） | ハートビートを待たずに `reconnecting('worker-gone')`、すぐ接続し直す |
| HL-20 | `worker-gone` でつなぎ直す | 新しいポートが `hello` に答えない（閉じかけの Worker） | 250ms であきらめて次のポートを作る（500ms・1秒、その後は `answerTimeoutMs`） |
| HL-21 | 仮のキーで開いたタブ | `updateIdentity('late')` で既存の作品へ移り、`rekeyed` が答えより先に届く | 移った先のキーになり、基点は答えの `baseSaveSeq`（仮の 0 のままにしない） |

### 13.4 project-session（PS）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| PS-01 | GUI がファイル F を開いた | `PROJECT_LOADED` | 読み取りから同定を作り、`loadSeq` を1進めて `openProject` |
| PS-02 | プロジェクト ID が `'0'` か `null` | `PROJECT_LOADED` | URL の ID を送らない |
| PS-03 | 読み込みの後でハンドルが設定される | GUI の状態の変化 | `updateIdentity('late')` |
| PS-04 | 開いているプロジェクト | 言語を替える（口を外して付け直す） | 閉じず、開き直さず、基点を変えない |
| PS-05 | 開いているプロジェクト | 別のプロジェクトを読み込む | 前を閉じ、新しい方を開く |
| PS-06 | 同じファイルを開く別のタブ | 別のタブが保存（`saved`） | 写しの版が進み、このタブは古いと分かる |
| PS-07 | — | `rekeyed` を受ける | 記録のキーを替える |
| PS-08 | プロジェクトを開く答えを待っている | フォルダかファイルのハンドルが新しく現れる | 開いた直後に `updateIdentity` を `late` で送る。次の GUI の変化を待たない |

### 13.5 保存の調停（SA）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| SA-01 | 単独のタブ | `withSaveArbitration(inner)` を呼ぶ | `inner` と同じ結果（`undefined` も `undefined` のまま） |
| SA-02 | つながっている、`inner` が `undefined` を返す | 準備 | 返した `serialize` が GUI の `serialize` を呼ぶ |
| SA-03 | つながっている、`inner` がある | 準備、`assertCurrent`、`commit` | `inner` の各メソッドを呼び、`commit` で `commitSave` を送る |
| SA-04 | `save-conflict` | 準備 | ダイアログ。「保存しない」で `AbortError`。`inner` を呼ばない |
| SA-05 | `save-conflict` | 「上書きして保存」 | `force: true` でやり直し、保存が進む |
| SA-06 | `save-busy` | 準備 | 知らせて `AbortError` |
| SA-07 | 準備の後に別のタブが確定 | `assertCurrent` | `AbortError` を投げ、「保存をやめました」を出す |
| SA-08 | つなぎ直しが3秒を超える | 準備 | 調停せずに `inner` の結果で進む。記録を残す |
| SA-09 | 4つ目の引数がない | 準備 | GUI のハンドルがあれば今のファイル、なければダウンロードとみなす |
| SA-10 | 名前を付けて保存（新しいファイル G） | 確定し、GUI がハンドルを G に替える | G に記録し、`updateIdentity('saved-as')` で G へ移る。基点はその版 |
| SA-11 | 書き込みが失敗する | 次の保存 | 前の券を置き換えて始まる |
| SA-12 | hub が `storage-failed` を返す | 準備 | 調停せずに進む |
| SA-13 | ダウンロード | 準備と確定 | 競合を調べず、何も記録しない |
| SA-14 | 初めての保存・別名保存・今のファイルへの保存 | 確定 | `commitSave` の題名は、違うファイルへの保存ならファイル名から作り（100文字まで）、今のファイルなら GUI の題名のまま |

### 13.6 作品フォルダの保存（FS）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| FS-01 | フォルダの同定がない | `saveWithLock(save)` | そのまま `inner(save)` |
| FS-02 | 別のタブが同じフォルダに新しく保存した | 保存 | ダイアログ。「保存しない」で `save` を呼ばない |
| FS-03 | 保存が `status: 'saved'` | 保存 | `commitSave` |
| FS-04 | 保存が `status: 'unchanged'` | 保存 | `abortSave`。版は変わらない |
| FS-05 | — | 保存 | `inner`（Git の排他）の中で `save` が走る |
| FS-06 | `save` が投げる | 保存 | `abortSave` し、同じ例外を投げる |

### 13.7 転送（TR）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| TR-01 | 単独のタブ | `sharedScriptClipboard(document)` | `undefined` |
| TR-02 | つながっている | `put` | `transferPut` を送り、`latest()` がすぐ新しい値 |
| TR-03 | 別のタブが `put` | 購読で受ける | `latest()` が新しい値 |
| TR-04 | つなぎ直す、今の経路の方が新しい | 写しをそろえる | 今の経路の値を hub に送る。hub の方が新しければ写しを替える |
| TR-05 | script-transfer に `sharedClipboard`（`available()` が真） | コピー | hub と、localStorage・BroadcastChannel の両方に書く |
| TR-06 | 同上 | 貼り付け・`peek` | hub の写しと今の経路の新しい方 |
| TR-07 | `sharedClipboard` なし | 0.3.1 の既存の試験 | すべて通る |
| TR-08 | `projectTransfer` がある | コピー・貼り付け | `sharedClipboard` を使わない |
| TR-09 | localStorage への書き込みが容量で失敗する大きなスクリプト | コピー | hub で別のタブに届く |

### 13.8 ダイアログ（UI）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| UI-01 | ja と en | 競合のダイアログを出す | パッケージの文言。保存したタブの題名と時刻が入る |
| UI-02 | — | Esc・× | 「保存しない」と同じ |
| UI-03 | 待ちカーソルの中 | ダイアログを出す | 待ちカーソルを外して出す |
| UI-04 | 作品フォルダの保存 | 競合・別のタブで開いている・保存中・保存をやめたの文言 | ja・en とも「作品フォルダ」（project folder）と言い、「ファイル」と言わない。題名・時刻・ボタンは同じ |
| UI-05 | workbench と windows がない | 通知と待ちカーソルを渡す。省略して競合を発生させる | 指定した表示を使う。省略時もログ、確認と警告が動く |

### 13.9 ブラウザーでの統合（BR、ヘッドレス）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| BR-01 | 同じオリジンの2つのタブ | 始める | 同じ epoch（Chromium・Firefox・WebKit・Electron の1つの窓の中） |
| BR-02 | 2つのタブ | 1つを閉じる | `bye` かロックの早い方で検知（5.3。Firefox は `bye` が届かないことがあり、WebKit はロックが先に来ることがある）。ロックでも検知（Chromium・Firefox） |
| BR-03 | 2つのタブ | 1つをクラッシュさせる | ロックで検知（ローカルの Chromium。CI の headless shell では起きない） |
| BR-04 | 2つのタブ、記録あり | 試験の口で Worker を止める | 3秒以内につなぎ直し、キーと版が保たれる |
| BR-05 | 2つのタブが同じファイル（OPFS のハンドルで代える）を開く | A が保存し、B が保存する | B に競合（S1 が前提、Chromium） |
| BR-06 | WebKit の2つのタブ | 1つを閉じる | 残ったタブが必要ならつなぎ直し、状態が食い違わない |
| BR-07 | `SharedWorker` を消したページ | 開く・保存・転送 | 単独のタブで今と同じに動く |
| BR-08 | 2つのタブ | A でスクリプトをコピーし、B で貼り付け | 届く。`SharedWorker` がないときも今の経路で届く |
| BR-09 | 裏のタブのハートビートを止める（模し） | 30秒の後に戻す | `forgotten` でつなぎ直し、記録が戻る |
| BR-10 | Chromium・Electron。2つのタブが同じファイルを開いている | Worker を作り直し、2つのタブがつなぎ直した後で、3つ目のタブが同じファイルを開く | 3つのタブが同じキーになる。ハンドルはつなぎ直したタブから戻る（S1） |

### 13.10 Plus Editor（PE、最小限）

| ID | 前提 | 操作 | 結果 | 確かめ方 |
|---|---|---|---|---|
| PE-01 | ビルド | 出力を調べる | 固定した版の `hub-worker.js` が決まった場所にある | Plus Editor のビルドと公開（公開サイトの `static/workspace-hub/<版>/hub-worker.js`） |
| PE-02 | `createPlusIntegration` | `installExtensionHost` | `installWorkspaceHub` を呼び、`dispose` が両方を外す | `test/plus-integration.test.ts` |
| PE-03 | gui-integration | `prepareProjectSb3Save` を読む | `withSaveArbitration` で包んだもの | 型検査 |
| PE-04 | project-folder の結線 | `saveWithLock` | `withFolderSaveArbitration` で包んだもの | 型検査 |
| PE-05 | `scriptTransfer.attach` | 呼ぶ | `sharedClipboard` を渡す。Desktop では `projectTransfer` も今どおり | 型検査 |
| PE-06 | hub を渡さない統合 | 既存の試験 | 単独のタブとして今と同じに通る | `test/plus-integration.test.ts` |
| PE-07 | `site/` | `feature-ownership.test.ts` | 日本語の文字列がない | `test/package/feature-ownership.test.ts` |
| PE-08 | `connect-project-save.cts` | 変換した GUI のコード | 上書き・名前を付けて保存・ダウンロードで、4つ目の引数に保存先を渡す | `test/project-tools/host.test.cts` |

Plus Editor は版の固定と結線だけを持ち、機能の試験を置かない（turbowarp-plus-editor#741）。そのため PE は ID 付きの試験を足さず、上の「確かめ方」で確かめる。

合計：HC 40、ST 11、HL 20、PS 7、SA 13、FS 6、TR 9、UI 4、BR 10、PE 8。**128件**。

## 14. 根拠の一覧

基本設計 13章と同じ。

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
| R8 | [報告8：再生とデバッグ](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7455932835) |
| 結論 | [検証の結論](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987#issuecomment-7499016007) |
| 合意 | [基本設計の合意](https://github.com/kubohiroya/turbowarp-plus-editor/issues/988#issuecomment-7499283816) |

## 15. 段階2のテストケース

置き場所と環境：

- CN・UB・AS・DB・EG・JN・SV・RC・SU は workspace-hub の Node の試験（段階1と同じ偽物の時計・ロック・ポート、fake-indexeddb）。
- CP・RP は、実際の scratch-vm と scratch-blocks が要るので、workspace-hub のヘッドレスのブラウザーの試験（Chromium）で行う。VM と Blockly は Plus Editor が固定する版を試験のページに読み込む。
- BR-11〜19 と PF-04・05 は、段階1の BR と同じヘッドレスのブラウザー（Chromium・Firefox・WebKit。ファイルのハンドルを使う項目は Chromium）。
- CV は code-views、WN は windows、PE は Plus Editor（15.14）。workspace-hub の ID のそろいの検査は、これらを数えない。
- 前面の切り替えは、段階1の試作と同じく `visibilityState`・`hasFocus()`・`focus`・`blur`・`visibilitychange` を模して行う。画面を使う試験は含めない（AGENTS.md）。

### 15.1 正本（CN）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| CN-01 | 正本のないプロジェクト | `shareProject` | 正本にし、版 0 と、並び順のターゲットのキーを返す |
| CN-02 | 正本があるプロジェクト | 別のタブが `shareProject` | 正本を替えない。今の正本・版・キーを返す |
| CN-03 | 版 n | `applyOps`（`baseVersion` n） | 版 n+1。保存してから答え、ほかの購読者に `ops` を送る。送ったタブには送らない |
| CN-04 | 同じ `reqId` を2回 | `applyOps` | 1回だけ適用し、2回目は同じ版を答える |
| CN-05 | 編集の権利を記録していないタブ | `applyOps` | `not-editor`。適用しない |
| CN-06 | 版 n、記録は n-3 から | `catchUp(n-2)` | `log` で n-1 と n のまとまり |
| CN-07 | 記録がスナップショットで切り詰められた | `catchUp`（範囲の外） | `reload` で正本・キー・その後のまとまり |
| CN-08 | 版 n | `snapshot`（版 n） | 採用し、n 以前の記録を切り詰める |
| CN-09 | 版 n+1 | 遅れた `snapshot`（版 n） | 採用しない（`taken: false`） |
| CN-10 | `spriteAdd`（キー `s:<タブ>:1`） | 適用 | 正本の並びとキーの表に加わる。`spriteDelete` で外れる |
| CN-11 | `order` | 適用 | キーの並びが替わる。キーそのものは変わらない |
| CN-12 | 短い形の入力の値を含む project.json | `shareProject` | 送られた ID のまま保つ（タブが ID 付きのブロックに書き換えて送る） |
| CN-13 | 誰も購読していないプロジェクト | 最後のタブが閉じる | メモリから外し、IndexedDB に残す。次の `openProject` で読み直す |
| CN-14 | 上限を超える project.json | `shareProject` | `too-large`。正本を作らない |
| CN-15 | タブが上限 1MB を添える／天井を超える 80MB を添える | 2MB の `shareProject` | 1MB では `too-large`。80MB は天井 50MB として扱い、受ける |

### 15.2 Undo のバッファ（UB）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| UB-01 | スプライト A に3まとまり | `undo(A)` | 最後のまとまりの逆向きの op を、項目の中で逆順に、全タブへ送る。Redo に移る |
| UB-02 | UB-01 の後 | `undo(A, redo)` | やり直す op を送る |
| UB-03 | Redo がある | A に新しい編集 | A の Redo を空にする。B の Redo は残る |
| UB-04 | A と `__project__` に項目 | `undo(__project__)` | `spriteAdd` の逆（`spriteDelete`）だけを戻す。A は変わらない |
| UB-05 | — | create・delete・change・move・var_*・`state`・`monitor`・`setting`・`order` の各 op | 逆向きが仕様どおり（10.10）。2回逆にすると元の op |
| UB-06 | 1024項目 | もう1つ積む | 最も古い項目を捨て、1024 のまま |
| UB-07 | `drag:*` のまとまりの op 3つ | 積む | 1項目になる |
| UB-08 | まとまりのない送信 | 積む | 1回の送信が1項目 |
| UB-09 | 戻す対象のブロックがもうない | `undo` | 項目を捨て、`applied: false`。ほかの項目は残る |
| UB-10 | 同じ `reqId` の `undo` を2回 | 送り直し | 1回だけ戻す |

### 15.3 アセット（AS）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| AS-01 | Worker にない md5ext と、ある md5ext | `missingAssets` | ないものだけを返す |
| AS-02 | — | `putAsset` を同じ md5ext で2回 | 1つだけ持つ |
| AS-03 | — | `getAsset` | ArrayBuffer で返す。Blob は使わない |
| AS-04 | どの正本からも指されないアセット | 掃除 | 消す。指されているものは残す |
| AS-05 | 上限を超えるアセット | `putAsset` | `too-large` |
| AS-07 | タブが上限 20MB を添える | 15MB の `putAsset` | 受ける。上限を添えないときは既定の 10MB で `too-large` |
| AS-06 | 2つのプロジェクトが同じアセットを使う | 片方の作業コピーを消す | アセットは残る |

### 15.4 永続化（DB）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| DB-01 | DB 版 1（段階1の記録あり） | 段階2の Worker が開く | 版 2 に上げる。段階1の記録はそのまま読める |
| DB-02 | 記録の `v` が 1 | 読む | 版 2 の形にして書き戻す |
| DB-03 | 正本・op・Undo・アセット | 書いて Worker を作り直す | 読み直して同じ |
| DB-04 | 閉じてから7日たった作業コピー | 掃除 | 正本・op・Undo を消す。開いているものは消さない |
| DB-05 | 容量不足 | `applyOps` | 掃除して1度だけやり直す。だめなら `storage-quota`、タブは単独に戻る |
| DB-06 | 段階1の Worker（DB 版 1 しか知らない） | 版 2 の DB を開く | `VersionError` でメモリだけで動く（切り戻し、10.17） |

### 15.5 捕捉（CP、ブラウザー）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| CP-01 | 編集の権利あり | ブロックを作る・消す・値を変える・動かす | create・delete・change・move を送る。元の値（`oldValue`・`oldParentId`…・`oldXml`）が入る |
| CP-02 | 編集の権利あり | ターゲットを切り替える（`workspaceUpdate`） | 読み直しのイベントを1件も送らない |
| CP-03 | 反映中（`remote:*`） | 届いた op を再生する | こだまを送らない |
| CP-04 | 権利なし | VM にブロックの変更が起きる | 送らない |
| CP-05 | — | 変数の作成・改名・削除 | `var_*` を送る。ローカルはそのスプライト、グローバルはステージ |
| CP-06 | — | `renameSprite`・`postSpriteInfo`（x・y・向き・大きさ・表示・回転方法） | `state` の前後 |
| CP-07 | — | `startDrag`・`postSpriteInfo`×n・`stopDrag` | `drag:*` のまとまりで1回。重なり順の差分を含む |
| CP-08 | 実行していない | コスチュームを選ぶ（`setCostume`） | `state`（`currentCostume`） |
| CP-09 | スレッドの実行中 | `setCostume` | 送らない |
| CP-10 | — | コスチュームの追加・複製・削除・改名・並べ替え・画像の編集 | `state`（`costumes`）。新しいアセットを op より先に送る |
| CP-11 | — | 音の追加・複製・削除・改名・並べ替え・編集 | `state`（`sounds`） |
| CP-12 | — | `shareCostumeToTarget`・`shareSoundToTarget` | 受け取ったターゲットの `state` |
| CP-13 | — | スプライトの追加・複製・削除 | `spriteAdd`・`spriteDelete`（スプライト全体、ID の最適化なし、`s:<タブ>:<番号>`） |
| CP-14 | — | `reorderTarget` | `order` |
| CP-15 | — | モニターを動かす・隠す・モードを変える。値だけを更新する | 前の3つは `monitor`。値だけの更新は送らない |
| CP-16 | — | フレームレート・補間・実行の設定・ステージの大きさ | `setting`。ターボと高画質ペンは送らない |
| CP-17 | 実行していない／実行中 | スライダーで変数の値を変える | どちらも `state`（`values`）を送る（Scratch 方式） |
| CP-18 | 1つのマイクロタスクで3つの変更 | — | 1回の `applyOps` |
| CP-19 | 前の `applyOps` の答えがまだない | 次の変更 | 答えの後に送る（直列） |
| CP-20 | コードの別窓（code-views）がある | 別窓でブロックを変える | 送る（S7） |
| CP-21 | 編集の権利をまだ得ていない | スプライトを複製し、権利を得た後でその中を編集する | 権利を得た時に `spriteAdd` を1回送り、後の編集も送る |
| CP-22 | 編集の権利をまだ得ていない | スプライトの追加を始め、権利を得た後に終わる | `spriteAdd` を1回送る |
| CP-23 | ステージを画面の広さに合わせている | 表示の寸法を変える。作品としての寸法を変える | 前は何も送らない（ずれるモニターも）。後は作品としての寸法を `setting` で送る |
| CP-24 | Workbench が `setStageSettings` を足した VM | 「ステージ」設定を適用し、もう一度同じ内容で適用する | 設定の全体を1件の `setting` で送る。寸法は別に送らない。同じ内容では何も送らない |
| CP-25 | 実行中のブロックがある | ブロックがステージの寸法を変える。その後で人が変える | ブロックの分は何も送らず、作品としての寸法も変えない。人の分は、作品としての前の寸法とともに送る |
| CP-26 | 待ってから寸法を変えるブロック（タイマー、通信） | スクリプトの処理の外で変える。その後で人が入力欄で変える | ブロックの分は何も送らない。人の分は、作品としての前の寸法とともに送る |
| CP-27 | 複数 VM に復元と選択の制御を先に登録 | 追加失敗、切断、再接続と編集 | ドラッグ・追加・素材編集を各1回だけ記録し、相手の操作を送らず、解除時に既存の制御とリスナー数を保つ |

workbench をビルド済みの場合は `WORKBENCH_ROOT` にそのパッケージのディレクトリを指定すると、CP-27 は実装を組み合わせて確認する。未指定時は呼び出しをそのまま通すラッパーで確認する。

### 15.6 反映（RP、ブラウザー）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| RP-01 | 表示中のターゲット | ブロックの op を受ける | ブロック画面と VM が送り手と一致。ブロック画面の Undo 履歴は増えない |
| RP-02 | 表示していないターゲット | ブロックの op を受ける | VM に反映。切り替えると表示される |
| RP-03 | — | 変数の改名・削除の op | 一致。こだまを送らない（落とし穴1） |
| RP-04 | — | `spriteAdd` | 追加され、表示中のスプライトは元のまま。変数は新しいスプライトにできる（落とし穴2） |
| RP-05 | Worker にしかないアセット | コスチュームを足す op | 先にアセットを受け取って読み込む |
| RP-06 | — | `state`・`order`・`monitor`・`setting` | VM に反映。包んだメソッドは送らない |
| RP-07 | 版が飛んだ | op を受ける | `catchUp` で追い付いてから反映 |
| RP-08 | 3000ブロックのプロジェクト | 1件の op | 反映の p95 が 16ms 以下 |
| RP-09 | 反映の後、静かに 100ms | 編集の権利あり | スナップショットを送る。権利がなければ送らない |
| RP-10 | コードの別窓がある | op を受ける | `refreshExternalBlockViews` で別窓に知らせる |
| RP-12 | 「ステージ」設定のない作品 | 送り手が設定を適用し、取り消しと同じ値（寸法だけ）にする | 受け手の VM と保存する作品にも設定が入る。その後は2つとも設定のない元の寸法に戻る |
| RP-11 | ブロック画面が code-views の `attachCodeWorkspace` でつながる（`vm.blockListener` ではなく自前のリスナー。`isCodeWorkspace` を渡す） | 表示中のターゲットのブロックの op を受ける | 読み直しなしにブロック画面へ反映され、VM も送り手と一致 |

### 15.7 編集の権利と入力の門（EG）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| EG-01 | 前面でない | 前面になる | `waiting` → ロック → `catching-up` → Worker の版まで反映 → `claimEdit` → `editable` |
| EG-02 | `editable` | 見えなくなる | すぐ入力を止め、ドラッグを終える。送り途中の答えを待ってから `releaseEdit`、ロックを放す |
| EG-03 | `waiting` | ロックを得る前に前面でなくなる | 要求を取り消して `idle` |
| EG-04 | `catching-up` | 見えなくなる | `editable` にならずに放す |
| EG-05 | タブと別窓 | 別窓へフォーカスを移す | 50ms の猶予の間に別窓が前面になり、権利を手放さない |
| EG-06 | 別窓が前面 | 別窓が閉じる | まとまりから外す。どの窓も見えていなければ放す |
| EG-07 | ほかのタブが権利を持つ | ポインター・キー・ホイール・クリップボード・ドラッグ＆ドロップ | ページに届かない（タブと別窓の両方） |
| EG-08 | ほかのタブが権利を持つ | 前面にするためのクリック | 止める。権利を得た後の次のクリックは届く |
| EG-09 | A が `editable`、送り途中の op あり | B が前面になる | B は A の op の答えと反映を待ってから入力を受ける |
| EG-10 | 持ち主のハートビートが3秒途切れ、B が5秒待った | — | B が `steal` で取る。持ち主が戻ると `catchUp` で合わせる |
| EG-11 | `editable` | Worker を失う | `reconnecting` で入力を止める。つなぎ直したら `catching-up` から |
| EG-12 | 権利を持つタブが閉じる・クラッシュ | — | ロックが放され、待っているタブが得る |
| EG-13 | 1つのタブだけ | フォーカスなしで見えている | 空いている権利を得て、最初のクリックから届く |
| EG-14 | `editable` | フォーカスだけを失い、後で見えなくなる | 待つタブがなければ保ち、見えなくなったら放す |
| EG-15 | 並べた2つのタブ | 片方にフォーカスを移し、後で隠す | 前面のタブが得る。もう片方は `heldElsewhere` になり、空いたら得る |
| EG-16 | 空いたロックを試している | 前面になる | ロックの要求は1つだけが残る |
| EG-17 | 正本を作ったタブ。ロックは空いている | 初めての権利を取る間に入力する | 届く。正本を読み込み直す間は止める。権利を一度放した後は、次の権利を得るまで止める |
| EG-18 | 正本を作ったタブ。ほかのタブがロックを持つ | 初めての権利を取る | 持たれていると分かった時点で入力を止める（前面のときと、見えているだけのとき） |

### 15.8 共有の始まり（JN）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| JN-01 | 正本がない | プロジェクトを読み込む | `shareProject` で送る。アセットは Worker にないものだけ |
| JN-02 | ほかのタブが同じキーを開いている | 読み込む | 自分の内容を捨て、正本を `replaceProject` で読み込み直す。未保存の印を正本に合わせる |
| JN-03 | 開いているタブがなく、最後の保存より新しい作業コピーがある | URL の ID のプロジェクトを読み込む | 戻すかを尋ねる。戻すと正本を読み込み直す |
| JN-04 | JN-03 | 「ファイルの内容で開く」 | 作業コピーを捨て、読み込んだ内容で最初のタブになる |
| JN-05 | 作業コピーが最後の保存と同じ | 読み込む | 尋ねずに、読み込んだ内容で始める |
| JN-06 | 上限を超える | 読み込む | 共有しない。段階1の調停だけ。一度だけ知らせる |
| JN-13 | `limits` に 0・負の数・数でない値・天井を超える値 | 始める | 既定値か天井に直し、ログに残す |
| JN-14 | 上限の違う2つのタブ。正本は A の上限で作られ、B の上限を超える | B が読み込む | B は共有しない（JN-06 と同じ） |
| JN-15 | `vm.loadProject` がまだ終わらず、書き出しが `PROJECT_BUSY` で断られる | 始める | 終わるまで待ち、その時の内容で共有する。ほかの誤りなら共有しない |
| JN-16 | JN-15 で待っている | 別のプロジェクトを読み込む・終わる | 待つのをやめる。前のプロジェクトは共有しない |
| JN-17 | 前のプロジェクトを閉じるのを待っている | 始めたプロジェクトに `rekeyed` が届く | 落とさず、移った先のプロジェクトに参加する |
| JN-18 | 設定（フレームレート、上限なしのクローンなど）を変えた VM | 正本を書き出し、既定値の VM で読み込む | 設定が正本に添えられ、読み込んだ VM に戻る。設定のない古い正本では何も変えない |
| JN-19 | 正本の作品情報が、初めて保存する前のもの | 保存したファイルを別のタブで開く | 正本を読み込んでも、開いたファイルの作品情報（題名など）を保つ |
| JN-20 | ステージを画面の広さに合わせている VM | 正本を書き出し、別の VM で読み込む | 正本には作品としての寸法が入る。同じ作品を別の広さに合わせているタブの寸法は変えない |
| JN-21 | 「ステージ」設定のある VM | 正本を書き出す | 設定は `extensionStorage` だけに入り、`meta` には添えない |
| JN-07 | 共有中 | `rekeyed`（名前を付けて保存で別のプロジェクトと一致） | 移った先の正本に合わせる |
| JN-08 | 共有中 | 別のプロジェクトを読み込む | 前のプロジェクトの購読と権利を放し、新しいプロジェクトで JN-01〜06 |
| JN-09 | SharedWorker がない | 読み込む | 共有しない。今と同じ単独のタブ |
| JN-10 | `replaceProject` がない（Plus Editor が渡さない） | 後から開いたタブ | 共有しない。段階1の動き |
| JN-11 | 正本の読み込み直しの途中 | 入力 | 止める（`catching-up`） |
| JN-12 | IE 11 向けに変換したタブ側のコード | 共有・op・Undo | 段階2の RPC が壊れない（HL-18 と同じ形） |

### 15.9 保存（SV）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| SV-01 | 2つのタブが共有中、A が保存 | 確定 | 保存の印に版が入る。B は適用済みの版が同じなら未保存の印を消す |
| SV-02 | SV-01 の後 | A が編集し、B に移って B が保存 | 競合にしない |
| SV-03 | 共有していないタブ（大きすぎる） | 保存 | 段階1と同じ調停（競合あり） |
| SV-04 | A の保存の後に B へ届いた op | B の未保存の印 | 印を付けたまま（版が保存より新しい） |
| SV-05 | 共有中 | 作品フォルダの保存 | SV-01・02 と同じ |

### 15.10 復旧（RC）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| RC-01 | 共有中の2つのタブ | Worker を作り直す | 2つとも `catchUp` で追い付き、編集中のタブは `claimEdit` し直す |
| RC-02 | `applyOps` を保存する前に Worker が止まる | 送り直す | 1回だけ適用 |
| RC-03 | 保存した後、答える前に止まる | 送り直す | 適用済みとして同じ版を答える |
| RC-04 | 裏のタブが止まっている間にスナップショットで切り詰められた | 戻る | `reload` で読み込み直し、一致 |
| RC-05 | `putAsset` の途中で止まる | 送り直す | 1つだけ持つ |
| RC-06 | `undo` の途中で止まる | 送り直す | 1回だけ戻す |

### 15.11 表示（SU）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| SU-01 | ja と en | 帯の3つの状態 | パッケージの文言 |
| SU-02 | 追い付きが 300ms より短い | — | 帯を出さない |
| SU-03 | 帯が出ている | 前面になり `editable` | 帯を消す |
| SU-04 | 作業コピーの確認 | Esc・× で閉じる | 既定の「戻す」と同じ（変更を失わない側） |
| SU-05 | 後から開いたタブ | 正本を読み込んだ | 知らせを一度だけ出す |
| SU-06 | 大きすぎて共有しない | 読み込む | 知らせを一度だけ出す |
| SU-07 | 権利なし | ほかのタブが持つと分かる前と後 | 分かったときだけ帯を出す |

### 15.12 ブラウザーでの統合（BR、ヘッドレス）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| BR-11 | 同じ URL の ID の2つのタブ | A でブロック・変数・コスチューム・スプライトを変える | B の VM が A と一致 |
| BR-12 | BR-11 | B を前面にして Undo を3回、A で Redo | 両方が一致し、期待した状態 |
| BR-13 | A が大きなコスチュームを送っている間 | B を前面にする | B が入力を受ける時には、そのコスチュームが反映済み |
| BR-14 | 2つのタブ | Worker を止める | 3秒以内につなぎ直し、続けた編集と Undo が一致 |
| BR-15 | 2つのタブ | すべて閉じて、URL の ID で開き直す | 作業コピーを戻すかを尋ね、戻すと閉じる前と一致 |
| BR-16 | Chromium。2つのタブが同じファイル（OPFS のハンドル） | A が編集して保存、B が保存 | 競合にしない。ファイルは同じ内容 |
| BR-17 | `SharedWorker` を消したページ | 開く・編集・保存 | 今と同じ単独のタブ |
| BR-18 | 権利のないタブ | クリック・キー | ページに届かない（模した前面の切り替え） |
| BR-19 | 段階2で編集して閉じた作品 | 同じ URL の ID を段階1の結線で開いて編集し、閉じて段階2に戻す | 段階1でも hub に登録される。復元の確認は段階2に戻したときだけ出て、元の作業コピーを復元できる |
| BR-20 | フォーカスなしで見えているタブが1つ、次に2つ | 片方を前面にし、後で隠す | 1つなら帯を出さず編集できる。2つなら権利のない方だけに帯を出し、前面のタブに譲る |
| BR-21 | 2つのタブ。どちらも編集の権利をまだ得ていない | A でスプライトを複製し、A を前面にしてその中を編集し、Undo する | スプライトと編集が B にも届き、Undo は両方に効く。スプライトは残る |
| BR-22 | A で設定を変え、スナップショットが採られた | 同じ作品を B で開く | B の設定も A と同じ |
| BR-23 | 2つのタブが同じ URL の作品 | A が初めてファイルに保存し、C が同じファイルを開く | 3つのタブのキーが同じで、どのタブの編集もほかの2つに届く（Chromium） |
| BR-24 | 2つのタブが F を開いている | A が G に別名で保存し、C が G を開く | A と C、B の2組に分かれ、編集は組の中だけに届く（Chromium） |
| BR-25 | A が F、B が G を開いている | A が G に上書きし、B が編集して保存 | A は自分の内容のまま。B には、保存された題名（G）を示す競合のダイアログが出る（Chromium） |
| BR-26 | 共有を始めた A が、権利のロックを待っている | A でクリックし、ブロックを足す。その後に権利を得て、B を開く | クリックは届き、ブロックは B にもある |

### 15.13 性能（PF）

| ID | 内容 | 上限 |
|---|---|---|
| PF-04 | 別のタブへの op の配信 | p95 16ms（基本設計 11.1） |
| PF-05 | 編集の権利の受け渡し（送り途中の op がないとき） | 100ms |

### 15.14 ほかのリポジトリ（CV・WN・PE）

| ID | 置き場所 | 前提 | 操作 | 結果 | 確かめ方 |
|---|---|---|---|---|---|
| CV-01 | code-views | `undoProvider` あり | Ctrl+Z・メニューの Undo | 口の `undo(vm, targetId, false)` を呼ぶ。Blockly の履歴は使わない | `test/target-undo-history.test.ts` |
| CV-02 | code-views | `undoProvider` あり | `hasUndoStack`・`hasRedoStack` | 口の `canUndo` の答え | `test/target-undo-history.test.ts` |
| CV-03 | code-views | `undoProvider` なし | Undo | 今と同じ | `test/target-undo-history.test.ts`・`test/code-session.test.ts` |
| CV-04 | code-views | コードの別窓、`undoProvider` あり | 別窓での Undo | 口を呼ぶ | `test/code-session.test.ts` |
| WN-01 | windows | `onWindow` あり | 窓を開く | 準備ができた時に窓を渡す | `test/browser-host.test.ts` |
| WN-02 | windows | WN-01 | 窓を閉じる | 戻り値を1回呼ぶ | `test/browser-host.test.ts` |
| WN-03 | windows | `onWindow` なし | 窓を開く・閉じる | 今と同じ | `test/browser-host.test.ts` |
| PE-09 | Plus Editor | — | `installExtensionHost` | `replaceProject`・`setProjectChanged`・`vmModules` を渡す | 型検査と、ヘッドレスの E2E |
| PE-10 | Plus Editor | — | `attachToWorkspace` | `attachWorkspaceHub` を呼び、`dispose` で外す | 型検査と、ヘッドレスの E2E |
| PE-11 | Plus Editor | — | 別窓の結線 | `onWindow` を `attachWindow` につなぐ | 型検査と、ヘッドレスの E2E（別窓） |
| PE-12 | Plus Editor | — | code-views の結線 | `undoProvider` を渡す | 型検査と、ヘッドレスの E2E（Undo） |
| PE-13 | Plus Editor | — | `site/` | 日本語の文字列がない（feature-ownership） | `test/package/feature-ownership.test.ts` |
| PE-14 | Plus Editor | 起動設定に上限がある／ない | `installExtensionHost` | 設定の値を `limits` に渡す。ないときは渡さない | 対象外。Plus Editor の起動設定に上限の項目がなく、`limits` を渡さない（既定の上限を使う） |

PE は 13.10 と同じく、Plus Editor に ID 付きの試験を足さない（turbowarp-plus-editor#741）。ヘッドレスの E2E は、ローカルで組んだ Plus Editor を Playwright で開いて確かめる（記録は turbowarp-plus-editor#991）。

合計：CN 15、UB 10、AS 7、DB 6、CP 20、RP 10、EG 12、JN 14、SV 5、RC 6、SU 6、BR 8、PF 2、CV 4、WN 3、PE 6。**134件**。

## 16. 共同編集の部屋

2〜5人がそれぞれのブラウザーで1つの作品をいっしょに作る（[turbowarp-plus-editor#1073](https://github.com/kubohiroya/turbowarp-plus-editor/issues/1073)）。1人が**ホスト**、ほかの人が**参加者**（4人まで、`ROOM_PEOPLE`）になる。1人が何枚のタブを開いてもよい。段階2の共有はそれぞれの人の中でそのまま働き、参加者の hub は、それぞれ1本の線でホストの hub とだけつながる。参加者どうしはつながらない。

### 16.1 分担

- 部屋・担当・命令・作品の受け渡し・待ちと結果の表示は、このパッケージが持つ。
- 線（WebRTC）、相手とつなぐ画面、担当の画面は `turbowarp-plus-editor-co-creation` が持つ。つなぐ側は、文字列を順番どおりに運び、中身を知らない。
- 2つの間の口は `coCreationRoom(vm)`（`src/link/room-port.ts`）だけ。作品ごとに1つで、作品を開き直したら取り直す。
- 部屋を作る `host()` か、作品を受け取る `receive()` を呼ぶまで、編集の経路は段階2と同じ。

| ファイル（`src/`） | 動く場所 | 責務 |
|---|---|---|
| `worker/room.ts` | Worker | 部屋の状態、担当、送り箱、ホストが命令の結果を決める `HostView` |
| `link/room-port.ts` | タブ | つなぐ側に渡す口 |
| `link/co-creation.ts` | タブ | 部屋の状態の写し、接続役のタブの橋渡し、担当の受け渡し、終える操作 |
| `link/join.ts` | タブ | 途中からの参加 |
| `link/commands.ts` | タブ | VM と Blockly の呼び出しを、ホストへの命令に替える |
| `link/target-lock.ts` | タブ | 担当でないターゲットの編集を止める |
| `ui/command-status.ts` | タブ | 命令の待ちと結果の表示 |

### 16.2 操作の経路

| 経路 | 対象 | 流れ |
|---|---|---|
| 編集 | 担当のターゲットの中だけで済む操作（ブロック、位置、絵、音、値） | 手元ですぐに実行し、結果をホストへ送る。書く人は担当の1人だけなので、ぶつからない |
| 命令 | 作品全体で1つのもの（スプライトの追加・複製・削除・改名・並び・重なり順、設定、モニター、全部のスプライト用の変数の改名・削除、それらを元に戻す操作） | 手元では何もせず、ホストに頼む。ホストが順番と結果を決め、頼んだタブも含む全部のタブが同じ順に実行する |

- 変数・リスト・メッセージは、名前をホストに確保してもらってから作る。
- 担当は、ホストの答えが届いてから移る。
- 改名や削除を知らずに書かれたブロックは、ホストが新しい名前に直すか、変数を戻す（変数の値は戻らない）。
- 線が切れている間、参加者は担当のターゲットの編集だけができる。ホストはすべてできる。編集は送り箱に残り、つながると番号の続きから届く。
- ホストの送り箱と番号は全員で1つ。参加者の編集も、ホストがこの順に入れて、ほかの参加者へ中継する（書いた人には返さない）。だから全員が同じ順に見る。その人に関係のない番号は、中身のない知らせ（`none`）で埋める。受け取りの確認は人ごとで、全員が受け取ったものから捨てる。
- 元に戻せるのは自分の編集だけで、同じターゲットを相手が後から変えていれば、それより前へは戻さない。
- 重なり順は、部屋にいる間は元に戻す対象にしない。

### 16.3 参加と終わり

- 参加者は、ホストの今の作品と、手元にない絵や音だけを受け取る。その間もホストは編集を続けられる。
- 参加者の作品は上書きしない。編集した作品や、ファイル・フォルダーとつながった作品には入れない（`unsaved`）。先に新しい作品を開く。
- 人は `RoomPerson`（`host`・`guest`・`guest2`〜`guest4`）で呼ぶ。参加者は、空いている最初の場所に入る。5人いれば断る（`full`）。
- 線が切れた人の場所と担当は、ホストが外すまで残る。ページを開き直して部屋を失った人も、同じブラウザーから戻れば、前の場所と担当を続ける。見分けるのは、`localStorage` の `tw-plus-workspace-hub:who` に置くでたらめな ID で、ホストにだけ伝える。
- 参加を頼むときに、手順の版（`JOIN_VERSION`）を伝える。0.3.x の参加者とホストは、0.4.0 と組めない。
- ホストが終えると、全員が終わる。送り残しを届けてから、それぞれの手元に作品が残る。線がない人は待たない。
- 参加者が抜けるか、ホストが外す（`remove`）と、その人だけが終わる。その人の担当は空きになり、ほかの人は続ける。外した人の、まだ届いていない編集は入れない。最後の1人が抜けると、部屋が終わる。

### 16.4 分かっている制限

- 部屋の状態は Worker のメモリだけにある。Worker が終わると、作品は残るが部屋は終わる。
- コメントと、拡張機能の追加は、相手に届かない。
- ホストを含めて5人まで。
- ホストが抜けると、全員が終わる。ほかの人がホストを引き継ぐことはできない。
- 切れたまま戻らない人がいる間は、その人に送るものがホストの Worker のメモリにたまる。外せば捨てる。
- 受ける側は、相手から届いた編集が相手の担当のものかを確かめ直さない。相手は、目の前でつないだ人だけを想定している。知らない人とつなぐ使い方を足す前に、確かめる処理が要る。

### 16.5 切り戻し

Plus Editor でつなぐ側のパッケージの結線を外せば、部屋は作られず、段階2だけの動きになる。0.2.x に戻す場合は、共同編集を終えて作品を保存してから戻す。部屋で作られた op（`roster`・`refs`）を 0.2.x は知らないので、保存していない作業コピーの重なり順や名前がずれることがある。

### 16.6 テストケース

RM・CS は Node の試験。CO・LK は Chromium のヘッドレスの試験。RO は Chromium・Firefox・WebKit で行う。人ごとにブラウザーのコンテキストを分け、線は遅れのある中継で代える。WebRTC と QR コードの試験は `turbowarp-plus-editor-co-creation` にある。

#### 部屋（RM）

| ID | 前提・操作 | 結果 |
|---|---|---|
| RM-01 | 相手の複数の変更より前の版をもとにした編集 | 受ける |
| RM-02 | 担当でないターゲットの編集、作品全体を変える編集 | 断る |
| RM-03 | 同じ知らせが2度届く・途中が抜ける | 2度目は飛ばす。抜けた所で待つ |
| RM-04 | 2人が同じスプライトの担当を頼む | ホストの答えが、どちらにも同じ担当を伝える |
| RM-05 | 参加者の命令 | ホストが1度だけ決め、全員への op として返る |
| RM-06 | 参加者の命令、線がない | 参加者だけでは何も変えない。線がなければ断る |
| RM-07 | 改名を知らずに書かれたブロック | 新しい名前に直す。知って書いたものは直さない |
| RM-08 | 変数の名前の確保 | 先に頼んだ人のために、作るまで取っておく |
| RM-09 | 参加者の頼んだ「元に戻す」と、ホストの同じものへの変更 | 断る（`other-newer`） |
| RM-10 | `create` の op が使う変数 | ブロックごとに分かる（入れ子、エスケープした ID も） |
| RM-11 | 全部のスプライト用の変数の改名・削除 | 相手のブロックが使っていなければ、誰でもできる |
| RM-12 | 途中からの参加 | 今の作品を受け取って続ける。自分の作業がある作品には入れない |
| RM-13 | 相手の担当を頼む | 渡す・断る・取り下げるまで、頼んだ人を覚える |
| RM-15 | 「ステージ」設定と寸法を互いに変える | 前の値は最後の値になる。相手が後から寸法を変えたら、設定の取り消しは断る |
| RM-14 | 終える | 残りを届けてから2人とも終わる。線がなければすぐ終わる。その参加者は次の部屋に合わない |
| RM-16 | 参加者が続けて来る | 4人まで、それぞれの場所に入る。5人目は断る |
| RM-17 | 3人以上での参加者の編集 | ほかの参加者へホストの順に届き、本人には返らない。受け取りの確認は人ごと |
| RM-18 | 参加者から参加者へ担当を渡す・頼む | 渡る。頼むのを終えられるのは、頼んだ人と担当の人だけ |
| RM-19 | 1人が抜ける・外す | その人の担当だけが空き、ほかの人は続く。最後の1人が抜けると終わる |
| RM-20 | 部屋を失った参加者が戻る | 同じブラウザーなら、前の場所と担当。違えば、別の場所 |
| RM-21 | 3人以上でホストが終える | つながっている人の返事だけを待つ |
| RM-22 | 5つの hub で、線が止まったり進んだりしながら120回編集する | 全員の内容と担当が同じ。同じ編集は1度だけ |
| RM-23 | 外された人の返事 | 受け取りの確認とどちらが先でも、すぐに終わる |

#### 待ちと結果の表示（CS）

| ID | 前提・操作 | 結果 |
|---|---|---|
| CS-01 | 待ちが短い・長い | 短ければ何も出さず、次にカーソルと薄いタイル、次に文。終わればすべて消える |
| CS-02 | 重なる待ちと、切れた線 | 最後までカーソルは1つ。切れたら外し、つながったら戻す |
| CS-03 | 絵や音を送る | その間だけ、進捗バーに割合が出る |
| CS-04 | 結果 | 断りは理由つきで、参加者の改名と削除は成功も、スナックバーで知らせる |
| CS-05 | 言語 | 日本語と英語を混ぜない。文言の抜けがない |

#### 2人での編集（CO）

| ID | 前提・操作 | 結果 |
|---|---|---|
| CO-01 | 2人が2枚ずつのタブで、別のスプライトを同時に編集する | 4枚とも同じになる |
| CO-02 | 相手の絵が届く間に、自分のスプライトを改名・移動し、絵を足す | どちらも残る |
| CO-03 | 同時にスプライトを足す | 同じスプライトが同じ順に並び、作った人の担当になる |
| CO-04 | 設定と並び順を同時に変える | ホストに後から届いた方に、全員がそろう |
| CO-05 | 編集中に線が切れ、接続役のタブが替わる | 抜けも重なりもなく続く |
| CO-06 | スプライトを渡す | 送り途中の編集が先に届き、新しい担当が続ける |
| CO-07 | 相手の重い絵を反映している間の自分の編集 | 残る |
| CO-08 | 相手がスプライトを足す | 作業中のブロック画面を作り直さない |
| CO-09 | 同じ名前のスプライトを同時に足し、同じ名前に改名する | 名前は1つずつで、全員同じ |
| CO-10 | 同時に足す・複製・前に出す・消す | 重なり順が全員同じ |
| CO-11 | 元に戻す | 自分の編集だけを、相手の編集の手前まで戻す |
| CO-12 | 作品全体のものを元に戻す | 消したスプライトは戻る。相手が後で変えた設定はそのまま |
| CO-13 | 作品全体のものを変える | ホストが決めるまで、どこも変わらない。線がなければ変わらない |
| CO-14 | 同じ名前の変数を同時に作る | 1つだけできて、もう1人に知らせる |
| CO-15 | 改名の間に、相手が古い名前のブロックを書く | 全員のブロックが新しい名前になる |
| CO-16 | 参加者が全部のスプライト用の変数を改名・削除する | ホストの決めたとおりになる |
| CO-17 | 変数を消す間に、相手が使い始める | 全員に残る |
| CO-18 | 自分だけの変数を使うブロックを、ステージや別のスプライトへ渡す | 変数も届き、名前は1つずつ |
| CO-19 | 参加者が待つ間 | カーソル・タイル・文が出る。2度押しは1つになり、結果をスナックバーで知らせる |
| CO-20 | 返事の前に変えて戻す、線を切る | 最後の値が残る。切れたことを知らせ、つながれば続く |
| CO-21 | 足したスプライトを続けて表示する | それぞれの変数が混ざらない |
| CO-22 | ここにない変数を使うブロックを貼り付ける | ホストが1度だけ作る |
| CO-23 | 尋ねずに同じ名前の変数を同時に作る | ホストが片方に別の名前を付ける |
| CO-24 | ステージを自分のウインドウの広さに合わせる | 尋ねずにすぐ変わる。相手のステージの寸法とモニターは変わらない |
| CO-25 | 参加者が「ステージ」設定を適用する | 4枚のタブとも同じ設定になり、どのタブの保存にも入る。取り消すと4枚とも元に戻る |
| CO-26 | 参加者のブロックがステージの寸法を変える（待ってから変えるものも） | 尋ねずにすぐ変わり、ほかの3枚は変わらない。その後で人が作品の寸法に戻すと、表示も戻る |
| CO-27 | 5人がスプライトを足し、同時に編集する | 全員が同じになる |

#### 担当でないターゲット（LK）

| ID | 前提・操作 | 結果 |
|---|---|---|
| LK-01 | 相手のスプライトのブロック画面 | ドラッグ・入力欄・キー・メニュー・ブロックの一覧から編集できない |
| LK-02 | 同上でブロックを押す | 実行でき、結果はこのタブにとどまる |
| LK-03 | 見ている間に相手がブロックを作る | 実行できる。自分の担当になれば編集できる |
| LK-04 | 値を入力している間に渡す | 入力した値が残る |
| LK-05 | ブロック画面の外（名前・位置・絵・削除・ステージでのドラッグ） | 変えられない |
| LK-06 | コードの別窓 | 表示中のスプライトではなく、その窓のスプライトで決まる |
| LK-07 | 止め方をすり抜けた編集 | 送らず、全員と同じ内容に戻る |
| LK-08 | 全員と同じ内容に戻る時に、別のスプライトを選んでいる | 選んだスプライトを表示し続ける |

#### つなぐ側に渡す口（RO）

| ID | 前提・操作 | 結果 |
|---|---|---|
| RO-01 | 中継の線 | `coCreationRoom` の口だけで、参加者がホストの作品を受け取り、2人で編集し、終える |
