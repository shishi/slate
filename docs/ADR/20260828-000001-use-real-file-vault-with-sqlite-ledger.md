# 実ファイル Vault と外部 SQLite 台帳を使用する

| 項目 | 内容 |
| --- | --- |
| **Status** | accepted |
| **Date** | 2026-08-28 |
| **Decision-makers** | Slate メンテナー |
| **Consulted** | Slate First Usable Slice Specification |
| **Informed** | Slate の利用者と開発者 |

## Context and Problem Statement（背景と課題）

Slate は、既存の Markdown Vault を独自形式へ変換せずに編集します。
同時に、原子的な保存、リビジョン競合、再実行、クラッシュ復旧を管理する必要があります。

## Decision Drivers（判断要因）

- 他のエディターが Vault の通常ファイルを直接読み書きできること
- stale revision が新しい内容を上書きしないこと
- 完了済み operation ID を安全に再実行できること
- クラッシュ後に保留中のファイル操作を復旧できること
- Trash と内部状態を Vault の外へ分離すること

## Considered Options（検討した選択肢）

1. 実ファイルを正本とし、Vault 外の SQLite を操作台帳にする
2. Vault を SQLite または独自オブジェクトストアへ取り込む
3. 実ファイルだけを使い、mtime とプロセス内状態で変更を追跡する

## Decision Outcome（決定）

**採用案（Chosen option）**: 「実ファイルを正本とし、Vault 外の SQLite を操作台帳にする」を採用します。

この構成は既存ツールとの互換性を保ちます。
SQLite はファイル内容ではなく、リビジョン、保留 intent、操作結果、監査情報を管理します。

### Consequences（結果）

**良い結果（Positive）:**

- Vault は通常のファイル群として残る
- 外部エディターの変更も watcher から同じリビジョン台帳へ記録できる
- operation ID の再実行と起動時復旧を永続化できる

**悪い結果（Negative）:**

- ファイルシステムと SQLite の整合を復旧処理で管理する必要がある
- 完全な復旧には Vault と状態ディレクトリーの両方を保全する必要がある
- 外部変更と Slate の変更を watcher で識別する複雑性が増える

**中立な結果（Neutral）:**

- Trash は Vault ではなく状態ディレクトリーに置く

### Confirmation（確認方法）

実ディレクトリーと実 SQLite を使うテストで操作、競合、再実行、復旧を確認します。
起動時に Vault と状態ルートの分離を検証します。

## Pros and Cons of the Options（各案の比較）

### 実ファイルと外部 SQLite 台帳

- 利点: 既存エディターとファイル単位で相互運用できる
- 利点: リビジョンと操作 intent をトランザクションで永続化できる
- 中立: Vault と台帳は別々のライフサイクルを持つ
- 欠点: 2 つの永続媒体をまたぐ復旧ロジックが必要になる

### 独自ストアへ取り込む

- 利点: 内容と履歴を 1 つのトランザクション境界へ集約しやすい
- 利点: 独自のリビジョン照会を実装しやすい
- 欠点: 通常ファイルを正本とする要件を満たさない
- 欠点: 他のエディターとの相互運用にエクスポートが必要になる

### 実ファイルと mtime だけを使う

- 利点: 永続コンポーネントが少ない
- 利点: Vault の可搬性を保てる
- 欠点: mtime だけでは内容リビジョンを識別できない
- 欠点: operation ID の再実行とクラッシュ復旧を保証できない
