# Gallery の Before / After 撮影

`capture` はローカルの `completed` run を指定して使います。元の Gallery、入力マニフェスト、保護ファイル、実装後の差分を照合します。元アプリを変更した場合や検証記録が不足する場合は実行できません。実装・AI 推論・Stitch 通信を開始する機能はありません。

## 準備と実行

Node.js 24、pnpm、Linux コンテナが動作する Docker、検証に使用した信頼できるローカルイメージ `ai-design-harness-gallery:st011` が必要です。次はリポジトリ直下からの WSL2 での例です。初回の撮影イメージのビルドには外部通信が必要です。ベースイメージの ID を事前に照合してください。

```sh
pnpm build
docker image inspect ai-design-harness-gallery:st011 --format '{{.Id}}'
docker build --pull=false -t ai-design-harness-capture:issue6 docker/capture
IMAGE_ID=$(docker image inspect ai-design-harness-capture:issue6 --format '{{.Id}}')
pnpm cli capture --run <runId> --docker-executable /usr/bin/docker --image-id "$IMAGE_ID"
```

`<runId>` は実際の UUID に置き換えます。Windows では docker.exe の絶対パスと撮影イメージ ID を渡します。同条件で比較する場合は同じイメージ ID を使用してください。撮影時はイメージを取得しません。

## 撮影条件

- baseline/app と work/app を順に別々の使い捨てコンテナへ標準入力で渡します。ホストマウント・ポート公開なし、ネットワーク無効、非 root、読み取り専用ルート、tmpfs、CPU・メモリ・PID 制限で動作します。
- 各コンテナ内で Vite ビルド後、ループバックのプレビューサーバーを起動し `http://127.0.0.1:4173/` の応答を確認します。Playwright と Chromium も同じコンテナ内で実行します。隔離境界は Docker です。追加の Chromium サンドボックスによる保護は前提にしていません。
- Chromium の新しいコンテキストで 1440×900 と 390×844 の可視範囲を撮ります。モバイルは画面幅の比較用で、端末の完全なエミュレーションは行いません。倍率 1、ja-JP、Asia/Tokyo、ライト表示、動きの低減、アニメーション停止を指定します。フォントと img のデコードを待ち、遅延画像も読み込みます。
- 撮影は各画面 20 秒、コンテナは各 90 秒が上限です。中断時は既存の Docker 停止確認を使用します。終了が unconfirmed の場合は対象の残存状態を確認してください。

## 成果物と再利用

`runs/codex/<runId>/screenshots/capture-XXXXXX/` に毎回新しいディレクトリを作成します。

- `before-desktop.png`、`before-mobile.png`
- `after-desktop.png`、`after-mobile.png`
- `capture.json` に runId、撮影イメージ ID、Chromium バージョン、URL・条件、実行結果、各 PNG の SHA-256 と検査結果を保存します。

`shots[].checks` は未処理の JavaScript 例外数、画像以外のリクエスト失敗・HTTP エラー数、失敗した画像 URL の数、横方向のオーバーフローの有無です。ページ由来のエラー本文や外部 URL は保存しません。検査で問題があっても撮影が完了すれば終了コード 0 です。撮影失敗は 1、CLI 引数エラーは 2、キャンセルは 130 です。途中までの PNG が残る場合があります。

Issue #7 では `src/pipeline/capture.ts` の `captureRun({ root, runId, isolation: { dockerExecutable, imageId }, signal })` を呼び、`status === "captured"` の場合だけ `directory` と `shots` を使います。撮影結果は既存の run 状態や検証結果を書き換えません。
