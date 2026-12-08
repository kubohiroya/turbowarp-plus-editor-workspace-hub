# turbowarp-plus-editor-workspace-hub

TurboWarp Plus Editor で、複数のプロジェクトの編集状態を SharedWorker にまとめ、ブラウザーのタブの間で共有するためのパッケージです。turbowarp-plus family に属し、ライセンスは MPL-2.0 です。

**状態：段階1の試験を書いたところです（実装の前）。** まだ公開する API はありません。`src/` の各モジュールは形だけで、呼ぶと `NotImplementedError` を投げます。`spike/` には検証用の試作だけがあり、製品のコードではありません。

- 全体の計画：[turbowarp-plus-editor#992](https://github.com/kubohiroya/turbowarp-plus-editor/issues/992)
- 実現可能性の検証：[turbowarp-plus-editor#987](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987)
- 検証の記録：[docs/feasibility.ja.md](docs/feasibility.ja.md)
- 基本設計：[docs/basic-design.ja.md](docs/basic-design.ja.md)
- 詳細設計：[docs/detailed-design.ja.md](docs/detailed-design.ja.md)（型は [src/types.ts](src/types.ts)）
- 試験の作成：[turbowarp-plus-editor#990](https://github.com/kubohiroya/turbowarp-plus-editor/issues/990)

## 構成の方針

- scratch-vm の実行（描画・音を含む）は各タブに残します。
- SharedWorker は調整役として、次を担います。
  - プロジェクト登録簿
  - 正本
  - タブの間での編集操作の中継
  - 永続化の一元化
- タブと Worker の間は comlink で通信します。
- Scratch GUI の部品は import しません。Plus Editor が `plusIntegration()` の差し込み口から結線します。

## 試験

詳細設計 13章の段階1の試験を、実装より先に置いています。Node 22.18 以上（型を外して `.ts` を直接動かします）。

```sh
npm ci
npm run typecheck
npm test                         # 単体（Node、node:test）。実装の前なので失敗するのが正しい
npm run test:pending             # 単体の「未実装で失敗している」ことの検査（CI はこれ）
npm run test:browser             # ブラウザーでの統合（ヘッドレス、BROWSER=chromium|firefox|webkit）
npm run test:browser:pending     # その検査（CI は3つのブラウザーで行う）
```

- **pending**：実装を待っている試験です。今は、骨組みの `NotImplementedError`（`src/not-implemented.ts`）でだけ失敗します。`test:pending` は、詳細設計の ID がそれぞれ1つずつあり、すべてがそのとおりに失敗したときだけ通ります。通った試験、ほかのエラー（書き間違い、足りない import など）、足りない ID・重複した ID は、理由を出して落ちます。実装が進んだら、該当する試験は `npm test` で通るようになり、検査の側から外します。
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
