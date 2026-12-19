# Connect ChatGPT to a private Slate MCP server

English | [日本語](chatgpt-private-mcp.ja.md)

To use Slate on your tailnet from ChatGPT, start `tunnel-client` on a host that can reach Slate Main, and register the tunnel with ChatGPT. You do not need to expose Main to the internet. Content read through MCP is sent to OpenAI.

## Check the requirements first

Before you create a personal connection on ChatGPT Plus, confirm that you can select **+**, **Add custom MCP server**, and **Tunnel** on [Plugins](https://chatgpt.com/plugins) in the web version. Workspace permissions and limits apply to creating and using the connection. [OpenAI registration instructions](https://developers.openai.com/api/docs/guides/custom-mcp-server)

`tunnel-client` uses the runtime API key to connect to the tunnel. These steps do not call the model inference API. Check your billing page for the cost of the tunnel itself and whether you need to register a payment method. [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

## Communication path and permissions

`tunnel-client` on the host opens an outbound HTTPS connection to OpenAI and passes incoming requests through Tailscale Serve to `/mcp` on Slate Main. This host determines whether ChatGPT can reach Slate. A Tailscale connection on your phone alone cannot relay requests.

You can use an existing Platform Organization and host. Tunnel permissions apply to the organization, so you do not need a dedicated Project. Connections with the same administrator, permissions, and renewal schedule can share a key.

So that you can stop and update each destination separately, this guide dedicates the following to Slate. [Channels and configuration](https://github.com/openai/tunnel-client/blob/master/docs/configuration.md)

- A tunnel
- A profile on the `main` channel
- A process
- A localhost admin port

## 1. Publish Main over private HTTPS

Follow [Access and host management](server-operations.md#access-and-host-management) to have Main listen on localhost and have Tailscale Serve forward requests to it. Set `SLATE_ALLOWED_ORIGIN` on Main to the HTTPS URL of Tailscale Serve. `/mcp` on Main accepts only requests whose Host matches the host name and port of this value. If a request includes Origin, the Origin must also match, including the scheme. Configure your reverse proxy to forward the original Host. If the proxy rewrites it, the interface may work while `/mcp` alone returns `mcp_origin_mismatch`.

This connection does not use Run, the HTML execution server.

## 2. Prepare the tunnel and runtime key

1. In [Platform tunnel settings](https://platform.openai.com/settings/organization/tunnels), choose the organization to use and create a tunnel for Slate. The creator needs the Read and Manage permissions for Tunnels.
2. Associate the ChatGPT workspace you will use, and note the `tunnel_id`.
3. Create a [runtime API key](https://platform.openai.com/settings/organization/api-keys) as Restricted, and select Read and Use for Tunnels. The key owner and the user who registers the connection in ChatGPT also need Read and Use for the tunnel.
4. Save the key in a file that only the user running the process on the host can read. Do not put it in conversations, the vault, the repository, or logs.

You do not need an admin API key if you create the tunnel in the admin console. [Official list of permissions](https://github.com/openai/tunnel-client/blob/master/docs/permissions.md)

## 3. Start tunnel-client

This example is for a Linux host. Manage the profile, secret file, and service as the same OS user. Download the standard build for your OS and CPU from the [official releases](https://github.com/openai/tunnel-client/releases/latest), and put the executable at `~/.local/bin/tunnel-client`.

```sh
"$HOME/.local/bin/tunnel-client" help quickstart
mkdir -p "$HOME/.config/tunnel-client"
chmod 700 "$HOME/.config/tunnel-client"
```

Save only the runtime key in the secret file `~/.config/tunnel-client/slate.key`, and set its permissions to 600. Change the Main URL and Tunnel ID below to your actual values. If admin port 18080 is in use, choose a free localhost port.

```sh
export SLATE_MAIN_ORIGIN=https://slate.tailnet-name.ts.net
export SLATE_TUNNEL_ID=tunnel_your_actual_id
export SLATE_TUNNEL_KEY_FILE="$HOME/.config/tunnel-client/slate.key"
chmod 600 "$SLATE_TUNNEL_KEY_FILE"
"$HOME/.local/bin/tunnel-client" init --sample sample_mcp_remote_no_auth --profile slate --profile-dir "$HOME/.config/tunnel-client" --tunnel-id "$SLATE_TUNNEL_ID" --mcp-server-url "$SLATE_MAIN_ORIGIN/mcp" --control-plane-api-key-ref "file:$SLATE_TUNNEL_KEY_FILE" --health-listen-addr 127.0.0.1:18080
"$HOME/.local/bin/tunnel-client" doctor --profile slate --profile-dir "$HOME/.config/tunnel-client" --explain
"$HOME/.local/bin/tunnel-client" run --profile slate --profile-dir "$HOME/.config/tunnel-client"
```

This uses the sample for an HTTP MCP server without authentication. The [init arguments](https://github.com/openai/tunnel-client/blob/master/cmd/client/init_command.go) write a reference to the key into the profile, not the key itself.

If `slate.yaml` already exists, review and reuse it. Do not overwrite it unconditionally with `--force`. Environment variables take priority over YAML. Check that no existing `CONTROL_PLANE_*`, `MCP_*`, or `HEALTH_*` variables override the settings. Resolve any problems that `doctor` reports before you use `run`.

In another terminal, check the destination, Tunnel ID, and status in the admin UI at `http://127.0.0.1:18080/ui`.

```sh
curl --fail http://127.0.0.1:18080/healthz
curl --fail http://127.0.0.1:18080/readyz
```

This confirms only that the tunnel is ready. After registration, try reading and writing notes from ChatGPT.

## 4. Run as a service, restart, and rotate the key

Stop the foreground `run`, and create `~/.config/systemd/user/slate-tunnel.service`. Create the parent folder if it does not exist.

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

To keep the service running after logout and right after boot, enable Linger for this user. If it is disabled, run `loginctl enable-linger <user name>` with administrator privileges. Set up automatic startup for Main, Run, and Tailscale on the host. After a restart, check `/readyz` and an actual read. Stop the service with `systemctl --user stop slate-tunnel.service`, and start it again with `systemctl --user start slate-tunnel.service`.

To rotate the key, update the secret file and restart the service. Revoke the old key only after a read succeeds.

## 5. Register the connection in ChatGPT

1. On [Plugins](https://chatgpt.com/plugins), open **Add custom MCP server** from **+**.
2. Enter Slate as the name, and choose **Tunnel** under **Connection**. Select the tunnel or enter its ID.
3. Under **Authentication**, choose **No authentication**. The runtime key is for the tunnel connection on the host.
4. Read the description. If you agree, select **I understand and want to continue**, then select **Create as a plugin**.
5. After installation, start a new conversation and choose Slate from `@`.

Follow the [official connection instructions](https://developers.openai.com/plugins/deploy/connect-chatgpt). If the tunnel is not listed, check its association with the ChatGPT workspace and the Read and Use permissions. If the registration option itself is missing, your account cannot use this method. After the tools are updated, use Refresh on the connection to retrieve the schemas again.

A package with a private URL in `mcp.json` connects directly to that URL. Creating a tunnel with the same name does not switch the destination. For a direct connection, the environment that runs MCP must itself be able to reach the tailnet.

## Check reading and writing on web and mobile

With the same account and workspace, choose Slate in a new conversation on both web and mobile. In each conversation, try the following with a note created just for this check.

1. List the vault, and create a note with a name that does not match an existing file.
2. Read the text and revision, and edit the note using that revision. Read it again and confirm that the changed text is returned.
3. Check the text and activity in the Slate interface too. Read the preview for moving only the test note to the trash, check the target, and confirm.

By default, the tunnel is limited to 600 requests per minute. Requests and responses are each limited to 10 MiB including headers, and the deadline is 120 seconds including waiting time. Even if Slate can read a text, ChatGPT cannot receive it through the tunnel when it exceeds these limits. [OpenAI service limits](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels#limits)

HTTP PUT for attachments does not go through the tunnel, so check it separately from an environment that can reach the issued private URL. [Transfer attachments](mcp-reference.md#transfer-attachments)

## Local package with the operation skill

On web and mobile, ChatGPT receives operating instructions from the MCP server when it connects. To also use the vault operation skill in a local client, have the registered connection ID `plugin_asdk_app_…` ready. The connection ID is different from the Tunnel ID. Generate the package from the repository root.

```sh
export SLATE_PLUGIN_APP_ID=plugin_asdk_app_your_actual_connection_id
bun run plugin:build "$SLATE_PLUGIN_APP_ID"
codex plugin marketplace add ./dist
```

The sources are `plugins/slate/` and `scripts/build-chatgpt-plugin.ts`. The output is `dist/chatgpt-plugin/` and `dist/.agents/plugins/marketplace.json`. In a supported client, install Slate from `slate-local` and start a new conversation. Check the connection ID in `.app.json`. To update, generate the package again and update the installed copy. Use this package in the local client where you installed it. See the [official package format](https://developers.openai.com/plugins/build/plugins).

## What you can check locally

To test the Slate side before you register the tunnel, run the following in the repository's devShell.

```sh
bun test apps/server/test/mcp.test.ts tests/chatgpt-plugin.test.ts
```

These tests use a temporary vault to check MCP initialization, reads, writes, conflicts, Host and Origin validation, and the plugin's connection ID. To check access through ChatGPT, use the [web and mobile steps](#check-reading-and-writing-on-web-and-mobile).
