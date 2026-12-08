# Changelog

## 0.1.0 - 2026-12-08

- 段階1を実装した（turbowarp-plus-editor#991）。SharedWorker の hub（`dist/hub-worker.js`）が、開いているプロジェクトの登録簿と、保存の記録（IndexedDB `tw-plus-workspace-hub`）を持つ。
- 保存の調停：`withSaveArbitration`・`withFolderSaveArbitration` が保存の前に hub へ尋ね、ほかのタブが後から同じプロジェクトを保存していれば、上書きの確認を出す。保存先のファイルをほかのタブが開いているときも確かめる。
- スクリプトのクリップボードの共有：`sharedScriptClipboard` が、`turbowarp-script-transfer` の `sharedClipboard` の口を返す。
- タブの生存は、別れの知らせ・Web Locks・ハートビートの3つで調べる。Worker が止まったときは、つなぎ直してプロジェクトのキーと保存の基準を戻す。
- SharedWorker・Web Locks がない、最初の答えが来ない、プロトコルが違う、hub がエラーを投げた、のときは、今と同じ単独のタブで動く。
- ダイアログの文言（日本語・英語）を持つ。ダイアログは、あれば `turbowarp-plus-editor-windows` と `turbowarp-plus-editor-workbench` を使う。
- npm で公開できる形にした：ESM の `dist/index.js`、サブパス `./hub-worker.js`、型、`comlink` 4.4.2 の依存、タグで公開する `release.yml`。
