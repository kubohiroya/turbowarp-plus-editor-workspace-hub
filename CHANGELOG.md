# Changelog

## 0.2.4 - 未公開

- プロジェクトの読み込みが終わる前に共有を始めて失敗し、そのタブが単独で動き続けることがあったのを直した。Plus Editor の拡張ローダーは、`vm.loadProject` が終わるまで `vm.toJSON` を `PROJECT_BUSY` で断るが、`PROJECT_LOADED` はその前に届く。断られる間は 50ms ごとに試し直し、書き出せるようになってから共有する。試験 JN-15・JN-16 を足した。

## 0.2.3 - 2026-12-22

- ほかのタブが編集していないのに「別のタブで編集中です」の帯を出し、最初のクリックを止めていたのを直した。フォーカスのないページ（読み込んだ直後、アドレスバーの操作中、親のページを操作している間の iframe など）を、権利のないタブとして扱っていた。見えているタブは、フォーカスがなくても空いている編集の権利を得て保ち、ほかのタブが待ったら譲る。帯は、ほかのタブが権利を持つと分かったときだけ出す。試験 EG-13〜16・SU-07・BR-20 を足した。

## 0.2.2 - 2026-12-15

- `attachWorkspaceHub` に `isCodeWorkspace` を足した（#23）。Plus Editor の新しいレイアウトでは、ブロック画面は code-views の `attachCodeWorkspace` でつながり、`vm.blockListener` ではなく自前のリスナーを持つため、受け取った op が VM にだけ入り、ブロック画面はタブを切り替えて読み直すまで変わらなかった。code-views の `isCodeWorkspace` を渡すと、反映とドラッグの打ち切りがその画面を使う。渡さなければ従来どおり。試験 RP-11 を足した。

## 0.2.1 - 2026-12-15

- 遅れて届いた識別で作品が移ったとき、`rekeyed` が `updateIdentity` の答えより先に届いても、移り先の保存の世代を基点にするようにした。これまでは仮の作品の基点 0 のまま残り、1つのタブしか開いていないのに、自分の前の保存を「別のタブの保存」として保存の競合を出していた（ブランチを切り替えてフォルダから読み込み直したあとに起きる）。試験 HL-21 を足した。
- 作品フォルダの保存で競合したときのダイアログを、「このファイル」ではなく「この作品フォルダ」（this project folder）と言うようにした。試験 UI-04 を足した。

## 0.2.0 - 2026-12-15

- 段階2を実装した（turbowarp-plus-editor#991、#17）：同じプロジェクトを複数のタブで開くと、編集を同期する。入力を受けるのは前面の1タブだけ。
  - Worker が正本（op の記録とスナップショット）、Undo・Redo のバッファ、アセット、編集の権利を持つ。IndexedDB は版 2 にし、版 1 の記録は読むときに格上げする。保存していない作業コピーは、閉じてから7日で消す。
  - タブは、入力の門（前面になったタブが編集の権利を得る）、共有の始まり（後から開いたタブは正本で置き換える。作業コピーだけが残るときは戻すかを尋ねる）、変更の捕捉と反映、状態の帯を持つ。
  - 共有中のタブどうしでは、保存の競合を出さない。
  - 大きさの上限（`limits`。既定は project.json 5 MB・アセット 10 MB、上限 50 MB）を超えるプロジェクトは共有せず、段階1のまま動く。
  - 公開の口に `attachWorkspaceHub`・`attachWindow`・`undoProvider` と、`installWorkspaceHub` の `replaceProject`・`setProjectChanged`・`vmModules`・`limits` を足した。これらを渡さなければ、段階1と同じに動く。
- `release.yml` が npm の公開済みの版と照合するとき、アーカイブの shasum が違っても、展開したファイルが同じなら通す（#12）。この修正を含む 0.1.2 は公開しなかった。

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
