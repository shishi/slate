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

Nix を開発・検証の標準環境とします。`default` と `ci` は同じツールとブラウザーを提供します。

- Bun 1.3.13、GNU coreutils、Git、actionlint、nixfmt、ADB
- Chromium、Playwright の版に対応する WebKit と FFmpeg、実機 Android 用ドライバー
- Microsoft Edge（公式配布がある x86_64 Linux と Apple Silicon macOS）

OS 側の依存は `flake.lock`、JavaScript の依存は `package.json` と `bun.lock` で固定します。
JavaScript パッケージは Nix が提供する Bun でインストールします。

## 開発サーバーの起動

`.env` の `SLATE_VAULT_ROOT` と `SLATE_STATE_ROOT` を、それぞれ別のフォルダーの絶対パスに変更します。
Nix シェルで Main と Vite を起動します。

```sh
SLATE_RUN_ORIGIN=http://127.0.0.1:8789 bun run dev
```

画面は `http://localhost:5173` で開きます。Vite は API リクエストを Main の `127.0.0.1:8787` へ転送します。
HTML 実行を使う場合は、別のターミナルからリポジトリールートで Run を起動します。

```sh
PORT=8789 SLATE_MAIN_ORIGIN=http://localhost:5173 nix develop -c bun run dev:run
```

## テストとビルド

Nix シェルで実行します。

```sh
bun run lint
bun run typecheck
bun run test
bun run build
bun run test:e2e
bun run test:e2e:edge
bun run test:e2e:android:emulated
bun run test:e2e:iphone
bun run test:e2e:ipad
bun run test:e2e:webkit
```

Vitest と Playwright も Bun で起動します。`bunfig.toml` の設定により、
Node 向けの shebang を持つ開発ツールも Bun を使います。Node.js のインストールは不要です。
ルートの `package.json` は ES Modules を宣言し、Bun の TypeScript 読み込みを使用します。
Vitest は `JSC_useFTLJIT=false` で起動し、Bun 1.3.13 の最適化 JIT による
jsdom テストの停止とメモリー増大を避けます。この設定はテスト実行に限定します。
関連する上流の修正は [Bun #42169](https://github.com/oven-sh/bun/issues/42169) を参照してください。

Nix シェルは Chromium、Edge、WebKit の実行ファイルと Playwright のブラウザー保存先を設定します。
Linux の WebKit は Nix が用意した Mesa と EGL ライブラリーで描画するため、Docker daemon は不要です。
Edge は Microsoft の利用条件に従うパッケージで、flake はこのパッケージに限って unfree を許可します。
aarch64 Linux には Edge の公式配布がないため、Chromium と WebKit のコマンドを使用します。
実行ファイルを明示的に替える場合だけ、`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`、
`PLAYWRIGHT_EDGE_EXECUTABLE_PATH`、`PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH` を指定します。
`android:emulated` は Chrome で Pixel 7、`iphone` と `ipad` は WebKit で
iPhone 13 と iPad Pro 11 の画面、タッチ入力、User-Agent を模擬します。
ファイル作成・編集・移動・ごみ箱 と復元、オフライン起動、編集の再読込後の保持、
再接続後の同期、競合時の両版保持、ファイル一覧 と目次を検査します。

任意の追加検査として、`bun run test:e2e:android` は Android 上の実際の Chrome を操作します。
Chrome を備えた、ロック解除済みの専用テスト端末または Android エミュレーターを接続します。
Nix シェルが ADB と Playwright の Android driver を用意します。
USB 接続権限と端末側のデバッグ許可はホストと端末で設定します。
接続が複数ある場合は `SLATE_ANDROID_SERIAL` で選びます。
検査は Chrome を起動し直し、ADB のポート転送と debug app 設定を一時的に変更します。
終了時に転送を解除し、debug app 設定を元へ戻します。
編集、オフライン再読込、再接続後の同期を検査します。

`bun run test:e2e:release` は Edge を提供できる環境で、上のブラウザー検査を順番に実行します。
すべて Nix のブラウザーを直接起動します。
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

`ci` devShell は通常の開発環境と同じです。
CI も Nix が供給したブラウザーを使用し、別途ダウンロードしません。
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
nix develop .#ci -c bun run test:e2e:webkit --reporter=line
```

CI のブラウザー検査は Chromium、Android の画面エミュレーション、WebKit が対象です。
共通の Vault fixture を毎回初期化するため、プロジェクトごとに別のコマンドで実行します。
Edge、iPhone、iPad は上のリリース検査で実行します。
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

実際の共有を検証するには、`SLATE_TEST_VAULT_PARENT` に同じ共有上の書き込み可能なフォルダーを指定して
`bun test apps/server/test/nas-vault.test.ts` を実行します。
利用中の Vault やその配下は指定せず、Vault の親や検証専用のフォルダーを使います。
検証は指定先に `.slate-nas-test-*` の一時 Vault を作成し、ローカルの状態フォルダーとともに終了時に削除します。
実行後は一時 Vault が残っていないことも確認してください。
