# Slate

Slate は、単一の実ファイル Vault をブラウザーで編集するローカル PWA です。
Vault を独自形式へ変換せず、Markdown、HTML、UTF-8 テキスト、画像、PDF を扱います。

## 前提

- Bun 1.3.13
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
| `SLATE_STATE_ROOT` | 必須 | なし | SQLite、Trash、一時状態を置く絶対パス |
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
bun --bun playwright test
```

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

認証がないため、Slate を信頼できないネットワークへ直接公開しないでください。
現在の Containerfile はコンテナー内で `0.0.0.0` を待ち受けます。
Compose はホスト側を `127.0.0.1` に限定します。

## このリリースの制限

- Remote MCP と HTML Run は未実装
- Trash 復元 UI、リビジョン UI、バックアップコマンドは未実装
- 高度な複数端末マージ、全文検索、参照グラフは未実装
- Obsidian コミュニティープラグイン、Canvas、Bases は非対応
- シンボリックリンクの走査と物理削除は非対応
- 10 MiB を超えるテキストは警告対象で、50 MiB を超えるテキストは読み取り専用
- UTF-16 は BOM がある UTF-16LE と UTF-16BE だけを編集可能
- ローカル複製は OPFS 対応ブラウザーで OPFS を使い、非対応ブラウザーでは IndexedDB へフォールバック
- オフライン状態はブラウザーの容量、永続ストレージ許可、ライフサイクル制約の影響を受ける
- iOS と iPadOS の実機動作は未確認

アプリ内の「状態」パネルは、利用可能・計画中・非対応の詳細を表示します。
