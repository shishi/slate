# ChatGPT Plus の個人用 plugin

ChatGPT からの接続には、tailnet 内の常時稼働ホストで
[OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
の `tunnel-client` を動かします。クライアントは OpenAI へ外向き HTTPS で接続し、
受け取った MCP 要求を Tailscale Serve の Main URL へ転送します。
ChatGPT に tailnet の URL を直接登録したり、スマートフォンを Tailscale に接続したりするだけでは、
OpenAI からの接続経路はできません。

```text
ChatGPT の個人用 plugin → OpenAI のトンネル
                              ↑ 外向き HTTPS で要求を取得・応答
                      tailnet 内の tunnel-client
                              ↓ HTTPS /mcp
                      Tailscale Serve → Slate
```

Slate の独自認証は追加しません。OpenAI 側のトンネルには実行用 API キーと利用権限が必要です。
接続できる ChatGPT アカウントにも Vault の操作権限を渡すため、トンネルの関連付けは利用する個人の
Platform 組織と ChatGPT ワークスペースに限定します。ChatGPT の操作端末は tailnet への参加が不要です。
MCP で取得した内容は OpenAI 側へ渡ります。公開 plugin 配布ではなく、個人用接続を使います。

1. [README の Tailscale Serve 手順](../README.md)で Slate を起動し、`SLATE_MAIN_ORIGIN` を実際の Main HTTPS Origin に設定します。
2. [Platform のトンネル設定](https://platform.openai.com/settings/organization/tunnels)でトンネルを作成し、
   個人の ChatGPT ワークスペースにも関連付けます。作成には Tunnels Read + Manage、実行・選択には Read + Use が必要です。
3. [公式配布](https://github.com/openai/tunnel-client/releases/latest)からホストに合う `tunnel-client` を配置します。
   トンネル ID を `SLATE_TUNNEL_ID`、実行用 API キーを保存したファイルの絶対パスを
   `SLATE_TUNNEL_KEY_FILE` に設定します。キーファイルは実行ユーザーだけが読めるようにし、Vault や repo に置きません。
4. 同じ OS ユーザーでプロファイルを作成し、検査して起動します。

```sh
tunnel-client init --profile slate --tunnel-id "$SLATE_TUNNEL_ID" --mcp-server-url "$SLATE_MAIN_ORIGIN/mcp" --control-plane-api-key-ref "file:$SLATE_TUNNEL_KEY_FILE"
tunnel-client doctor --profile slate --explain
tunnel-client run --profile slate
```

`doctor` が成功してから `run` へ進みます。管理 UI は既定の localhost 限定を維持します。
登録・利用中は `run` を動かし続けます。継続運用では同じプロファイルとキーファイルを参照する OS サービスとして起動します。
トンネルが停止している間は ChatGPT から操作できません。Slate のブラウザー利用には影響しません。

5. ChatGPT Web の Settings → Security and login で Developer mode を有効にします。
   Plugins の `＋` から名前を `Slate`、Connection を `Tunnel` とし、作成した ID を選択します。
   Authentication は `No Authentication` にします。
6. 個人用 Plugins に表示された Slate を開き、`＋` でインストールします。
   新規 Work チャットで `@` から Slate を選びます。
7. Web と同じアカウントのモバイルで、専用の確認用ノートを作成・読み取り・更新・再読します。
   Slate の本文とアクティビティも照合します。既存ノートを試験に使わないでください。

[Plus の Developer mode](https://developers.openai.com/api/docs/guides/developer-mode)と
[個人用 plugin の登録・インストール](https://developers.openai.com/plugins/quickstart)は公式手順に従います。
[Plugins の対応端末](https://learn.chatgpt.com/docs/plugins)は Web とモバイルを含みますが、
Tunnel で作成した個人用接続のモバイル利用は、この組み合わせを明記した保証がないため、手順7を導入時の受け入れ条件にします。
ローカル MCP テストの成功を、ChatGPT モバイルでの接続成功とは扱いません。

## 操作スキルを含むパッケージ

プラグインのソースは `plugins/slate/` に置き、MCP と同じリポジトリで管理します。
ツール名と編集・確認手順を一緒に更新するためです。別リポジトリは不要です。
`scripts/build-chatgpt-plugin.ts` が、登録済み MCP 接続を必須とする `.app.json`、
マニフェスト、Vault 操作スキルとローカル導入用カタログを生成します。

手順5で作成した接続のブラウザー URL から、`plugin_asdk_app` で始まる技術 ID を取得します。
これはトンネル ID とは別です。実際の接続 ID を `SLATE_PLUGIN_APP_ID` に設定して生成します。

```sh
bun run plugin:build "$SLATE_PLUGIN_APP_ID"
codex plugin marketplace add ./dist
```

生成物は `dist/chatgpt-plugin/`、カタログは `dist/.agents/plugins/marketplace.json` です。
ChatGPT desktop の Plugins Directory で `Slate` ソースからインストールし、新規チャットで使います。
接続 ID は生成物にだけ保存し、ソースへ固定しません。再生成後は導入したローカルプラグインを更新します。
このパッケージは Slate の認証を追加せず、既に登録された接続を参照します。

ローカルカタログは desktop 向けの導入経路です。これを Web・モバイルへの配布経路とは扱いません。
Web・モバイルでは手順5–7の個人用 MCP 接続を使い、操作指示はサーバーの初期化応答から受け取ります。
スキルを含むパッケージの形式と接続 ID の取得方法は
[公式のパッケージ手順](https://developers.openai.com/plugins/build/plugins)に従います。

## ローカル検証

外部サービスなしで MCP の初期化、操作指示、読み書き、Host／Origin 拒否を検証できます。
次のテストは一時 Vault と localhost の HTTP 待受を使い、Tailscale、OpenAI アカウント、API キーを必要としません。

```sh
bun test apps/server/test/mcp.test.ts tests/chatgpt-plugin.test.ts
```

MCP は初期化応答の `instructions` で、読み取り後の版付き更新、操作 ID の再利用条件、
プレビュー後のユーザー確認を接続先モデルに伝えます。
添付アップロードの URL への PUT は MCP とは別の HTTP 通信です。
トンネルの登録だけでは添付の転送経路にならないため、README の添付アップロード手順には tailnet 内から到達できる実行環境が必要です。
