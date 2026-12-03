# Slate

Slate は Markdown や HTML をブラウザーで編集する、一人用のアプリです。
サーバー上のフォルダーを Vault として開くので、外部エディターでも同じファイルを読み書きできます。
オフラインで編集した内容は端末に残り、再接続後に同期します。

## 使い始める

- [開発環境で起動する](docs/development.md#環境を用意する)
- [サーバーに配備する](docs/server-operations.md#動作要件)。Slate に内蔵認証はありません。アクセスを許可した端末だけが接続できる環境で使います。
- [操作ガイド](docs/user-guide.md)で、ノートの編集、検索、添付、履歴からの復元方法を確認できます。

## リファレンス

| 知りたいこと | 文書 |
| --- | --- |
| 対応する機能と対象外 | [機能契約と対応範囲](docs/implementation-status.md) |
| ファイル操作・保存の条件、競合時の動作 | [機能仕様](docs/feature-reference.md) |
| 起動・更新・バックアップ | [運用ガイド](docs/server-operations.md) |
| ビルド・テスト | [開発ガイド](docs/development.md) |
| MCP からの読み書き | [MCP リファレンス](docs/mcp-reference.md)、[ChatGPT 接続ガイド](docs/chatgpt-private-mcp.md) |
| 設計を選んだ理由 | [ADR](docs/ADR/) |

## ライセンス

Slate は [MIT ライセンス](LICENSE)、[同梱フォント](apps/web/public/font-licenses/README.md)は SIL Open Font License 1.1 です。第三者ライブラリーには各配布元のライセンスが適用されます。
