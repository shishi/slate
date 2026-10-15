# Slate

Slate は、サーバー上の Vault をブラウザーから読む・書く・整理するアプリです。
Vault は通常のファイルとフォルダーのまま保持します。
Markdown、HTML、対応するテキストを編集し、画像・PDF・音声・動画を同じ画面で開けます。

- Markdown の書式、表、属性、内部リンク、プレビュー
- ファイル名・本文・タグ・属性による検索と、差分を確認して実行する置換
- 端末に保持したファイルのオフライン編集と、再接続後の同期
- ごみ箱、ファイル操作の取り消し、保存履歴の比較と復元
- MCP（Model Context Protocol）クライアントからの Vault 操作

一つのサーバーが扱う Vault は一つです。利用者は一人を想定しています。
Slate は認証を提供しないため、アクセスを許可した端末だけが到達するネットワークで運用します。
ブラウザーの未同期内容はその端末にあり、他端末や MCP からは読めません。

## 開発用に起動する

Nix を用意し、リポジトリールートで実行します。
Bun 1.3.13、Linux では GNU coreutils 9.5 以上が必要です。
実行ツールと検証用ブラウザーは `flake.lock`、JavaScript の依存は `bun.lock` に従います。

```sh
nix develop
bun install --frozen-lockfile
cp .env.example .env
```

`.env` の `SLATE_VAULT_ROOT` を書き込み可能な Vault の絶対パスへ変更します。
`SLATE_STATE_ROOT` には、Vault の外にあるローカルディスク上の別フォルダーを指定します。
SQLite、履歴、ごみ箱はこの状態フォルダーに置きます。

```sh
bun run dev
```

ブラウザーで `http://localhost:5173` を開きます。
HTML のスクリプトを実行するには、[開発ガイド](docs/development.md#開発サーバーの起動)に従って Run も起動します。

配備には[ビルド済みサーバーの起動](docs/server-operations.md#ビルド済みサーバーの起動)を使います。
Nix を標準の開発・検証環境とし、コンテナーでの実行は[運用ガイド](docs/server-operations.md#oci-コンテナー)に記載しています。

## ドキュメント

| 知りたいこと | 文書 |
| --- | --- |
| 画面の場所と操作手順 | [操作ガイド](docs/user-guide.md) |
| 各操作の条件、同期・競合・保全の仕様 | [機能仕様](docs/feature-reference.md) |
| 製品の対応範囲と対象外 | [機能契約と対応範囲](docs/implementation-status.md) |
| 起動、公開、NAS、更新、バックアップと復元 | [運用ガイド](docs/server-operations.md) |
| 開発環境、ビルド、テスト | [開発ガイド](docs/development.md) |
| MCP の接続とツール | [MCP リファレンス](docs/mcp-reference.md) |
| ChatGPT から非公開 MCP へ接続する条件と手順 | [ChatGPT 接続ガイド](docs/chatgpt-private-mcp.md) |
| 設計の決定と理由 | [ADR](docs/ADR/) |

## ライセンス

Slate 本体のライセンスは [MIT](LICENSE) です。
[同梱フォント](apps/web/public/font-licenses/README.md)には SIL Open Font License 1.1 を適用します。
他の第三者ライブラリーには、それぞれのライセンスを適用します。
