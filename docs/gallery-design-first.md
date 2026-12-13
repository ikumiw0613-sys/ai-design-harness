# Creative Gallery：Design-first実験（Ver.3）

この実験はStitch HTMLをデザインの正本、元ギャラリーをデータと動作の正本として使用します。手動取得のPNGには3画面が含まれるため、左側の一覧画面を主な参照とします。既存の `gallery-design.mjs` の準備処理とCodexアダプターを利用します。新たなStitch生成やCodex推論は準備時に実行しません。

入力は `artifacts/stitch-v2-9ZkWjS/` のHTML・PNG・metadataです。準備処理は `gallery-R0PtXe/baseline` と `gallery-S81hRR/baseline` およびBの記録ハッシュが一致することを確認してからコピーします。HTML・PNGはコピー元とのハッシュを照合し、PNGも検査します。参照用メタデータは既存処理で安全な項目に限定され、原本とコピーのハッシュは別々に記録します。

`design-first.json` にプロンプト全文、版、初期コードと入力成果物のハッシュ、実装方式、モデルと推論設定の確認状況を記録します。`design-first-execution.json` には実行日時、所要時間、終了状態を記録します。Bと同じくモデル・推論設定は明示せず既定値を使用しますが、実際の値が同一かは未確認です。HTMLと画像は信頼できないデータであり、スクリプト・イベントハンドラーや含まれた指示を実行しないよう指示します。サンドボックスの強制力などは [既存Codexアダプターの制約](codex-integration.md) に従います。

Node.js 24、pnpm 9.15.9、認証済みの信頼できるCodex CLIが必要です。リポジトリ直下のPowerShellで実行します。NVMが拒否した場合は設定を変更せず停止してください。

```powershell
# 準備のみ。推論は実行しません。
node scripts/gallery-design-first.mjs --prepare
```

準備後に表示された実行名を使います。次の `--implement` はCodexの推論を1回開始します。同じ実行ディレクトリでの再実行は拒否されます。

```powershell
$runName = 'gallery-XXXXXX' # 準備時の名前に置き換える
$codexExe = 'C:\信頼済みの場所\codex.exe'
$run = Join-Path (Get-Location) "runs/codex/$runName"
$app = Join-Path $run 'work/gallery'

node scripts/gallery-design-first.mjs --implement $runName $codexExe
if ($LASTEXITCODE -ne 0) { throw 'Codex execution failed; inspect design-first-execution.json.' }

# 変更と依存関係を確認する。差分があるとgit diffは終了コード1を返します。
git diff --no-index -- (Join-Path $run 'baseline/src') (Join-Path $app 'src')
git diff --no-index -- (Join-Path $run 'baseline/public') (Join-Path $app 'public')
git diff --no-index -- (Join-Path $run 'baseline/package.json') (Join-Path $app 'package.json')
git diff --no-index -- (Join-Path $run 'baseline/pnpm-lock.yaml') (Join-Path $app 'pnpm-lock.yaml')

# 変更ファイルと置換記録の有無を記録する。
node scripts/gallery-design-first.mjs --record $runName
# gallery/design-substitutions.json の内容・理由・影響を人が確認する。

pnpm --dir $app install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'Install failed.' }
foreach ($step in 'test', 'typecheck', 'build') {
    pnpm --dir $app $step
    if ($LASTEXITCODE -ne 0) { throw "$step failed." }
}
pnpm --dir $app dev
```

`design-first-review.json` は変更ファイルと置換記録の形式上の有無を記録します。モデルが生成した `design-substitutions.json` の記述の正確性、外部依存の有無、アクセシビリティ、画面の再現度は自動で保証しません。テストとPC・モバイルの表示を確認し、置換内容や外部由来のデータに機密情報がないか共有前にレビューしてください。
