# ai-design-harness

An open-source multi-agent harness for AI-powered web design, implementation, and iterative visual refinement.

現在はローカル CLI の開発基盤を提供しています。CLI からヘルプとバージョンを確認できます。

## セットアップ

Node.js 24 LTS と pnpm 9.15.9 が必要です。リポジトリのルートで、Windows の PowerShell と Linux のシェルから同じ手順を実行できます。

```sh
npm install --global pnpm@9.15.9
pnpm install --frozen-lockfile
pnpm build
pnpm run cli --help
pnpm run cli --version
```

ビルド済み CLI は `node dist/cli.js --help` でも起動できます。リポジトリ外から起動する場合は、`dist/cli.js` の絶対パスを引用符で囲んで Node.js に渡してください。

比較実験用の独立した React アプリは [Creative Gallery](examples/gallery/README.md) にあります。起動・テスト手順と比較用の表示条件は同ディレクトリの README を参照してください。

## Gallery の既存画面を再利用する

対話端末でプロジェクト ID と画面 ID を実値に置き換えます。`--dry-run` はローカルの計画だけを表示します。`--prepare-only` は Stitch から取得し、素材を確認して入力を準備します。Codex は起動しません。

```sh
node dist/cli.js design-to-code --target examples/gallery --project-id PROJECT_ID --screen-id SCREEN_ID --prepare-only
```

- 取得経路から出所は推定しません。自分で AI 生成した同条件の素材なら `ai html,asset-1` のように選択し、生成元・確認した規約の識別子・第三者素材の有無を回答します。`all` は未回答の全件です。第三者素材を含む場合は 1 件ずつ利用許諾も確認します。ID に URL や秘密情報を入力しないでください。
- 規約や提供可否が不明なら `unknown`、中止は `cancel` です。ローカル実装と Codex への提供が両方可能な場合のみ `both`、今回採用する場合は続けて `use` と回答します。HTML や画面に埋め込まれた内容も含めて判断してください。続行や採用の回答で利用許諾・再配布が確認済みになることはありません。
- 採用できない必須画像は、表示された既存画像を指定して `replace 1` のように承認します。代替できない必須素材があれば停止します。確認結果は準備済み実行の `input-manifest.json` に保存します。旧形式の記録は `status` で参照できます。再確認は同じ画面 ID で新規に準備してください。`--resume` は生成待ち専用です。

## Codex の実行を承認する前に

個人のローカル開発環境での利用を想定しています。WSL2 の検証では、`workspace-write` でも作業領域外のダミーファイルを読み取れました。機密情報にアクセスできる環境では実行を見合わせてください。[権限境界の実測結果](docs/codex-integration.md#wsl2-での推論なしの検証)と [Issue #14 の対応状況](docs/issue-14.md)を参照してください。

正式 CLI は素材確認とは別に実装の承認を求めます。Codex は `workspace-write` で動きます。作業ディレクトリ外の読み取り、範囲外への書き込み、実装中のコマンドの通信を完全に遮断できる保証はありません。許可リストで引き継ぐ `HOME` や `CODEX_HOME`、ローカル設定、MCP が動作に影響する可能性があります。停止確認は直接起動したプロセスが対象です。

モデルとの通信と生成コードの通信は別です。実装後のテスト・型検査・ビルドは外部ネットワークを無効にした Docker で行います。この隔離は Codex の実装中には適用されません。機密情報にアクセスできない検証環境を用意し、[権限の制約とダミーファイルによる確認手順](docs/codex-integration.md)を確認してください。

## Gallery の画面取得

検証済みの run は独立コマンド `pnpm cli capture` で変更前後のデスクトップ・モバイル画像を取得できます。[撮影イメージの準備・実行例・出力形式](docs/gallery-capture.md)を参照してください。

## 開発時の検証

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

GitHub Actions は Ubuntu と Windows でインストール、上記の検証、ビルド済み CLI の起動を実行します。

## 秘密情報と実行成果物

Stitch への接続には環境変数 `STITCH_API_KEY` が必要です。API キーは、シェルの環境変数や GitHub Actions の Secrets から渡してください。ローカルで保管する場合は Git 管理外の `.env.local` などを使い、コード、ログ、テストデータにキーを含めないでください。`.env.local` の値を CLI が自動で読み込む機能はありません。`.env.example` を追加する場合はダミー値のみを記載してください。

ビルド出力は `dist/` に生成されます。実行成果物を保存するときは、Git 管理外の `artifacts/` または `runs/` を使用してください。

## Gallery の視覚評価と改善

`pnpm cli improve` は検証済みの親 run を再撮影し、独立した Codex 評価、子 run での修正と Docker 検証、再撮影と再評価を1回行います。[実行条件・評価形式・結果の読み方](docs/gallery-improve.md)を確認してください。
