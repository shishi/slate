# MCP リファレンス

[English](mcp-reference.md) | 日本語

Slate Main の `/mcp` は Model Context Protocol（MCP）の Streamable HTTP に対応します。クライアントは接続時に `tools/list`、`resources/list`、`resources/templates/list` を取得できます。引数はサーバーが返すツールスキーマに従ってください。[ChatGPT での登録手順](chatgpt-private-mcp.ja.md)

## 接続と参照範囲

Main は `/mcp` を常に有効にします。Slate は Host が `SLATE_ALLOWED_ORIGIN` のホスト名とポートに一致すること、送信元が Origin を付けた場合はその値がスキームを含めて `SLATE_ALLOWED_ORIGIN` と一致することを検査し、外れた要求を `mcp_origin_mismatch` で拒否します。リバースプロキシは元の Host を転送してください。書き換えると、画面は使えても `/mcp` だけが `mcp_origin_mismatch` を返します。[運用ガイド](server-operations.ja.md#公開範囲とホスト管理)に従い、localhost の Main に Tailscale Serve などから転送します。内蔵認証はないため、到達できる端末は tailnet などホスト側で限定してください。

対象はサーバー上の Vault です。[同期対象外の一時ファイル](feature-reference.ja.md#ファイル操作と添付)を除き、`.obsidian` や `.git` などの隠しファイルも含みます。端末だけの下書きは読めません。ごみ箱・履歴・サーバーの競合には専用ツールを使います。

## リソース

| URI                           | 内容                                     |
| ----------------------------- | ---------------------------------------- |
| `slate://vault`               | 公開する Vault のツリー                  |
| `slate://vault/{path}`        | テキスト本文、またはファイルのメタデータ |
| `slate://display-text/{path}` | Markdown・HTML の表示用テキスト          |
| `slate://dependencies/{path}` | HTML から参照する Vault 内の依存一覧     |

`{path}` には Vault 相対パス全体を URI エンコードして渡します。
ファイルのリソースにはバイナリー本体を含めません。
表示用テキストでは frontmatter、HTML の script・style を本文から除きます。
依存一覧は HTML・CSS・JavaScript と添付の参照を調べ、取得できない・解析できない依存も報告します。
一覧に添付の原バイト列は含めません。

## 読み取りツール

| ツール                  | 用途・主な入力                                                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `list_files`            | Vault の一覧。引数なし                                                                                                      |
| `read_file`             | `path` の本文・版・メタデータ。バイナリー取得は `includeBinary: true`                                                       |
| `read_display_text`     | `path` の Markdown・HTML の表示用テキスト                                                                                   |
| `get_html_dependencies` | `path` の HTML 依存一覧                                                                                                     |
| `search`                | 検索語は `query`、場所は `path`。ファイルは一文書、フォルダーは配下全体。末尾の `/` は無視します。`mode` は `text`／`regex` |
| `get_frontmatter`       | `path` の Markdown 属性。読み取りで元ファイルを変更しません。                                                               |
| `get_links`             | `path` の外向きリンク、バックリンク、壊れたリンクと解析状態                                                                 |
| `find_link_repairs`     | 外部移動後の修復候補。引数なし。この時点では変更しません。                                                                  |
| `list_revisions`        | `path` に保持した履歴                                                                                                       |
| `read_revision`         | `path` と `revision` の内容。バイナリーは `includeBinary: true`                                                             |
| `list_trash`            | 回収可能なごみ箱一覧                                                                                                        |
| `list_conflicts`        | サーバー上の操作競合一覧                                                                                                    |
| `list_orphan_assets`    | 未参照添付の候補と解析が完了したかどうか                                                                                    |

現在の本文・履歴の本文・表示用テキストを取得できるのは、元ファイルが 50 MiB 以下の場合です。
上限を超える場合はメタデータを返します。
バイナリーは、明示して要求したときだけ Base64 で返します。
検索構文と取得できない内容の扱いは[検索と置換](feature-reference.ja.md#検索と置換)に従います。

`{"query":"Ruby","path":"context/"}` はフォルダー配下を検索します。ファイルを一つ指定するには `path` に `context/ruby.md` を渡し、Vault 全体を探すには `path` を省略します。

## 作成と通常保存

変更ごとに一意な `operationId` を用意し、同じ会話・クライアントでは一定の `client` 名を使います。
応答を失った要求は、同じ ID と同じ引数で再送します。
内容を変えた要求に、以前の ID を使いません。

| ツール             | 主な入力と結果                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `create_file`      | `path`・`client`・`operationId` と、任意の `content`。既存パスを上書きしません。                           |
| `create_directory` | `path`、`client`、`operationId`。既存の別項目を置き換えません。                                            |
| `save_text`        | `path`・`content`・`client`・`operationId` と、読み取った `baseRevision`。版が一致する場合だけ保存します。 |

編集前に `read_file` で最新の本文と版を取得します。
関係のない本文・属性を保持し、競合したら現在版を読み直して変更を調整します。
`save_text` は強制上書きや自動マージの指定を提供しません。
保存後は再読し、求めた内容を確認します。

## プレビューして確定する変更

| 変更                     | プレビュー                  | 確定                        |
| ------------------------ | --------------------------- | --------------------------- |
| 複数文書の保存           | `preview_save_batch`        | `confirm_save_batch`        |
| 単一・複数の複製         | `preview_duplicate`         | `confirm_duplicate`         |
| 名前変更・単一・一括移動 | `preview_move`              | `confirm_move`              |
| 外部移動後のリンク修復   | `preview_link_repair`       | `confirm_link_repair`       |
| ごみ箱へ移動             | `preview_trash`             | `confirm_trash`             |
| ごみ箱から復元           | `preview_restore_trash`     | `confirm_restore_trash`     |
| 履歴から復元             | `preview_restore_revision`  | `confirm_restore_revision`  |
| 操作競合を一覧から除く   | `preview_discard_conflicts` | `confirm_discard_conflicts` |

利用者に対象と差分を示して承認を得てから確定します。確定には、同じ `client` と返された `confirmationId` に加え、変更用の `operationId` を渡します。確認 ID は 1 回だけ使え、最長 5 分で失効します。失効した場合と、対象・参照元の版が変わった場合、サーバーが再起動した場合はプレビューし直します。

- 一括保存の `items` には `path`・`baseRevision`・`content`、複製の `items` には `sourcePath`・`destinationPath` を渡します。移動は確認済みの `moves` を渡します。
- ごみ箱への移動はプレビューが返した版付きの `items` を使います。ごみ箱・履歴からの復元は確認済みの復元先・対象版・現在版を使います。
- リンク修復と競合記録の破棄は確認 ID が対象を保持します。破棄対象はプレビュー時に `operationIds` で指定します。破棄しても、Vault・ごみ箱・履歴・復旧内容・端末の下書きは残ります。破棄した判断と、再送した要求への結果は、再起動後も保持します。

一括保存・リンク修復のプレビューでは、変更前後の本文がそれぞれ 50 MiB を超えると、その本文を省いてサイズと版を返します。

## 添付の転送

1. `create_upload_url` に `path`・`byteLength`・`operationId`・`client` と、原バイト列の SHA-256（`revision`）を渡します。
2. 返された `url` に原バイト列を HTTP PUT します。PUT の実行元から `SLATE_ALLOWED_ORIGIN` の URL に到達できることが必要です。MCP トンネルは添付を中継しません。

URL は 1 回限り、最長 5 分で、再起動でも失効します。Slate は宣言した長さとハッシュを検査し、既存パスを上書きしません。ファイルサイズは保存先の空き容量までです。応答を失ったら同じ ID と内容で URL を取り直して再送できます。

## 操作記録

`/activity` またはブラウザーの操作バーから、操作の記録を確認できます。記録するのは日時・クライアント・操作 ID・ツール・対象・成否・生成した版です。操作バーからは編集中の文書を開いたまま表示できます。記録は最新 10,000 件かつ過去 90 日分までです。本文・引数は記録しません。本文を戻す場合はファイルの変更履歴を使います。
