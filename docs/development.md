# 開発と検証

開発・検証は Nix の devShell で実行します。
この文書のコマンドはリポジトリールートを前提にします。
配備とデータ保全は[運用ガイド](server-operations.md)、挙動の契約は[機能仕様](feature-reference.md)を参照してください。

## 環境を用意する

```sh
nix develop
bun install --frozen-lockfile
cp .env.example .env
```

`default` と `ci` の devShell は同じツールを提供します。
Bun、GNU coreutils、Git、actionlint、nixfmt、ADB、Android 用ドライバーと、Chromium・WebKit・FFmpeg を含みます。
Microsoft Edge は公式配布のあるプラットフォームで使えます。

OS 側の依存は `flake.lock`、JavaScript 側は `package.json` と `bun.lock` で管理します。
サーバーだけでなく Vitest、Playwright、生成ツールも Bun で起動します。
`bunfig.toml` の設定は Node 向け shebang のツールにも Bun を使わせます。
Node.js の別インストールは不要です。

## 開発サーバーの起動

`.env` の `SLATE_VAULT_ROOT` に Vault の絶対パスを指定します。
`SLATE_STATE_ROOT` は Vault 外のローカルディスク上の別フォルダーにします。
Nix シェル内で Main と Vite を起動します。

```sh
SLATE_RUN_ORIGIN=http://127.0.0.1:8789 bun run dev
```

画面は `http://localhost:5173` です。
Vite が API を Main の `127.0.0.1:8787` へ転送します。
HTML のスクリプト実行を使う場合は、別のターミナルで Run を起動します。

```sh
PORT=8789 SLATE_MAIN_ORIGIN=http://localhost:5173 nix develop -c bun run dev:run
```

