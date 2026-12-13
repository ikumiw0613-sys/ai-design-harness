# Creative Gallery：Codex単体の比較実験

`scripts/gallery-codex-only.mjs` は既存 Codex アダプターの implement モードを使います。B (`gallery-S81hRR`) の元ベースラインをコピーし、Bの記録されたベースラインハッシュと比較します。作業ディレクトリにはギャラリーだけを配置し、画像も添付しません。元アプリと過去の実験は変更しません。

プロンプトは実装スクリプトと各実行の `experiment.json` に記録し、実行時はアダプターが前置する注意文を含めて `execution.json` に記録します。モデルと推論設定はBと同様に既定値を使いますが、Bも実際のモデル名と推論設定を記録しておらず、一致することは確認できません。推論後の `--verify` は変更ファイルとテスト・型検査・ビルドの終了状態を `verification.json` に保存します。検証の標準出力は保存しません。失敗時の詳細は下記の個別コマンドで確認できます。

作業ディレクトリと入力を分け、作業ディレクトリ外を読まないよう指示しますが、既存Codexアダプターの `workspace-write` は読取先を作業ディレクトリのみに制限する保証ではありません。Codexのローカル設定やMCPの影響も含め、Bの成果物へのアクセスがOSレベルで遮断されているとは確認できていません。厳密なブラインド比較として扱う前に、この制約を考慮してください。

Node.js 24 と pnpm 9.15.9 を使い、リポジトリ直下で実行します。NVMが拒否した場合は設定を変更せず停止してください。

```powershell
# 準備のみ。新規推論は行いません。
node scripts/gallery-codex-only.mjs --prepare
```

表示された実行名を使います。実行コマンドはCodex推論を1回開始します。

```powershell
$runName = 'gallery-solo-XXXXXX' # 準備時の名前
$codexExe = 'C:\信頼済みの場所\codex.exe'
$run = Join-Path (Get-Location) "runs/codex/$runName"
$app = Join-Path $run 'work/gallery'

node scripts/gallery-codex-only.mjs --implement $runName $codexExe
if ($LASTEXITCODE -ne 0) { throw 'Codex execution failed; inspect execution.json.' }

# 検証前に変更内容をレビューする。差分ありの場合、git diffは終了コード1を返す。
git diff --no-index -- (Join-Path $run 'baseline/src') (Join-Path $app 'src')
git diff --no-index -- (Join-Path $run 'baseline/public') (Join-Path $app 'public')
git diff --no-index -- (Join-Path $run 'baseline/package.json') (Join-Path $app 'package.json')
git diff --no-index -- (Join-Path $run 'baseline/pnpm-lock.yaml') (Join-Path $app 'pnpm-lock.yaml')

pnpm --dir $app install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'Install failed.' }
node scripts/gallery-codex-only.mjs --verify $runName
# verification.json に失敗がある場合、詳細は個別コマンドで確認する。
pnpm --dir $app test
pnpm --dir $app typecheck
pnpm --dir $app build

pnpm --dir $app dev
```

`verification.json` の変更ファイル一覧は `node_modules`、`dist` 等の生成物を除きます。推論と記録の上書きによる重複実行は避けるため、同じ実行ディレクトリの `--implement` と `--verify` はそれぞれ1回のみです。再実験には新しい準備が必要です。テストの成功はデザイン品質の優劣を示さないため、Before・A・Bの同じ表示条件でのレビューは別途必要です。
