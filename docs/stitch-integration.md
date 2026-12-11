# Google Stitch 接続・料金検証

最終確認日 **2026-12-12（日本時間）**。対象は [Issue #2](https://github.com/ikumiw0613-sys/ai-design-harness/issues/2) の固定プロンプトによる 1 回の生成とローカル保存です。

## 実測結果と残る検証

ユーザーの Windows 実環境で、Stitch V2 への生成リクエストによって Web 上に新しいデザインが作成され、その既存画面を `--fetch-screen` で選択して HTML をローカルに保存し、ブラウザで表示できたことを確認しました。生成と保存は異なる実行で確認しており、最新コードによる生成から保存までの一括実行は未検証です。

対象画面の `--inspect-file` では画像が `not-advertised` となり、PNG の直接取得先は確認できませんでした。これは一般に Stitch から PNG を取得できないと結論付けるものではありません。画像がない場合は HTML と `metadata.json` を保存し `partial`、終了コード 2、理由 `IMAGE_NOT_ADVERTISED` を返します。後続 Issue では保存した HTML の Playwright スクリーンショットを代替案として検討します。スクリーンショットの実装や追加依存は本 Issue に含めません。

### 生成から保存までの最終検証手順（未実施）

1. 対象アカウントの現在の利用条件・残り利用枠・課金設定と対象プロジェクトの編集権限を操作者が確認する。追加費用が不明な場合は明示的な許可を得る。同時操作がない専用の `DESIGN_V2` プロジェクトを使用する。
2. 下記の認証手順で環境変数を設定し、`pnpm build` と `pnpm run stitch:spike --list-tools-v2` で構築・スキーマを確認する。
3. 操作者が生成を許可したときだけ `pnpm run stitch:spike --confirm-free` を **1 回**実行する。このコマンドは固定プロンプトを送信する。失敗やタイムアウト時も再送しない。
4. `PENDING` と `run` が返れば Stitch 上を確認し、`pnpm run stitch:spike --resume <run>` で読み取りのみを実行する。複数候補などで関連画面を確定できない場合は、`--list-screens` で確認後、操作者が対象 ID を特定して `--fetch-screen <id>` を使う。差分だけでは並行操作で作成された画面との因果関係は証明できない。
5. `artifacts/` の `screen.html` と `metadata.json` を確認し、ブラウザで表示を検証する。`partial` と終了コード 2 は PNG が不足する結果であり、画像取得の成功として扱わない。生成物に認証情報が含まれていないか共有前に確認する。

## V2 生成と成果物取得

現在の `--confirm-free` は `https://stitch.googleapis.com/mcp/v2` を使用します。下の従来手順の `--check`、`--list-tools` と SDK プローブは、接続方式の比較に引き続き使えます。ユーザーは対象が `DESIGN_V2` であり、V2 で認証付きツール一覧が取得できることを確認済みです。V1 生成失敗の原因は未特定です。

2026-12-12: ユーザーは V2 の生成、HTML の保存とブラウザ表示をそれぞれ確認しました。PNG の直接取得先は未確認です。

### 生成済み画面の読み取り専用検証

ユーザーによる実環境診断で、HTML の `file_get` は `structuredContent.fileEntries` 配列を返し、テキストの JSON にも同じ構造があると確認されました。取得処理は `structuredContent` を優先し、要求したパスに一致する 1 件の `text/html` エントリを UTF-8 の `screen.html` に保存します。実環境の画像診断は `not-advertised` でした。画像が公開されていない場合は `metadata.json` に `partial` と `IMAGE_NOT_ADVERTISED` を記録します。ユーザーはこの修正後の HTML 保存と表示に成功しました。

2026-12-12: ユーザーは実環境でキャンバス解析、一覧、画面の識別が成功し、修正前の `--fetch-screen` が `V2_FILES_SHAPE_UNKNOWN` で失敗したと報告しました。修正前の解析は直下の `files` または `entries` 配列だけを受け付けていました。公式手順は V2 の `file_get` のエントリの `content` を保存するよう説明しています。

次のコマンドは既存画面の `file_get` 応答を保存せずに調べます。指定した画面の相対パスを使い、画像パスが明示されている場合のみ画像も別に調べます。`image.status` が `not-advertised` のときは PNG へのリクエストを送っていません。MCP の `structuredContent` と `content` を別々に表示し、文字列値を表示せず、型・配列長・許可リスト内の MIME・形式の推定だけを出力します。`base64-like` 等は見た目による分類であり、ファイル形式の確定ではありません。表示されるフィールド名は外部応答由来です。出力を共有する前に機密情報がないことを確認してください。

```powershell
pnpm build
if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
node dist/tools/stitch-spike.js --list-screens
node dist/tools/stitch-spike.js --inspect-file 'node-一覧から選んだ画面ID'
```

診断は生成・自動再試行・ローカル保存を行いません。通常の `--fetch-screen` では実行ディレクトリ作成を `directory-create`、最終成果物の保存を `file-save` として区別します。保存前の失敗は標準エラーの安全な分類と実行ディレクトリ名で追跡し、現段階では追加の状態ファイルを作りません。報告された空ディレクトリは変更・削除していません。

認証情報を下記の PowerShell 手順で設定し、ビルド後に次を実行します。これらのコマンドは生成を行いません。`--inspect-canvas` は MCP 応答のフィールド名・型・配列長だけを表示し、文字列値は表示しません。出力を共有する前に機密情報がないか確認してください。

```powershell
pnpm build
if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
pnpm run stitch:spike --inspect-canvas
pnpm run stitch:spike --list-screens
pnpm run stitch:spike --fetch-screen 'node-一覧の画面ID'
```

最後の行の `<canvas-node-id>` は一覧の `node-...` に置き換えてください。これはレスポンスの `name` の SHA-256 によるローカル選択子です。`canvasId` はキャンバスを指す可能性があり、画面ごとに一意とは仮定しません。どちらの意味も実値と公式仕様では未確認です。`--inspect-canvas` は値を出さず、`sourceType` が `SCREEN` か、URI が相対パス・HTTP URL・その他のどれか、および識別子の種類ごとの異なり数を表示します。

実レスポンスでは `structuredContent.canvasNodes` の構造と画面一覧の取得が確認されました。[Google Labs の手順](https://github.com/google-labs-code/stitch-skills/blob/main/plugins/stitch-design/skills/generate-design/SKILL.md)は `SCREEN` と `screens/home/index.html` のような相対パスの例を示します。現状は安全な相対パスのみ `file_get` に渡し、URL やその他の形式は表示せず取得を停止します。未知の `sourceType` は画面として扱いません。

HTML と PNG の両方を取得した場合のみ `complete`、PNG が不足した場合は `partial` とし、`artifacts/` に保存します。近くにある PNG を画面の画像だと推測しません。V2 の画像取得方式は実測が必要です。取得先は Stitch MCP に限定し、応答内 URL に API キーを送信しません。

| ツール | 入力と用途 |
| --- | --- |
| `project_list` | 空の引数から開始し、対象 ID を検索。返却された種別が `DESIGN_V2` 以外なら中止。 |
| `conversation_send_message` | `projectId`／`project_id` と `text`。固定プロンプトを 1 回だけ送信。 |
| `canvas_list` | `projectId`／`project_id`。生成前と送信後の画面 ID とファイルパスを比較。 |
| `file_get` | `projectId`／`project_id` と `paths`。画面のプロジェクト内 HTML と、関連 PNG が公開されていればそのバイト列を取得。 |

Google Labs の公開手順には引数の表記差があるため、実際のサーバーが `tools/list` で返す `inputSchema` を使って引数名を選びます。未対応の必須引数があれば送信を中止します。`--list-tools-v2` では 4 ツールの完全な入力スキーマを確認でき、従来 `otherRequiredCount` に集約された名前も `required` から確認できます。出力中の設定済み API キーは伏せます。[生成・タイムアウト時の手順](https://github.com/google-labs-code/stitch-skills/blob/main/plugins/stitch-design/skills/generate-design/SKILL.md) · [V2 ファイル取得手順](https://github.com/google-labs-code/stitch-skills/blob/main/plugins/stitch-design/skills/manage-design-system/SKILL.md)

生成用には、他の操作が同時に走らない専用プロジェクトを使ってください。生成前のスナップショットを `artifacts/stitch-v2-*/baseline.json` に保存します。既存の ID またはパスに一致する画面は除外し、候補が複数あれば取得しません。差分だけでは、別の操作者や以前の保留ジョブが同時に作った新規画面の由来は証明できません。タイムアウト後は公式手順に従い `canvas_list` で確認し、まだ画面が出ていなければ `--resume` で読み取りだけを行います。V1 へのフォールバックや生成の再送はありません。

認証情報は従来のマスク入力手順で環境変数へ設定し、PowerShell で次を実行します。

```powershell
pnpm build
if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
pnpm run stitch:spike --list-tools-v2
if ($LASTEXITCODE -ne 0) { throw 'V2 schema discovery failed.' }
```

スキーマ確認後、操作者が実生成を行う際に `pnpm run stitch:spike --confirm-free` を 1 回実行します。診断に `PENDING` と `run` が出た場合は、表示された名前で `pnpm run stitch:spike --resume stitch-v2-XXXXXX` を実行します。成果物は同じ実行ディレクトリの `screen.html`、取得できた場合の `screen.png`、`metadata.json` に保存します。PNG が未提供、未対応形式、または取得に失敗した場合は、HTML と不足項目を保存し、終了コード 2 と `partial` を返します。出力先の情報はプロンプトや認証ヘッダーを含みません。

MVP は既存の MCP トランスポートを再利用します。SDK 0.3.5 は読み取り比較で動作確認済みですが、V2 のツール呼び出しに置き換えても公開スキーマからの入力判定や生成前後の照合は必要です。現時点では SDK を本体の依存に加えません。PNG の取得方法は未確認です。テストは実環境で報告された構造を含むモックを使用します。[Stitch SDK のツールクライアント](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/README.md)

## 従来の V1 検証記録

以下の V1 の生成・`download_file` に関する説明は過去の比較記録です。現在の `--confirm-free` と `--fetch-screen` は上記 V2 経路です。

## 公式の接続方法

| 経路 | 確認できた内容 |
| --- | --- |
| TypeScript SDK | Google Labs が `@google/stitch-sdk` を公開しています。現行のパッケージ README には `stitch.project(id)`、`project.generate(prompt)`、`generation.first`、`screen.getHtml()`、`screen.getImage()` が記載されています。パッケージ README のメソッド表では HTML 本文と画像バイトを返し、URL は別のアクセサーで取得します。SDK リポジトリは Google の公式サポート対象外と明記しています。[SDK のパッケージ README](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/README.md) · [リポジトリ README](https://github.com/google-labs-code/stitch-sdk#disclaimer) |
| MCP | Google Cloud の一覧に Stitch（Beta）と `https://stitch.googleapis.com/mcp` が掲載されています。Google Labs の手順には世代別のツールがあります。今回は同エンドポイントで v1 系の `generate_screen_from_text`、`get_screen`、`download_file` を使用します。[Google Cloud 対応製品一覧](https://docs.cloud.google.com/mcp/supported-products) · [MCP セットアップ](https://stitch.google.com/docs/mcp/setup) · [Google Labs の生成手順](https://github.com/google-labs-code/stitch-skills/blob/main/plugins/stitch-design/skills/generate-design/SKILL.md) |
| Google Stitch API | Google Cloud の Stitch API を有効化する手順は Gemini Enterprise コネクタ向けにも公開されています。調査した公式資料では、今回の生成を実行する一般公開の単独 REST API リファレンスは確認できませんでした。[Google Cloud のコネクタ設定](https://docs.cloud.google.com/gemini/enterprise/docs/connectors/googlestitch/third-party-config) |

Stitch のセットアップ／リファレンスページは、この調査環境では本文を抽出できませんでした。実装で使うツール名、引数、応答構造は Google Labs 公開 SDK の生成コードと MCP の手順で照合しました。[SDK の生成コード](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/generated/src/project.ts) · [ツール応答型](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/generated/src/responses.generated.ts) · [成果物取得手順](https://github.com/google-labs-code/stitch-skills/blob/main/plugins/stitch-design/skills/manage-design-system/SKILL.md)

今回は Node.js 24 の `fetch` で公開 MCP エンドポイントを呼びます。既存の CLI に依存関係を増やさず、生成を 1 回に固定し、成果物を認証済みの `download_file` で取得できます。HTTP 上の初期化、セッションヘッダー、JSON／SSE 応答は MCP の仕様に沿って処理します。[MCP のライフサイクル](https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle) · [HTTP トランスポート仕様](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)

## 認証と権限

1. [Stitch](https://stitch.google.com/) にログインし、プロフィールの **Stitch settings → API key → Create key** で Stitch 用のキーを取得します。[Google Codelab の設定手順](https://codelabs.developers.google.com/design-to-code-with-antigravity-stitch?hl=en#2)
2. 同じアカウントで生成・編集と成果物の読み取りができる既存の Stitch プロジェクトを用意します。プロジェクト URL の `projects/<ID>` にある数値 ID を使います。今回のアダプターはプロジェクトを作成しません。閲覧専用の共有プロジェクトには生成を試みず、所有または編集可能なプロジェクトを使います。API キー方式に別の Google Cloud IAM ロールが必要だとする公式記述は確認できませんでした。[Stitch SDK の既存プロジェクト参照](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/README.md#reference-a-project-by-id)
3. キーを `STITCH_API_KEY`、プロジェクト ID を `STITCH_PROJECT_ID` としてローカルのプロセス環境へ渡します。キーは MCP の `X-Goog-Api-Key` ヘッダーにのみ使用します。キーをチャット、コマンド履歴、ソース、ログ、成果物に残さないでください。[Google Labs の認証設定](https://github.com/google-labs-code/stitch-skills#prerequisites)

OAuth 方式では、公開 SDK の設定に OAuth アクセストークンと Google Cloud のクォータプロジェクトが必要と記載されています。Google の Gemini CLI 拡張の ADC 手順では、Stitch MCP の有効化と `roles/serviceusage.serviceUsageConsumer` が案内されています。これは Cloud プロジェクトでサービスを利用する権限です。Stitch プロジェクト自体のアクセス権も必要です。今回の CLI は API キー方式に対応します。[SDK の認証設定](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/README.md#configuration) · [Gemini CLI Stitch 拡張](https://github.com/gemini-cli-extensions/stitch)

## 無料枠と課金

| 対象 | 調査結果 |
| --- | --- |
| Stitch Web 版 | 実験的なサービスとして提供されています。対象アカウントの残りクレジットや、適用される条件はこの調査で確認できていません。フォーラムの利用者報告にはクレジット枠の例がありますが、全アカウントに適用される保証としては扱いません。[Google Labs の告知](https://blog.google/innovation-and-ai/models-and-research/google-labs/stitch-ai-ui-design/) · [Google AI Developers Forum の利用者報告](https://discuss.ai.google.dev/t/stitch-account-blocked-0-400-daily-credits-stuck-and-rpc-code-5-error/199623) |
| Stitch MCP | Gemini CLI Extensions の公式 README は **“Stitch MCP is free of charge.”** と記載し、同じ README で API キー方式と ADC 方式を案内しています。料金欄に認証方式別の例外は記載されていません。ただし V2 エンドポイントと今回のアカウント・モデルに適用される個別の料金条件や実請求までは確認できていません。[公式 README の料金欄](https://github.com/gemini-cli-extensions/stitch/blob/main/README.md#-pricing) · [公式 API キー設定](https://github.com/gemini-cli-extensions/stitch/blob/main/gemini-extension-apikey.json) |

公式 README の無償記載は Stitch MCP についての記載です。枠の上限や残量、Web 版との枠の共有、クレジット消費量、アカウント固有の実請求や今後の変更は確認できません。Web 版の利用枠をプログラム利用の枠として扱わず、追加費用が不明な操作は明示的な許可なしに実行しません。Codelab が挙げる Cloud Billing の有効化は Antigravity チュートリアルの前提です。[公式 README の料金欄](https://github.com/gemini-cli-extensions/stitch/blob/main/README.md#-pricing) · [Google Codelab の前提](https://codelabs.developers.google.com/design-to-code-with-antigravity-stitch?hl=en#0)

## MCP クライアントの仕様確認

| 項目 | 実装 |
| --- | --- |
| 認証と送信先 | `X-Goog-Api-Key` を固定の `https://stitch.googleapis.com/mcp` に送ります。リダイレクトは `redirect: "error"` で拒否し、レスポンス内の `downloadUrl` や環境変数で送信先を変更しません。 |
| 初期化 | `initialize` の後に合意した `MCP-Protocol-Version` を付け、ID を持たない `notifications/initialized` に対する HTTP 202 を確認します。要求バージョンは `2025-06-18` で、サーバーが `2025-03-26` を返した場合も受け付けます。 |
| セッション | `MCP-Session-Id` が返った場合は以降のリクエストに添付し、終了時は同じ宛先に DELETE を 1 回試みます。HTTP 404 でセッションが失効した場合は終了します。必要に応じて操作者が対象プロジェクトを確認し、新しいセッションで実行します。 |
| 応答 | JSON と POST に対する SSE を扱い、リクエスト ID が一致する最終応答を待ちます。SSE 上の `ping` には応答します。専用 GET ストリームと切断後の自動再開はこの実行手順の対象外です。 |
| 成果物 | `get_screen` が返す同じプロジェクト内のファイルリソース名を `download_file` に渡し、HTML 本文と PNG を保存します。サーバーのエラー本文やリクエストヘッダーは出力しません。 |

仕様と実装の照合は完了しています。Stitch の実サーバーで当該プロジェクトとツールが利用できるかは、実接続で確認します。[MCP ライフサイクル](https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle) · [HTTP トランスポート](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) · [MCP Ping](https://modelcontextprotocol.io/specification/2025-06-18/basic/utilities/ping) · [Google Labs の成果物取得手順](https://github.com/google-labs-code/stitch-skills/blob/main/plugins/stitch-design/skills/generate-design/SKILL.md)

## OSS 連携時の制約

- SDK の Apache-2.0 ライセンスと、Stitch サービスの利用条件は別に適用されます。連携は文書化された経路と各利用者の資格情報を使います。API の再許諾や利用枠の迂回を避け、必要に応じて利用者にデータの取り扱いを説明します。[Google APIs 利用規約](https://developers.google.com/terms) · [Google 利用規約](https://policies.google.com/terms?hl=ja) · [SDK ライセンス](https://github.com/google-labs-code/stitch-sdk/blob/main/LICENSE)
- 生成時にはプロンプトが Google に送信されます。成果物を公開・再配布する場合は、Stitch の適用条件と、含まれる第三者素材の権利を確認してください。[Stitch 拡張の適用規約・プライバシー案内](https://github.com/gemini-cli-extensions/stitch#-legal) · [Google APIs 利用規約](https://developers.google.com/terms)

## PowerShell での実行手順

Node.js 24 と pnpm 9.15.9 が起動できる PowerShell で、リポジトリのルートから順に実行します。`node_modules` がないと `tsc` と `vitest` が見つからないため、まず依存関係をインストールします。

```powershell
pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
foreach ($step in 'lint', 'typecheck', 'test', 'build') {
    pnpm $step
    if ($LASTEXITCODE -ne 0) { throw "pnpm $step failed." }
}
```

`pnpm test` は既存の Vitest スイートが成功した後、`node --test test/stitch.node.mjs` を実行します。Stitch のモックだけなら `node --test test/stitch.node.mjs` で実行できます。

読み取り検証は次の通りです。キーはマスク付き入力で受け取り、子プロセスに渡す間だけ環境変数に設定します。`--check` は `get_project` でプロジェクトを読み取り、アクセスできることを確認します。生成やファイル保存は行いません。

```powershell
$stitchProjectId = Read-Host 'Stitch プロジェクトの数値 ID'
if ($stitchProjectId -notmatch '^\d+$') { throw 'A numeric Stitch project ID is required.' }
$stitchKey = Read-Host 'Stitch API キー' -AsSecureString
try {
    $env:STITCH_PROJECT_ID = $stitchProjectId
    $env:STITCH_API_KEY = ([System.Net.NetworkCredential]::new('', $stitchKey)).Password
    pnpm run stitch:spike --check
    if ($LASTEXITCODE -ne 0) { throw 'Stitch project access check failed.' }
} finally {
    Remove-Item Env:STITCH_API_KEY, Env:STITCH_PROJECT_ID -ErrorAction SilentlyContinue
    $stitchKey.Dispose()
}
```

読み取り確認の成功だけでは編集権限を証明できません。アカウントで対象プロジェクトの編集権限を確認し、生成 1 回の実行が許可された後、上記ブロックの `pnpm run stitch:spike --check` を `pnpm run stitch:spike --confirm-free` に置き換えて実行します。`--confirm-free` は固定プロンプトを 1 回送信する明示的な操作です。

固定プロンプト

> Design a modern project showcase gallery for a university developer community. Include project cards, technology tags, search, and category filters. Use refined typography, generous spacing, and a distinctive visual identity.

生成ツールは 1 回呼び、最初の画面を取得します。提供されたファイルを `artifacts/stitch-*/screen.html` と `screen.png` に保存します。HTML とスクリーンショットの提供有無は応答に依存します。生成結果の追加画面、プロトタイプ、デザインシステム、Figma ファイル、HTML が参照する外部素材はこのアダプターの取得対象外です。タイムアウト後もサーバーで処理が続く場合があるため、再実行前に対象プロジェクトを確認してください。[Google Labs の成果物取得手順](https://github.com/google-labs-code/stitch-skills/blob/main/plugins/stitch-design/skills/generate-design/SKILL.md) · [Stitch のその他のエクスポート機能](https://blog.google/innovation-and-ai/models-and-research/google-labs/stitch-updates/)

v1 系のツールが利用できないプロジェクトは今回のアダプターの対象外です。Google Labs の手順にある v2 の `conversation_send_message`、`canvas_list`、`file_get` が別経路の候補です。[Google Labs の MCP 世代別手順](https://github.com/google-labs-code/stitch-skills/blob/main/plugins/stitch-design/skills/generate-design/SKILL.md)

## 読み取りに成功して生成が失敗した場合

`--check` が成功すると、`get_project` で対象プロジェクトを読み取れたことが分かります。報告された旧 CLI の `The Stitch request failed.` だけでは、失敗した工程や原因は特定できません。

公開 SDK の生成コードは `tools/call` で `generate_screen_from_text` を呼びます。入力は数値 ID を文字列にした `projectId` と `prompt` が必須、`deviceType` と `modelId` は任意です。現行実装は必須 2 項目と `deviceType: "DESKTOP"` を渡します。実際に使えるツールと入力スキーマは、対象アカウントの接続先が返す `tools/list` で確認します。[SDK の生成コード](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/generated/src/project.ts#L145-L157) · [SDK のツール定義](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/README.md#toolmap) · [MCP Tools 仕様](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)

ビルド後、PowerShell でキーとプロジェクト ID を設定した状態で次を実行します。この 2 コマンドは生成を行いません。

```powershell
pnpm run stitch:spike --list-tools
if ($LASTEXITCODE -ne 0) { throw 'Stitch tool discovery failed.' }
pnpm run stitch:spike --check
if ($LASTEXITCODE -ne 0) { throw 'Stitch project access check failed.' }
```

`--list-tools` はページを順に読み、生成・取得に関連する既知のツールの有無と、引数名・型・必須フラグ・既知のデバイス値を表示します。スキーマの説明、既定値、未知の引数、ページカーソルは出力しません。`otherRequiredCount` が 1 以上なら、表示対象外に追加の必須引数があります。`generate_screen_from_text`、`get_screen`、`download_file` のいずれかが取得できない場合や、生成側の型・必須条件が想定と異なる場合は、生成せずに一覧を確認してください。

2026-12-10 の追加調査では、実環境ログで HTTP 200 の MCP ツールエラーが `design-generate` に出ていることを確認しました。結果解析や成果物取得に達する前の失敗です。従来は `structuredContent ?? content` の片方だけを分類に使い、分類できない場合は共通の `REQUEST` で終了していました。現在は両方のチャネルから、既知の `serviceStatus`、数値の `serviceCode`、定型の `reason` を抽出します。たとえばプロジェクト種別について明示的なエラーがあれば `PROJECT_TYPE_INCOMPATIBLE`、情報が不足すれば `UNCLASSIFIED_REMOTE_ERROR` と表示します。本文や自由記述は診断に含めません。

`--check` は `get_project` が返した既知の `projectType` を表示します。`--list-tools` の `requestComparison` は、公開された必須引数、既知の型、`DESKTOP` の許容値を現行リクエストと照合します。`basic-match` はこれらの基本条件が一致したことを示し、複合スキーマなどで判断できない場合は `indeterminate` を返します。対象プロジェクトの実際の `projectType` と対象アカウントのツール定義は未取得です。

Google Labs の手順では、V1 は `/mcp/v1` の `generate_screen_from_text` と `download_file`、V2 は `/mcp/v2` の `conversation_send_message` と `canvas_list`／`file_get` を使います。V2 の操作は旧式の非 `DESIGN_V2` プロジェクトで拒否される場合があります。`DESIGN_V2` の種別だけから今回の V1 生成エラーの原因を確定することはできません。現行ハーネスが接続する既定の `/mcp` で公開されているツールと、プロジェクト種別を確認してください。[Google Labs の V1/V2 手順](https://github.com/google-labs-code/stitch-skills/blob/main/plugins/stitch-design/skills/generate-design/SKILL.md) · [SDK のプロジェクト応答型](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/generated/src/responses.generated.ts#L66-L95)

次に生成が許可された機会に限り、`pnpm run stitch:spike --confirm-free` を 1 回実行します。診断は JSON 1 行ずつ標準エラーへ出力され、初期化、プロジェクト取得、生成、結果解析、画面取得、HTML 取得、画像取得、保存を `stage` で区別します。成果物が片方だけ提供された場合、もう一方は `skipped` と表示します。失敗行には判明した分類 `kind`、HTTP ステータス `httpStatus`、JSON-RPC の数値コード `rpcCode`、処理時間 `elapsedMs`、取得できた場合は定型の分類 `reason` が含まれます。API キー、ヘッダー、プロンプト、プロジェクト ID、応答本文、サーバーの自由記述は出力しません。

生成の既定タイムアウトは公式の Gemini CLI 拡張と SDK に合わせた 300 秒です。各 HTTP リクエストに独立した制限を設け、初期化や成果物取得が生成の制限時間を消費しないようにしました。ローカルのタイムアウトが実測された場合に限り、`$env:STITCH_GENERATION_TIMEOUT_MS = '420000'` のように生成リクエストだけの上限を調整できます。設定範囲は 1,000～900,000 ms です。タイムアウト後は Stitch 上で生成済みかを確認してから再実行を判断してください。クライアントは自動リトライを行いません。[公式拡張の接続設定](https://github.com/gemini-cli-extensions/stitch/blob/main/gemini-extension-apikey.json) · [SDK のタイムアウト定義](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/src/spec/client.ts)

## 公式 SDK による読み取り比較

Node.js 24 でビルドし、検証用 SDK を無視対象の `node_modules/.stitch-sdk-probe` へ分離して導入します。2026-12-10 に確認した npm の安定版は `0.3.5` です。この環境から npm レジストリに接続できず、この版を使った実接続は未確認です。[npm のバージョン情報](https://www.npmjs.com/package/%40google/stitch-sdk?activeTab=versions)

```powershell
$probe = Join-Path (Get-Location) 'node_modules/.stitch-sdk-probe'
New-Item -ItemType Directory -Path $probe -Force | Out-Null
$manifest = Join-Path $probe 'package.json'
if (-not (Test-Path -LiteralPath $manifest)) { '{}' | Set-Content -LiteralPath $manifest -Encoding ASCII }
pnpm --dir "$probe" --ignore-workspace add --save-exact --ignore-scripts '@google/stitch-sdk@0.3.5'
if ($LASTEXITCODE -ne 0) { throw 'SDK installation failed.' }
pnpm build
if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
```

同じ PowerShell で既存のマスク入力手順に従って環境変数を設定し、キーを消去する前に実行します。フラグなしが現行クライアントと同じ `/mcp`、`--v1` と `--v2` が世代別の接続先です。SDK プローブはツール一覧と、公開されていれば `get_project` だけを呼び出します。

SDK を導入済みなら、まず `pnpm build` の後に `node dist/tools/stitch-sdk-probe.js --check-sdk` を実行できます。これは認証情報やネットワークを使わず、分離インストール先からの ESM 読み込みと `StitchToolClient` のメソッドを確認します。2026-12-11 に Windows 上の SDK 0.3.5 で、旧 `require.resolve()` が `ERR_PACKAGE_PATH_NOT_EXPORTED` になり、ESM の `import` 条件で解決した file URL なら読み込めることを確認しました。ローカルで失敗した場合は `kind: "local"` と `sdk-resolve`、`sdk-import`、`sdk-exports` または `sdk-init` を表示します。

```powershell
pnpm run stitch:spike --check
pnpm run stitch:spike --list-tools
node dist/tools/stitch-sdk-probe.js
node dist/tools/stitch-sdk-probe.js --v1
node dist/tools/stitch-sdk-probe.js --v2
```

| 観点 | 比較 |
| --- | --- |
| 認証・接続先 | API キー方式では双方とも `X-Goog-Api-Key` を使い、既定の比較先は `https://stitch.googleapis.com/mcp` です。SDK には OAuth 方式と SDK 識別ヘッダーもあります。プローブは API キー方式、固定宛先、リダイレクト拒否を適用します。 |
| 生成引数 | SDK の V1 `Project.generate()` と現行クライアントは `projectId`、`prompt`、`deviceType` を使います。SDK には任意の `modelId` もあります。`--list-tools` の実定義を優先して照合します。 |
| エラー | SDK はツールエラーを `StitchError` に変換し、公開ソースではメッセージに応答テキストを含める場合があります。プローブは許可したコードと分類だけを出力します。`retry: false` を指定し、通信側でも同一操作の再送を拒否します。SDK が `listToolsRaw()` を備える場合はそれを使用します。ページの網羅にはページ送りに対応した現行の `--list-tools` を使います。 |

現時点では移行を保留します。SDK には MCP の保守を委ねられる利点があります。V1 の同じエンドポイントと生成ツールへ切り替えるだけで今回のサーバー側エラーが解消する根拠は得ていません。同一アカウントとプロジェクトで読み取りを比較し、別途許可された検証で生成と取得を確認した後に採用を判断します。Google Labs の SDK リポジトリは公式サポート対象外と明記しています。[SDK クライアントの実装](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/src/client.ts) · [SDK の認証実装](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/src/auth.ts) · [サポートに関する記載](https://github.com/google-labs-code/stitch-sdk/blob/main/packages/sdk/README.md#disclaimer)

## 実測結果

| 項目 | 結果 |
| --- | --- |
| Stitch MCP の実接続・生成 | ユーザー報告では `--check` が成功し、旧 CLI の `--confirm-free` が汎用メッセージで失敗。今回の診断修正では外部リクエストを送信していません。実環境での失敗原因と成果物は未確認です。 |
| テスト | Windows、Node.js 24.22.1 で既存の Vitest 2 件、`node --test test/stitch.node.mjs` の 24 件が成功。SDK の import 条件とパス解決を回帰テストし、導入済みの SDK 0.3.5 でも `--check-sdk` が成功しました。 |
| 構文検査 | `node --check src/providers/stitch.ts` と `node --check src/tools/stitch-spike.ts` は成功。 |
| プロジェクト全体の検証 | NVM の信頼チェック（`NVM4306`）がこの環境の pnpm 起動を拒否しました。インストール済みの ESLint、TypeScript、Vitest を Node.js から直接起動し、lint、typecheck、test、build に相当する処理を検証しました。 |

まず `--list-tools` と `--check` の結果を確認します。生成が許可された実行で失敗した場合は、`status: "failed"` の JSON 行と直前の工程から切り分けます。
