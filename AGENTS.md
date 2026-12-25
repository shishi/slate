# Slate の開発案内

Slate は一人の利用者と一つの Vault を扱います。サーバーのファイルは外部エディターからも変更できます。
端末内の未同期編集は他端末や MCP から読めません。Slate に内蔵認証はありません。接続を許可する端末はホスト側で制御します。

## 最初に読む文書

| 調べる内容                             | 参照先                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------- |
| 起動とプロジェクト全体の入口           | [README](README.md)                                                                          |
| 製品の機能契約、対応範囲、対象外       | [機能契約と対応範囲](docs/implementation-status.md)                                          |
| 保存・同期・競合・復旧を含む操作の条件 | [機能仕様](docs/feature-reference.md)                                                        |
| 画面と操作方法                         | [操作ガイド](docs/user-guide.md)                                                             |
| 開発環境、生成処理、検証               | [開発ガイド](docs/development.md)                                                            |
| 配備・公開・バックアップ・復元         | [運用ガイド](docs/server-operations.md)                                                      |
| MCP のツールと接続                     | [MCP リファレンス](docs/mcp-reference.md)、[ChatGPT 接続ガイド](docs/chatgpt-private-mcp.md) |
| 設計上の決定と理由                     | [ADR](docs/ADR/)                                                                             |

## コードの配置

TypeScript と Bun のワークスペースです。サーバーは Hono、画面は React・Vite・CodeMirror を使います。

| 場所                                                                | 役割                                                           |
| ------------------------------------------------------------------- | -------------------------------------------------------------- |
| `apps/server/src/index.ts`、`app.ts`                                | サーバーの起動、HTTP API の組み立て                            |
| `apps/server/src/routes/`                                           | HTTP API のルートとスキーマ                                    |
| `apps/server/src/change/`                                           | 変更処理                                                       |
| `apps/server/src/domain/`                                           | ドメイン処理                                                   |
| `apps/server/src/vault/`                                            | 実ファイルへのアクセス                                         |
| `apps/server/src/storage/`                                          | SQLite 台帳・履歴                                              |
| `apps/server/src/mcp.ts`                                            | MCP の接続とツール                                             |
| `apps/server/src/html-run-server.ts`                                | HTML 実行用の Run サーバー                                     |
| `apps/web/src/features/`、`ui/`                                     | 機能ごとの画面と共通 UI                                        |
| `apps/web/src/storage/`、`sync/`                                    | ブラウザー内の保存、未同期操作、同期・競合処理                 |
| `shared/`                                                           | サーバーと画面で共有するテキスト・パス・リンク・検索などの処理 |
| `openapi/openapi.json`、`apps/web/src/api/generated.ts`             | API 定義から生成する OpenAPI 文書とクライアント                |
| `apps/server/test/`、`apps/web/src/**/*.test.*`、`shared/*.test.ts` | サーバー・画面・共有処理のテスト                               |
| `e2e/`                                                              | Playwright によるブラウザー操作の検証                          |

## 変更時に守ること

- 本文は Vault の通常ファイルに保存します。SQLite 台帳は Vault 外に置きます。保存・再送・停止後の復旧を変える場合は、内容リビジョンと操作 ID の扱いを確認してください。[保存先の ADR](docs/ADR/20260828-000001-use-real-file-vault-with-sqlite-ledger.md)
- ブラウザーのファイル内容は OPFS、非対応環境では IndexedDB に置きます。下書き・未同期操作・競合状態は IndexedDB に保持します。[端末内保存の ADR](docs/ADR/20260828-000003-use-opfs-and-indexeddb-for-offline-state.md)
- Main と HTML 実行用の Run は異なるオリジンで動かします。
- API を変えたらルート定義から OpenAPI 文書と Orval クライアントを再生成し、両方を変更に含めます。[API の ADR](docs/ADR/20260828-000002-use-bun-hono-react-and-openapi.md)
- 操作名から呼び出す機能は[コマンドパレットの登録方針](docs/development.md#features-and-the-command-palette)に従います。
- 文書は英語版（`*.md`）を正とし、変えたら日本語版（`*.ja.md`）も一緒に更新します。ADR は英語だけ、この `AGENTS.md` は日本語だけで書きます。

## 検証と反映

[開発ガイド](docs/development.md)に従い、Nix の devShell で依存と環境変数を用意します。
リポジトリールートで次の検査を実行します。ビルド時に API を再生成します。

```sh
nix develop -c bun run lint
nix develop -c bun run typecheck
nix develop -c bun run test
nix develop -c bun run build
```

検証には専用の Vault と状態フォルダーを使います。E2E は保存先とポートを共有するため、一つずつ実行します。
画面・同期・保存の変更は、通常の操作で結果を確認します。再読み込み後も残ることと、必要な復旧ができることも確かめます。
操作直後の反応と結果が使えるまでの時間を分けて測ります。モバイルではタッチで操作します。

利用者がサービス更新を明示的に除外した場合を除き、検証・コミット後に稼働元へ反映します。
[作業ツリーから起動するサーバーの更新](docs/server-operations.md#update-a-server-that-runs-from-a-working-tree)と配備先の手順に従い、サービスを更新して稼働版で変更を確かめます。
