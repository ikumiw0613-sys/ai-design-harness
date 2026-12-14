# ST-011 Phase 3-A / FIX-009 Phase A — ローカルの Gallery 準備テスト

## 素材と出所

- `screen.html` は OpenAI Codex が生成した自己完結型の静的見本です。見出し・タグと架空の 12 作品の題名・作者名は [Gallery](../../../examples/gallery/README.md) の [固定データ](../../../examples/gallery/src/data.ts) に基づきます。CSS と図形の SVG はインラインです。フォントは端末のフォント名を指定するだけで、フォントファイルや外部スクリプトは含みません。機能と作品データの正本は既存の React アプリです。
- `sunrise.jpg` は OpenAI Codex がこの検証用に WSL2 上で作図した日の出です。一度限りの C プログラムで円、山の輪郭、海、水面の反射を描き、導入済みの libgd の gdImageJpeg で品質 90 の JPEG に保存しました。外部画像、フォント、Stitch 素材は使っていません。実行時に作図ツールは不要です。
- 原本は 320 × 160 px、12,587 バイトです。SHA-256 は `feb644adf6fa94d4eefd58df3aa2d3767743118fa9e4ef639340e1b75932ceda` です。
- `--jpeg` ではメモリ上で先頭のカードに相対参照と表示用 CSS を追加します。JPEG は独立した必須画像 `asset-1` として取得します。既存の HTML と Gallery は書き換えません。

## 利用条件

両素材の出所は AI 生成、生成元は `OpenAI-Codex` です。規約の参照 ID `OpenAI-ToU-20260101-ST-20261113` は [利用規約](https://openai.com/policies/terms-of-use/)（2026-01-01）と [Service Terms](https://openai.com/policies/service-terms/)（2026-11-13）を指すローカル識別子です。実行時に自分に適用される規約と Gallery データの利用権限を確認してください。第三者素材の取り込みは確認されていませんが、生成コードに第三者ライセンスが適用される可能性はあります。

出所・規約・第三者素材の有無、ローカル利用、Codex への提供、今回の採否を実行ごとに判断します。HTML は CSS・SVG を含む全文が対象で、埋め込み内容の追加確認があります。両素材の条件が異なる場合は `ai html` と `ai asset-1` に分けます。不明な項目は `unknown`、中止は `cancel` または Ctrl+C です。必須 JPEG の代替では今回の検証を完了できません。GitHub 公開を含む再配布は承認対象外です。

## 自動テストと手動素材の区別

自動テストは既存の `grayscaleJpeg()` で 2 × 1 px の単色 JPEG をバイト列から組み立てます。外部画像や手動素材の画素は使用しません。`sunrise.jpg` は Git 管理外のローカル専用素材です。再配布は未承認で、手動の `--jpeg` または `--jpeg-first` 実行時だけ原本が必要です。原本がない環境では自己完結型を使用できます。

## 実行

リポジトリ直下の対話端末で Node.js 24 を使い、ビルド後にどちらかを実行します。

```sh
pnpm build
node test/manual/st011-prepare.mjs          # 自己完結型
node test/manual/st011-prepare.mjs --jpeg   # 個別 JPEG あり、表示は任意
node test/manual/st011-prepare.mjs --jpeg-first  # 一覧先頭への必須表示を別途確認
```

- `mock.ts` は CLI テストの fetchMock の読み取り用応答を使い、実際の通信や API キーを必要としません。記録上の provider は `stitch` です。プロジェクト `3011`、画面 `local-mock-st011` と `local-mock-st011-jpeg` はローカルモックです。
- スクリーンショットと Tailwind 設定はありません。任意素材の欠損とトークン抽出の `NOT_PROVIDED` は続行判断の対象です。`--prepare-only` 固定で Codex や Docker は起動しません。
- 成功時は `"verified":"prepared"` と表示します。取得時の素材マニフェスト、`runs/codex/<runId>/` の入力マニフェスト、出所、ハッシュ、プロンプト、実行状態、元アプリの不変性を確認します。JPEG ありでは原本、取得後、`design/assets/asset-1.jpg`、`work/reference/assets/asset-1.jpg` を照合します。中止後は新規に開始してください。
