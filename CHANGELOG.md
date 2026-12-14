# Changelog

## 0.1.2 - 未公開

- `release.yml` が npm の公開済みの版と照合するとき、アーカイブの shasum が違っても、展開したファイルが同じなら通す。手で公開した 0.1.0 の再実行が、圧縮の違いだけで失敗していた（#12）。
- 段階2の型と、まだ `NotImplementedError` を投げるだけの雛形を含む（#15）。段階1の振る舞いは変わらない。

## 0.1.1 - 2026-12-14

- タブ側が Comlink の remote をスプレッド呼び出しで呼ばないようにした（`Reflect.apply`）。利用側の Babel（IE 11 向け）がスプレッドを `.apply` に変えると、Comlink は `apply` という名前の呼び出しとして引数を配列1つで送るため、`Comlink.proxy` の関数を複製できず、スクリプトのクリップボードの購読で DataCloneError になり、タブが単独で動いていた。Plus Editor のビルドで見つかった（turbowarp-plus-editor#1020）。
- 試験 HL-18 を足した：同じ書き換えをかけたタブ側が、つながったまま転送を購読できる。
- Worker の終了を Web Locks で検知するようにした。Worker は自分のロック（`tw-plus-workspace-hub:worker:<epoch>`）を終わるまで持ち、`hello` の答えの `workerLock` で知らせる。タブはそのロックを待ち、得たらすぐにつなぎ直す（`reconnecting('worker-gone')`）。これまではハートビートの時間切れでしか気づけず、つなぎ直しが上限の3秒を超えることがあった（BR-04 が Firefox の CI で失敗）。ロックを持たない Worker では、これまでどおりハートビートで検知する。試験 HC-40・HL-19 を足した。
- `worker-gone` のつなぎ直しでは、`hello` を待つ時間を 250ms から段階的に延ばす。Firefox は、閉じた直後の `new SharedWorker()` を閉じかけの Worker につなぐことがあり、答えを2秒待っていた。試験 HL-20 を足した。

## 0.1.0 - 2026-12-08

- 段階1を実装した（turbowarp-plus-editor#991）。SharedWorker の hub（`dist/hub-worker.js`）が、開いているプロジェクトの登録簿と、保存の記録（IndexedDB `tw-plus-workspace-hub`）を持つ。
- 保存の調停：`withSaveArbitration`・`withFolderSaveArbitration` が保存の前に hub へ尋ね、ほかのタブが後から同じプロジェクトを保存していれば、上書きの確認を出す。保存先のファイルをほかのタブが開いているときも確かめる。
- スクリプトのクリップボードの共有：`sharedScriptClipboard` が、`turbowarp-script-transfer` の `sharedClipboard` の口を返す。
- タブの生存は、別れの知らせ・Web Locks・ハートビートの3つで調べる。Worker が止まったときは、つなぎ直してプロジェクトのキーと保存の基準を戻す。
- SharedWorker・Web Locks がない、最初の答えが来ない、プロトコルが違う、hub がエラーを投げた、のときは、今と同じ単独のタブで動く。
- ダイアログの文言（日本語・英語）を持つ。ダイアログは、あれば `turbowarp-plus-editor-windows` と `turbowarp-plus-editor-workbench` を使う。
- npm で公開できる形にした：ESM の `dist/index.js`、サブパス `./hub-worker.js`、型、`comlink` 4.4.2 の依存、タグで公開する `release.yml`。
