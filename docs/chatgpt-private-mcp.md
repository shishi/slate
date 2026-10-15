# ChatGPT から非公開の Slate MCP へ接続する

目的は、個人の ChatGPT Plus アカウントから Web・モバイルでノートを読み書きすることです。
Slate の待受は tailnet 内に限定し、独自認証とインターネット公開を追加しません。
この文書は構築手順と成立条件です。個々のアカウントや端末で接続済みと示すものではありません。

## 先に確認する利用条件

ChatGPT の Web 版で [Plugins](https://chatgpt.com/plugins) を開き、**＋ → Add custom MCP server** を利用できることが必要です。
その画面の **Connection: Tunnel** を使います。
登録・利用にはアカウントとワークスペースの方針が適用されます。
[OpenAI の登録手順](https://developers.openai.com/api/docs/guides/custom-mcp-server)を参照してください。

[Plugins の対応端末](https://learn.chatgpt.com/docs/plugins)は Web・desktop・モバイルです。
ただし Desktop only はモバイルで使えません。
この一般的な対応表だけで、個人用 Tunnel 接続のモバイル書き込み成立を断定しません。
Web とモバイルの両方で、最後の[読み書き確認](#web-とモバイルで読み書きを確認する)を実行します。
登録項目がない場合に、ローカルパッケージ導入や別プランへの変更で同じ要件を満たしたことにはしません。

ChatGPT の利用枠と Platform のモデル API 課金は別です。
この構成の実行用キーはトンネルの接続に使い、モデル推論 API を呼びません。
[API 料金表](https://developers.openai.com/api/docs/pricing)と[トンネル資料](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)は、
トンネル単独の無料保証・支払い登録要否を明記していません。
キー発行を課金開始と扱わず、クレジット購入を前提にしません。
料金条件が表示される場合は契約内容を確認します。

## 通信経路と権限

```text
ChatGPT Web／モバイルの個人用接続
    ↓
OpenAI Secure MCP Tunnel
    ↑ 外向き HTTPS の要求取得・応答
tailnet 内の tunnel-client
    ↓ Slate Main の HTTPS /mcp
Tailscale Serve → localhost の Slate Main
```

ChatGPT 自体は tailnet に参加しません。
スマートフォンを Tailscale へ接続するだけでは、OpenAI から Main への経路を作れません。
`tunnel-client` を Main に到達するホストで常駐させ、OpenAI へ外向き HTTPS で接続します。
MCP で取得した Vault の内容は OpenAI へ渡ります。
[Secure MCP Tunnel の構成](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)に従います。

| 対象 | この構成での扱い |
| --- | --- |
| ホスト・Tailscale | 複数アプリで共有できます。公開先を区別します。 |
| Platform Organization | 既存の個人組織を使います。トンネル権限は組織単位です。 |
| Project | Slate 専用 Project は必須ではありません。Project 権限でトンネル権限は付与しません。 |
| 実行用キー | 同じ管理者・権限・更新周期なら共有できます。各トンネルの Read／Use が必要です。 |
| Tunnel・プロファイル・プロセス | 停止・更新対象を区別するため、MCP 接続先ごとに分けます。 |
| 管理ポート | プロセスごとに異なる localhost ポートを使います。 |
| ChatGPT の個人用接続 | Slate と別アプリを別に登録します。 |

一トンネル一アプリは、この手順の構成選択です。
`tunnel-client` は複数チャネルにも対応しますが、ここでは各接続を `main` に割り当てます。
[公式のチャネルと設定](https://github.com/openai/tunnel-client/blob/master/docs/configuration.md)を参照してください。

## 1. Main を私設 HTTPS で公開する

[運用ガイドの公開設定](server-operations.md#公開範囲とホスト管理)に従い、Main を用意します。
MCP が使うのは Main の `/mcp` です。Run は HTML 実行用の別サーバーです。
Main の Origin は HTTPS の `.ts.net` URL に設定します。
Slate の MCP はこの条件で有効になるため、接続先を localhost HTTP へ置き換えません。

Tailscale Services ではタグ付きホスト、MagicDNS、HTTPS、`tcp:443` の Service を用意します。
Serve の転送先は localhost の Main、ホストの待受も localhost に限定します。
Run を使う場合は別 Service で公開します。
必要な承認とアクセス方針は[Tailscale の手順](https://tailscale.com/docs/features/tailscale-services)に従います。
クライアント 1.94 以降では Services 利用のための `accept-routes` 追加は不要です。
ホストの既存アクセス範囲を維持します。

## 2. Tunnel と実行用キーを用意する

1. [Platform のトンネル設定](https://platform.openai.com/settings/organization/tunnels)で、意図した Organization を選びます。
2. Slate 用 Tunnel を作り、使う ChatGPT ワークスペースを関連付けます。返された `tunnel_id` を保存します。
3. [実行用 API キー](https://platform.openai.com/settings/organization/api-keys)を **Restricted** で作り、**Tunnels: Read／Use** を指定します。
4. キーをホストの秘密ファイルへ保存します。会話、Vault、リポジトリー、ログへ貼りません。

管理者の作成・編集権限は Read／Manage、常駐クライアントと登録利用者は Read／Use です。
実行用キーの所有者にも対象 Tunnel の Read／Use が必要です。
管理画面で作る場合、管理用 API キーを別途発行する必要はありません。
[公式の権限・キーの区別](https://github.com/openai/tunnel-client/blob/master/docs/permissions.md)を確認してください。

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

プロセスの存在や HTTP 終了コードだけで、ChatGPT のツール呼び出し成功としません。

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

1. [Plugins](https://chatgpt.com/plugins) の **＋ → Add custom MCP server** を開きます。
2. 名前を Slate とし、**Connection: Tunnel** で対象を選ぶか ID を入力します。
3. **Authentication: No authentication** にします。Slate 側の設定であり、Tunnel 実行用キーとは別です。
4. 説明を確認し、**I understand and want to continue → Create as a plugin** で作成します。
5. インストール後の新規会話で `@` から Slate を選びます。

[公式の接続手順](https://developers.openai.com/plugins/deploy/connect-chatgpt)に従います。
対象が一覧にない場合は、ChatGPT ワークスペースとの関連と Read／Use を確認します。
登録項目自体がない場合は、アカウント側でこの経路を使えない状態です。
ツール更新後は接続の Refresh でスキーマを取得し直します。

`mcp.json` に私設 URL を書いたパッケージは、その URL へ直接接続します。
同名の Tunnel を作るだけでは接続先を切り替えません。
直接接続は MCP を実行する環境自身の tailnet 到達性を必要とします。

## Web とモバイルで読み書きを確認する

両端末で別々の新規会話を使い、同じアカウント・ワークスペースの Slate を選びます。
専用の一意な確認用ノートに対し、一覧取得、作成、再読、基準版付き編集、再読を実行します。
Slate のブラウザーでも本文とアクティビティを照合します。
最後に作ったノートだけをプレビュー・確認付きでごみ箱へ移します。
Web の成功だけでモバイルまで完了と扱いません。

Tunnel の既定は毎分 600 要求、直列化した一要求・応答 10 MiB、要求の総期限 120 秒です。
待ち行列の時間も期限へ含みます。
Slate の本文取得上限 50 MiB と Tunnel の上限は別で、大きな内容は経路の上限を受けます。
[サービスの制限](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels#limits)を参照してください。

添付 URL への PUT は MCP と別通信です。
返された私設 URL に到達する実行元が必要で、Tunnel 登録だけでは転送成立を保証しません。
ノート編集と添付転送を分けて確認します。

## 操作スキル付きローカルパッケージ

Web・モバイルの操作指示は MCP の `instructions` から受け取ります。
ローカルクライアントで Vault skill も使う場合は、登録接続の技術 ID `plugin_asdk_app_…` を用意します。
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
ローカル導入は Web・モバイルへの同期手段ではありません。
[公式パッケージ形式](https://developers.openai.com/plugins/build/plugins)を参照してください。

## ローカルで確認できる範囲

```sh
bun test apps/server/test/mcp.test.ts tests/chatgpt-plugin.test.ts
```

一時 Vault とローカル HTTP で、MCP 初期化・指示・操作・競合・Host／Origin 拒否・接続参照を確認します。
Tailscale や ChatGPT の実アカウントを通さない検査は、料金・登録機能・端末別利用の成立を証明しません。
