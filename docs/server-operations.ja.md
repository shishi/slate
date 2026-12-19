# サーバーの設定と運用

[English](server-operations.md) | 日本語

Main が Vault、HTTP API、ブラウザー画面を提供します。HTML のスクリプトを動かす場合は、別のオリジンで Run も起動します。コマンドはリポジトリールートで実行します。

## 動作要件

Nix の devShell は [package.json](../package.json) で指定した Bun と GNU coreutils を用意します。Linux では coreutils 9.5 以上が必要です。Slate は `mv -nT --no-copy` で、上書きと別ファイルシステムへのコピーを防ぎます。対応する保存先では `mv --exchange` でファイルを交換します。

Main 一つにつき書き込み可能な Vault を一つ指定します。Vault はローカルまたはマウント済みの NAS に置けます。状態フォルダーには、SQLite・履歴・ごみ箱と、復旧用の一時ファイルが入ります。状態フォルダーは Vault の外のローカルディスクに置き、対応する Vault と組にして管理してください。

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

Origin は実際の公開 URL と完全一致させ、末尾に `/` を付けません。Vault と状態フォルダーは起動時に設定します。ブラウザーの設定からは変更できません。

## NAS を Vault にする

サーバー OS に共有をマウントし、その中のフォルダーを `SLATE_VAULT_ROOT` に指定します。`SLATE_STATE_ROOT` はローカルディスクに置きます。共有は次の操作に対応している必要があります。[共有上での検証手順](development.ja.md#nas-の実機検証)

- 読み書き
- ハードリンク
- 上書きしない移動
- ファイルとディレクトリーの内容をストレージに確定させる同期

原子的にファイルを交換できない保存先では、旧版を同じフォルダーに退避してから新版を配置します。Slate は本文・一覧・検索・走査が途中の状態を読まないように、保存と読み取りの順序を調整します。読み取り同士は並行して進みます。保存が未完了なら、ファイルが消えたように見せず HTTP 503 を返します。

外部アプリからは一時的に元のパスが見えなくなる場合があります。その間に外部アプリが同名のファイルを作ったら、Slate は両版を保持して競合を報告します。通信断や停止の後は NAS に再接続し、Main を起動して台帳から復旧します。`.slate-tmp-*` は復旧に使うので残してください。

## ビルド済みサーバーの起動

Vault と状態フォルダーの環境変数を設定し、Nix 環境で依存の導入とビルドを実行します。

```sh
nix develop -c bun install --frozen-lockfile
nix develop -c bun run build
```

Main を起動します。

```sh
SLATE_WEB_ROOT="$PWD/apps/web/dist" SLATE_ALLOWED_ORIGIN=http://127.0.0.1:8787 SLATE_RUN_ORIGIN=http://127.0.0.1:8789 nix develop -c bun apps/server/dist/index.js
```

画面は `http://127.0.0.1:8787` です。HTML のスクリプトを実行する場合は、別のターミナルまたはサービスで Run を起動します。

```sh
HOST=127.0.0.1 PORT=8789 SLATE_MAIN_ORIGIN=http://127.0.0.1:8787 nix develop -c bun apps/server/dist/html-run-server.js
```

Main の `/readyz`、Run の `/` を取得し、画面からファイルを読み取って保存できることを確認します。

## 作業ツリーから起動するサーバーの更新

1. 新しいソースと lockfile をそろえ、Main と Run を停止します。ビルドは配信中の Web ファイルを書き換えるため、両サービスはビルドが成功するまで停止したままにします。
2. リポジトリールートの devShell で依存を導入し、ビルドします。

   ```sh
   bun install --frozen-lockfile
   bun run build
   ```

3. 両方のコマンドが成功したら、従来の環境変数で Main と Run を起動します。Main の `/readyz`、Run の `/`、ブラウザーでの Vault の読み書きを確認してください。どちらかが失敗した場合は、不完全な成果物が自動起動しないように、プロセスマネージャーでも停止を維持します。

切り戻す前に、戻す版がサーバーと端末のデータ形式を扱えるか確認してください。切り戻すときは、旧ソースと lockfile で同じ手順を実行します。Vault と状態フォルダーは保持します。

端末の IndexedDB はバージョン 9 です。下書き・未送信の操作・競合は更新後も引き継ぎます。アップロードや移動などの操作が同じ原データを必要とするときは、それぞれの記録が一つの原データを参照します。

- バージョン 1〜7 の端末では、更新後に最初に起動したタブが旧形式の原データを移します。移行中は保留中の原データとほぼ同じ空き容量が必要です。
- バージョン 8 の端末では、既存の原データをそのまま読めます。

OPFS の代わりに IndexedDB に保存していた端末ファイルは、一つずつ新しい保存先へ移します。移行中は処理中のファイルを新旧両方に置くため、追加の空き容量が必要です。

Web Locks に対応する環境では、旧版の Slate タブが開いている間は移行せず、「別の Slate タブを閉じてから再試行してください。」を表示します。旧版のタブを閉じて「再試行」を選ぶと、移行してから起動します。

空き容量が足りない場合は、空き容量を増やしてから「再試行」を選びます。

移行は記録ごとに進みます。途中で止まった端末には、新しい形式へ移し終えた記録と元の形式のままの記録が残ります。どちらも失われず、「再試行」か次の起動で続きから移行します。移行が終わるまで Slate は起動しません。

Web Locks が使えない環境では、起動したタブがそのまま移行します。旧版で編集中の内容を保存し、そのタブを閉じてから新版を開いてください。

ファイルを読み取る Service Worker が古い場合は、アプリの更新を求める画面が出ます。「再試行」を押すと取得済みの更新を適用してページを開き直します。接続が必要な場合は、接続を戻してから再試行してください。

### 端末データのバージョン 9 を扱えない版へ切り戻す

バージョン 9 へ移行した端末は、8 までしか扱えない旧版では開けません。移行が途中で止まった端末も同じです。その端末で旧版を開くと「ローカルデータを準備できませんでした。再試行してください。」と表示し、「再試行」を選んでも開けません。旧版で開けるようにする方法は、ブラウザーの設定でその端末の Slate のサイトデータを削除することだけです。

サイトデータを削除すると、その端末にしかないものがすべて消え、元に戻せません。[サーバーのバックアップ](#バックアップと復元)にも含まれません。同期の表示が「同期済み」でも、端末にしかないものが残っている場合があります。次はその例で、これがすべてではありません。

- まだ送っていない編集とアップロード
- サーバーが受け付けなかったアップロードと添付の原本
- 復旧待ちの項目。ごみ箱への移動やコピーの項目が、ファイルの唯一の写しを持っている場合があります
- 下書き
- 一部だけ反映された一括置換の本文
- まだ添付していない共有ファイル
- 書体・ペインの配置・最近開いたパス・タブの固定などの端末設定

このため、端末ごとに次のどちらかに決めます。

- **必要なファイルがすべてサーバーにあると確かめた端末。** サーバーの切り戻し後にサイトデータを削除し、旧版で使います。
- **確かめられない端末。** サイトデータを削除しません。その端末のデータを開けるのは、9 を扱える版だけです。サーバーを切り戻すと、その端末では Slate を開けず、端末にしかないデータも取り出せません。そのデータが必要なら、9 を扱える版を使い続けます。

確かめる手順は次のとおりです。

1. 各端末で新版の Slate を開き、「Vault 全体を同期」で送れるものを送り終えます。競合・保存エラー・容量エラーが出ている端末は、解消してからもう一度同期します。
2. 端末にだけ残っているものを、画面からサーバーへ送るか、Slate の外へ保存します。使える操作の例は次のとおりです。送った端末は、もう一度「Vault 全体を同期」で送り終えます。
   - 「Vault 全体を同期」のボタンから同期の詳細を開きます。「操作は受け付けられませんでした。」または「一部の変更が完了しています。」で始まるアップロードの項目は、「元のファイルをダウンロード」で原本を保存できます。
   - 「移動前の編集を復旧」の項目は、コマンドパレットの「未同期編集の復旧候補を表示」でも開けます。編集内容は「現在のファイルへ再適用」で送れます。「コピー先のパス」に保存先を入力して「指定先へコピー」を選ぶこともできます。アップロードしたファイルは「指定先へコピー」で送ります。再適用もコピーもできない項目は、そのまま残します。項目を破棄すると、その項目が持つファイルは端末からも消えます。
   - 「共有されたファイル」に残るファイルは、添付先の文書を開いて「この文書の末尾に添付」を選びます。
3. その端末で作成・編集・アップロードしたファイルを、サーバーの Vault と照合します。サーバーの Vault フォルダーのファイルを開き、必要なファイルがすべてあり、内容が最新であることを確かめます。画面から取り出せないものが残る端末は、そのファイルがサーバーにあると確かめられるまで「確かめられない端末」として扱います。画面から取り出せないものの例は、ごみ箱への移動やコピーの復旧待ち項目が持つファイルです。開けないファイルの下書きと、一部だけ反映された置換の本文も取り出せません。
4. すべての端末をどちらかに決めてから、サーバーを旧版へ切り戻します。
5. 確かめた端末に限り、ブラウザーの設定で Slate のサイトデータを削除し、Slate を開き直します。旧版は端末のデータを新しく用意して起動します。端末設定は設定し直します。

サイトデータを残した端末のデータは、サーバーを 9 を扱える版へ戻すと再び開けます。切り戻した後に、確かめていない端末が見つかった場合も、サイトデータは削除しません。サーバーを 9 を扱える版へ戻し、その端末で手順 1 から 3 を済ませてから、もう一度切り戻します。

## OCI コンテナー

コンテナーは、配備と実行のための代替環境です。開発と標準の検証には Nix を使います。Docker または Podman はホスト側で用意します。

`compose.yaml` は Main と Run を別コンテナーで起動し、ホストでは localhost にだけ公開します。実行ユーザーは UID/GID `10001` です。初回は空の保存先を用意します。所有者を合わせる初期化のときだけ root を使います。

```sh
mkdir -p data/compose-vault data/compose-state
docker compose build
docker compose run --rm --no-deps --user 0 slate chown 10001:10001 /vault /state
docker compose up
```

既存データでは、配下も UID/GID `10001` から読み書きできる権限が必要です。この二つの保存先は Git とコンテナービルドから除外します。

Main は `http://127.0.0.1:8787`、Run は `http://127.0.0.1:8789` です。`Containerfile` では `html-run` ターゲットで Run を作ります。Run は静的な実行ホストだけを含みます。Vault・SQLite・環境ファイル・認証情報はマウントしません。ファイルシステムは読み取り専用です。

### Nix で Docker イメージを作る

Linux で開発環境と同じ Bun と GNU coreutils を使うには、上の Docker Compose の手順を次の手順に置き換えます。Docker Compose は `!reset` に対応した版を使います。初回に空の保存先を用意するときだけ、`mkdir` と `chown` を実行します。

```sh
nix run .#docker-load
mkdir -p data/compose-vault data/compose-state
docker compose -f compose.yaml -f compose.nix.yaml run --rm --no-deps --user 0 slate chown 10001:10001 /vault /state
docker compose -f compose.yaml -f compose.nix.yaml up
```

更新時は次のコマンドを実行します。Nix は Main と Run を別々にビルドし、Docker に同じ入力のイメージがあれば読み込みを省きます。たとえば `html-run-server.ts` だけを変更すると、Run だけを更新します。

```sh
nix run .#docker-load && docker compose -f compose.yaml -f compose.nix.yaml up -d
```

`compose.nix.yaml` はローカルの `slate:nix` と `slate-run:nix` を使います。この 2 つのタグは Compose のプロジェクト名を変えても同じ Docker デーモン内で共有されます。別の作業ツリーで異なる版を並行して使う場合は、Docker デーモンも分けてください。

アーカイブだけが必要な場合は、Main には `nix build --no-link --print-out-paths .#docker`、Run には `nix build --no-link --print-out-paths .#docker-run` を使います。

### Podman で Main を起動する

次は、Rootless Podman で Main だけを起動する例です。この構成でも HTML の通常プレビューは使えます。スクリプトの実行には、別途 Run が必要です。

```sh
mkdir -p data/podman-vault data/podman-state
podman unshare chown -R 10001:10001 data/podman-vault data/podman-state
podman build -f Containerfile -t slate:local .
podman run --rm -p 127.0.0.1:8787:8787 -v "$PWD/data/podman-vault:/vault" -v "$PWD/data/podman-state:/state" slate:local
```

## 公開範囲とホスト管理

TLS、Tailscale Services、tailnet のアクセス方針はホスト側で管理します。コンテナー内の Main は `0.0.0.0` で待ち受けるため、ホスト側の localhost 限定を維持します。

固定した二つの HTTPS ホストを使う場合は、Tailscale で `slate` と `slate-run` の Service を定義します。それぞれに `tcp:443` を登録し、タグ付きホストを用意します。MagicDNS と HTTPS も必要です。Service の承認とアクセス設定は[Tailscale の公式手順](https://tailscale.com/docs/features/tailscale-services)に従います。Tailscale 1.94 以降のクライアントは、Services に接続するために `accept-routes` を有効にする必要はありません。

以下の DNS サフィックスは、管理画面に表示される実際の値へ変更します。初回は Compose の保存先を初期化してから実行します。

```sh
export SLATE_MAIN_ORIGIN=https://slate.tailnet-name.ts.net
export SLATE_RUN_ORIGIN=https://slate-run.tailnet-name.ts.net
docker compose -f compose.yaml -f compose.tailscale.yaml up --build -d
tailscale serve --service=svc:slate --https=443 http://127.0.0.1:8787
tailscale serve --service=svc:slate-run --https=443 http://127.0.0.1:8789
tailscale serve status
```

Nix で作ったイメージを使う場合は、上の 2 つの環境変数を設定し、`docker compose` の行だけを次のコマンドに置き換えます。

```sh
nix run .#docker-load && docker compose -f compose.yaml -f compose.nix.yaml -f compose.tailscale.yaml up -d
```

ホストの承認が必要な場合は、承認を済ませてから、表示された Main の HTTPS URL を開きます。Main の Origin はその URL に合わせます。Run の通信制限ヘッダーは、プロキシで除去しないでください。localhost 以外では、PWA のインストールとオフライン動作に HTTPS が必要です。

平文 HTTP の利用は、オンライン閲覧と基本編集の確認に限ります。MCP の公開条件は[MCP リファレンス](mcp-reference.ja.md)を参照してください。

## 既存メモの日時を移行する

`scripts/migrate-note-timestamps.ts` は Markdown の旧 `created`・`updated` を管理日時へ統一します。通常の編集では、この一括移行を自動実行しません。

| 入力 | 変換 |
| --- | --- |
| `Z` またはオフセット付き日時 | 同じ瞬間の JST（`+09:00`） |
| タイムゾーンなしの日時 | JST として解釈 |
| 日付だけ | その日 00:00 JST |
| 旧キーと管理キーの両方 | 最古の作成日時、最新の更新日時を採用 |

移行後は旧キーを除きます。本文と他の属性は保持します。文字コード・BOM・改行も変えません。

Vault と状態フォルダーの環境変数を指定し、まず変更予定の件数を確認します。既定では書き込みません。隠しディレクトリーも走査しますが、リンク先は辿りません。

```sh
bun scripts/migrate-note-timestamps.ts
```

Slate と外部エディターを停止し、バックアップを作ってから適用します。

```sh
bun scripts/migrate-note-timestamps.ts --apply
```

スクリプトは、書き込む前に全対象を読み取ります。日時や YAML が不正な場合と、作成日時または更新日時の移行元がない場合は、書き込まずに停止します。保留中の操作がある場合も適用しません。保存中にファイルが外部で変更された場合は、上書きせずに停止します。完了した変更は履歴と操作 Undo に残ります。再実行しても、移行済みのファイルは変更しません。適用後に変更予定がなくなったことを確認してから Slate を起動します。

## バックアップと復元

Slate を停止します。Vault や状態フォルダーを書き換える外部ツールも停止します。バックアップ先には、まだ存在しないパスを指定します。その親フォルダーは先に作成してください。

```sh
SLATE_VAULT_ROOT=/data/vault SLATE_STATE_ROOT=/data/state bun run backup --output /backups/slate-copy
```

バックアップには、Vault の全エントリーと SQLite の確定内容を保存します。履歴・ごみ箱・共有設定も含みます。リンク先を辿らず、シンボリックリンク自体を保存します。通常ファイルのバイト列、許可ビット、更新日時を保持します。所有者と拡張属性は含めません。

起動設定と全項目は、付属のマニフェストに記録します。Slate は SHA-256 と SQLite の整合性検査でコピーを照合します。コピー中に外部からの変更を検出した場合は、バックアップを確定しません。

未完了の操作がある場合は、Slate を起動して起動時復旧を終えます。その後、Slate を停止してからバックアップします。

復元先には、まだ存在しない Vault と状態フォルダーのパスを指定します。両方の親フォルダーを用意し、dry-run でチェックサム・SQLite・復元先を確認します。

```sh
bun run restore --input /backups/slate-copy --vault-root /data/restored-vault --state-root /data/restored-state --dry-run
bun run restore --input /backups/slate-copy --vault-root /data/restored-vault --state-root /data/restored-state
```

dry-run は復元先を作りません。実際の復元も、既存データを上書きしません。復元に成功したら、起動設定を復元先へ変更します。マニフェストの設定は自動適用しません。復元先で Slate を起動し、履歴・ごみ箱・共有設定とファイルの内容を照合します。コンテナー内では `bun /app/apps/server/dist/backup-cli.js backup`／`restore` に同じ引数を渡します。

復元が中断した場合は、同じ復元コマンドを再実行できます。Vault と状態フォルダーの両方の配置が終わるまで、サーバーは起動を拒否します。未完了の復元先が外部で変更されていた場合は、上書きせずに中止します。

### DB 形式更新時のバックアップ

起動時に既存 DB を新形式へ移行する場合、Slate は先に状態フォルダーの `.slate-migration-backups/` にバックアップを作ります。この内部フォルダーはコピー対象から除き、入れ子を防ぎます。状態ディスクには Vault と状態のコピーを置ける空き容量が必要です。新規 DB の初期化と同形式の再起動では、このコピーを作りません。未完了の操作がある場合は移行しません。元の版のアプリで起動時復旧を完了させてください。

バックアップ後、DB 移行を一つのトランザクションで実行します。失敗時はロールバックして起動を止め、保存先と dry-run 復元コマンドを表示します。復元した DB は移行前の形式なので、元の版のアプリに復元先を設定して起動します。DB が対応形式より新しい場合、Slate は起動を拒否します。内部バックアップは自動削除しません。