Main と Run は異なる Origin にします。
ビルド済み成果物の起動方法は[運用ガイド](server-operations.md#ビルド済みサーバーの起動)に記載しています。

## 検査とビルド

Nix シェル内で実行します。

```sh
bun run lint
bun run typecheck
bun run test
bun run build
```

`test` は Bun のサーバー・共有コードのテストと、Vitest の Web テストを実行します。
Vitest は `JSC_useFTLJIT=false` を指定します。
Bun 1.3.13 の最適化 JIT による jsdom テストの停止とメモリー増大を避ける、テスト専用の設定です。
上流の関連報告は [Bun #42169](https://github.com/oven-sh/bun/issues/42169) にあります。

`build` は OpenAPI 3.1 文書と Orval のブラウザークライアントを再生成します。
API を変更したら、`openapi/openapi.json` と `apps/web/src/api/generated.ts` も更新します。

### ブラウザー別の検査

| コマンド | 対象 |
| --- | --- |
| `bun run test:e2e` | デスクトップ Chromium |
| `bun run test:e2e:edge` | Microsoft Edge |
| `bun run test:e2e:android:emulated` | Chromium の Pixel 7 エミュレーション |
| `bun run test:e2e:iphone` | WebKit の iPhone 13 エミュレーション |
| `bun run test:e2e:ipad` | WebKit の iPad Pro 11 エミュレーション |
| `bun run test:e2e:webkit` | デスクトップ WebKit |
| `bun run test:e2e:release` | 上記のブラウザー検査を順番に実行 |
| `bun run test:e2e:android` | ADB 接続した Android Chrome |

各コマンドが同じ Vault fixture とポートを使うため、同時に実行しません。
Nix が提供した実行ファイルを直接起動し、別途ブラウザーをダウンロードしません。
Linux の WebKit は Nix が用意する Mesa・EGL を使い、Docker daemon は不要です。
Edge は Microsoft の利用条件に従います。flake の unfree 許可は Edge に限定します。
公式配布のない aarch64 Linux では、Chromium と WebKit を使います。

実行ファイルを替える場合は `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`、
`PLAYWRIGHT_EDGE_EXECUTABLE_PATH`、`PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH` を明示します。
HTML Run の通信隔離には Chromium 152 以降が必要です。
Bun の固定入力とブラウザー用の `nixpkgs-browser` 入力は分離しています。

端末エミュレーションが模擬するのは画面寸法、タッチ機能、User-Agent です。
OS のホーム画面への追加、ソフトウェアキーボード、実機固有のコーデック、保存データ削除は別に確認します。
画面寸法だけをモバイルに変えたマウス操作を、実際のタップ・長押し検査と混同しません。
リリース検査は端末エミュレーションを含み、実機 Android と NAS は専用環境で実行します。

WebKit のタブ終了検査では、バックエンドへの接続を失敗させて通信断と復旧を再現します。
Playwright 1.61.1 の WebKit では、オフライン設定が Service Worker の返す応答まで失敗させるためです
（[上流の報告](https://github.com/microsoft/playwright/issues/42775)）。
この検査中も `navigator.onLine` は true であり、iOS 実機の機内モードの検証とは区別します。

### 実操作で確かめること

テスト終了コードと画面内の結果を区別します。
自動テストでは DOM の更新時間を判定し、2 回目のフレームコールバックまでの時間を別に記録します。
DOM 更新後の 2 回目のコールバックが 100ms 以内なら、画面反応の保守的な上限として扱います。
コールバック時刻を、最初に画面が変わった時刻そのものとは同一視しません。
100ms を超えたケースには注記を付け、操作時刻と対応する取得画像による画面反応の確認を必須とします。
DOM の判定だけが合格しても、必要な画像が不足する場合は画面反応を未確認とします。
通常のボタン・メニュー・キーボード・タッチ操作から実行し、次を確認します。

- 画面に見える対象が、実際に変わった対象と一致すること
- 保存、ファイル操作、同期の結果が本文・一覧・後続操作へ反映すること
- 再読み込み後も本文と必要な状態を保持すること
- Undo、競合、拒否、復旧で既存内容を上書きしないこと
- 押下の反応と結果を利用できるまでの時間が、通常操作を妨げないこと

タブを閉じる検査では、内部の配列だけでなく、利用者に見える開いているファイルの一覧を照合します。
左右の順序、固定タブ、一括終了、閉じた履歴からの再オープンも確認します。
Mock した API・ツリー・クリップボードの検査は、その範囲の検査として扱います。
実接続や OS の共有・コピー・全画面の成立は、対応する入口から別に確認します。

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

[CI の定義](../.github/workflows/ci.yml)が実行対象の正本です。
push、pull request、手動実行で、Nix flake、workflow、依存導入、lint、型検査、単体テスト、ビルドを検査します。
生成 API に差分がないことを確認し、Chromium、Android エミュレーション、WebKit を順番に実行します。
Edge、iPhone、iPad はリリース用コマンドで実行します。
ジョブは 30 分を上限とし、失敗した E2E の trace を 7 日間 artifact に保持します。

CI と同じ devShell を使う例です。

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

## 機能とコマンドパレット

操作名から呼び出す価値がある機能は、同じ変更でコマンドパレットへ登録します。
機能の操作一覧と既存の実行処理を共有し、文書・選択に応じた表示と無効条件を設定します。
同じ目的の単一・複数選択操作はまとめ、候補の説明で対象を明示します。

履歴復元、修復、競合解決、端末データ消去、保存の保護は関連画面への入口にします。
対象選択と確認を保持します。
フォーム値、確定・取消、個別候補、細かなカーソル移動、ブラウザー標準操作は個別登録しません。
通常の文字コピー・貼り付け・全選択は標準キーを使い、Slate 固有の貼り付けは登録します。

パレットから機能へ到達し、対象の文書・選択を保持し、閉じた後のフォーカスが戻ることを確認します。
ファイル選択、クリップボード、全画面など、利用者の入力を起点とする機能もブラウザーで実行します。

## NAS の実機検証

共有上の検証用フォルダーを `SLATE_TEST_VAULT_PARENT` に指定します。
利用中の Vault とその配下は指定せず、親フォルダーまたは検証専用の場所を使います。

```sh
bun test apps/server/test/nas-vault.test.ts
```

検査は `.slate-nas-test-*` の一時 Vault と、ローカルの一時状態フォルダーを作成します。
終了後は両方を削除し、共有上にも一時 Vault が残っていないことを確認します。
