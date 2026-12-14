# 詳細設計

- 対象：[turbowarp-plus-editor#989](https://github.com/kubohiroya/turbowarp-plus-editor/issues/989)（エピック [#992](https://github.com/kubohiroya/turbowarp-plus-editor/issues/992)）
- 前段：[基本設計](basic-design.ja.md)（#988、2026-12-07 合意）。本書の「基本設計 n章」はこの文書の章を指す。
- 状態：段階1を実装とテストを書ける粒度で定める。2026-12-08 に次の3点を合意した：保存の競合のダイアログは「保存しない」（既定）と「上書きして保存」の2択にする（4.5）、保存の口に4つ目の引数で保存先を渡す（4.4）、Desktop は段階1の対象外にする（Q16）。段階2は、段階1の形を縛らない範囲で書き、段階1の実装の後で見直す。段階3は保留（Q12）。
- 型の下書き：`src/types.ts`（本書と同時に作る。comlink の API・op・永続化の記録・エラーの型を持つ）。
- 根拠：[#987 の検証](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987) の報告（R番号、一覧は末尾）、[docs/feasibility.ja.md](feasibility.ja.md)、`spike/` の試作。family パッケージの口の名前と形は、Plus Editor が固定している版の `node_modules` で確かめた。

## 1. 範囲

| 段階 | 本書での扱い | 中身 |
|---|---|---|
| 1 | すべて決める | 登録簿、タブの生存、保存の調停、hub の永続化、スクリプト転送の Worker の経路、Plus Editor の結線 |
| 2 | 形だけ決める。段階1の後で見直す | op の形式、編集の権利、Undo、正本、アセット |
| 3 | 書かない | 保留（Q12） |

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
| `link/sync-adapter.ts`・`link/edit-gate.ts`・`worker/canon.ts` | 両方 | 段階2 | 2 |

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
| `late` | 読み込みの後、最初の保存の前 | 新しい材料で照合し直す。一致したプロジェクトがあれば、そのキーへ移り、基点（`baseSaveSeq`）はその時点の版にする。仮のキーの記録は消し、`rekeyed` を送る |
| `saved-as` | 保存を確定した直後（4.4） | 保存を記録したプロジェクト（`recordKey`）へ移る。基点はその保存の版 |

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
| 別のファイルで、ほかのタブが開いていない | 調べない | そのファイルのプロジェクト（なければ作る）。GUI がハンドルを替えたら `saved-as` で移る |
| 別のファイルで、ほかのタブが開いている | `target-open-elsewhere` | — |
| ダウンロード | 調べない | 記録しない（ダウンロード先は追えない） |
| 作品フォルダ | 4.6 | このプロジェクト |

- `assertCurrent` は GUI から同期で呼ばれる。RPC はできないので、購読で受けた `saved` の写しで判定する。別のタブの確定から写しが届くまでの間（R1 で配信 p95 1.1ms）は判定できないが、その間は `save-busy` が守る（ほかのタブは券を持てない）。
- 券（ticket）は、確定・中止・同じタブの次の `beginSave`・タブの終了・`saveTicketTtlMs`（既定2分、案）のどれかで消える。書き込みに失敗すると `commit` は呼ばれないので、時間切れが要る。
- `commitSave` は、券が見つからなくても記録する（Worker が作り直された場合）。基点が今の版と同じなら普通に記録する。古ければ、`overwroteNewer` の印を付けて記録し、`saved` を送る。書き込みはもう済んでいるので、記録しないとファイルと hub が食い違う。
- `commitSave` は、IndexedDB への書き込みが失敗しても `storage-*` を返さない。記録を Worker のメモリに持ち、ログに残して成功を返す。ファイルはもう保存済みで、失敗を返すと「保存できなかった」と誤解させるため。メモリの版で、Worker が生きている間の競合は正しく検知できる。Worker が作り直されたときは、つなぎ直したタブが `resume` で版を送り直す。すべてのタブを閉じた後は、記録が1つ前の版のまま残ることがある。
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

## 10. 段階2（段階1の後で見直す）

### 10.1 op の形式

型は `src/types.ts` の `Op`・`OpBatch`・`AppliedBatch`。形は試作（`tab.html`・`non-block.js`）のもの。

**イベントから op への変換**

| 発生源 | 捉え方 | op | 対象のキー | Undo のバッファ |
|---|---|---|---|---|
| ブロック画面の create・delete・change・move | ブロック画面の変更の聞き手。UI・ドラッグ中のイベント、`remote:`・`rebuild:` のまとまりは送らない。`toJson()` に、Undo に要る元の値（`oldValue`、`oldParentId`・`oldInputName`・`oldCoordinate`、`oldXml`）を足す | `create` など | 表示中のターゲット | 同じ |
| 変数の作成・削除・改名 | 同じ。再生したものは「来るはずのイベント」として捨てる（feasibility の落とし穴1） | `var_*` | ローカルは表示中、グローバルはステージ | 同じ |
| 名前・位置・向き・大きさ・表示・ドラッグ可否・回転方法、コスチュームと音の追加・改名・削除・並べ替え・複製、変数の値 | VM の公開メソッドをこの VM のインスタンスで包み、前後の差分を取る | `state` | 変わった各ターゲット | 同じ |
| ステージ上のドラッグ | `startDrag` から `stopDrag` までを1つにする。途中の `postSpriteInfo` は送らない。ドラッグの始めの `goToFront` の重なり順も含める（Q9） | `state`（まとまり `drag:<タブ>:<番号>`） | そのスプライト | 同じ |
| コスチュームの選択 | Q10 | `state`（`currentCostume`） | そのターゲット | 同じ |
| スプライトの追加・複製・削除 | 公開メソッドを包む。スプライト全体を `vm.toJSON(id, {allowOptimization: false})` で書き出す | `spriteAdd`・`spriteDelete` | 新しいキー `s:<タブ>:<番号>` | `__project__` |
| スプライトの並べ替え（リスト） | `reorderTarget` を包む。試作になかった | 未定（S6） | — | `__project__` |
| モニターの位置・表示 | Q10 | 未定（S6） | — | — |
| プロジェクトの設定 | `setting` | `setting` | `__project__` | `__project__` |

**op から VM への反映**

1. まとまりの版が、適用済みの版以下なら飛ばす。間が抜けていれば `catchUp` で追い付く。
2. 各 op を「編集の結果だけの値」の追跡に通す（試作 `edited-state.js`）。
3. `setting` はプロジェクトの設定を替える。
4. `state`・`spriteAdd`・`spriteDelete` は VM に直接反映する。包んだメソッドに捉えさせない印を立てる。足りないアセットは先に hub から受け取る。`addSprite` の後は、ブロック画面の読み込みのイベントが出切ってから（`setTimeout` 0 を2回）元の表示に戻す（落とし穴2）。
5. 表示中のターゲットのブロックと変数は、`Blockly.Events.fromJson(e, ws).run(true)` で再生する。まとまりは `remote:<版>`、`recordUndo = false`（R2・訂正）。
6. 表示していないターゲットは、`target.blocks.blocklyListen(e)` または変数のメソッドで VM に反映する。表示に切り替えると GUI が描き直す。
7. 適用済みの版を進め、静かになって100ms 後にスナップショットを送る（落とし穴3）。

**まとめる単位と時**

- 1つのマイクロタスクの間に出た op を、1回の `applyOps` にまとめる（試作の `queueMicrotask(flush)`）。
- タブの送信は直列にする。前の答えが来てから次を送る。順番を保つため。
- アセットは、それを使う op より先に送る。
- 1回の大きさの上限は、#990 の計測で決める。

### 10.2 編集の権利（Q5）

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> waiting: まとまりのどれかの窓が表示・フォーカス
  waiting --> idle: 権利を得る前に前面でなくなった（要求を取り消す）
  waiting --> catching_up: edit ロックを得た
  catching_up --> editable: hub の版まで反映し、まだ前面（claimEdit・入力を受ける）
  catching_up --> releasing: 前面でなくなった
  editable --> releasing: 50ms 後もどの窓も前面でない（入力を止める・ドラッグを終える）
  releasing --> idle: 送り途中の変更の答えが来た（releaseEdit・ロックを放す）
  editable --> reconnecting: hub を失った（入力を止めて表示する、Q6）
  reconnecting --> catching_up: つなぎ直した
```

- 取得：前面になったら `navigator.locks.request(edit 名, {signal})`。
- 解放：送り途中の変更（アセットの送信を含む）の答えを待ってから放す（R5）。
- タブが消えたとき：ブラウザーがロックを放し、待っているタブが得る。hub はハートビートが3秒途切れた編集中のタブを、編集中と数えなくなる（R6）。
- 強制取得（`steal`）：案として、hub が持ち主を「途切れた」と報告し、かつ5秒以上待ったときだけ行う。持ち主が生きていれば、送り途中の変更が失われるおそれがある。段階2で見直す。

### 10.3 Undo（Q8・Q9）

- hub が有効なとき、hub のバッファを正とする（Q8）。各タブのブロック画面は `recordUndo = false`。
- code-views の `attachTargetUndoHistory` は、今は口を持たない（`{vm, getBlockly, onError}`）。段階2で、code-views に「Undo を外に頼む口」を足す（例：`undoProvider: {undo(targetId, redo): Promise<boolean>}`）。口がなければ今の動作のまま。
- 上限と、ドラッグのまとめ方は Q9（11章）。

### 10.4 段階1で決めておくこと

段階2を妨げないために、段階1の時点で次を固める。

- プロジェクトのキー（`ProjectKey`）と同定。段階2の「同じプロジェクト」はこのキーで決める。
- ポートごとの API、`hello`、プロトコル番号。段階2は API を足すだけにする。
- `seen`（依頼番号）をプロジェクトの記録に持つ。段階2の `applyOps` も使う。
- `ProjectEvent` を種類付きの和にする。段階2で `ops`・`editor` を足す。
- DB の版と `v` 付きの記録。段階2は版2への移行で足す。
- 接続の状態（`LinkState`）に `reconnecting` を持つ。段階2の表示と入力の停止が使う。
- `installWorkspaceHub` の引数に、段階2で `vmModules` を足せる形にしておく。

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
| S6 | スプライトの並べ替えとモニターの捕捉（Q10） | Chromium | 2 |

## 13. 段階1のテストケース

置き場所：HC・ST・HL・PS・SA・FS・TR-01〜04・UI・BR は workspace-hub。TR-05〜09 は script-transfer。PE は Plus Editor。HC・ST・HL・PS・SA・FS・TR・UI は Node（時計・ロック・ポートは偽物、IndexedDB は fake-indexeddb）。BR はヘッドレスのブラウザー（Chromium・Firefox・WebKit、Electron）。画面を使う試験は含めない（AGENTS.md）。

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

### 13.9 ブラウザーでの統合（BR、ヘッドレス）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| BR-01 | 同じオリジンの2つのタブ | 始める | 同じ epoch（Chromium・Firefox・WebKit・Electron の1つの窓の中） |
| BR-02 | 2つのタブ | 1つを閉じる | `bye` で検知（Chromium・WebKit）。Firefox は `bye` かロックの早い方で検知（`bye` が届かないことがある）。ロックでも検知（Chromium・Firefox） |
| BR-03 | 2つのタブ | 1つをクラッシュさせる | ロックで検知（ローカルの Chromium。CI の headless shell では起きない） |
| BR-04 | 2つのタブ、記録あり | 試験の口で Worker を止める | 3秒以内につなぎ直し、キーと版が保たれる |
| BR-05 | 2つのタブが同じファイル（OPFS のハンドルで代える）を開く | A が保存し、B が保存する | B に競合（S1 が前提、Chromium） |
| BR-06 | WebKit の2つのタブ | 1つを閉じる | 残ったタブが必要ならつなぎ直し、状態が食い違わない |
| BR-07 | `SharedWorker` を消したページ | 開く・保存・転送 | 単独のタブで今と同じに動く |
| BR-08 | 2つのタブ | A でスクリプトをコピーし、B で貼り付け | 届く。`SharedWorker` がないときも今の経路で届く |
| BR-09 | 裏のタブのハートビートを止める（模し） | 30秒の後に戻す | `forgotten` でつなぎ直し、記録が戻る |
| BR-10 | Chromium・Electron。2つのタブが同じファイルを開いている | Worker を作り直し、2つのタブがつなぎ直した後で、3つ目のタブが同じファイルを開く | 3つのタブが同じキーになる。ハンドルはつなぎ直したタブから戻る（S1） |

### 13.10 Plus Editor（PE、最小限）

| ID | 前提 | 操作 | 結果 |
|---|---|---|---|
| PE-01 | ビルド | 出力を調べる | 固定した版の `hub-worker.js` が決まった場所にある |
| PE-02 | `createPlusIntegration` | `installExtensionHost` | `installWorkspaceHub` を呼び、`dispose` が両方を外す |
| PE-03 | gui-integration | `prepareProjectSb3Save` を読む | `withSaveArbitration` で包んだもの |
| PE-04 | project-folder の結線 | `saveWithLock` | `withFolderSaveArbitration` で包んだもの |
| PE-05 | `scriptTransfer.attach` | 呼ぶ | `sharedClipboard` を渡す。Desktop では `projectTransfer` も今どおり |
| PE-06 | hub を渡さない統合 | 既存の試験 | 単独のタブとして今と同じに通る |
| PE-07 | `site/` | `feature-ownership.test.ts` | 日本語の文字列がない |
| PE-08 | `connect-project-save.cts` | 変換した GUI のコード | 上書き・名前を付けて保存・ダウンロードで、4つ目の引数に保存先を渡す |

合計：HC 40、ST 11、HL 20、PS 7、SA 13、FS 6、TR 9、UI 3、BR 10、PE 8。**127件**。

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
