# 開発と検証

開発環境の準備と、変更を検証するための手順です。
コマンドはリポジトリールートで実行します。
サーバーの配備とバックアップは[運用ガイド](server-operations.md)を参照してください。

## Nix 開発環境

```sh
nix develop
bun install --frozen-lockfile
cp .env.example .env
```

Nix devShell は Bun、Node.js、coreutils を提供します。
ブラウザー検査の準備は「テストとビルド」を参照してください。

`.env` の `SLATE_VAULT_ROOT` と `SLATE_STATE_ROOT` を絶対パスへ変更します。
2 つのルートは別のフォルダーにします。

```sh
bun run dev
```

ブラウザーで `http://localhost:5173` を開きます。
Vite は `/api` を `http://127.0.0.1:8787` へ転送します。

## テストとビルド

```sh
bun run test
bun run typecheck
bun run lint
bun run build
bun run test:e2e
bun run test:e2e:edge
bun run test:e2e:android:emulated
bun run test:e2e:iphone
bun run test:e2e:ipad
bun run test:e2e:webkit:container
```

Playwright の test runner は Node.js で起動します。`bun --bun playwright`
は複数 spec の収集時に空の `BuildMessage` で停止するため使用しません。
アプリケーションと build は Bun のままです。

Desktop Chrome は `google-chrome`、Edge は `microsoft-edge` を PATH から使用します。
実行ファイルは `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` と
`PLAYWRIGHT_EDGE_EXECUTABLE_PATH` でも指定できます。見つからない場合は
Playwright の Chromium と Microsoft Edge channel を使います。
Chromium は `bun x playwright install chromium`、Edge は
`bun x playwright install msedge` で導入できます。
`android:emulated` は Chrome で Pixel 7、`iphone` と `ipad` は WebKit で
iPhone 13 と iPad Pro 11 の画面、タッチ入力、User-Agent を模擬します。
ファイル作成・編集・移動・ごみ箱 と復元、オフライン起動、編集の再読込後の保持、
再接続後の同期、競合時の両版保持、ファイル一覧 と目次を検査します。

任意の追加検査として、`bun run test:e2e:android` は Android 上の実際の Chrome を操作します。ADB と Chrome を備えた、
ロック解除済みの専用テスト端末または Android エミュレーターを接続し、
`bun x playwright install android` で Playwright の Android driver を用意します。
接続が複数ある場合は `SLATE_ANDROID_SERIAL` で選びます。
検査は Chrome を起動し直し、ADB のポート転送と debug app 設定を一時的に変更します。
終了時に転送を解除し、debug app 設定を元へ戻します。
編集、オフライン再読込、再接続後の同期を検査します。

`webkit:container` は Linux のローカル Docker daemon を使用します。
依存している Playwright と同じバージョンの公式イメージから WebKit を起動し、
localhost 限定の検査サーバーへ接続します。終了時にコンテナーを削除します。
Nix のホストライブラリーと配布版 WebKit を混在させず、オフライン起動と
端末内の下書き保存を検査します。通常の対応環境では
`bun x playwright install --with-deps webkit` と `bun run test:e2e:webkit` も使用できます。

`bun run test:e2e:release` は上のブラウザー検査を順番に実行します。
各検査が同じ Vault fixture とポートを使用するため、別の E2E コマンドを同時に実行しません。
リリース検査には iPhone、iPad、Android の端末エミュレーションを使用し、実機を必須にしません。
OS のホーム画面への追加、ソフトウェアキーボード、端末固有の codec と保存データの削除は検証範囲外です。

`bun run build` は OpenAPI 3.1 文書とブラウザークライアントも更新します。

ビルド成果物の起動は[サーバーの起動手順](server-operations.md#ビルド済みサーバーの起動)を参照してください。

## CI

[GitHub Actions の CI](../.github/workflows/ci.yml) は push、pull request、手動実行で動きます。
`flake.lock` で固定した Nix 環境から、依存の固定インストール、lint、型検査、単体テスト、
ビルド、生成 API の差分検査を実行します。生成 API に差分があれば、
`bun run build` の生成物もコミットしてください。

Linux 用の `ci` devShell は通常の開発ツールに actionlint と Chromium を加えます。
Playwright はこの Chromium を使用し、ブラウザーを別途ダウンロードしません。
HTML 実行の通信隔離には Chromium 152 以降が必要です。
Bun の固定版を維持してブラウザーを更新できるよう、`nixpkgs-browser` 入力を分けています。
CI と同じ環境での実行例です。

```sh
nix develop .#ci -c bun install --frozen-lockfile
nix develop .#ci -c actionlint
nix develop .#ci -c bun run lint
nix develop .#ci -c bun run typecheck
nix develop .#ci -c bun run test
nix develop .#ci -c bun run build
git diff --exit-code -- openapi/openapi.json apps/web/src/api/generated.ts
nix develop .#ci -c bun run test:e2e --reporter=line
nix develop .#ci -c bun run test:e2e:android:emulated --reporter=line
```

CI のブラウザー検査は Chromium と Android の画面エミュレーションが対象です。
共通の Vault fixture を毎回初期化するため、プロジェクトごとに別のコマンドで実行します。
Edge、WebKit、iPhone、iPad は上のリリース検査で実行します。
実機 Android と NAS は専用環境での追加検査です。
ジョブの上限は 30 分です。E2E 失敗時の trace は artifact に 7 日間保持します。

## 機能追加とコマンドパレット

機能を追加・変更するときは、操作名で探して呼び出す価値があるかを判断し、必要なコマンド登録も同じ変更に含めます。
登録、実行処理への接続、文書・選択に応じた表示と無効条件、操作案内、検証までを完了条件にします。
機能側の操作一覧と実行処理を使い、ボタンとコマンドで別々の実装を持ちません。

文書や選択が対象の操作は名前と説明で対象を明示し、単一・複数選択で同じ目的の操作は一つにまとめます。
履歴復元、修復、競合解決、端末データ消去、保存の保護は関連画面への入口とし、対象選択と確認を維持します。
フォーム値、確定・取消、個別候補、細かなカーソル移動、ブラウザー標準コントロールは個別登録しません。
通常の文字コピー・貼り付け・全選択は標準キーを使い、Slate 固有の貼り付け操作は登録します。

検証では、操作名から目的の機能へ到達すること、対象の文書・選択を保持すること、利用できない操作が実行されないことを確認します。
パレットを閉じる前後のフォーカスと、ファイル選択・クリップボード・全画面のように利用者の操作を起点とする機能も実ブラウザーで確認します。

## NAS の実機検証

実際の共有を検証するには、`SLATE_TEST_VAULT_PARENT` に書き込み可能なマウント先を指定して
`bun test apps/server/test/nas-vault.test.ts` を実行します。
検証はその配下に専用の一時 Vault を作成し、ローカルの状態フォルダーとともに終了時に削除します。
