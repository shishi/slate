# Slate のプロジェクト案内

## 概要

Slate は、サーバー上の Vault をブラウザーから閲覧・編集・整理する、単一ユーザー向けのアプリです。
Vault は通常のファイルとフォルダーで保持し、外部エディターと共用できます。
Markdown・HTML・テキストの編集、メディアの閲覧、検索・置換、オフライン編集と同期、ごみ箱・履歴からの復元、MCP（Model Context Protocol）経由の操作を提供します。

一つのサーバーが扱う Vault は一つです。
Slate 自体は認証を提供しないため、アクセスを許可した端末だけが到達できるネットワークで運用します。
ブラウザー内の未同期内容は、その端末だけが保持します。他端末や MCP からは読めません。

## 最初に読む文書

このファイルは、作業に必要な文書とコードへの入口です。詳細な仕様・手順は次の文書を参照してください。

| 調べる内容 | 参照先 |
| --- | --- |
| 起動とプロジェクト全体の入口 | [README](README.md) |
| 製品の機能契約、対応範囲、対象外 | [機能契約と対応範囲](docs/implementation-status.md) |
| 保存・同期・競合・復旧を含む操作の条件 | [機能仕様](docs/feature-reference.md) |
| 画面と操作方法 | [操作ガイド](docs/user-guide.md) |
| 開発環境、生成処理、検証 | [開発ガイド](docs/development.md) |
| 配備、公開、バックアップ、復元 | [運用ガイド](docs/server-operations.md) |
| MCP のツールと接続 | [MCP リファレンス](docs/mcp-reference.md)、[ChatGPT 接続ガイド](docs/chatgpt-private-mcp.md) |
| 設計上の決定と理由 | [ADR](docs/ADR/) |

## コードの配置

TypeScript と Bun のワークスペースです。サーバーは Hono、画面は React・Vite・CodeMirror を使います。

| 場所 | 役割 |
| --- | --- |
| `apps/server/src/index.ts`、`app.ts` | サーバーの起動、HTTP API の組み立て |
| `apps/server/src/routes/` | HTTP API のルートとスキーマ |
| `apps/server/src/change/`、`domain/`、`vault/`、`storage/` | 変更処理、ドメイン処理、実ファイルへのアクセス、SQLite 台帳・履歴 |
| `apps/server/src/mcp.ts` | MCP の接続とツール |
| `apps/server/src/html-run-server.ts` | HTML 実行用の Run サーバー |
| `apps/web/src/features/`、`ui/` | 機能ごとの画面と共通 UI |
| `apps/web/src/storage/`、`sync/` | ブラウザー内の保存、未同期操作、同期・競合処理 |
| `shared/` | サーバーと画面で共有するテキスト・パス・リンク・検索などの処理 |
| `openapi/openapi.json`、`apps/web/src/api/generated.ts` | API 定義から生成する OpenAPI 文書とクライアント |
| `apps/server/test/`、`apps/web/src/**/*.test.*`、`shared/*.test.ts` | サーバー・画面・共有処理のテスト |
| `e2e/` | Playwright によるブラウザー操作の検証 |
| `plugins/slate/` | ChatGPT 向けプラグイン |

## 設計上の前提

- Vault の実ファイルが正本です。SQLite は Vault 外の状態ディレクトリーに置き、リビジョン・操作台帳などを管理します。[保存先の ADR](docs/ADR/20260828-000001-use-real-file-vault-with-sqlite-ledger.md)を参照してください。
- 保存には内容リビジョンと操作 ID を使い、古い版の上書き、再送、途中停止からの復旧を扱います。変更時は保存・復旧の保証を確認します。
- ブラウザーはファイル内容を OPFS（Origin Private File System）に保持し、利用できない場合は IndexedDB を使います。下書き・未同期操作・競合状態は IndexedDB で管理します。[オフライン保存の ADR](docs/ADR/20260828-000003-use-opfs-and-indexeddb-for-offline-state.md)を参照してください。
- Main と HTML 実行用の Run は異なる Origin で動かします。接続設定は開発ガイドと運用ガイドに記載しています。
- API はルート定義から OpenAPI と Orval のクライアントを生成します。API の変更には生成成果物の更新も含めます。[技術構成の ADR](docs/ADR/20260828-000002-use-bun-hono-react-and-openapi.md)を参照してください。

## 変更の完了条件

ユーザーがサービス更新を明示的に除外した場合を除き、Slate の変更依頼には稼働サービスの更新を含みます。
ソースの修正・検証・コミットだけで完了にせず、変更を稼働元へ反映してサービスを更新し、稼働版で今回の変更を確認します。
更新は[運用ガイド](docs/server-operations.md#作業ツリーから起動するサーバーの更新)と配備先の管理手順に従います。

## 開発と検証の入口

開発・検証は Nix の devShell と Bun を使います。依存の固定値は `flake.lock` と `bun.lock`、コマンドは `package.json`、CI の実行対象は [.github/workflows/ci.yml](.github/workflows/ci.yml) が正本です。
開発ガイドに従って依存の導入と環境変数の準備を済ませてください。起動方法も同じガイドに記載しています。

リポジトリールートから実行する基本の検査は次のとおりです。

```sh
nix develop -c bun run lint
nix develop -c bun run typecheck
nix develop -c bun run test
nix develop -c bun run build
```

`build` は API の生成成果物も更新します。
画面・同期・保存の変更では、変更に対応するブラウザー検証も開発ガイドから選びます。
E2E は同じ Vault fixture とポートを使うため、同時に実行しません。
検証には専用の Vault と状態ディレクトリーを使い、利用中のデータを使いません。

UI の変更は通常の操作入口から確認し、保存結果・再読み込み後の保持・必要な復旧まで確かめます。
最初の画面反応と処理完了までの時間を分けて確認します。モバイルの操作はタッチで検証します。
操作名から呼び出す機能を追加・変更するときは、開発ガイドの「機能とコマンドパレット」も確認します。
