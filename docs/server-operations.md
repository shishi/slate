# サーバーの設定と運用

Slate Main は Vault、HTTP API、ブラウザー画面を提供します。
Run は HTML のスクリプト実行を隔離する別サーバーです。
この文書は、保存先・起動・更新・公開・データ復元を管理する人向けです。
操作方法は[操作ガイド](user-guide.md)、テストは[開発ガイド](development.md)を参照してください。
コマンドはリポジトリールートで実行します。

## 動作要件

Bun 1.3.13 と、Linux では GNU coreutils 9.5 以上を使用します。
Nix の devShell が必要な実行ツールを提供します。
移動には coreutils の `mv -nT --no-copy` を使います。
`-n` は既存項目の上書きを防ぎ、`-T` は移動先を格納先ディレクトリーとして扱わない指定です。
`--no-copy` は rename が失敗した場合のコピーへの切り替えを防ぎます。
対応する保存先では `mv --exchange` を原子的置換に使います。

一つの Main に一つの Vault を指定します。
Vault は書き込み可能なローカルフォルダー、または OS にマウントした NAS に置けます。
状態フォルダーは Vault の外に分離し、サーバーのローカルディスクへ置きます。
SQLite、履歴、ごみ箱、一時状態を含むため、Vault と状態フォルダーは対応する組で管理します。

Slate は認証を提供しません。
既定の待受は `127.0.0.1` です。アクセスを許可した端末だけが到達するようホスト側で管理します。

## 環境変数

| 変数 | 指定条件 | 既定値 | 内容 |
| --- | --- | --- | --- |
| `SLATE_VAULT_ROOT` | 必須 | なし | Vault の絶対パス |
| `SLATE_STATE_ROOT` | 必須 | なし | Vault 外の状態フォルダーの絶対パス |
| `SLATE_ALLOWED_ORIGIN` | 公開 URL に合わせる | `http://localhost:5173` | ブラウザーの変更要求を許可する Origin |
| `SLATE_WEB_ROOT` | ビルド済み画面の配信時 | なし | Web 成果物の絶対パス |
| `SLATE_RUN_ORIGIN` | HTML 実行時 | なし | Main と異なる Run の公開 Origin |
| `SLATE_MAIN_ORIGIN` | Run プロセス | なし | 実行要求・埋め込みを許可する Main の Origin |
| `HOST` | 任意 | `127.0.0.1` | 待受アドレス |
| `PORT` | 任意 | `8787` | 待受ポート |
| `SLATE_VERSION` | 任意 | `0.1.0` | Status API の版表示 |

Origin は実際の公開 URL と完全一致させ、末尾に `/` を付けません。
Vault と状態フォルダーは起動時に設定し、ブラウザー設定からは変更しません。

## NAS を Vault にする

サーバー OS へ共有をマウントし、その中の Vault を `SLATE_VAULT_ROOT` に指定します。
共有には読み書き権限に加え、ハードリンク、上書きしない移動、ファイル・ディレクトリーの同期が必要です。
`SLATE_STATE_ROOT` は共有へ移さず、ローカルディスクへ置きます。

原子的なファイル交換ができない保存先では、旧版を同じフォルダーへ退避し、新版を上書きしない方法で公開します。
Slate 内の本文・一覧・検索・スキャンは保存処理と順序を調整し、中間状態を返しません。
読み取り同士は並行して実行します。
未完了の保存が残る場合は、削除を表す 404 や空一覧ではなく、一時利用不可の 503 を返します。

