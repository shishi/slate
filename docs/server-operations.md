# サーバーの設定と運用

サーバーを管理する人向けに、保存先、起動、公開範囲、バックアップと復元を説明します。
画面の使い方は[操作ガイド](user-guide.md)、開発環境と検証は[開発ガイド](development.md)を参照してください。
以下のコマンドはリポジトリールートで実行します。
Main は Vault とブラウザー画面を提供するサーバー、Run は HTML 実行専用の別サーバーです。

## 動作要件

- Bun 1.3.13
- Linux では GNU coreutils 9.5 以上（データを上書きしない移動に `mv --no-copy`、対応するファイルシステムでは既存ファイルの原子的置換に `mv --exchange` を使用）
- Vault は、ローカルディスクまたは OS にマウントした NAS の書き込み可能なフォルダーを使用できます。NAS の必要条件は[こちら](#nas-を-vault-にする)を参照してください。
- 状態（state）フォルダーはサーバーのローカルディスクに置くことが前提です。Vault の外に、書き込み可能なフォルダーを用意します。

このリリースは 1 つの Vault だけを扱います。
認証機能はありません。
通常のローカル実行は `127.0.0.1` だけで公開します。

## 環境変数

| 変数 | 必須 | 既定値 | 用途 |
| --- | --- | --- | --- |
| `SLATE_VAULT_ROOT` | 必須 | なし | Vault の絶対パス |
| `SLATE_STATE_ROOT` | 必須 | なし | SQLite、履歴、ごみ箱、一時状態を置く絶対パス |
| `SLATE_ALLOWED_ORIGIN` | 任意 | `http://localhost:5173` | 変更リクエストを許可するブラウザー Origin |
| `SLATE_WEB_ROOT` | 本番のみ | なし | ビルド済み Web ファイルの絶対パス |
| `SLATE_RUN_ORIGIN` | Run使用時 | なし | Mainと異なるRunの公開Origin。末尾の`/`を付けない |
| `SLATE_MAIN_ORIGIN` | Runプロセスのみ | なし | 埋め込みと実行要求を許可するMainの公開Origin |
| `HOST` | 任意 | `127.0.0.1` | HTTP 待ち受けアドレス |
| `PORT` | 任意 | `8787` | HTTP 待ち受けポート |
| `SLATE_VERSION` | 任意 | `0.1.0` | Status API が返すバージョン |

公開 Origin を変更する場合は、`SLATE_ALLOWED_ORIGIN` も完全一致する値へ変更します。

## NAS を Vault にする

Slate サーバーの OS で NAS の共有をマウントし、マウント内のフォルダーを
`SLATE_VAULT_ROOT` に指定します。共有への読み書き権限が必要です。
`SLATE_STATE_ROOT` はサーバーのローカルディスクに置き、Vault と分離します。
SQLite、履歴、ごみ箱はこのローカルの状態フォルダーに残ります。

Linux の SMB マウントなど、原子的なファイル交換に対応しない保存先では、
旧版を同じフォルダーへ退避し、新版を上書きせずに公開します。
保存先にはハードリンク、上書きしない移動、ファイルとディレクトリの同期が必要です。
Slate の読み取りは保存処理と順序を調整し、退避途中の状態を本文・一覧・検索・スキャンへ返しません。
読み取り同士は並行して処理します。未完了の保存操作が残っている間は、
削除を示す 404 や空の一覧ではなく、一時利用不可を示す 503 を返します。
退避から公開までの間、外部アプリケーションは対象ファイルの一時的な不在を観測し得ます。
他のアプリケーションが同名ファイルを作成した場合は上書きせず、競合として両版を保持します。
通信断やプロセス停止で残った退避ファイルは、NAS に再接続した状態でサーバーを再起動すると、
既存の操作台帳に基づいて復旧します。外部変更と衝突する場合は自動上書きしません。
`.slate-tmp-*` は復旧に使用するため、手動で削除しないでください。

共有上の動作を検証する場合は、[NAS の実機検証](development.md#nas-の実機検証)を参照してください。

## ビルド済みサーバーの起動

標準は Nix が提供する実行環境での起動です。上の環境変数を設定し、依存を導入してビルドします。

```sh
nix develop -c bun install --frozen-lockfile
nix develop -c bun run build
```

```sh
SLATE_WEB_ROOT="$PWD/apps/web/dist" SLATE_ALLOWED_ORIGIN=http://127.0.0.1:8787 SLATE_RUN_ORIGIN=http://127.0.0.1:8789 nix develop -c bun apps/server/dist/index.js
```

ブラウザーで `http://127.0.0.1:8787` を開きます。
HTML 実行を使う場合は、別のターミナルまたは別サービスで Run を起動します。

```sh
HOST=127.0.0.1 PORT=8789 SLATE_MAIN_ORIGIN=http://127.0.0.1:8787 nix develop -c bun apps/server/dist/html-run-server.js
```

## 作業ツリーから起動するサーバーの更新

`apps/server/dist` と `apps/web/dist` を直接使用する場合は、
Main と Run を起動元のプロセスマネージャーで停止してから更新します。
稼働中にビルドすると、配信途中の Web ファイルが置き換わり、読み込みに失敗する場合があります。
使用するソースと lockfile を揃え、リポジトリールートで実行します。

```sh
bun install --frozen-lockfile
bun run build
```

依存の導入とビルドが両方成功した場合だけ、同じ環境変数でサーバーを起動します。
更新中は利用できません。失敗時は停止を維持し、不完全な成果物が自動起動しないよう、
使用するプロセスマネージャーの起動設定も管理してください。
起動後は Main の `/readyz` と、利用している場合は Run の `/` が応答することを確認します。

切り戻しはソースと lockfile を戻し、停止・依存の導入・ビルド・起動を同じ順で行います。
Vault と state は保持します。戻すアプリが現在のデータ形式を扱えることが条件です。
ブラウザー内の保存形式も対象です。この版は IndexedDB をバージョン 5 へ更新し、既存の下書きと保留操作を保持します。
バージョン 4 を要求する旧版の Web アプリは、更新後の端末データを開けません。
未同期内容がある場合はサイトデータを削除せず、対応する Web アプリで同期・復旧してください。
データの復元が必要な場合は、[バックアップと復元](#バックアップと復元)を参照してください。

## OCI コンテナー

コンテナーは二次的な配備・実行環境です。開発と標準の検証には Nix を使います。
Docker または Podman の実行環境はホスト側で用意します。

ランタイムは UID/GID `10001` の非 root ユーザーで動きます。
`compose.yaml` は Main と Run を localhost だけへ公開する起動構成です。
初回はイメージをビルドし、空の保存先を作成してコンテナーの UID/GID に所有者を合わせます。
所有者の設定時だけ root でコマンドを実行し、サーバーは UID/GID `10001` で起動します。

```sh
mkdir -p data/compose-vault data/compose-state
docker compose build
docker compose run --rm --no-deps --user 0 slate chown 10001:10001 /vault /state
docker compose up
```

既存データを使う場合は、配下のファイルにもコンテナーから読み書きできる所有者・権限を設定してください。
`data/compose-vault` と `data/compose-state` は Git とコンテナービルドの対象から除外しています。

Compose は Main と Run を別のコンテナーで起動します。
Run は `Containerfile` の `html-run` ターゲットで、静的な実行ホストだけを含みます。
Vault、SQLite、環境ファイル、認証情報をマウントせず、ファイルシステムも読み取り専用です。
ブラウザーで `http://127.0.0.1:8787` を開きます。Run は `http://127.0.0.1:8789` です。

Rootless Podman で Main だけを起動する場合は、別の保存先を用意します。
この構成には Run がないため、HTML のスクリプト実行は利用できません。

```sh
mkdir -p data/podman-vault data/podman-state
podman unshare chown -R 10001:10001 data/podman-vault data/podman-state
podman build -f Containerfile -t slate:local .
podman run --rm -p 127.0.0.1:8787:8787 -v "$PWD/data/podman-vault:/vault" -v "$PWD/data/podman-state:/state" slate:local
```

## 公開範囲とホスト管理

このリポジトリーは TLS、Tailscale Service、Tailscale Grants を管理しません。
それらはホスト管理の責務です。
外部の `nix-config` などから生成できます。

固定した二つのHTTPSホストで公開する場合は、Tailscaleの管理画面で
`slate` と `slate-run` のServiceを定義し、それぞれTCP443番を登録します。
タグ付きのホスト、MagicDNS、HTTPSを有効にしたtailnetと、Tailscale 1.94以降のクライアントを使います。
既存のtailnetの信頼範囲で両Serviceへのアクセスを許可してください。
設定とホストの承認要件は[Tailscale Servicesの公式手順](https://tailscale.com/docs/features/tailscale-services)に従います。
次の `tailnet-name.ts.net` は、管理画面に表示される実際のDNSサフィックスへ置き換えます。
初回は上の Compose 手順で保存先を初期化してから、次の構成で起動します。

```sh
export SLATE_MAIN_ORIGIN=https://slate.tailnet-name.ts.net
export SLATE_RUN_ORIGIN=https://slate-run.tailnet-name.ts.net
docker compose -f compose.yaml -f compose.tailscale.yaml up --build -d
tailscale serve --service=svc:slate --https=443 http://127.0.0.1:8787
tailscale serve --service=svc:slate-run --https=443 http://127.0.0.1:8789
tailscale serve status
```

管理画面で両Serviceのホストを承認し、表示されたHTTPS URLからMainを開きます。
Origin設定はそのURLと完全一致させ、Runの通信制限ヘッダーをプロキシで除去しないでください。

`localhost` 以外で PWA のインストールとオフライン動作を使うには HTTPS が必要です。
平文 HTTP はオンライン閲覧と基本編集の動作確認にだけ使ってください。

認証がないため、Slate を信頼できないネットワークへ直接公開しないでください。
現在の Containerfile はコンテナー内で `0.0.0.0` を待ち受けます。
Compose はホスト側を `127.0.0.1` に限定します。

## 既存メモの日時を移行する

作業ツリーの `scripts/migrate-note-timestamps.ts` は、Vault 内の Markdown を対象に、
旧 `created`・`updated` を `created_at`・`updated_at` へ統一します。
通常の編集・同期では、この移行を自動実行しません。

- `Z` やオフセットがある日時は、同じ瞬間を表す JST（`+09:00`）へ変換します。
- タイムゾーンなしの日時は JST として扱います。日付だけの値は当日 00:00 JST に補完します。
- 旧キーと管理キーの両方がある場合は、最も古い作成日時と最も新しい更新日時を採用します。
- 移行した旧キーを削除し、本文と日時以外の属性値、文字コード、BOM、改行形式を保持します。

対象の Vault と状態フォルダーを環境変数へ設定し、まず変更予定の件数を確認します。
既定ではファイルを変更しません。隠しディレクトリーも調べますが、シンボリックリンクは辿りません。

```sh
bun scripts/migrate-note-timestamps.ts
```

適用前に Slate と外部エディターを停止し、[バックアップ](#バックアップと復元)を作成してください。
同じ環境変数を設定した状態で適用します。

```sh
bun scripts/migrate-note-timestamps.ts --apply
```

全対象の日時を読み取って変換可能か確認してから、ファイルごとに保存します。
作成・更新のどちらかに移行元がない場合、不正な日時や YAML がある場合は、書き込み前に停止します。
稼働中の Slate と状態フォルダーを同時使用せず、保留中の操作があれば適用を拒否します。
処理中にファイルの内容が変わった場合は上書きせず停止します。
完了したファイルは履歴と操作 Undo に残り、再実行では移行済みのファイルを変更しません。
適用後は件数を再確認して Slate を起動します。

## バックアップと復元

Slate を停止し、Vault と状態フォルダーを変更する外部ツールも停止してから、
未作成のバックアップ先を指定します。保存先の親フォルダーは先に作成してください。

```sh
SLATE_VAULT_ROOT=/data/vault SLATE_STATE_ROOT=/data/state bun run backup --output /backups/slate-copy
```

Vault の全エントリー、SQLite の確定済み内容、履歴、ごみ箱、添付設定を保存します。
シンボリックリンクはリンク先を辿らずリンク自体を保存します。通常ファイルのバイト列、
アクセス権の許可ビット、更新日時を保持し、所有者、拡張属性は保存しません。
manifest に起動設定とエントリー一覧を記録し、SHA-256 で内容を検証します。
コピー中の外部変更を検出すると確定しません。未完了の操作台帳がある場合は、
Slate の起動時復旧を完了してから停止してください。

復元は既存データを上書きせず、未作成の Vault と状態フォルダーへ行います。
両方の親フォルダーを先に作成し、まず dry-run でチェックサム、SQLite、復元先を確認します。

```sh
bun run restore --input /backups/slate-copy --vault-root /data/restored-vault --state-root /data/restored-state --dry-run
bun run restore --input /backups/slate-copy --vault-root /data/restored-vault --state-root /data/restored-state
```

dry-run は復元先を作成しません。復元成功後は `SLATE_VAULT_ROOT` と `SLATE_STATE_ROOT` を
復元先へ変更して起動します。manifest の設定は自動適用しません。
復元中断後は同じコマンドを再実行できます。途中の状態からのサーバー起動は拒否し、
復元先が外部変更された場合は上書きせず中止します。
コンテナー内では `bun /app/apps/server/dist/backup-cli.js backup` または `restore` に同じ引数を渡します。

既存 DB の形式を更新する起動では、移行前に状態フォルダー内の
`.slate-migration-backups/` へ同じ形式のバックアップを自動保存します。
この内部保存先はバックアップ対象から除外し、コピーの入れ子を防ぎます。
状態フォルダーを置くストレージに、Vault と状態のコピーを保存できる空き容量が必要です。
新規 DB の初期化と同じ形式の DB の再起動では自動バックアップを作りません。
保留中の操作が残っている場合は移行せず、元のバージョンで起動時復旧を完了する必要があります。

バックアップ完了後に、DB の形式変更を単一トランザクションで実行します。
失敗時は変更をロールバックして起動を中止し、保存先と dry-run 復元コマンドを表示します。
復元先の DB は移行前の形式です。アプリの元のバージョンと復元先の起動設定を使用します。
アプリが対応する形式より新しい DB の起動は拒否します。内部バックアップは自動削除しません。
