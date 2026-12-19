# Slate

English | [日本語](README.ja.md)

Slate is a single-user app for editing the Markdown and HTML files on your own server from a browser. Install it as a PWA to keep working offline.

![Slate showing the file list, a Markdown editor with preview, and the outline](docs/images/user-guide/workspace.png)

> [!IMPORTANT]
> Slate has no authentication. Anyone who can connect can read and write your files.
> It is for people who understand home servers and tools such as Tailscale, and who can restrict which devices connect.

The user interface is in Japanese.

## Features

- **Single user**: One person uses one folder, called the vault. You can open it from several devices, such as a computer and a phone, but there are no user accounts or permissions.
- **Edits local files directly**: Notes are ordinary files in a folder on the server that runs Slate. Other editors can work on the same files, with no import or export.
- **No authentication**: There is no login screen. You restrict which devices can connect on the server side, for example with Tailscale.
- **Works offline anywhere as a PWA**: Install Slate on a computer or phone from a supported browser and open it like an app. After the first online sync, it starts without a connection, so you can read and edit downloaded files and create new notes wherever you are. Changes stay on the device and sync when you reconnect. Installing and working offline on devices other than the server require HTTPS.
- **Keeps history you can restore**: Each save keeps the earlier content, so you can compare revisions and go back. Slate also records changes made in other editors when it detects them. It does not delete history automatically.
- **Lets AI tools work with your notes over MCP**: Slate includes a Model Context Protocol (MCP) server, so clients such as ChatGPT can search, read, create, edit, and organize your notes. Moves, trash, restores, and bulk edits go through a preview before they are applied. ChatGPT can connect through a tunnel without exposing Slate to the internet. The content a client reads is sent to that AI service, and edits not yet synced from a device are not visible to it.

## Getting started

1. Start Slate with [containers](docs/server-operations.md#oci-containers) or [Nix](docs/server-operations.md#start-a-built-server).
2. To use it from other devices, [publish it only to the devices you allow](docs/server-operations.md#access-and-host-management).
3. Write notes with the help of the [user guide](docs/user-guide.md).

## Documentation

| Topic | Document |
| --- | --- |
| Supported features and non-goals | [Feature scope](docs/implementation-status.md) |
| Saving, syncing, and conflicts | [Feature reference](docs/feature-reference.md) |
| Configuration, updates, and backups | [Server operations](docs/server-operations.md) |
| Access from ChatGPT and other MCP clients | [ChatGPT connection guide](docs/chatgpt-private-mcp.md), [MCP reference](docs/mcp-reference.md) |
| Development environment, builds, and tests | [Development guide](docs/development.md) |
| Reasons behind design choices | [Architecture decision records (ADR)](docs/ADR/) |

## License

Slate is released under the [MIT License](LICENSE). The [bundled fonts](apps/web/public/font-licenses/README.md) are under the SIL Open Font License 1.1.
