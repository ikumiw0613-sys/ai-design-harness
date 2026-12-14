# Creative Gallery：Design-first実験（Ver.3）

> **非推奨（過去の比較実験）**　正式パイプラインを経由しない AI 推論と生成コードのホスト検証を停止しました。旧スクリプトの `--implement` と `--verify` は拒否されます。
>
> 新規の作業では、ビルド済みの正式 CLI で `pnpm cli design-to-code --help` を確認し、`--prepare-only` で素材の利用条件を確認してください。`prepared` になった新しい実行 ID を `pnpm cli implement --run <id>` に渡します。モデル、実行ファイル、検証用イメージの指定は `pnpm cli implement --help` で確認できます。旧実験のディレクトリ名は使えません。

## 当時の比較条件と記録

この実験はStitch HTMLをデザインの正本、元ギャラリーをデータと動作の正本として使用します。手動取得のPNGには3画面が含まれるため、左側の一覧画面を主な参照とします。既存の `gallery-design.mjs` の準備処理とCodexアダプターを利用しました。新たなStitch生成やCodex推論は準備時に実行しません。

入力は `artifacts/stitch-v2-9ZkWjS/` のHTML・PNG・metadataです。準備処理は `gallery-R0PtXe/baseline` と `gallery-S81hRR/baseline` およびBの記録ハッシュが一致することを確認してからコピーします。HTML・PNGはコピー元とのハッシュを照合し、PNGも検査します。参照用メタデータは既存処理で安全な項目に限定され、原本とコピーのハッシュは別々に記録します。

`design-first.json` にプロンプト全文、版、初期コードと入力成果物のハッシュ、実装方式、モデルと推論設定の確認状況を記録します。`design-first-execution.json` には実行日時、所要時間、終了状態を記録していました。Bと同じくモデル・推論設定は明示せず既定値を使用しましたが、実際の値が同一かは未確認です。HTMLと画像は信頼できないデータであり、スクリプト・イベントハンドラーや含まれた指示を実行しないよう指示しました。サンドボックスの強制力などは [既存Codexアダプターの制約](codex-integration.md) に従います。

## 保存済みの入力を使った準備

Node.js 24 でリポジトリ直下から実行すると、比較用のコピーを新しいディレクトリに作成します。外部通信、推論、生成コードの実行は行いません。

```sh
node scripts/gallery-design-first.mjs --prepare
```

既存の Design-first 実験について、変更ファイルと置換記録の有無を記録する場合だけ、対象のディレクトリ名を指定します。既存のレビュー記録は上書きできません。

```sh
node scripts/gallery-design-first.mjs --record gallery-XXXXXX
```

`design-first-review.json` は変更ファイルと置換記録の形式上の有無を記録します。モデルが生成した `design-substitutions.json` の記述の正確性、外部依存の有無、アクセシビリティ、画面の再現度は自動で保証しません。過去のテスト結果とPC・モバイルの表示記録を確認し、置換内容や外部由来のデータに機密情報がないか共有前にレビューしてください。
