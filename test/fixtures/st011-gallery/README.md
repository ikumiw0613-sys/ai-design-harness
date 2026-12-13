# ST-011 Phase 3-A — ローカルの Gallery 準備テスト

`screen.html` は OpenAI Codex が今回の検証用に生成した静的なデザイン見本です。
見出し・タグ・12 作品の題名と作者名は既存の `examples/gallery` に基づきます。
CSS と幾何学模様の SVG は HTML に含みます。外部フォント、外部画像、Stitch 取得素材は使いません。
検索・絞り込み・詳細表示などの動作と作品データの正本は既存の React アプリです。

## 実行

リポジトリ直下の対話端末で Node.js 24 を使用します。

```sh
pnpm build
node test/manual/st011-prepare.mjs
```

- 既存の CLI テストの fetchMock から読み取り用の応答を移植しています。通信先への転送はありません。実際の API キーは不要です。
- 記録上の provider は既存仕様の `stitch` です。プロジェクト `3011`、画面 `local-mock-st011` はローカルの模擬入力です。HTML のメタデータと実行時の JSON にもモックであることを示します。
- 出所は AI 生成（`ai html`）、生成元の識別子は `OpenAI-Codex` です。規約・許諾・第三者素材の有無・外部 AI 提供可否はこのテストでは認定しません。不明な項目は `unknown`、中止は `cancel` または Ctrl+C です。利用可能と判断できない必須 HTML は採用できません。
- 個別 SVG とスクリーンショットはありません。最初の分類確認はインライン SVG を独立ファイルとして必要とするかの判断です。図形は HTML 内に残ります。Tailwind 設定なしのため `NOT_PROVIDED` も確認対象です。
- 引数追加と非対話実行は拒否します。`--prepare-only` 固定で、Codex や Docker は起動しません。

成功時の最終出力は `"verified":"prepared"` です。`runs/codex/<runId>/` の入力マニフェスト、HTML のハッシュ、出所、プロンプトと実行状態を検査します。中止した実行は再利用せず、同じコマンドで新規に開始してください。
