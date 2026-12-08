# turbowarp-plus-editor-workspace-hub

TurboWarp Plus Editor で、複数のプロジェクトの編集状態を SharedWorker にまとめ、ブラウザーのタブの間で共有するためのパッケージです。turbowarp-plus family に属し、ライセンスは MPL-2.0 です。

**状態：段階1（保存の調停と、スクリプトのクリップボードの共有）を実装しました（0.1.0）。** 段階2（編集の中継）はまだありません。`spike/` は検証用の試作で、製品のコードではありません。

- 全体の計画：[turbowarp-plus-editor#992](https://github.com/kubohiroya/turbowarp-plus-editor/issues/992)
- 実現可能性の検証：[turbowarp-plus-editor#987](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987)
- 検証の記録：[docs/feasibility.ja.md](docs/feasibility.ja.md)
- 基本設計：[docs/basic-design.ja.md](docs/basic-design.ja.md)
- 詳細設計：[docs/detailed-design.ja.md](docs/detailed-design.ja.md)（型は [src/types.ts](src/types.ts)）
- 試験の作成：[turbowarp-plus-editor#990](https://github.com/kubohiroya/turbowarp-plus-editor/issues/990)
- 段階1の実装と結線：[turbowarp-plus-editor#991](https://github.com/kubohiroya/turbowarp-plus-editor/issues/991)

## 構成の方針

- scratch-vm の実行（描画・音を含む）は各タブに残します。
- SharedWorker は調整役として、次を担います。
  - プロジェクト登録簿
  - 正本
  - タブの間での編集操作の中継
  - 永続化の一元化
- タブと Worker の間は comlink で通信します。
- Scratch GUI の部品は import しません。Plus Editor が `plusIntegration()` の差し込み口から結線します。

## Plus Editor への結線

Plus Editor は、版を固定し、次の口を GUI に渡すだけです（詳細設計 8章）。利用者に見せる文言（ダイアログの日本語・英語）は、このパッケージが持ちます。

```sh
npm install @kubohiroya/turbowarp-plus-editor-workspace-hub@0.1.0
```

| 渡すもの | 口 |
|---|---|
| `installWorkspaceHub(vm, options)` | `installExtensionHost`。戻り値の `dispose()` を、今の `dispose` と合わせる |
| `withSaveArbitration(prepareProjectSb3Save)` | GUI の保存の準備（`prepare(vm, serialize, current, target)`）の今の再輸出を替える |
| `withFolderSaveArbitration(saveWithLock)` | project-folder の `saveWithLock` |
| `sharedScriptClipboard(document)` | `turbowarp-script-transfer` の `attach` の `sharedClipboard` |

```ts
import {
    installWorkspaceHub,
    withSaveArbitration,
    withFolderSaveArbitration,
    sharedScriptClipboard
} from '@kubohiroya/turbowarp-plus-editor-workspace-hub';

const hub = installWorkspaceHub(vm, {
    document,
    // dist/hub-worker.js（サブパス `@kubohiroya/turbowarp-plus-editor-workspace-hub/hub-worker.js`）を
    // ビルドが static/workspace-hub/<版>/hub-worker.js へコピーする。同じオリジンの普通の URL にする。
    workerUrl: new URL(`static/workspace-hub/${WORKSPACE_HUB_VERSION}/hub-worker.js`, document.baseURI),
    // 読み取りは、GUI の Redux の状態と project-folder の projectFolderDirectory(vm) から作る（詳細設計 8.2）。
    readFileHandle: () => readGuiFileHandle(),        // FileSystemFileHandle | null
    readFolderHandle: () => projectFolderDirectory(vm) ?? null,
    readUrlProjectId: () => readGuiUrlProjectId(),    // string | null
    readTitle: () => readGuiTitle(),                  // string | undefined
    subscribe: listener => store.subscribe(listener), // 解除の関数を返す
    getLocale: () => readGuiLocale()
});
// 終わるとき：hub.dispose()
```

- `options`：`document`、`workerUrl`（`URL`）、`readFileHandle()`・`readFolderHandle()`・`readUrlProjectId()`・`readTitle()`（GUI の今の状態の読み取り）、`subscribe(listener)`（読み取りが変わったかもしれないときに呼ぶ。解除の関数を返す）、`getLocale()`。省略できるもの：`timing`（`HubTiming` の一部）。型は `InstallWorkspaceHubOptions`。
- `withSaveArbitration(inner)`：保存の前に hub へ尋ねる。ほかのタブが後から同じプロジェクトを保存していれば、上書きの確認を出す。「保存しない」は `AbortError` で終わる。hub がないとき・答えが来ないときは、`inner` をそのまま呼ぶ。
- `withFolderSaveArbitration(saveWithLock)`：作品フォルダの保存で、同じ調停をする。
- `sharedScriptClipboard(document)`：hub につながっていれば、タブの間で共有するスクリプトのクリップボードを返す。単独のタブでは `undefined` で、今の経路（`localStorage`）が使われる。
- 状態を見る：`workspaceHubState(document)`、`workspaceHubReady(document)`（`LinkState`）。
- 単独のタブに落ちる道：SharedWorker や Web Locks がない、最初の答えが5秒で来ない、プロトコルが違う、hub がエラーを投げた。そのときは今と同じ動きになる。

### 切り戻し

結線のコミットを戻すか、`installWorkspaceHub` を呼ばないでください。口に何も渡さなければ（`withSaveArbitration` などで包まなければ）、各タブは今と同じ単独のタブで動きます。hub の記録は IndexedDB の `tw-plus-workspace-hub` にあり、消しても編集中の作品には影響しません。

## 配る形

- `dist/index.js`：タブ側の ESM（`.` で輸出）。`comlink` 4.4.2 を依存に持つ。
- `dist/hub-worker.js`：Worker の1つのスクリプト（IIFE、comlink を含む）。サブパス `./hub-worker.js` で輸出する。
- `dist/types/`：型の宣言。
- ダイアログは、あれば `@kubohiroya/turbowarp-plus-editor-windows`（0.3）と `@kubohiroya/turbowarp-plus-editor-workbench`（`busy-cursor`）を使う（任意の peer）。なければブラウザーの `confirm`・`alert` にする。

## 試験

詳細設計 13章の段階1の試験です。Node 22.18 以上（型を外して `.ts` を直接動かします）。

```sh
npm ci
npm run typecheck
npm test                         # 単体（Node、node:test）
npm run test:ids                 # 単体の ID のそろいの検査
npm run test:browser             # ブラウザーでの統合（ヘッドレス、BROWSER=chromium|firefox|webkit）
npm run test:browser:ids         # その ID のそろいの検査（CI は3つのブラウザーで行う）
npm run build                    # dist/（index.js、hub-worker.js、types）。npm pack の前にも走る
```

- **ID のそろいの検査**（`scripts/id-check.ts`）：詳細設計 13章の段階1の ID と PF が、それぞれちょうど1つの試験にあり、このパッケージの試験がすべて通り、todo・skip が下のとおりのときだけ通ります。足りない ID・重複した ID・ID のない試験・失敗は、理由を出して落ちます。
- **todo**：ほかのリポジトリの試験です。PE は Plus Editor、TR-05〜09 は script-transfer で、#991 でそれぞれへ移します（`test/external/`）。Electron の BR は、Desktop が段階1の対象外（Q16）なので todo にしています。
- **skip**：環境を限る BR です（`test/browser/applicability.ts`）。BR-03 はローカルの Chromium だけ、BR-05・BR-10 は Chromium だけ、BR-06 は WebKit だけで行います。
- 単体は、SharedWorker を MessageChannel に、時計・Web Locks を偽物に、IndexedDB を fake-indexeddb に替えて Node で動かします（`test/support/`）。統合は、`scripts/build.ts --test-page` が作る本物の `dist/hub-worker.js` と試験のページを Playwright で開きます。
- PF は #990 の性能の計測です（詳細設計の123件の外）。PF-01・PF-02 は基本設計 11.1 の上限の案で判定し、PF-03（メモリ）は上限を決めるために数を記録します。

## 試作を動かす

```sh
npm ci
npm run spike            # Chromium（ヘッドレス）
node spike/run.mjs firefox
node spike/run.mjs webkit
node spike/crdt.cjs      # Yjs の競合
node spike/target-key.cjs
```

Electron の試作（`spike/electron.cjs`）はウィンドウを作るため、CI（xvfb）だけで実行します。
