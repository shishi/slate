# OPFS と IndexedDB をオフライン状態に使用する

| 項目 | 内容 |
| --- | --- |
| **Status** | accepted |
| **Date** | 2026-08-28 |
| **Decision-makers** | Slate メンテナー |
| **Consulted** | Slate First Usable Slice Specification |
| **Informed** | Slate の利用者と開発者 |

## Context and Problem Statement（背景と課題）

Slate は初回同期後にオフラインで起動し、編集内容を復旧できる必要があります。
ファイル内容と、下書き、同期キュー、競合、リビジョンをブラウザー内で永続化します。

## Decision Drivers（判断要因）

- テキストとバイナリーをファイルに近い形で保存すること
- エディター変更ごとの復旧用下書きを直列化して永続化すること
- 未同期操作と競合した両方の内容を再起動後も保持すること
- Service Worker のオフラインシェルと独立してデータを管理すること
- 容量不足時に同期済みバイナリーだけを選んで退避すること

## Considered Options（検討した選択肢）

1. OPFS が利用可能なら内容を置き、IndexedDB にメタデータと操作状態を置く
2. 内容と操作状態をすべて IndexedDB に置く
3. Cache Storage とメモリー内キューだけを使う

## Decision Outcome（決定）

**採用案（Chosen option）**: 「OPFS が利用可能なら内容を置き、IndexedDB にメタデータと操作状態を置く」を採用します。

OPFS 対応ブラウザーでは、OPFS がローカル Vault の内容を保持します。
OPFS 非対応ブラウザーでは、専用の IndexedDB が内容を保持します。
IndexedDB は復旧用下書き、複製メタデータ、未同期操作、競合、永続化状態を管理します。

### Consequences（結果）

**良い結果（Positive）:**

- ファイル内容を OPFS のパス単位で読み書きできる
- OPFS 非対応ブラウザーでも IndexedDB へフォールバックできる
- IndexedDB トランザクションで同期キューと競合状態を更新できる
- 下書きと未同期テキストをバイナリーキャッシュ退避から保護できる

**悪い結果（Negative）:**

- OPFS と IndexedDB の更新順序と復旧を調整する必要がある
- フォールバックではファイル内容と操作状態が異なる IndexedDB に分かれる
- ブラウザーの容量削除やライフサイクル停止を完全には防げない
- ブラウザー実装差を Chromium と WebKit の両方で検証する必要がある

**中立な結果（Neutral）:**

- Service Worker はアプリシェルを担当し、Vault データの正本にはならない

### Confirmation（確認方法）

実 IndexedDB と LocalVault 実装のテストで下書き、キュー、競合、退避を確認します。
Playwright で Chromium のオフライン再読込、編集キュー、再接続同期を確認します。
WebKit では下書き永続化とオフラインシェルを確認します。

## Pros and Cons of the Options（各案の比較）

### OPFS と IndexedDB を分担する

- 利点: 内容とトランザクション状態を適したストレージへ分離できる
- 利点: 同期済みバイナリーをパス単位で退避できる
- 中立: 2 つのブラウザーストレージを使用する
- 欠点: ストレージ間の部分失敗を復旧する必要がある

### すべて IndexedDB に置く

- 利点: 1 つのトランザクション API に状態を集約できる
- 利点: キーとインデックスでメタデータを照会しやすい
- 欠点: 大きいバイナリーとファイル階層の扱いが複雑になる
- 欠点: ファイル単位の退避と読み書きが OPFS より間接的になる

### Cache Storage とメモリー内キューを使う

- 利点: Service Worker のレスポンスキャッシュを再利用できる
- 利点: 初期実装の永続スキーマを減らせる
- 欠点: 再起動時に未同期操作と競合状態を復元できない
- 欠点: HTTP レスポンスキャッシュは復旧用下書きの耐久キューに適さない
