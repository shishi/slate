# サーバーの設定と運用

Main が Vault、HTTP API、ブラウザー画面を提供します。HTML のスクリプトを動かす場合は、別のオリジンで Run も起動します。コマンドはリポジトリールートで実行します。

## 動作要件

Nix の devShell は [package.json](../package.json) で指定した Bun と GNU coreutils を用意します。Linux では coreutils 9.5 以上が必要です。Slate は `mv -nT --no-copy` で上書きと別ファイルシステムへのコピーを防ぎ、対応する保存先では `mv --exchange` でファイルを交換します。

Main 一つにつき書き込み可能な Vault を一つ指定します。Vault はローカルまたはマウント済みの NAS に置けます。状態フォルダーには SQLite、履歴、ごみ箱、復旧用の一時ファイルが入ります。Vault の外のローカルディスクに置き、対応する Vault と組にして管理してください。

Slate は既定で `127.0.0.1` で待ち受けます。内蔵認証がないため、許可した端末だけが接続できるようにホスト側でアクセスを制御してください。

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
| `PORT` | 任意 | Main は `8787`、Run は `8789` | 各プロセスの待受ポート |
| `SLATE_VERSION` | 任意 | `0.1.0` | Status API の版表示 |

Origin は実際の公開 URL と完全一致させ、末尾に `/` を付けません。
Vault と状態フォルダーは起動時に設定し、ブラウザー設定からは変更しません。

## NAS を Vault にする

