# ChatGPT から Slate を使う設計と導入手順

対象は、ChatGPT Plus の個人アカウントから、Web とモバイルで Slate を読み書きする構成です。
Slate に独自認証を追加せず、MCP の待受を tailnet 内に限定します。

## 利用条件と料金

OpenAI の資料には、次の異なる提供経路があります。混ぜて利用可能と判断しないでください。

| 経路 | 公式資料が示す内容 | この手順での扱い |
| --- | --- | --- |
| Plugins → Add custom MCP server | Tunnel、認証なし、読み書きに対応。アカウント・ワークスペースの制限を受けます | 個人用接続の登録経路 |
| Plugins 全般 | Web・desktop・モバイルで利用可能。Desktop only はモバイル不可 | 個別の Tunnel 接続がモバイルで動く証拠とは分けます |
| Developer mode の MCP apps | Help Center は Business／Enterprise／Edu の書き込み、Web 限定と記載 | Plus 向け手順へ転用しません |
| ローカル plugin カタログ | ローカルクライアント向けのパッケージ導入 | Web・モバイルへの同期手段にはしません |

[カスタム MCP 登録](https://developers.openai.com/api/docs/guides/custom-mcp-server)、
[Plugins の対応端末](https://learn.chatgpt.com/docs/plugins)、
[Developer mode の提供条件](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt)
を参照してください。これらの資料だけでは、Plus の個人用 Tunnel 接続について、
モバイルでの書き込みまで提供されると保証できません。登録と後述の端末別試験を導入の成立条件にします。
登録機能がない場合に、有料プラン変更や公開 MCP への変更で代替する手順ではありません。

ChatGPT の利用枠と Platform のモデル API 課金は別です。この構成では、実行用キーを
トンネル接続に使い、Responses API などのモデル推論 API を呼び出しません。
ただし、[API 料金表](https://developers.openai.com/api/docs/pricing)と
[トンネルの導入条件](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)には、
トンネル単独の料金・無料保証・支払い登録要否の明記がありません。
キーの発行を課金開始と同一視せず、クレジット購入を導入前提にしません。
料金条件が表示された場合は、その内容を確認してから契約します。

## 接続構成と共有する単位

```text
ChatGPT Web／モバイルの個人用 plugin
        ↓
OpenAI Secure MCP Tunnel
        ↑ 外向き HTTPS で要求を取得・応答
常時稼働ホストの tunnel-client
        ↓ https://slate.<tailnet の DNS suffix>/mcp
Tailscale Serve → localhost の Slate Main
```

ChatGPT 自体は tailnet に参加しません。スマートフォンの Tailscale 接続だけでは、
OpenAI から Slate への経路を作れません。トンネル利用者には Vault の操作権限が渡り、
MCP で取得した内容は OpenAI へ渡ります。トンネルは自分の Organization と
ChatGPT ワークスペースに関連付けます。Funnel や認証なしの公開プロキシは使いません。

| 対象 | 同一ホスト上の複数アプリでの扱い |
| --- | --- |
| ホスト・Tailscale | 共有可能。各アプリの公開先を区別します |
| Platform Organization | 個人の既存 Organization を使えます。Slate 専用の組織は不要です |
| Platform Project | トンネルの権限・関連付けは Organization 単位です。Slate 専用 Project は不要です |
| 実行用 API キー | 同じ管理者・権限・更新周期なら共有可能。各トンネルへの Read／Use が必要です |
| Tunnel・プロファイル・常駐プロセス | この手順では MCP 接続先ごとに分けます。停止・更新と接続先を明確にするためです |
| 管理 UI のポート | プロセスごとに別の localhost ポートを使います |
| ChatGPT の個人用 plugin | Slate と別アプリを別々に登録します |

`tunnel-client` 自体は複数チャネルに対応します。1 トンネル＝1 アプリという製品制限ではありません。
一方、個人用 plugin の登録手順には任意チャネルの選択方法が示されていません。
この設計では各接続を `main` チャネルに割り当て、アプリごとにトンネルを作ります。
[公式のチャネル仕様](https://github.com/openai/tunnel-client/blob/main/docs/configuration.md#channels)を参照してください。

## 1. Slate と Tailscale の準備

Slate を動かすホストで [サーバーの公開範囲とホスト管理](server-operations.md#公開範囲とホスト管理)
に従い、Main と Run を用意します。Vault と SQLite 状態ディレクトリは永続化します。
MCP が使うのは Main の `/mcp` です。Run は Slate の HTML 実行用で、MCP 接続先ではありません。

- Tailscale Services を使うホストにはタグ付き identity が必要です。
- `slate` と `slate-run` の Service を定義し、`tcp:443` を登録します。
- Serve でそれぞれ localhost の 8787／8789 番へ転送し、必要なら管理画面でホストを承認します。
- 利用する tailnet の既存アクセス方針を維持します。Services の利用端末は Tailscale 1.94 以降を使うと、`accept-routes` を追加する必要がありません。
- ホストの Main／Run ポートは localhost に限定します。Host／Origin チェックだけではネットワーク隔離になりません。

[Services の公式手順](https://tailscale.com/docs/features/tailscale-services)に従って、表示された実際の
HTTPS URL を使います。以下の `SLATE_MAIN_ORIGIN` は Main の URL で、末尾の `/` は付けません。
Compose ではこの値から Main コンテナーの `SLATE_ALLOWED_ORIGIN` を設定します。

トンネルを動かすホストから Main を開けること、Main から Run が利用できることを確認します。
Slate の MCP は HTTPS の `.ts.net` Origin 設定を前提とするため、接続先を localhost の URL に置き換えません。

## 2. トンネルと実行用キーを用意する

1. [Platform のトンネル設定](https://platform.openai.com/settings/organization/tunnels)で、利用する個人の Organization を選びます。
2. Slate 用のトンネルを作成し、自分の ChatGPT ワークスペースも関連付けます。表示された `tunnel_id` を控えます。
3. [API キー設定](https://platform.openai.com/settings/organization/api-keys)で実行用キーを作ります。権限を **Restricted** とし、**Tunnels の Read と Use** を有効にします。
4. 発行したキーはホストの秘密ファイルに保存します。ChatGPT の会話、Vault、リポジトリには貼りません。

実行用キーの画面で Manage を探す必要はありません。
公式資料の Manage は、作成・編集する人に与える Organization のロール権限です。
キーの権限に加え、そのキーの所有者にも対象トンネルの Read／Use が必要です。
トンネルを管理画面から作るこの手順では、管理用 API キーの発行は不要です。
Project の権限変更では Organization のトンネル権限を付与できません。
[公式の権限とキーの区別](https://github.com/openai/tunnel-client/blob/main/docs/permissions.md)を参照してください。

## 3. クライアントを設定して起動する

ここからは Linux ホストでの例です。設定・秘密ファイル・常駐サービスを同じ OS ユーザーで管理します。
[公式リリース](https://github.com/openai/tunnel-client/releases/latest)から OS と CPU に合う
通常の `tunnel-client` 配布を取得し、展開したバイナリーを `~/.local/bin/tunnel-client` に配置します。
Cloudflare 同梱版はこの構成では必要ありません。

秘密ファイルの場所は `~/.config/tunnel-client/slate.key` とします。
ディレクトリを 700、キーを 600 にし、ファイルには発行した実行用キーだけを保存します。
プロファイルの作成前に、以下の例示値を実際の Main URL とトンネル ID に置き換えます。
18080 番が使用中なら、空いている localhost ポートへ変更します。

```sh
export SLATE_MAIN_ORIGIN=https://slate.tailnet-name.ts.net
export SLATE_TUNNEL_ID=tunnel_実際のID
export SLATE_TUNNEL_KEY_FILE="$HOME/.config/tunnel-client/slate.key"
chmod 700 "$HOME/.config/tunnel-client"
chmod 600 "$SLATE_TUNNEL_KEY_FILE"
"$HOME/.local/bin/tunnel-client" init --profile slate --profile-dir "$HOME/.config/tunnel-client" --tunnel-id "$SLATE_TUNNEL_ID" --mcp-server-url "$SLATE_MAIN_ORIGIN/mcp" --control-plane-api-key-ref "file:$SLATE_TUNNEL_KEY_FILE" --health-listen-addr 127.0.0.1:18080
"$HOME/.local/bin/tunnel-client" doctor --profile slate --profile-dir "$HOME/.config/tunnel-client" --explain
"$HOME/.local/bin/tunnel-client" run --profile slate --profile-dir "$HOME/.config/tunnel-client"
```

既存の `slate.yaml` がある場合は内容を確認して再利用し、無条件に `--force` で上書きしません。
`doctor` の失敗を解消してから `run` に進みます。生成された `slate.yaml` にはキーの参照先が入り、
キー本体は入りません。環境変数は YAML より優先されるため、既存の `CONTROL_PLANE_*`、
`MCP_*`、`HEALTH_*` が別環境を指していないことも確認します。

別のターミナルで `http://127.0.0.1:18080/ui` と、次の結果を確認します。

```sh
curl --fail http://127.0.0.1:18080/healthz
curl --fail http://127.0.0.1:18080/readyz
```

終了コードだけでなく、UI の接続先・トンネル ID・接続状態を確認します。
プロセスが動いているだけでは OpenAI 接続成功とは扱いません。

## 4. 常駐させる

前景の `run` を停止してから、`~/.config/systemd/user/slate-tunnel.service` を作成します。
親ディレクトリがなければ作成します。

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

ログアウト後や起動直後も動かすには、このユーザーの Linger を有効にします。
無効なら管理権限で `loginctl enable-linger <実行ユーザー名>` を実行します。
Main、Run、Tailscale 自体の自動起動もホスト管理側で設定します。
再ログイン・再起動後は `/readyz` と後述の実際の読み取りを再確認します。

停止は `systemctl --user stop slate-tunnel.service`、再開は `systemctl --user start slate-tunnel.service` です。
キー交換は同じ権限の新キーを秘密ファイルへ保存し、サービス再起動と実際の読み取りに成功してから旧キーを失効させます。

## 5. Tunnel 接続を ChatGPT に登録する

以下は公式資料に記載された、カスタム MCP 接続の新規登録手順です。
既存のパッケージ型 plugin に Tunnel の設定欄があることを意味しません。
対象アカウントでこの登録機能を利用できることが必要です。
ホストの構築前に登録機能の有無を確認し、構築後に接続とツール検出を確認します。

`mcp.json` に `.ts.net/mcp` を指定した plugin は、その URL に直接接続します。
同じ名前の Tunnel を作成しても、自動的に Tunnel 経由には切り替わりません。
この直接接続には MCP を実行する環境から tailnet への到達性が必要です。
端末の Tailscale 接続を、ChatGPT のクラウド実行環境の到達性と混同しないでください。

1. `tunnel-client` を稼働させたまま、利用する個人アカウントで [ChatGPT Plugins](https://chatgpt.com/plugins) を開きます。
2. **＋ → Add custom MCP server** を選びます。
3. 名前を `Slate`、**Connection** を **Tunnel** にします。Slate のトンネルを選択するか、ID を入力します。
4. **Authentication** を **No authentication** にします。これは Slate 側の認証設定で、トンネルの実行用 API キーとは別です。
5. リスク説明を確認して **I understand and want to continue**、**Create as a plugin** を選びます。
6. 個人用 plugin の Slate を開いてインストールし、新規 Chat または Work の会話で `@` から選びます。

登録項目自体がない場合と、登録画面の Tunnel 一覧に対象がない場合は別の問題です。
前者は、この手順による登録を実行できない状態です。既存 plugin のファイル編集で
登録機能を追加することはできません。後者では、
ChatGPT ワークスペースの関連付けと利用者の Read／Use を確認します。
ツールを更新したら接続の設定で Refresh を行い、ツール一覧を取り直します。

## 6. Web とモバイルで受け入れ確認する

各端末で別々の新規会話を開き、同じアカウント・ワークスペースの Slate を選びます。
専用の確認用ノートに対して、次を順番に実行します。既存ノートは試験に使いません。

1. ファイル一覧を取得し、意図した Vault であることを確認します。
2. 一意な名前と本文でノートを作成します。
3. 読み取りで本文と版を取得し、その版を基準に更新します。
4. 再読して更新結果を確認し、Slate のブラウザーでも本文とアクティビティを照合します。
5. 作成した確認用ノートだけを、ごみ箱への移動プレビュー・確認の手順で片付けます。

モバイルで plugin が選べない、または書き込みが拒否される場合は、Web の成功をもって
元の要件が成立したと扱いません。端末別の結果が揃って初めて導入完了です。

添付アップロードの `create_upload_url` が返す URL への PUT は、MCP 呼び出しとは別の通信です。
トンネル登録だけでは ChatGPT からその私設 URL に到達できません。
添付アップロードには tailnet 内で PUT を実行する環境が必要です。
ノートの読み書きと、添付転送の可否を区別してください。

## 操作スキル付きローカルパッケージ

Web・モバイルでは上の個人用接続を使い、操作手順は MCP 初期化応答の `instructions` から受け取ります。
ローカルクライアントで Vault 操作スキルも使う場合は、登録した接続のブラウザー URL から
`plugin_asdk_app` で始まる技術 ID を取得し、リポジトリのルートで生成します。
これはトンネル ID とは別です。

```sh
export SLATE_PLUGIN_APP_ID=plugin_asdk_app_実際の接続ID
bun run plugin:build "$SLATE_PLUGIN_APP_ID"
codex plugin marketplace add ./dist
```

生成先は `dist/chatgpt-plugin/`、カタログは `dist/.agents/plugins/marketplace.json` です。
対応するローカルクライアントの Plugins で `slate-local` の Slate をインストールし、新規会話で使います。
`.app.json` の接続 ID が対象の Slate と一致することを確認します。
生成元は `plugins/slate/` と `scripts/build-chatgpt-plugin.ts` です。
更新時は再生成して導入先を更新します。ローカル導入は Web・モバイルへの配布ではありません。
[公式パッケージ手順](https://developers.openai.com/plugins/build/plugins)を参照してください。

## ローカル検証

```sh
bun test apps/server/test/mcp.test.ts tests/chatgpt-plugin.test.ts
```

一時 Vault と localhost の HTTP 待受を使い、MCP の初期化、操作指示、読み書き、
競合、Host／Origin 拒否、パッケージの接続参照を検証します。
Tailscale や OpenAI のアカウントを使わないため、契約・料金・ChatGPT の利用可否は証明しません。
