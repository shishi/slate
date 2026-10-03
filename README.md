# Slate

Slate は、単一の実ファイル Vault をブラウザーで編集するローカル PWA です。
Vault を独自形式へ変換せず、Markdown、HTML、UTF-8 テキスト、画像、PDF を扱います。

## 前提

- Bun 1.3.13
- Linux では GNU coreutils 9.5 以上（データを上書きしない移動に `mv --no-copy`、既存ファイルの原子的置換に `mv --exchange` を使用）
- 書き込み可能な Vault ディレクトリー
- Vault の外にある書き込み可能な状態ディレクトリー

このリリースは 1 つの Vault だけを扱います。
認証機能はありません。
通常のローカル実行は `127.0.0.1` だけで公開します。

## Nix 開発環境

```sh
nix develop
bun install --frozen-lockfile
bun --bun playwright install chromium webkit
cp .env.example .env
```

Nix devShell はブラウザーの実行ライブラリーを提供します。
Playwright は依存バージョンに一致するブラウザー revision を上のコマンドで導入します。

`.env` の `SLATE_VAULT_ROOT` と `SLATE_STATE_ROOT` を絶対パスへ変更します。
2 つのルートは別のディレクトリーにします。

```sh
bun run dev
```

ブラウザーで `http://localhost:5173` を開きます。
Vite は `/api` を `http://127.0.0.1:8787` へ転送します。

## 環境変数

| 変数 | 必須 | 既定値 | 用途 |
| --- | --- | --- | --- |
| `SLATE_VAULT_ROOT` | 必須 | なし | Vault の絶対パス |
| `SLATE_STATE_ROOT` | 必須 | なし | SQLite、履歴、Trash、一時状態を置く絶対パス |
| `SLATE_ALLOWED_ORIGIN` | 任意 | `http://localhost:5173` | 変更リクエストを許可するブラウザー Origin |
| `SLATE_WEB_ROOT` | 本番のみ | なし | ビルド済み Web ファイルの絶対パス |
| `HOST` | 任意 | `127.0.0.1` | HTTP 待ち受けアドレス |
| `PORT` | 任意 | `8787` | HTTP 待ち受けポート |
| `SLATE_VERSION` | 任意 | `0.1.0` | Status API が返すバージョン |

公開 Origin を変更する場合は、`SLATE_ALLOWED_ORIGIN` も完全一致する値へ変更します。

## テストとビルド

```sh
bun run test
bun run typecheck
bun run lint
bun run build
bun run test:e2e
nix develop -c bun run test:e2e:webkit
```

Playwright の test runner は Node.js で起動します。`bun --bun playwright`
は複数 spec の収集時に空の `BuildMessage` で停止するため使用しません。
アプリケーションと build は Bun のままです。

`bun run build` は OpenAPI 3.1 文書とブラウザークライアントも更新します。
ビルド済みサーバーは次のコマンドで起動します。

```sh
SLATE_WEB_ROOT="$PWD/apps/web/dist" \
SLATE_ALLOWED_ORIGIN=http://127.0.0.1:8787 \
bun apps/server/dist/index.js
```

## OCI コンテナー

```sh
mkdir -p example-vault example-state
podman unshare chown -R 10001:10001 example-vault example-state
podman build -f Containerfile -t slate:local .
podman run --rm \
  -p 127.0.0.1:8787:8787 \
  -v "$PWD/example-vault:/vault" \
  -v "$PWD/example-state:/state" \
  slate:local
```

ランタイムは UID/GID `10001` の非 root ユーザーで動きます。
上の `podman unshare chown` は rootless Podman 用です。
Docker ではランタイムの UID/GID 対応に合わせてマウント先の所有者を設定してください。

Compose の例も同じく localhost だけへ公開します。

```sh
docker compose -f compose.example.yaml up --build
```

## 公開範囲とホスト管理

このリポジトリーは TLS、Tailscale Service、Tailscale Grants を管理しません。
それらはホスト管理の責務です。
外部の `nix-config` などから生成できます。

`localhost` 以外で PWA のインストールとオフライン動作を使うには HTTPS が必要です。
平文 HTTP はオンライン閲覧と基本編集の動作確認にだけ使ってください。

