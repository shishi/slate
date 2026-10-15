# Remote MCP リファレンス

MCP（Model Context Protocol）クライアントから、サーバーの Vault を読み書きするための接続条件と操作仕様です。
ChatGPT への登録手順は[ChatGPT 接続ガイド](chatgpt-private-mcp.md)を参照してください。

## 接続条件

Main の Origin を `https://slate.<実際のDNSサフィックス>.ts.net` に設定すると、
同じホストの `/mcp` で Streamable HTTP の MCP を利用できます。
[サーバーの公開設定](server-operations.md#公開範囲とホスト管理)に従い、Tailscale Serve と localhost 限定の公開を使ってください。
tailnet 参加者を信頼し、参加の制限はホスト側の Tailscale が担います。
Funnel やインターネットへ公開するプロキシでは公開しないでください。
Slate は Host と、送られた Origin の一致を確認しますが、独自認証は追加しません。
通常の localhost HTTP 設定では `/mcp` を公開しません。

## ファイルと履歴の読み取り・通常編集

`slate://vault` は公開ファイル一覧、`slate://vault/{path}` はファイル参照です。
パス全体を URI エンコードします。`.obsidian`や`.git`を含むVault内の隠しファイルも通常の対象です。Vault外のSlate内部状態は公開しません。
`list_files`、`read_file`、`search`、`get_frontmatter`、`get_links`、
`list_revisions`、`read_revision`、`list_trash`、`list_conflicts`、
`list_orphan_assets` で一覧・検索・内容と専用の履歴情報を取得できます。
バイナリーは通常メタデータだけを返し、`read_file` の `includeBinary: true` で
最大 50 MiB の内容を Base64 で取得できます。テキストも元ファイル最大50 MiBまでで、超過するファイルはメタデータだけです。
`read_revision` も `includeBinary: true` を指定した場合だけ、同じ上限で履歴のバイナリーを返します。
`save_text` は `path`、`content`、`baseRevision`、`operationId`、`client` を指定し、
基準の版が一致する場合だけ即時保存します。同じ操作 ID の再送は二重保存しません。
`read_display_text` と `slate://display-text/{path}` はMarkdown・HTMLの表示テキスト、
`get_html_dependencies` と `slate://dependencies/{path}` はVault内のHTML・CSS・JavaScript依存一覧を返します。
依存一覧は未取得・解析不能の参照も報告し、添付の原データを含めません。
`create_file` と `create_directory` は既存パスを上書きせず即時作成します。
端末内の未同期ドラフトはサーバーの MCP から参照できません。

## プレビューと確認を伴う操作

一括保存は `preview_save_batch`／`confirm_save_batch`、複製は `preview_duplicate`／`confirm_duplicate`、
ごみ箱復元は `preview_restore_trash`／`confirm_restore_trash`、履歴復元は `preview_restore_revision`／`confirm_restore_revision` を使います。
一括保存のプレビューは50 MiBを超える対象の前後の本文を省略し、サイズと版を返します。

移動は `preview_move` に `moves` と `client` を渡し、返った `confirmationId` と
同じ移動内容を `confirm_move` に渡して確定します。
外部で移動したファイルのリンク修復候補は、引数なしの `find_link_repairs` で探します。
保存済みの履歴を根拠に候補を返し、この段階ではファイルを書き換えません。
候補から修復する移動内容を選び、`preview_link_repair` と `confirm_link_repair` で確認・確定します。
ごみ箱 は `preview_trash` と `confirm_trash` を使います。
ごみ箱 の確定にはプレビューが返した基準の版付き `items` を渡します。
確定操作には `operationId` と同じ `client` が必要です。
確認 ID は一回限りで最大 5 分、対象や参照元が変わった場合は全体を拒否します。
サーバーを再起動すると未確定の確認 ID は失効するため、プレビューからやり直します。

## 添付のアップロード

添付は `create_upload_url` に `path`、`byteLength`、内容の SHA-256 の `revision`、
`operationId`、`client` を指定し、返った HTTPS URL に生のバイトを PUT します。
URL は一回限りで最大 5 分です。添付に固定の容量上限は設けず、既存のパスは上書きしません。
宣言した長さとハッシュが一致しない内容は保存しません。
URL を使った後に応答を失った場合は、同じ操作 ID と内容で新しい URL を取得して再送できます。
サーバー再起動でも未使用 URL は失効します。URL は tailnet のアクセス制限を置き換えません。

## 操作記録と競合の破棄

アクティビティは操作バーから画面内に開き、閉じると編集中の文書へ戻れます。`/activity` はサーバーに保存された操作記録をHTMLで直接表示します。文書の差分比較・復元は右ペインの「変更履歴」を使います。
サーバーの操作記録は本文や引数を含まず、日時・クライアント・操作 ID・tool・対象・成否・生成した版を、
最大 90 日かつ最新 10,000 件まで保持します。
操作競合は `preview_discard_conflicts` に `operationIds` と `client` を渡し、
`confirm_discard_conflicts` で確認 ID と操作 ID を指定して一覧から破棄できます。
確認 ID は一回限りで最大 5 分、操作の記録や対象が変わった場合は全体を拒否します。
Vault、ごみ箱、履歴、復旧用の内容は消さず、端末内のドラフトにも影響しません。
破棄した判断と同じ操作の再送結果は再起動後も保持します。
