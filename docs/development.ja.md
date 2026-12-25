# 開発と検証

[English](development.md) | 日本語

以下のコマンドはリポジトリールートで実行します。配備・バックアップの手順は[運用ガイド](server-operations.ja.md)にあります。

## 環境を用意する

Nix の devShell で固定済みの Bun とブラウザーを使います。初回は依存を導入し、環境設定のひな型をコピーします。既に `.env` がある場合はその設定を使います。

```sh
nix develop
bun install --frozen-lockfile
cp -n .env.example .env
```

`.env` の `SLATE_VAULT_ROOT` は書き込み可能な Vault の絶対パス、`SLATE_STATE_ROOT` は Vault 外のローカルディスク上の絶対パスにします。開発・検証には専用のフォルダーを用意してください。

`default` と `ci` は同じシェルです。OS 側の依存は [flake.lock](../flake.lock)、JavaScript の依存は [bun.lock](../bun.lock) で固定します。Vitest、Playwright、生成ツールも Bun で起動します。

### 依存を更新する

ロックファイルに合わせて決まる値が 3 つあります。`package.json` の `@playwright/test` は nixpkgs の Playwright と同じバージョンにし、`packageManager` には nixpkgs が提供する Bun のバージョンを書きます。[docker.nix](../docker.nix) の `outputHash` は、Docker イメージに入れる依存のハッシュです。

