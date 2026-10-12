# Slate

Slate は、サーバー上のファイル置き場（Vault）をブラウザーで編集するアプリです。
端末へのインストールとオフライン編集に対応しています。
Markdown、HTML、UTF-8 テキスト、画像、PDF、音声、動画を通常のファイルのまま扱います。

- Markdown の編集・プレビュー、全文検索、属性とリンクの管理
- オフライン編集と再接続後の同期、競合時の内容保全
- ファイル操作の取り消し、保存履歴の比較と復元
- MCP（Model Context Protocol）による外部ツールからの操作

一つのサーバーで扱う Vault は一つです。認証機能はないため、信頼できるネットワーク内で利用します。

コンテナーで起動する場合は、[Docker Compose の起動手順](docs/server-operations.md#oci-コンテナー)を使います。
`compose.yaml` で Main と HTML 実行用の Run を起動し、保存データは `data/` 配下に保持します。

## ローカルで起動する

Bun 1.3.13 と、Linux では GNU coreutils 9.5 以上が必要です。
Nix を使う場合は、リポジトリールートで開発環境を起動します。

```sh
nix develop
```

Nix の利用有無にかかわらず、リポジトリールートで依存パッケージと設定ファイルを用意します。

```sh
bun install --frozen-lockfile
cp .env.example .env
```

書き込み可能な Vault フォルダーと、その外にあるローカルの状態フォルダーを用意し、
`.env` の `SLATE_VAULT_ROOT` と `SLATE_STATE_ROOT` にそれぞれの絶対パスを設定します。

```sh
bun run dev
```

ブラウザーで `http://localhost:5173` を開きます。

## ドキュメント

| 目的 | 文書 |
| --- | --- |
| 画面の使い方を知る | [スクリーンショット付き操作ガイド](docs/user-guide.md) |
| 対応範囲・同期・競合時の動作を確認する | [機能仕様](docs/feature-reference.md) |
| サーバーを設定・配備・保全する | [運用ガイド](docs/server-operations.md)（NAS、HTTPS、コンテナー、バックアップ） |
| 開発環境を準備してテストする | [開発ガイド](docs/development.md) |
| MCP クライアントから操作する | [MCP リファレンス](docs/mcp-reference.md) |
| ChatGPT から接続する | [ChatGPT 接続ガイド](docs/chatgpt-private-mcp.md) |
| 実装済み機能と残っている制限を確認する | [実装状況](docs/implementation-status.md) |
| 設計判断の理由を調べる | [設計判断の記録](docs/ADR/) |