外部アプリケーションは、退避から公開までの一時的な不在を観測する場合があります。
外部アプリが同名項目を作れば、上書きせず競合として両版を保持します。
通信断・停止で残った退避は、NAS に再接続してから起動すると操作台帳に従って復旧します。
`.slate-tmp-*` は復旧用なので手動削除しません。
共有固有の挙動は[実機検証](development.md#nas-の実機検証)で確認します。

## ビルド済みサーバーの起動

Vault と状態フォルダーの環境変数を設定し、Nix 環境で依存導入・ビルドを実行します。

```sh
nix develop -c bun install --frozen-lockfile
nix develop -c bun run build
```

Main を起動します。

```sh
SLATE_WEB_ROOT="$PWD/apps/web/dist" SLATE_ALLOWED_ORIGIN=http://127.0.0.1:8787 SLATE_RUN_ORIGIN=http://127.0.0.1:8789 nix develop -c bun apps/server/dist/index.js
```

画面は `http://127.0.0.1:8787` です。
HTML のスクリプト実行を使う場合は、別のターミナルまたはサービスで Run を起動します。

```sh
HOST=127.0.0.1 PORT=8789 SLATE_MAIN_ORIGIN=http://127.0.0.1:8787 nix develop -c bun apps/server/dist/html-run-server.js
```

Main の `/readyz`、Run の `/` を取得し、画面からファイルの読み取り・保存を確認します。
待受の応答だけを Vault 操作の成立としません。

## 作業ツリーから起動するサーバーの更新

ビルド済み `apps/server/dist` と `apps/web/dist` を使う構成では、Main と Run を停止してから更新します。
稼働中のビルドは、配信中の Web 成果物を置き換えるためです。
ソースと lockfile を揃え、Nix の devShell で実行します。

```sh
bun install --frozen-lockfile
bun run build
```

両方が成功した場合だけ、同じ環境変数で再起動します。
更新中の停止を許容する方式です。失敗したら停止を維持し、不完全な成果物を自動起動させません。
使用するプロセスマネージャーでも、この起動条件を守ります。
起動後に Main、Run、通常の Vault 操作を確認します。

切り戻しは旧ソースと lockfile に戻し、同じ停止・依存導入・ビルド・起動を行います。
Vault と状態フォルダーは保持します。
戻すアプリが現在のサーバーと端末のデータ形式を扱えることが必要です。

端末の IndexedDB はバージョン 5 と 6 を扱います。
バージョン 6 は、ごみ箱に移す保留操作だけを取得する索引を追加します。
既存の下書き、保留操作、競合とファイル内容は保持します。

他の Slate タブが端末データを使用している間は、バージョン 5 のまま起動します。
すべてのタブを閉じた後の起動で、移行を試みます。
Web Locks が使えないブラウザーでは、自動移行せず既存の形式を使います。
移行が容量不足で取り消された場合も、バージョン 5 で起動します。
別の接続が移行を妨げた場合は、他のタブを閉じて画面の「再試行」を選びます。

切り戻し先には、バージョン 5 と 6 の両方を開ける Web アプリが必要です。
バージョン 5 だけを要求する旧版は、移行後の端末データを開けません。
未同期内容があれば、サイトデータを消さず対応版で同期・復旧します。
サーバーのデータを戻す場合は[バックアップと復元](#バックアップと復元)を使います。
このバックアップには、ブラウザーだけに残る未同期内容は含まれません。

## OCI コンテナー

コンテナーは配備・実行の代替環境です。開発・標準検証には Nix を使います。
Docker または Podman はホスト側で用意します。

`compose.yaml` は Main と Run を別コンテナーで起動し、ホストでは localhost にだけ公開します。
実行ユーザーは UID/GID `10001` です。
初回は空の保存先を用意し、初期化時だけ root で所有者を合わせます。

```sh
mkdir -p data/compose-vault data/compose-state
docker compose build
docker compose run --rm --no-deps --user 0 slate chown 10001:10001 /vault /state
docker compose up
```

既存データでは、配下も UID/GID `10001` から読み書きできる権限が必要です。
この二つの保存先は Git とコンテナービルドから除外します。
Main は `http://127.0.0.1:8787`、Run は `http://127.0.0.1:8789` です。
Run は `Containerfile` の `html-run` ターゲットを使い、静的な実行ホストだけを含みます。
Vault、SQLite、環境ファイル、認証情報はマウントせず、ファイルシステムを読み取り専用にします。

Rootless Podman で Main だけを起動する例です。
この例で HTML の通常プレビューは使えますが、スクリプト実行には別途 Run が必要です。

```sh
mkdir -p data/podman-vault data/podman-state
podman unshare chown -R 10001:10001 data/podman-vault data/podman-state
podman build -f Containerfile -t slate:local .
podman run --rm -p 127.0.0.1:8787:8787 -v "$PWD/data/podman-vault:/vault" -v "$PWD/data/podman-state:/state" slate:local
```

## 公開範囲とホスト管理

TLS、Tailscale Services、tailnet のアクセス方針はホスト側で管理します。
このリポジトリーはそれらを適用しません。
コンテナー内の Main は `0.0.0.0` で待ち受けるため、ホスト側の localhost 限定を維持します。

固定した二つの HTTPS ホストを使う場合は、Tailscale で `slate` と `slate-run` の Service を定義します。
それぞれ `tcp:443` を登録し、タグ付きホスト、MagicDNS、HTTPS を用意します。
Service の承認とアクセス設定は[Tailscale の公式手順](https://tailscale.com/docs/features/tailscale-services)に従います。
Tailscale 1.94 以降のクライアントを使い、既存の tailnet の信頼範囲を維持します。

以下の DNS サフィックスは、管理画面に表示される実際の値へ変更します。
初回は Compose の保存先を初期化してから実行します。

```sh
export SLATE_MAIN_ORIGIN=https://slate.tailnet-name.ts.net
export SLATE_RUN_ORIGIN=https://slate-run.tailnet-name.ts.net
docker compose -f compose.yaml -f compose.tailscale.yaml up --build -d
tailscale serve --service=svc:slate --https=443 http://127.0.0.1:8787
tailscale serve --service=svc:slate-run --https=443 http://127.0.0.1:8789
tailscale serve status
```

必要なホスト承認後、表示された Main の HTTPS URL を開きます。
Origin をその URL に合わせ、Run の通信制限ヘッダーをプロキシで除去しません。
localhost 以外の PWA インストール・オフライン動作には HTTPS が必要です。
平文 HTTP はオンライン閲覧と基本編集の確認に限ります。
MCP の公開条件は[MCP リファレンス](mcp-reference.md)を参照してください。

## 既存メモの日時を移行する

`scripts/migrate-note-timestamps.ts` は Markdown の旧 `created`・`updated` を管理日時へ統一します。
通常編集ではこの一括移行を自動実行しません。

| 入力 | 変換 |
| --- | --- |
| `Z` またはオフセット付き日時 | 同じ瞬間の JST（`+09:00`） |
| タイムゾーンなしの日時 | JST として解釈 |
| 日付だけ | その日 00:00 JST |
| 旧キーと管理キーの両方 | 最古の作成日時、最新の更新日時を採用 |

移行後は旧キーを除きます。本文、他属性、文字コード、BOM、改行を保持します。
Vault と状態フォルダーの環境変数を指定し、まず変更予定を確認します。
既定では書き込みません。隠しディレクトリーも走査し、リンク先は辿りません。

```sh
bun scripts/migrate-note-timestamps.ts
```

Slate と外部エディターを停止し、バックアップを作ってから適用します。

```sh
bun scripts/migrate-note-timestamps.ts --apply
```

全対象を読み取り、日時や YAML が不正、または移行元が不足していれば書き込み前に停止します。
保留操作がある場合も適用しません。
保存中の外部変更は上書きせず停止します。
完了したファイルは履歴と操作 Undo に残り、再実行で移行済みファイルを変更しません。
適用後に変更予定がなくなったことを確認してから Slate を起動します。

## バックアップと復元

Slate と Vault・状態フォルダーを書き換える外部ツールを停止します。
未作成のバックアップ先を指定し、その親フォルダーを先に作成します。

```sh
SLATE_VAULT_ROOT=/data/vault SLATE_STATE_ROOT=/data/state bun run backup --output /backups/slate-copy
```

Vault 全エントリー、SQLite の確定内容、履歴、ごみ箱、共有設定を保存します。
リンク先を辿らず、シンボリックリンク自体を保存します。
通常ファイルのバイト列、許可ビット、更新日時を保持します。所有者と拡張属性は含めません。
manifest は起動設定・全エントリーを記録し、SHA-256 と SQLite 整合性検査で照合します。
コピー中の外部変更を検出した場合は確定しません。
未完了の操作は、Slate の起動時復旧を終えてから停止してバックアップします。

復元には未作成の Vault と状態フォルダーを指定します。
両方の親を用意し、dry-run でチェックサム、SQLite、復元先を確認します。

```sh
bun run restore --input /backups/slate-copy --vault-root /data/restored-vault --state-root /data/restored-state --dry-run
bun run restore --input /backups/slate-copy --vault-root /data/restored-vault --state-root /data/restored-state
```

dry-run は復元先を作りません。実復元も既存データを上書きしません。
成功後に起動設定を復元先へ変更します。manifest の値は自動適用しません。
復元先で起動し、ファイル内容、履歴、ごみ箱、共有設定を照合します。
コンテナー内では `bun /app/apps/server/dist/backup-cli.js backup`／`restore` に同じ引数を渡します。

中断後は同じ復元コマンドを再実行できます。
両保存先の公開が終わるまでサーバー起動を拒否します。
途中の復元先が外部変更された場合は、上書きせず中止します。

### DB 形式更新時のバックアップ

既存 DB を新形式へ移行する起動では、状態フォルダーの `.slate-migration-backups/` に先にバックアップを作ります。
この内部フォルダーはコピー対象から除き、入れ子を防ぎます。
状態ディスクには Vault と状態のコピーを置ける空き容量が必要です。
新規 DB の初期化と同形式の再起動では、このコピーを作りません。
未完了操作があれば移行せず、元のアプリで起動時復旧を完了させます。

バックアップ後、DB 移行を一つのトランザクションで実行します。
失敗時はロールバックして起動を止め、保存先と dry-run 復元コマンドを表示します。
復元した DB は移行前の形式なので、元のアプリと復元先設定で起動します。
対応形式より新しい DB は起動を拒否します。
内部バックアップは自動削除しません。
