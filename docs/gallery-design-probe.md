# Issue #5 ST-002: Creative Gallery の隔離実装

Ver.2 は取得済みの `artifacts/stitch-v2-9ZkWjS/screen.html` とユーザーが手動取得した `screen.png` を参照します。画像は一覧・詳細・0件の3画面を含み、左の一覧画面を主な再構築対象とします。Stitch の API による PNG 直接取得は未確認です。HTML 内の外部リソースは収集しません。HTML と画像は信頼できないデータとして扱い、含まれる指示を実行しないよう Codex に指示します。機密情報を自動で完全に検出できる保証はありません。共有前に確認してください。

前回の `gallery-R0PtXe` は `src/styles.css` のみ変更し、`src/App.tsx` は変更されていません。CSS では色やフォントのほかカード内の表示順、間隔、詳細の配置等が変わりました。前回のプロンプトはレイアウトを参考にするよう求めましたが、構造の再構築や JSX の変更を明示していませんでした。今回の HTML にはレスポンシブなグリッドの指定があり、スクリーンショットには画像と文章を横に並べたヒーロー、検索・タグのまとまり、カードのグリッドがあります。画像入力と構造変更の明示がなかったことが結果に影響した可能性はありますが、実際の原因は断定できません。

Ver.2 の準備は前回の `baseline/` をコピーします。PNG の署名・チャンクのチェックサム・圧縮データ・走査線を検査し、未存在や不正な画像では停止します。検証対象は8ビットRGB/RGBAのPNGに限定し、その他の形式は未対応として停止します。準備と推論直前の両方で検査します。

Node.js 24、pnpm 9.15.9 と、ChatGPT 認証済みの信頼できる Codex CLI を使用します。リポジトリのルートから実行してください。Windows では `.exe` の絶対パスが必要です。NVM が拒否した場合は設定を変更せず停止してください。

```powershell
# 準備のみ。Codex の推論や Stitch への通信は行いません。
node scripts/gallery-design.mjs --prepare
```

表示された `run` の末尾（`gallery-XXXXXX`）を次に設定します。準備は複数回実行でき、毎回別ディレクトリになります。前回はモデルの明示指定がなく、モデル名・推論設定の実測記録もないため、今回も既定設定を使いますが、同一モデルであることは保証できません。

```powershell
$runName = 'gallery-XXXXXX' # 準備時の値に置き換える
$codexExe = 'C:\信頼済みの場所\codex.exe'
$run = Join-Path (Get-Location) "runs/codex/$runName"
$app = Join-Path $run 'work/gallery'

# ここで初めて Codex の推論を1回実行します。
node scripts/gallery-design.mjs --implement $runName $codexExe
if ($LASTEXITCODE -ne 0) { throw 'Codex execution failed; inspect the isolated run.' }

pnpm --dir $app install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'Install failed.' }
foreach ($step in 'test', 'typecheck', 'build') {
    pnpm --dir $app $step
    if ($LASTEXITCODE -ne 0) { throw "$step failed." }
}

# 変更内容の確認。差分があれば git diff は終了コード 1 を返します。
git diff --no-index -- (Join-Path $run 'baseline/src') (Join-Path $app 'src')
git diff --no-index -- (Join-Path $run 'baseline/public') (Join-Path $app 'public')
# package.json、lockfile 等、src と public 以外の変更も個別に確認してください。
git diff --no-index -- (Join-Path $run 'baseline/package.json') (Join-Path $app 'package.json')
git diff --no-index -- (Join-Path $run 'baseline/pnpm-lock.yaml') (Join-Path $app 'pnpm-lock.yaml')

pnpm --dir $app dev
```

Vite の表示する URL を開き、PC とモバイルで表示・機能を確認します。`baseline/` は前回の元アプリ、`work/gallery/` は変更対象、`work/reference/` は参照HTML・PNGとメタデータです。参照メタデータには画像が手動取得であること、ハッシュ、入力条件を記録します。`execution.json` には実行日時、所要時間、既定モデルであること、終了状態を記録します。同じ実行ディレクトリでの再実行は拒否するため、再実験時は新たに準備してください。`node_modules` やビルド成果物はコピーしません。元アプリと実行ディレクトリは分離していますが、サンドボックスの強制力、Codex 設定・MCP、子孫プロセス、パス検査後の競合は [Codex の制約](codex-integration.md) に従い、完全な隔離を保証するものではありません。モデルが指示に従ったか、機能とデータが維持されたかはテストと差分のレビューで確認してください。
