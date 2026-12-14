# Gallery の視覚評価と改善

## 実行手順

1. [Codex の権限と制約](codex-integration.md)を確認します。実行環境は機密情報から分離し、素材と実装画像を外部 AI に送信できることを確認してください。実推論には利用枠や費用が発生します。
2. `pnpm build` を実行し、`pnpm cli status --run <親UUID>` で素材承認・機能検証済みの completed run を確認します。元アプリ、入力、差分、検証記録が必要です。Stitch への再接続はありません。
3. `docker image inspect ai-design-harness-gallery:st011 ai-design-harness-capture:issue6 --format '{{.Id}}'` で既存イメージを確認し、信頼できる ID と照合します。表示順は検証用、撮影用です。[撮影環境](gallery-capture.md)も参照してください。
4. 実推論の承認後、リポジトリ直下の対話端末で次のプレースホルダーを置き換えて実行します。実行ファイルはリポジトリ外の信頼済みネイティブバイナリの絶対パスを指定します。Windows は codex.exe と docker.exe を指定します。

```sh
pnpm cli improve --run <親UUID> --review-model <評価モデル> --model <実装モデル> --codex-executable <Codex絶対パス> --docker-executable <Docker絶対パス> --image-id <検証用sha256:ID> --capture-image-id <撮影用sha256:ID>
```

各確認で送信内容を確認し、順に `review`、`implement`、`review` と入力します。承認ワード以外の回答、キャンセル、タイムアウト、不正な評価、整合性エラー、実装・検証・撮影失敗で停止します。自動再試行はありません。Codex 起動は最大3回、各15分までです。実装中の通信や作業範囲外へのアクセスを完全に防ぐ保証はありません。

## 評価と採用

評価ごとに新しい read-only セッションを使います。両方で親のデザイン要求、承認済み HTML とトークン、Desktop 1440×900 と Mobile 390×844 の実装画像と基本検査結果を渡します。承認済みの目標画像がある場合は3枚目として添付し、比較方式を `image` と記録します。`html` は目標画像がなく HTML 等を基準にした評価です。

評価 JSON は次の形です。6項目は順に情報階層、余白・レイアウト、一貫性、独自性、レスポンシブ対応、要求適合度です。全項目が必須で、各点数は0〜10の整数です。指摘は1〜8件、各項目名は点数のキーから選び、問題と指示は各1〜400文字の平文に限定します。余分なキーは拒否します。

```json
{
  "scores": {"hierarchy": 7, "layout": 5, "consistency": 6, "originality": 6, "responsive": 5, "fit": 7},
  "findings": [{"criterion": "layout", "problem": "モバイルの検索欄とタグが近すぎる", "instruction": "検索欄の下に16pxの余白を設ける"}]
}
```

- `runs/improvements/<UUID>/` に検証済みの `before.json`、`instructions.json`、`after.json`、集計の `result.json` を保存します。停止時には完了した段階の成果物のみ残ります。評価の生ログは保存しません。`before/` と `after/` は各評価へ渡した画像と参照ファイルです。
- `screenshots/` 以下に親と子の撮影記録があります。各撮影で生成する4枚のうち、評価にはその run の `after-desktop.png` と `after-mobile.png` を使います。集計には撮影先、各画像の SHA-256、基本検査、モデル、所要時間、取得できたトークン数、停止理由、項目ごとの点差（子 − 親）を記録します。
- `runs/codex/<childRunId>/` の `baseline/app` は親の検証済み `work/app` です。`input-manifest.json` は親 ID と元アプリの整合性検査用ハッシュを保持します。`changes.patch` と `validation.json` で修正内容と回帰テスト・型検査・ビルドを確認します。
- 成功時の `ROUND_LIMIT` は1巡完了を表します。親を保持し、子は候補として残します。AI の点差と機能検証だけでは品質を保証できません。画像・機能・差分を人が確認して採否を判断してください。
