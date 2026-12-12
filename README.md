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

## 開発時の検証

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

GitHub Actions は Ubuntu と Windows でインストール、上記の検証、ビルド済み CLI の起動を実行します。

## 秘密情報と実行成果物

現在の CLI に API キーは不要です。将来の連携で使う API キーは、シェルの環境変数や GitHub Actions の Secrets から渡してください。ローカルで保管する場合は Git 管理外の `.env.local` などを使い、コード、ログ、テストデータにキーを含めないでください。`.env.local` の値を CLI が自動で読み込む機能はありません。`.env.example` を追加する場合はダミー値のみを記載してください。

ビルド出力は `dist/` に生成されます。実行成果物を保存するときは、Git 管理外の `artifacts/` または `runs/` を使用してください。
