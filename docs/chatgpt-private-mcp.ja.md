# ChatGPT から非公開の Slate MCP へ接続する

[English](chatgpt-private-mcp.md) | 日本語

ChatGPT から tailnet 内の Slate を使うには、Slate Main に届くホストで `tunnel-client` を起動し、そのトンネルを ChatGPT に登録します。Main のインターネット公開は不要です。MCP で読み出した内容は OpenAI に渡ります。

## 先に確認する利用条件

ChatGPT Plus の個人用接続を作る前に、Web 版の [Plugins](https://chatgpt.com/plugins) で「＋」「Add custom MCP server」「Tunnel」を選べることを確認します。作成・利用にはワークスペースの権限と制限が適用されます。[OpenAI の登録手順](https://developers.openai.com/api/docs/guides/custom-mcp-server)

実行用 API キーはトンネルに接続するために使います。この手順ではモデル推論 API を呼びません。トンネル自体の料金と支払い登録の要否は契約画面で確認してください。[Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

## 通信経路と権限

ホストの `tunnel-client` が OpenAI に外向きの HTTPS 接続を作り、受け取った要求を Tailscale Serve 経由で Slate Main の `/mcp` に渡します。ChatGPT からの到達性はこのホストで決まります。スマートフォンの Tailscale 接続だけでは中継できません。

既存の Platform Organization とホストを使えます。トンネル権限は組織単位で、専用 Project は不要です。同じ管理者・権限・更新周期のキーは共有できます。停止・更新を接続先ごとに扱うため、ここでは Slate 用のトンネル、`main` チャネルのプロファイル、プロセス、localhost の管理ポートを使います。[チャネルと設定](https://github.com/openai/tunnel-client/blob/master/docs/configuration.md)

## 1. Main を私設 HTTPS で公開する

[運用ガイドの公開設定](server-operations.ja.md#公開範囲とホスト管理)に従い、Main を localhost で待ち受け、Tailscale Serve から転送します。Main の `SLATE_ALLOWED_ORIGIN` は Tailscale Serve の HTTPS URL に合わせます。Main の `/mcp` は、Host がこの値のホスト名とポートに一致し、Origin を付けた場合はその値がスキームを含めて一致する要求だけを受け付けます。リバースプロキシは元の Host を転送してください。書き換えると、画面は使えても `/mcp` だけが `mcp_origin_mismatch` を返します。HTML 実行用の Run はこの接続には使いません。

## 2. Tunnel と実行用キーを用意する

1. [Platform のトンネル設定](https://platform.openai.com/settings/organization/tunnels)で使う組織を選び、Slate 用のトンネルを作ります。作成者には Tunnels の Read と Manage が必要です。
2. 利用する ChatGPT ワークスペースを関連付け、`tunnel_id` を控えます。
3. [実行用 API キー](https://platform.openai.com/settings/organization/api-keys)を Restricted で作り、Tunnels の Read と Use を選びます。キーの所有者と ChatGPT で登録する利用者にも、対象トンネルの Read と Use が必要です。
4. キーはホストの実行ユーザーだけが読めるファイルに保存します。会話、Vault、リポジトリー、ログには入れません。

管理画面で作成する場合、管理用 API キーは不要です。[公式の権限一覧](https://github.com/openai/tunnel-client/blob/master/docs/permissions.md)

## 3. tunnel-client を起動する

Linux ホストの例です。プロファイル、秘密ファイル、サービスを同じ OS ユーザーで管理します。
[公式リリース](https://github.com/openai/tunnel-client/releases/latest)から OS・CPU に合う通常版を取得し、
実行ファイルを `~/.local/bin/tunnel-client` に置きます。

```sh
"$HOME/.local/bin/tunnel-client" help quickstart
mkdir -p "$HOME/.config/tunnel-client"
chmod 700 "$HOME/.config/tunnel-client"
```

秘密ファイル `~/.config/tunnel-client/slate.key` には実行用キーだけを保存し、アクセス権を 600 にします。
以下の Main URL と Tunnel ID を実際の値へ変更します。
管理用の 18080 番が使用中なら、空いている localhost ポートを選びます。

```sh
export SLATE_MAIN_ORIGIN=https://slate.tailnet-name.ts.net
export SLATE_TUNNEL_ID=tunnel_実際のID
export SLATE_TUNNEL_KEY_FILE="$HOME/.config/tunnel-client/slate.key"
chmod 600 "$SLATE_TUNNEL_KEY_FILE"
"$HOME/.local/bin/tunnel-client" init --sample sample_mcp_remote_no_auth --profile slate --profile-dir "$HOME/.config/tunnel-client" --tunnel-id "$SLATE_TUNNEL_ID" --mcp-server-url "$SLATE_MAIN_ORIGIN/mcp" --control-plane-api-key-ref "file:$SLATE_TUNNEL_KEY_FILE" --health-listen-addr 127.0.0.1:18080
"$HOME/.local/bin/tunnel-client" doctor --profile slate --profile-dir "$HOME/.config/tunnel-client" --explain
"$HOME/.local/bin/tunnel-client" run --profile slate --profile-dir "$HOME/.config/tunnel-client"
```

認証なしの HTTP MCP 用サンプルを選びます。
[init の引数](https://github.com/openai/tunnel-client/blob/master/cmd/client/init_command.go)は、キーの値ではなく参照をプロファイルへ書きます。
既存 `slate.yaml` は確認して再利用し、無条件で `--force` 上書きしません。
環境変数は YAML より優先されるため、既存の `CONTROL_PLANE_*`、`MCP_*`、`HEALTH_*` の上書きを確認します。
`doctor` の問題を解消してから `run` します。

別ターミナルで管理 UI `http://127.0.0.1:18080/ui` の接続先、Tunnel ID、状態を照合します。

```sh
curl --fail http://127.0.0.1:18080/healthz
curl --fail http://127.0.0.1:18080/readyz
```

ここで確認できるのはトンネルの準備状態です。登録後に ChatGPT からノートを読み書きします。

## 4. 常駐・再起動・キー交換

前景の `run` を止め、`~/.config/systemd/user/slate-tunnel.service` を作ります。
親フォルダーがなければ作成します。

```ini
[Unit]
Description=Slate private MCP tunnel

[Service]
ExecStart=%h/.local/bin/tunnel-client run --profile slate --profile-dir %h/.config/tunnel-client
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now slate-tunnel.service
systemctl --user status slate-tunnel.service
journalctl --user -u slate-tunnel.service -n 50 --no-pager
loginctl show-user "$USER" -p Linger
```

ログアウト後・起動直後も動かすには、このユーザーの Linger を有効にします。
無効なら管理権限で `loginctl enable-linger <実行ユーザー名>` を実行します。
Main・Run・Tailscale の自動起動はホスト側で用意します。
再起動後に `/readyz` と実際の読み取りを確認します。
停止は `systemctl --user stop slate-tunnel.service`、再開は `systemctl --user start slate-tunnel.service` です。
キー交換は秘密ファイルを更新し、再起動と読み取り成功後に旧キーを失効させます。

## 5. ChatGPT に接続を登録する

1. [Plugins](https://chatgpt.com/plugins) の「＋」から「Add custom MCP server」を開きます。
2. 名前に Slate と入力し、「Connection」で「Tunnel」を選びます。対象を選ぶかトンネル ID を入力します。
3. 「Authentication」は「No authentication」を選びます。実行用キーはホストのトンネル接続に使います。
4. 説明を読み、同意する場合は「I understand and want to continue」を選んで「Create as a plugin」を押します。
5. インストール後の新規会話で `@` から Slate を選びます。

[公式の接続手順](https://developers.openai.com/plugins/deploy/connect-chatgpt)に従います。
対象が一覧にない場合は、ChatGPT ワークスペースとの関連と Read／Use を確認します。
登録項目自体がない場合は、アカウント側でこの経路を使えない状態です。
ツール更新後は接続の Refresh でスキーマを取得し直します。

`mcp.json` に私設 URL を書いたパッケージは、その URL へ直接接続します。
同名の Tunnel を作るだけでは接続先を切り替えません。
直接接続は MCP を実行する環境自身の tailnet 到達性を必要とします。

## Web とモバイルで読み書きを確認する

同じアカウントとワークスペースで、Web とモバイルそれぞれの新規会話から Slate を選びます。各会話で専用の確認用ノートを使い、次を試してください。

1. Vault の一覧を取得し、既存ファイルと重ならない名前でノートを作ります。
2. 本文と版を読み、取得した版を指定して編集します。もう一度読み、変更した本文が返ることを確かめます。
3. Slate の画面でも本文とアクティビティを確認します。確認用ノートだけをごみ箱に移すプレビューを読み、対象を確認して確定します。

トンネルの上限は既定で毎分 600 要求です。要求・応答はヘッダーなどを含め各 10 MiB、待ち時間を含む期限は 120 秒です。Slate が読める本文でも経路の上限を超えると返せません。[OpenAI のサービス制限](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels#limits)

添付の HTTP PUT はトンネルを通らないため、発行された私設 URL に届く実行元で別に確認してください。[添付の転送](mcp-reference.ja.md#添付の転送)

## 操作スキル付きローカルパッケージ

Web・モバイルでは接続時に MCP サーバーから操作指示を受け取ります。
ローカルクライアントで Vault の操作スキルも使う場合は、登録済みの接続 ID `plugin_asdk_app_…` を用意します。
Tunnel ID とは別です。リポジトリールートで生成します。

```sh
export SLATE_PLUGIN_APP_ID=plugin_asdk_app_実際の接続ID
bun run plugin:build "$SLATE_PLUGIN_APP_ID"
codex plugin marketplace add ./dist
```

生成元は `plugins/slate/` と `scripts/build-chatgpt-plugin.ts` です。
出力は `dist/chatgpt-plugin/` と `dist/.agents/plugins/marketplace.json` です。
対応クライアントで `slate-local` の Slate を入れ、新規会話を始めます。
`.app.json` の接続 ID を照合し、更新時は再生成して導入先を更新します。
このパッケージはインストールしたローカルクライアントで使います。
[公式パッケージ形式](https://developers.openai.com/plugins/build/plugins)を参照してください。

## ローカルで確認できる範囲

トンネル登録前に Slate 側を検査するには、リポジトリーの devShell で次を実行します。

```sh
bun test apps/server/test/mcp.test.ts tests/chatgpt-plugin.test.ts
```

一時 Vault で MCP の初期化・読み書き・競合・Host／Origin の検査と、プラグインの接続 ID を確かめます。ChatGPT 経由の確認は [Web とモバイルの手順](#web-とモバイルで読み書きを確認する)を使います。
