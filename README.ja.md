# turbowarp-plus-editor-workspace-hub

TurboWarp Plus Editor で、複数のプロジェクトの編集状態を SharedWorker にまとめ、ブラウザーのタブの間で共有するためのパッケージです。turbowarp-plus family に属し、ライセンスは MPL-2.0 です。

**状態：実現可能性の検証中です。** まだ公開する API はありません。`spike/` には検証用の試作だけがあり、製品のコードではありません。

- 全体の計画：[turbowarp-plus-editor#992](https://github.com/kubohiroya/turbowarp-plus-editor/issues/992)
- 実現可能性の検証：[turbowarp-plus-editor#987](https://github.com/kubohiroya/turbowarp-plus-editor/issues/987)
- 検証の記録：[docs/feasibility.ja.md](docs/feasibility.ja.md)
- 基本設計：[docs/basic-design.ja.md](docs/basic-design.ja.md)
- 詳細設計：[docs/detailed-design.ja.md](docs/detailed-design.ja.md)（型は [src/types.ts](src/types.ts)）

## 構成の方針

- scratch-vm の実行（描画・音を含む）は各タブに残します。
- SharedWorker は調整役として、次を担います。
  - プロジェクト登録簿
  - 正本
  - タブの間での編集操作の中継
  - 永続化の一元化
- タブと Worker の間は comlink で通信します。
- Scratch GUI の部品は import しません。Plus Editor が `plusIntegration()` の差し込み口から結線します。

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