`flake.lock`・`bun.lock`・`bunfig.toml`・`package.json` のどれかを変えたら、Linux で `scripts/sync-nix-pins.sh` を実行します。書き換わったファイルはコミットします。スクリプトは 2 つのバージョンを `flake.lock` に合わせ、`bun.lock` も更新します。続いて Nix で依存をインストールし、そのハッシュを `outputHash` に書き込みます。ハッシュが変わった理由が意図した依存の変更だけであることを確かめ、[Nix で作ったイメージの起動手順](server-operations.ja.md#nix-で作ったイメージを使う)に従って動作を確認します。

Nix は Bun のバージョンと依存の設定が同じなら、インストール済みの依存を再利用します。判定には `bun.lock`、`bunfig.toml`、各 `package.json` を使います。

### 依存の自動更新

[Renovate](https://docs.renovatebot.com/) が [renovate.json](../renovate.json) に従い、月曜の日本時間 0:00 から 6:00 の間にプルリクエストを作ります。セキュリティ修正のプルリクエストは、依存の脆弱性情報を見つけたときに、この時間帯を待たずに作ります。

| プルリクエスト                | 内容                                                     | マージ                           |
| ----------------------------- | -------------------------------------------------------- | -------------------------------- |
| Lock file maintenance         | `flake.lock`                                             | 自動                             |
| Lock file maintenance         | `bun.lock` の間接的な依存                                | 自動                             |
| Non-major dependencies        | 公開から 3 日以上たったマイナー・パッチバージョン        | 自動                             |
| GitHub Actions                | ワークフローが使うアクション（メジャーバージョンを除く） | 自動                             |
| セキュリティ修正ごとに 1 件   | 脆弱性を修正したバージョン                               | 自動（メジャーバージョンは手動） |
| メジャーバージョンごとに 1 件 | 公開から 7 日以上たったメジャーバージョン                | 手動                             |

ロックファイルに合わせて決まる値は Renovate では更新できません。Renovate がブランチを push すると、[Renovate pins ワークフロー](../.github/workflows/renovate-pins.yml)が `scripts/sync-nix-pins.sh` を実行します。スクリプトがファイルを書き換えた場合は、ワークフローがその変更をブランチにコミットし、そのコミットの CI を開始します。GitHub はこの方法で開始した実行のジョブを必須チェックとして数えません。そのため CI の最後のジョブが、結果をコミットステータス `ci` として報告します。フォークからのプルリクエストの実行はステータスを書き込めません。フォークからのプルリクエストは、管理者がチェックの結果を確かめてマージします。2 つのバージョンは nixpkgs に合わせるため、Renovate は `@playwright/test` と `packageManager` を更新しません。この 2 つは `flake.lock` と一緒に変わります。

自動でマージするプルリクエストは、`master` の最新を取り込んだブランチでステータス `ci` が成功すると GitHub がマージします。失敗したプルリクエストは、同じプルリクエストに入っているほかの更新と一緒に、修正するか閉じるまで開いたまま残ります。マージ後の `master` で CI が成功すると、新しい Docker イメージを公開します。

自動マージには GitHub の次の設定が必要です。

- リポジトリーに Renovate アプリをインストールします。
- リポジトリーで自動マージを許可します。
- `master` のブランチ保護で、ステータスチェック `ci` を必須にし、マージ前にブランチを最新にすることを求めます。

## 開発サーバーの起動

devShell から Main と Vite を起動します。各ワークスペースからルートの設定を読み込めるよう、`.env` は絶対パスで指定します。

```sh
SLATE_RUN_ORIGIN=http://127.0.0.1:8789 bun --env-file="$PWD/.env" --filter '*' dev
```

ブラウザーで `http://localhost:5173` を開きます。Vite は API とアクティビティの要求を `127.0.0.1:8787` の Main に転送します。

HTML のスクリプトを実行するときは、別のターミナルで同じリポジトリーから Run を起動します。Run にはブラウザーで開いた Main のオリジンを渡します。

```sh
PORT=8789 SLATE_MAIN_ORIGIN=http://localhost:5173 nix develop -c bun run dev:run
```

[ビルド済みサーバーの起動](server-operations.ja.md#ビルド済みサーバーの起動)では Main が画面も配信します。

## 検査とビルド

devShell 内で次を実行します。

```sh
bun run lint
bun run typecheck
bun run test
bun run build
```

`test` は、サーバー・共有処理・E2E の準備処理を Bun で検査します。Web の単体テストは Vitest で実行します。jsdom 使用時の停止とメモリー増大を避けるため、Vitest のみ `JSC_useFTLJIT=false` で実行します。
`build` は OpenAPI 3.1 文書と Orval クライアントを再生成してから Main、Run、Web をビルドします。API を変更したら `openapi/openapi.json` と `apps/web/src/api/generated.ts` を一緒に更新してください。

### ブラウザー別の検査

| コマンド                            | 対象                                   |
| ----------------------------------- | -------------------------------------- |
| `bun run test:e2e`                  | デスクトップ Chromium                  |
| `bun run test:e2e:edge`             | Microsoft Edge                         |
| `bun run test:e2e:android:emulated` | Chromium の Pixel 7 エミュレーション   |
| `bun run test:e2e:iphone`           | WebKit の iPhone 13 エミュレーション   |
| `bun run test:e2e:ipad`             | WebKit の iPad Pro 11 エミュレーション |
| `bun run test:e2e:webkit`           | デスクトップ WebKit                    |
| `bun run test:e2e:release`          | 上記のブラウザー検査を順番に実行       |
| `bun run test:e2e:android`          | ADB 接続した Android Chrome            |

E2E は作業ツリーの `data/e2e-vault` と `data/e2e-state` を作り直し、ポート 8787・8789 で検証用サーバーを起動します。専用の作業ツリーを用意し、両ポートにほかのサービスがいない環境で一つずつ実行してください。稼働中の配信ディレクトリーで実行すると、検査用ビルドが配信ファイルを書き換えます。
Nix が提供した実行ファイルを直接起動し、別途ブラウザーをダウンロードしません。
Linux の WebKit は Nix が用意する Mesa・EGL を使い、Docker daemon は不要です。
Edge は Microsoft の利用条件に従います。flake の unfree 許可は Edge に限定します。
公式配布のない aarch64 Linux では、Chromium と WebKit を使います。

実行ファイルを替える場合は `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`、
`PLAYWRIGHT_EDGE_EXECUTABLE_PATH`、`PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH` を明示します。
HTML Run の通信隔離には Chromium 152 以降が必要です。
Bun の固定入力とブラウザー用の `nixpkgs-browser` 入力は分離しています。

端末エミュレーションが模擬するのは画面寸法、タッチ機能、User-Agent です。
次の項目は別に確認します: OS のホーム画面への追加・ソフトウェアキーボード・実機固有のコーデック・保存データの削除。
タップ・長押しはタッチ入力で検査します。
リリース検査は端末エミュレーションを含み、実機 Android と NAS は専用環境で実行します。

WebKit のタブ終了検査では、バックエンドへの接続を失敗させて通信断と復旧を再現します。
固定版の WebKit では、オフライン設定で Service Worker の応答まで失敗するためです。[Playwright の報告](https://github.com/microsoft/playwright/issues/42775)
この検査中も `navigator.onLine` は true であり、iOS 実機の機内モードの検証とは区別します。

### 実操作で確かめること

通常のボタン・メニュー・キー・タッチで操作し、選んだ対象と実際に変わった対象を照合します。保存や同期が終わったら一覧と本文を読み直します。再読み込み後も残ること、取り消せること、競合や拒否の後に復旧できることも確かめます。

タブを閉じる変更なら、開いている順序と固定タブを画面で確認します。閉じた履歴から開き直せることも確かめます。

最初の画面反応と、結果を利用できるまでの時間は別々に測ります。タブの応答検査では DOM 更新と、その後の 2 回目のフレームコールバックを記録します。操作からそのコールバックまでが 100 ms 以内なら、画面反応時間の上限として扱います。超えた場合は操作時刻に対応する画像で反応を確認します。画像がなければ描画時間を判定できません。

試験ログの `timing` で実測時間と目標を比較できます。`overTarget: true` は目標時間を超えたことを示します。負荷を揃えて再計測してから判断してください。処理が完了しない場合、結果が誤っている場合、計測値を取得できなかった場合は試験が失敗します。

モックを使った検査では実接続や OS の共有・コピー・全画面までは確かめられません。該当する変更はその操作から検証します。

### 実機 Android

Chrome を備えたロック解除済みの専用テスト端末、または Android エミュレーターを接続します。
USB 接続権限とデバッグ許可はホスト・端末で設定します。
複数接続時は `SLATE_ANDROID_SERIAL` で対象を選びます。
ADB サーバーのポートは `ANDROID_ADB_SERVER_PORT` で指定します。既定値は 5037 です。

検査は Chrome を起動し直し、ADB のポート転送と debug app 設定を一時変更します。
終了時に転送を解除し、debug app 設定を戻します。
タップと Android のキー入力で、未送信の編集を残したタブの終了操作を確かめます。
現在・他・右側・左側・すべての終了と固定タブの保持を検査し、
オフライン再読み込み後の全文、再接続後のサーバー本文まで照合します。

## CI

[CI](../.github/workflows/ci.yml) は push・pull request・手動実行で動きます。最初に flake・ワークフロー・依存の導入を確認し、lint・型検査・単体テスト・ビルドを実行します。生成した API に差分がないことを確かめてから、E2E を Chromium → Android エミュレーション → WebKit の順に実行します。Edge・iPhone・iPad はリリース検査に含めます。

CI と同じ環境で個別のコマンドを実行するには `nix develop .#ci -c` を先頭に付けます。ジョブの制限時間と失敗時の trace の保存期間は CI の定義で確認できます。

## 機能とコマンドパレット

操作名で探す機能を追加したら、同じ変更でコマンドパレットにも登録します。画面と実行処理を共有し、対象の文書や選択に合わせて候補・説明・有効状態を変えます。同じ操作の単一選択版と複数選択版は一つの候補にまとめます。

履歴復元・修復・競合解決・端末データ消去・保存の保護は、対象を選ぶ画面か確認画面を開きます。フォームの値・確定と取消のボタン・個々の候補・カーソル移動は登録しません。通常のコピー・貼り付け・全選択は標準キーを使い、Slate 固有の貼り付けは登録します。

パレットを開く前の選択に作用すること、閉じた後にフォーカスが戻ることを確認します。ファイル選択・クリップボード・全画面は実際のブラウザーで実行してください。

## 日本語と英語の画面の文言

`apps/web/src/ui/ja.ts` が画面の文言のキーを定義し、`en.ts` にも同じキーが必要です。不足していると型検査が失敗します。コードでは `messages.ts` の `messages` から文言を読み、日時と数値の書式には `language.ts` の `locale` を使います。アクティビティの画面の文言は、両言語とも `apps/server/src/routes/activity.ts` にあります。直接開いたページは、`shared/language.ts` の `LANGUAGE_KEY` に保存された言語を、CSP がハッシュで許可したスクリプトで読みます。サーバーのコマンド（`backup-cli.ts` と移行失敗のメッセージ）は、同じファイルの `pickEnvironmentLanguage` でロケール環境変数から言語を選びます。どのメッセージにも両言語の文言が必要です。

単体テストとブラウザーのテストは日本語で実行します。英語の画面を試すテストでは、`e2e/language.spec.ts` のようにブラウザーの言語を指定します。

## NAS の実機検証

共有上の検証用フォルダーを `SLATE_TEST_VAULT_PARENT` に指定します。
利用中の Vault とその配下は指定せず、親フォルダーまたは検証専用の場所を使います。

```sh
bun test apps/server/test/nas-vault.test.ts
```

検査は `.slate-nas-test-*` の一時 Vault と、ローカルの一時状態フォルダーを作成します。
終了後は両方を削除し、共有上にも一時 Vault が残っていないことを確認します。
