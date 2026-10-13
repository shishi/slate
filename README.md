# Slate

Slate は、サーバー上のファイル置き場（Vault）をブラウザーで編集するアプリです。
端末へのインストールとオフライン編集に対応しています。
Markdown、HTML、UTF-8 テキスト、画像、PDF、音声、動画を通常のファイルのまま扱います。

- Markdown の編集・プレビュー、全文検索、属性とリンクの管理
- オフライン編集と再接続後の同期、競合時の内容保全
- ファイル操作の取り消し、保存履歴の比較と復元
- MCP（Model Context Protocol）による外部ツールからの操作

一つのサーバーで扱う Vault は一つです。認証機能はないため、信頼できるネットワーク内で利用します。

開発・検証は Nix 環境を標準とします。コンテナーは配備・実行に使う代替手段です。

## Nix で開発する

Nix を用意し、リポジトリールートで開発環境を起動します。
Bun 1.3.13、GNU coreutils 9.5 以上、検証ツールとブラウザーは flake で固定したものを使います。

```sh
nix develop
```

Nix シェル内で、リポジトリールートから JavaScript の依存パッケージと設定ファイルを用意します。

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
HTML 実行用の Run とブラウザー検証の起動は[開発ガイド](docs/development.md)を参照してください。

ビルド済みアプリを Nix 環境で実行する手順は[運用ガイド](docs/server-operations.md#ビルド済みサーバーの起動)にあります。
コンテナーを選ぶ場合は、同ガイドの[Docker Compose 手順](docs/server-operations.md#oci-コンテナー)を使います。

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

## ライセンス

Slate 本体は [MIT License](LICENSE) で提供します。
同梱フォントには、それぞれの [SIL Open Font License 1.1](apps/web/public/font-licenses/README.md) が適用されます。
その他の第三者ライブラリーには、それぞれのライセンスが適用されます。
