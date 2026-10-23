# MCP リファレンス

MCP（Model Context Protocol）クライアントが、Slate Main の `/mcp` で Vault を読み書きするための仕様です。
接続後は `tools/list` と Resources の定義を取得し、現在の入力スキーマに従います。
ChatGPT の登録条件と手順は[接続ガイド](chatgpt-private-mcp.md)に記載しています。

## 接続と参照範囲

Main の公開 Origin を HTTPS の `.ts.net` ホストへ設定すると、同じ Origin の `/mcp` を有効にします。
Streamable HTTP を使用します。通常の localhost HTTP 設定では MCP を公開しません。
[公開範囲の設定](server-operations.md#公開範囲とホスト管理)に従い、Main のポートは localhost に限定し、Tailscale Serve から転送します。
Slate は Host と、要求に付いた Origin を検査します。
独自トークンや OAuth 認証は提供しないため、tailnet への参加と到達性をホスト側で制御します。
Funnel や認証なしのインターネット公開へ変更しません。

対象はサーバーの Vault です。`.obsidian`、`.git` などの隠しファイルも対象に含みます。
除外する一時ファイルの名前は[ファイルの扱い](feature-reference.md#ファイル操作と添付)に従います。
Vault 外の内部状態と、他端末の未同期下書きは公開しません。
ごみ箱、履歴、操作競合は、それぞれの専用ツールから取得します。

## Resources

| URI | 内容 |
| --- | --- |
| `slate://vault` | 公開する Vault のツリー |
| `slate://vault/{path}` | テキスト本文、またはファイルのメタデータ |
| `slate://display-text/{path}` | Markdown・HTML の表示用テキスト |
| `slate://dependencies/{path}` | HTML から参照する Vault 内の依存一覧 |

`{path}` には Vault 相対パス全体を URI エンコードして渡します。
ファイルの Resources はバイナリーを自動で埋め込みません。
表示用テキストでは frontmatter、HTML の script・style を本文から除きます。
依存一覧は HTML・CSS・JavaScript と添付の参照を調べ、取得できない・解析できない依存も報告します。
一覧に添付の原バイト列は含めません。

## 読み取りツール

| ツール | 用途・主な入力 |
| --- | --- |
| `list_files` | Vault の一覧。引数なし |
| `read_file` | `path` の本文・版・メタデータ。バイナリー取得は `includeBinary: true` |
| `read_display_text` | `path` の Markdown・HTML の表示用テキスト |
| `get_html_dependencies` | `path` の HTML 依存一覧 |
| `search` | 検索語は `query`、場所は `path`。ファイルは一文書、フォルダーは配下全体。末尾の `/` は無視します。`mode` は `text`／`regex` |
| `get_frontmatter` | `path` の Markdown 属性。読み取りで元ファイルを変更しません。 |
| `get_links` | `path` の外向きリンク、バックリンク、壊れたリンクと解析状態 |
| `find_link_repairs` | 外部移動後の修復候補。引数なし。この時点では変更しません。 |
| `list_revisions` | `path` に保持した履歴 |
| `read_revision` | `path` と `revision` の内容。バイナリーは `includeBinary: true` |
| `list_trash` | 回収可能なごみ箱一覧 |
| `list_conflicts` | サーバー上の操作競合一覧 |
| `list_orphan_assets` | 未参照添付の候補と解析が完了したかどうか |

現在本文、履歴本文、表示用テキストの内容取得は、元ファイル最大 50 MiB です。
上限を超える場合はメタデータを返します。
バイナリーは明示取得時だけ Base64 で返します。
検索構文と取得できない内容の扱いは[検索と置換](feature-reference.md#検索と置換)に従います。

たとえば `{"query":"Ruby","path":"context"}` は `context` 配下を検索します。
`path` は Vault 相対パスで、`context/` も同じ範囲です。
`{"query":"Ruby","path":"context/ruby.md"}` はそのファイルだけを検索します。
`path` の省略時は Vault 全体を対象にします。検索語内の `path:` は場所の指定になりません。

## 作成と通常保存

変更ごとに一意な `operationId` を用意し、同じ会話・クライアントでは安定した `client` 名を使います。
応答を失った要求は、同じ ID と同じ引数で再送します。
内容を変えた要求に、以前の ID を使いません。

| ツール | 主な入力と結果 |
| --- | --- |
| `create_file` | `path`、任意の `content`、`client`、`operationId`。既存パスを上書きしません。 |
| `create_directory` | `path`、`client`、`operationId`。既存の別項目を置き換えません。 |
| `save_text` | `path`、`content`、読み取った `baseRevision`、`client`、`operationId`。版が一致する場合だけ保存します。 |

編集前に `read_file` で最新の本文と版を取得します。
関係のない本文・属性を保持し、競合したら現在版を読み直して変更を調整します。
`save_text` は強制上書きや自動マージの指定を提供しません。
保存後は再読し、求めた内容を確認します。

## プレビューして確定する変更

| 変更 | プレビュー | 確定 |
| --- | --- | --- |
| 複数文書の保存 | `preview_save_batch` | `confirm_save_batch` |
| 単一・複数の複製 | `preview_duplicate` | `confirm_duplicate` |
| 名前変更・単一・一括移動 | `preview_move` | `confirm_move` |
| 外部移動後のリンク修復 | `preview_link_repair` | `confirm_link_repair` |
| ごみ箱へ移動 | `preview_trash` | `confirm_trash` |
| ごみ箱から復元 | `preview_restore_trash` | `confirm_restore_trash` |
| 履歴の版を復元 | `preview_restore_revision` | `confirm_restore_revision` |
| 操作競合を一覧から破棄 | `preview_discard_conflicts` | `confirm_discard_conflicts` |

プレビューが示す対象・差分を確認してから、同じ `client` と返された `confirmationId` で確定します。
確定には変更用の `operationId` も必要です。
確認 ID は一回限りで最大 5 分です。
確認した対象や参照元が変わった場合は適用を拒否します。
再起動後は未確定の確認 ID が失効するため、プレビューからやり直します。

保存の `items` は `path`・`baseRevision`・`content`、複製の `items` は `sourcePath`・`destinationPath` です。
移動は `moves` を渡し、プレビューと同じ内容で確定します。
ごみ箱の確定は、プレビューが返した `baseRevision` 付きの `items` を使います。
ごみ箱復元と履歴復元も、プレビューが返す復元先・対象版・現在版を変更しません。
リンク修復と競合破棄は、確認 ID が対象を保持します。
競合破棄のプレビューには、破棄対象の `operationIds` と `client` を渡します。
確定時の詳細な必須項目は各ツールのスキーマに従います。

一括保存・リンク修復プレビューでは、前後の本文が 50 MiB を超えると本文を省略し、サイズと版を返します。
競合破棄は一覧の判断記録だけを変更します。
Vault、ごみ箱、履歴、復旧内容、端末の下書きは消しません。
破棄した判断と同じ操作の再送結果は、サーバー再起動後も保持します。

## 添付の転送

`create_upload_url` に `path`、`byteLength`、内容の SHA-256 を表す `revision`、`operationId`、`client` を渡します。
返る `url` に原バイト列を HTTP PUT します。URL の発行だけではアップロードは完了しません。

URL は一回限りで最大 5 分です。
既存パスを上書きせず、宣言した長さ・ハッシュと違う内容を保存しません。
添付には Slate 固定の容量上限を設けず、保存先の利用可能容量に従います。
応答を失ったときは、同じ ID と内容で新しい URL を取得して再送できます。
再起動は未使用 URL を失効させます。

PUT は MCP とは別の通信です。
その実行元から、返された tailnet 内の HTTPS URL に到達できることが必要です。
MCP トンネルの登録だけでこの経路を作ったことにはなりません。

## 操作記録

`/activity` は、サーバーの操作記録を HTML で表示します。
ブラウザーの操作バーからも、編集中の文書を保持したまま開けます。
記録は日時、クライアント、操作 ID、ツール、対象、成否、生成版を含み、本文や引数は含めません。
最大 90 日かつ最新 10,000 件を保持します。
本文を戻すときは、この記録ではなく履歴の内容を使います。
