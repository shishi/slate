# Slate

English | [日本語](README.ja.md)

Slate is a single-user app for editing the Markdown and HTML files on your own server from a browser. Install it as a PWA to keep working offline.

![Slate showing the file list, a Markdown editor with preview, and the outline](docs/images/user-guide/en/workspace.png)

> [!IMPORTANT]
> Slate has no authentication. Anyone who can connect can read and write your files.
> It is for people who understand home servers and tools such as Tailscale, and who can restrict which devices connect.

The user interface is available in English and Japanese. It follows the language of your browser, and you can [change it in the settings](docs/user-guide.md#display-language).

## Features

- **Single user**: One person uses one folder, called the vault, from several devices. There are no user accounts or permissions.
- **Edits local files directly**: Notes are ordinary files in a folder on the server that runs Slate. You can edit the same files in other editors.
- **No authentication**: There is no login screen. You [restrict which devices can connect](docs/server-operations.md#access-and-host-management) on the server side, for example with Tailscale.
- **Works offline anywhere as a PWA**: In a supported browser, you can install Slate on a computer or phone. After one sync, it starts without a connection, and you can edit downloaded notes and create new ones. Changes sync when you reconnect. Installing and working offline require HTTPS unless you open Slate on localhost.
- **Keeps history you can restore**: Each save keeps the earlier content, so you can compare revisions and go back. Slate also records changes made in other editors when it detects them.
- **Lets AI tools work with your notes over MCP**: [ChatGPT](docs/chatgpt-private-mcp.md) and [other MCP clients](docs/mcp-reference.md) can search, create, and edit notes. You do not need to expose Slate to the internet. The content a client reads is sent to that AI service.

## Getting started

1. On Linux, [start the published container images](docs/server-operations.md#oci-containers) with Docker or Podman, or [start Slate with `nix run`](docs/server-operations.md#start-with-nix-on-linux). On Apple silicon Macs, [build and start Slate in the Nix devShell](docs/server-operations.md#start-a-built-server).
2. To use it from other devices, [publish it only to the devices you allow](docs/server-operations.md#access-and-host-management).
3. Write notes with the help of the [user guide](docs/user-guide.md).

## Documentation

| Topic                                      | Document                                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Supported features and non-goals           | [Feature scope](docs/implementation-status.md)                                                  |
| Saving, syncing, and conflicts             | [Feature reference](docs/feature-reference.md)                                                  |
| Configuration, updates, and backups        | [Server operations](docs/server-operations.md)                                                  |
| Access from ChatGPT and other MCP clients  | [ChatGPT connection guide](docs/chatgpt-private-mcp.md), [MCP reference](docs/mcp-reference.md) |
| Development environment, builds, and tests | [Development guide](docs/development.md)                                                        |
| Reasons behind design choices              | [Architecture decision records (ADR)](docs/ADR/)                                                |

## License

Slate is released under the [MIT License](LICENSE). The [bundled fonts](apps/web/public/font-licenses/README.md) are under the SIL Open Font License 1.1.
