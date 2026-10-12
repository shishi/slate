# Bun、Hono、React、OpenAPI コード生成を使用する

| 項目 | 内容 |
| --- | --- |
| **Status** | accepted |
| **Date** | 2026-08-28 |
| **Decision-makers** | Slate メンテナー |
| **Consulted** | Slate First Usable Slice Specification |
| **Informed** | Slate の利用者と開発者 |

## Context and Problem Statement（背景と課題）

Slate はローカルサーバー、SPA、テスト、ビルドを 1 つの TypeScript ワークスペースで管理します。
ブラウザーとサーバーの API 契約を実装から継続的に検証する必要があります。

## Decision Drivers（判断要因）

- Bun 1.3.13 をパッケージ管理、テスト、サーバー実行に統一すること
- HTTP API を OpenAPI 3.1 として公開すること
- ブラウザークライアントの型を API 契約から生成すること
- PWA を SSR なしの React SPA として配布すること
- ローカル配布物の実行コンポーネントを少なくすること

## Considered Options（検討した選択肢）

1. Bun、Hono、React、OpenAPI、Orval を組み合わせる
2. Node.js、Fastify、React、手書きクライアントを組み合わせる
3. Bun、Hono、React を使い、共有 TypeScript 型だけで契約を管理する

## Decision Outcome（決定）

**採用案（Chosen option）**: 「Bun、Hono、React、OpenAPI、Orval を組み合わせる」を採用します。

開発ツールとブラウザーテストの JavaScript 実行も Bun に統一し、Node.js ランタイムを追加で要求しません。
Hono のルート定義から OpenAPI 3.1 を生成します。
Orval は同じ文書からブラウザークライアントを生成します。

### Consequences（結果）

**良い結果（Positive）:**

- サーバー実行、テスト、依存管理を Bun に統一できる
- API スキーマと生成クライアントの差異をビルドで検出できる
- Hono の小さい実行面を Bun サーバーへ直接載せられる

**悪い結果（Negative）:**

- Bun 固有 API を使うサーバーは Node.js だけでは実行できない
- API 変更時は OpenAPI 文書と生成クライアントを更新する必要がある
- 生成コードの差分がアプリケーション差分に加わる

**中立な結果（Neutral）:**

- Web は Vite がビルドするクライアント専用 React SPA になる

### Confirmation（確認方法）

ビルドで OpenAPI 文書と Orval クライアントを再生成します。
型検査、API テスト、SPA ビルド、同一 Origin の E2E で契約を確認します。

## Pros and Cons of the Options（各案の比較）

### Bun、Hono、React、OpenAPI、Orval

- 利点: 指定された Bun ランタイムへ実行とテストを統一できる
- 利点: 外部ツールも利用できる OpenAPI 文書を生成できる
- 利点: クライアント型を契約から再現可能に生成できる
- 欠点: Bun と生成ツールのバージョン互換性を管理する必要がある

### Node.js、Fastify、React、手書きクライアント

- 利点: Node.js の成熟した運用事例とパッケージ群を利用できる
- 利点: Fastify のスキーマ機能を利用できる
- 欠点: Bun 1.3.13 へ統一する実行要件に反する
- 欠点: 手書きクライアントがサーバー契約から乖離しやすい

### 共有 TypeScript 型だけで契約を管理する

- 利点: 生成工程と生成ファイルを減らせる
- 利点: 単一リポジトリー内では型を直接共有しやすい
- 欠点: 実行時の入力検証を型だけでは保証できない
- 欠点: 言語に依存しない API 文書を提供できない