サーバー OS に共有をマウントし、その中のフォルダーを `SLATE_VAULT_ROOT` に指定します。読み書き、ハードリンク、上書きしない移動、ファイルとディレクトリーの同期が必要です。`SLATE_STATE_ROOT` はローカルディスクに置きます。[共有上での検証手順](development.md#nas-の実機検証)

原子的にファイルを交換できない保存先では、旧版を同じフォルダーに退避してから新版を配置します。Slate は本文・一覧・検索・走査が途中の状態を読まないように保存と順序を調整します。読み取り同士は並行して進みます。保存が未完了なら、ファイルが消えたように見せず HTTP 503 を返します。

外部アプリからは一時的に元のパスが見えなくなる場合があります。その間に外部アプリが同名のファイルを作ったら、Slate は両版を保持して競合を報告します。通信断や停止の後は NAS に再接続し、Main を起動して台帳から復旧します。`.slate-tmp-*` は復旧に使うので残してください。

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

## 作業ツリーから起動するサーバーの更新

1. 新しいソースと lockfile をそろえ、Main と Run を停止します。ビルドは配信中の Web ファイルを書き換えるため、両サービスはビルド成功まで停止します。
2. リポジトリールートの devShell で依存を導入し、ビルドします。

   ```sh
   bun install --frozen-lockfile
   bun run build
   ```

3. 両方が成功したら従来の環境変数で Main と Run を起動します。Main の `/readyz`、Run の `/`、ブラウザーでの Vault の読み書きを確認してください。失敗時は不完全な成果物が自動起動しないよう、プロセスマネージャーでも停止を維持します。

切り戻すときは旧ソースと lockfile で同じ手順を実行します。Vault と状態フォルダーは保持します。戻す版がサーバーと端末のデータ形式を扱えるか、先に確認してください。

端末の IndexedDB はバージョン 7 です。7 では、アップロード・ごみ箱・移動・競合が保持する原データを専用の保管場所 `byteSnapshots` に一度だけ保存し、各記録は参照だけを持ちます。バージョン 1〜6 の端末は、更新後に最初に起動したタブが下書き・保留操作・競合・内容を引き継いで移行します。移行中は、保留中の原データとほぼ同じ空き容量が必要です。

旧版の Slate タブが開いている間は移行せず、「別の Slate タブを閉じてから再試行してください。」を表示します。旧版のタブを閉じて「再試行」を選ぶと、移行してから起動します。空き容量が足りない場合は、空き容量を増やしてから「再試行」を選びます。どちらの場合もデータは元の形式のまま残ります。Web Locks が使えない環境では、起動したタブがそのまま移行します。

7 へ移行した端末は、6 までしか扱えない旧版では開けません。その端末で旧版を開くと「ローカルデータを準備できませんでした。再試行してください。」と表示し、「再試行」を選んでも開けません。旧版はその端末のデータを読めないため、同期も、端末に残るデータの取り出しもできません。次の順で切り戻してください。

1. 切り戻す前に、各端末で新版の Slate を開き、「Vault 全体を同期」で未同期データを送り終えます。競合が残る端末は、競合を解消してから同期します。
2. 同じ端末の新版で、同期しても端末にだけ残るデータを取り出します。次の三つは、同期の表示が同期済みでもサーバーへ送られません。
   - **サーバーが受け付けなかったアップロードと添付の原本。** 「Vault 全体を同期」のボタンから同期の詳細を開きます。「操作は受け付けられませんでした。」または「一部の変更が完了しています。」で始まる項目ごとに「元のファイルをダウンロード」を選び、原本を Slate の外へ保存します。
   - **自動保存できずに保持された編集内容。** 画面に「移動前の編集を復旧」が出ている端末に残っています。コマンドパレットの「未同期編集の復旧候補を表示」でも開けます。項目ごとに「現在のファイルへ再適用」を選ぶか、「コピー先のパス」に保存先を入力して「指定先へコピー」を選びます。アップロードしたファイルは再適用できないため、指定先へコピーします。ごみ箱への移動・フォルダーの作成・コピーの項目は、保存できる内容を持ちません。必要なら同じ操作をやり直し、項目を「破棄」で消します。
   - **まだ添付していない共有ファイル。** 「共有されたファイル」に残るファイルは、添付先の文書を開いて「この文書の末尾に添付」を選びます。

   再適用・コピー・添付をした端末は、もう一度「Vault 全体を同期」で送り終えます。
3. サーバーを旧版へ切り戻します。
4. 上の表示が出た端末は、Slate の画面から端末データを消去できません。手順 1 と 2 を終えた端末に限り、ブラウザーの設定で Slate のサイトデータを削除し、Slate を開き直します。旧版は端末のデータを新しく用意して起動します。

サイトデータを削除すると、その端末の未同期の編集・保留操作・競合と、手順 2 の原本・編集内容・共有ファイルは失われます。[サーバーのバックアップ](#バックアップと復元)には端末だけのデータは含まれません。手順 1 と 2 を終えていない端末と、取り出せないデータが残る端末では、サイトデータを削除しません。切り戻した後にそのような端末が見つかったら、サーバーを新版へ戻します。その端末を新版で開いて手順 1 と 2 を終えてから、もう一度切り戻します。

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
コンテナー内の Main は `0.0.0.0` で待ち受けるため、ホスト側の localhost 限定を維持します。

固定した二つの HTTPS ホストを使う場合は、Tailscale で `slate` と `slate-run` の Service を定義します。
それぞれ `tcp:443` を登録し、タグ付きホスト、MagicDNS、HTTPS を用意します。
Service の承認とアクセス設定は[Tailscale の公式手順](https://tailscale.com/docs/features/tailscale-services)に従います。
Tailscale 1.94 以降のクライアントは、Services に接続するために `accept-routes` を有効にする必要はありません。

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
バックアップには起動設定と全項目を記録したマニフェストが付きます。Slate は SHA-256 と SQLite の整合性検査でコピーを照合します。
コピー中の外部変更を検出した場合は確定しません。
未完了の操作は、Slate の起動時復旧を終えてから停止してバックアップします。

復元には未作成の Vault と状態フォルダーを指定します。
両方の親を用意し、dry-run でチェックサム、SQLite、復元先を確認します。

```sh
bun run restore --input /backups/slate-copy --vault-root /data/restored-vault --state-root /data/restored-state --dry-run
bun run restore --input /backups/slate-copy --vault-root /data/restored-vault --state-root /data/restored-state
```

dry-run は復元先を作りません。実復元も既存データを上書きしません。
成功後に起動設定を復元先へ変更します。マニフェストの設定は自動適用しません。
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