認証がないため、Slate を信頼できないネットワークへ直接公開しないでください。
現在の Containerfile はコンテナー内で `0.0.0.0` を待ち受けます。
Compose はホスト側を `127.0.0.1` に限定します。

## 添付先の設定

ヘッダーの「設定」から、添付先ディレクトリーを Vault 相対パスで指定します。
既定値は `_assets/` です。`media/attachments` のような入れ子も指定できます。
必要なディレクトリーは添付時に作成します。

添付先は同じ Vault の全端末で共有します。
表示モード、ペイン幅、タブなどの設定は端末ごとに保持します。
設定変更は新しい添付に適用し、既存ファイルとリンクはそのまま保持します。
未参照アセット検出は、設定変更前の添付先も対象にします。
添付と設定変更にはオンライン接続が必要です。

## 端末のストレージ確認

「設定」の「この端末のストレージ」で、ブラウザーの概算使用量・容量、
永続化許可、オンライン限定ファイルのパスとサイズを確認します。
「表示を更新」で最新の状態を読み取ります。オフラインでも使えます。

容量不足で古く使っていない複製を除外した場合と、初期複製を保持できなかった場合は、
一覧に理由を表示します。旧記録の理由は推定せず、記録なしと表示します。
使用量と容量はこのサイトのブラウザーストレージ全体の概算で、サーバーの Vault 容量ではありません。
取得に対応していないブラウザーでもファイル一覧を確認できます。

## 複数端末のテキスト編集

通常の本文保存では、保持した共通旧版を基準に、別々の箇所の変更を自動で統合します。
保存の応答待ちに追加した入力にも他端末の変更を反映し、続けて保存します。
エディターの `Mod-Z` は、変更されていない領域の入力を戻す際に他端末の変更を保持します。

共通旧版がない場合や異なる変更の範囲が重なる場合は、自動保存を止めます。
「保存競合の解決」でローカル版とサーバー版を比較し、残す版を選びます。
競合マーカーを本文へ書き込みません。
オフラインで続けて保存した編集は、再接続後に手動解決が必要になる場合があります。
その場合も両版を保持します。
API の保存は `autoMerge: true` を指定した要求だけを自動統合します。
未指定と `false` は基準リビジョンの一致を要求します。

## 外部 Markdown の日時更新

外部エディターで Markdown を変更すると、監視または定期走査で検知した変更の
`updated_at` をサーバー時刻で更新します。`created_at`、本文、文字コード、BOM、改行形式を保持し、
日時反映前の外部版は履歴から取得できます。反映前に別の変更が入った場合は上書きしません。

対象は有効な YAML に `created_at` と `updated_at` があるファイルです。
初回起動で取り込む既存ファイルは変更せず、取り込み済みファイルの停止中の変更は起動時に反映します。
YAML が壊れているファイルと管理日時が不足しているファイルは変更しません。
「状態」のスキャン結果に、対象パスと修復が必要な理由を表示します。
不足した日時の推定元を示す修復プレビューと明示修復は、実装決定済みの未完了項目です。

## 履歴の比較と復元

ファイルを開き、右ペインの「履歴」からリビジョンを選びます。
テキストは現在の内容と比較し、バイナリーは情報を確認してダウンロードできます。
「この版を復元」から確認後に復元します。
直前の本文保存と履歴復元は、同じペインから Undo できます。
エディター内の文字編集の Undo は、従来どおり `Mod-Z` です。

履歴の参照と操作にはオンライン接続が必要です。
未保存・未同期内容や競合がある間は復元と操作単位の Undo を止めます。
履歴の復元は文字コード、改行、Markdown の日時を含む元のバイト列を戻します。
現在のリビジョンが変わった場合は上書きせず拒否します。

履歴は `SLATE_STATE_ROOT` の `history/` に保持します。
初回取り込みより前の旧内容と、監視や走査が観測できなかった外部版は復元できません。
履歴の自動削除はありません。保全時は Vault と状態ディレクトリーを両方保持してください。
整合した時点を作るバックアップ・復元コマンドは、実装決定済みの未完了項目です。

## 実装状況

実装済み、制限付き、未実装、対象外、未確認の機能は
[実装状況](docs/implementation-status.md)にまとめています。
アプリ内の「状態」パネルは、この文書の要約を表示します。
