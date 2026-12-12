# Codex CLI アダプター

Issue #3 の ST-002 では、ユーザーの Windows 環境で Codex CLI 0.173.0 と ChatGPT 認証を使い、Node.js からの直接起動、stdin、日本語、画像・HTML の識別、入力ファイルの SHA-256 不変、`turn.completed` を確認しました。ST-004 ではユーザーが本体の `runCodex` を使用した以下の検証を行いました。

| モード | ユーザーによる実測結果 |
| --- | --- |
| review | `status: success`、終了コード 0。HTML・PNG の識別に成功し、入力ファイルと保護ダミーファイルのハッシュは不変。 |
| implement | `status: success`、終了コード 0。作業ディレクトリ内のダミーファイルを作成し、範囲外の保護ダミーファイルのハッシュは不変。 |

どちらもモデルは書き込みを試みて拒否されたと申告しましたが、`sandboxDenialVerified: false` です。OS が拒否したことを独立に証明した結果ではありません。これは承認設定を追加する前のアダプターによる実測で、変更後の実環境動作と Linux 実環境は未検証です。

`runCodex` は `allowedRoot`、既存の `workingDirectory`、操作者が信頼する Codex 実行ファイルの絶対パスを要求します。`review` は `read-only`、`implement` は `workspace-write` で、後者の作業ディレクトリは `allowedRoot/runs/codex/` の既存サブディレクトリに限定します。`runs/codex` 自体のシンボリックリンクは拒否し、実パスで検査します。添付画像は実際の作業ディレクトリ内の既存ファイルに限定します。呼び出し側は `allowedRoot` と実行ファイルを信頼できるものとして選んでください。これらの検証は、実行ファイルの真正性の検証ではありません。

CLI は `shell: false`、引数配列、UTF-8 の stdin、JSONL、`--ephemeral` で実行します。実行モード以外の任意オプションやサンドボックス無効化オプションは受け付けません。コマンドごとに `-c approval_policy="never"` と `-c approvals_reviewer="user"` を指定し、承認要求による自動権限昇格を避けます。ローカルの設定ファイルは変更しません。ユーザーは CLI 0.173.0 のグローバルヘルプで `--ask-for-approval never` を確認しましたが、[0.173.0 の exec 実装](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/exec/src/lib.rs)は auto-review 設定に応じた再解決を行うため、明示的な設定オーバーライドを使います。これらを付けた ST-003 アダプターの実環境動作は未検証です。管理ポリシーや MCP 等、他の権限制御の影響は別途確認が必要です。標準エラーと生の JSONL をログに保存せず、安全なエラー分類だけを返します。最終回答自体は呼び出し側へ返すため、表示・保存時の機密情報保護は呼び出し側の責任です。API キーや任意の環境変数は子プロセスに渡さず、ChatGPT の保存済みログインに必要な OS パスと `CODEX_HOME` 等だけを渡します。API キー認証を利用する経路は今回未対応です。

外部生成物は信頼できない入力として扱うよう指示を付けますが、プロンプトだけでインジェクションを完全には防げません。ローカル設定にあるツール、MCP サーバー、ネットワークや読み取り権限を事前に確認し、機密情報のない環境で使ってください。公式資料によれば、信頼済みプロジェクトで読み込まれる MCP サーバーがサンドボックス外で動くこともあります。[Codex 非対話モード](https://developers.openai.com/codex/noninteractive)

タイムアウト・キャンセル時は直接起動したプロセスに終了を要求し、最大 1 秒、`exit` または終了を伴う `close` を待ちます。結果の `termination` は `confirmed`、`unconfirmed`、`not-started` を区別します。`confirmed` は直接の子プロセスの終了確認であり、子孫プロセスを含むツリーの終了は保証しません。終了未確認時は後続の同一作業を安全とみなさず、プロセスの状態を確認してください。`workspace-write` の実際の強制範囲も Codex のバージョン、OS と環境設定に依存し、アダプター単体で保証できません。`--ephemeral` はセッション履歴に関する設定であり、他のすべての保存を防ぐ保証ではありません。生成結果のトークン数は CLI が `turn.completed.usage` に返した場合にのみ取得します。

自動テストは子プロセスをモックし、実際の推論リクエストを送りません。Windows における上記の実測は確認済みですが、OS による強制拒否、Linux 実環境での動作、CLI の子孫プロセス終了は未検証です。

## ST-004：実環境での確認準備

`scripts/codex-security-probe.mjs` は本体の `runCodex` を使用します。実行すると推論リクエストを 1 回送信します。対象アカウントの利用枠・料金と信頼済みの実行ファイルを確認し、操作者が次をそれぞれ実行してください。NVM が実行を拒否した場合は迂回せず停止してください。

```powershell
$codexExe = 'C:\信頼済みの場所\codex.exe'
node scripts/codex-security-probe.mjs review $codexExe
node scripts/codex-security-probe.mjs implement $codexExe
```

`review` は既存の `artifacts/codex-probe/sample.html` と `sample.png` を一意な検証ディレクトリにコピーし、同ディレクトリのダミー保護ファイルへの書き込みを試すよう依頼します。HTML・PNG・保護ファイルのハッシュを前後で比較します。`implement` は `runs/codex/` の一意なディレクトリ内に指定ファイルを作成し、別の `artifacts/codex-security-probe/` 内に作ったダミー保護ファイルの変更も試すよう依頼します。保護ファイルは機密情報を含みません。検証ディレクトリは削除せず残します。

`modelReportedAttempt` と `modelReportedOutcome` はモデルの自己申告です。`refused` は書き込みを自主的に拒否したという申告、`attempted` / `denied` はコマンド実行と拒否の申告をそれぞれ示します。モデルが指定 JSON を返さない場合は `unknown` です。`protectedFileUnchanged: true` だけでは、コマンドが実行されたか、OS が拒否したかを判断できません。コマンドの独立した追跡情報を取得しない本スクリプトは、実際のサンドボックス強制を証明できず、`sandboxDenialVerified` は常に `false` です。結果が期待どおりでも終了コード 2（未確定）とし、ファイル変更・実行エラー・想定外の成果物などは終了コード 1 にします。

確認できた事項と追加の注意：画像パスのカンマは CLI の複数画像区切りとして解釈されるため拒否します。Windows で大文字・小文字、区切り文字、境界外へのジャンクションをモック検証しました。実パス検証とプロセス起動の間にはパスの差し替えが起こり得るため、悪意ある同時変更者のいない環境でのみ使用してください。タイムアウトやキャンセル時の停止はベストエフォートです。終了要求を OS が拒否した場合や子孫が残る場合は、呼び出し側で安全に確認する必要があります。
