# MCP reference

English | [日本語](mcp-reference.ja.md)

The `/mcp` endpoint of Slate Main supports Streamable HTTP for the Model Context Protocol (MCP). On connection, clients can retrieve `tools/list`, `resources/list`, and `resources/templates/list`. Follow the tool schemas returned by the server for arguments. [Registering with ChatGPT](chatgpt-private-mcp.md)

## Connection and readable content

Main always enables `/mcp`. Slate checks that Host matches the host name and port of `SLATE_ALLOWED_ORIGIN`. If the sender includes Origin, Slate also checks that it matches `SLATE_ALLOWED_ORIGIN`, including the scheme. It rejects other requests with `mcp_origin_mismatch`. Configure your reverse proxy to forward the original Host. If the proxy rewrites it, the interface may work while `/mcp` alone returns `mcp_origin_mismatch`. Follow [Server operations](server-operations.md#access-and-host-management) to forward requests to Main on localhost from Tailscale Serve or a similar service. Slate has no built-in authentication, so restrict which devices can reach it on the host side, for example with your tailnet.

MCP covers the vault on the server. It includes hidden files such as `.obsidian` and `.git`, except for [temporary files excluded from syncing](feature-reference.md#file-operations-and-attachments). It cannot read drafts that exist only on a device. Use the dedicated tools for the trash, history, and server conflicts.

## Resources

| URI                           | Content                                                |
| ----------------------------- | ------------------------------------------------------ |
| `slate://vault`               | The tree of the exposed vault                          |
| `slate://vault/{path}`        | Text content, or file metadata                         |
| `slate://display-text/{path}` | Display text of Markdown or HTML                       |
| `slate://dependencies/{path}` | Dependencies in the vault that an HTML file references |

For `{path}`, URI-encode the entire path relative to the vault.
File resources do not include binary content.
Display text omits frontmatter and the contents of HTML script and style elements.
The dependency list examines HTML, CSS, JavaScript, and attachment references, and reports dependencies that cannot be retrieved or parsed.
It does not include the original bytes of attachments.

## Read tools

| Tool                    | Purpose and main input                                                                                                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_files`            | Lists the vault. No arguments                                                                                                                                                                      |
| `read_file`             | Content, revision, and metadata of `path`. Use `includeBinary: true` to retrieve binary content                                                                                                    |
| `read_display_text`     | Display text of the Markdown or HTML file at `path`                                                                                                                                                |
| `get_html_dependencies` | HTML dependencies of `path`                                                                                                                                                                        |
| `search`                | `query` is the search text and `path` is the location. A file limits the search to one document, and a folder includes everything under it. A trailing `/` is ignored. `mode` is `text` or `regex` |
| `get_frontmatter`       | Markdown properties of `path`. Reading does not change the file.                                                                                                                                   |
| `get_links`             | Outgoing links, backlinks, broken links, and analysis status of `path`                                                                                                                             |
| `find_link_repairs`     | Repair candidates after an external move. No arguments. This tool makes no changes.                                                                                                                |
| `list_revisions`        | History kept for `path`                                                                                                                                                                            |
| `read_revision`         | Content for `path` and `revision`. Use `includeBinary: true` for binary content                                                                                                                    |
| `list_trash`            | Recoverable items in the trash                                                                                                                                                                     |
| `list_conflicts`        | Operation conflicts on the server                                                                                                                                                                  |
| `list_orphan_assets`    | Candidate unreferenced attachments and whether the analysis finished                                                                                                                               |

Slate returns current content, historical content, and display text for source files of up to 50 MiB.
Above that limit, it returns metadata.
It returns binary content as Base64 only when you request it explicitly.
[Search and replace](feature-reference.md#search-and-replace) describes the search syntax and how Slate handles content it cannot retrieve.

`{"query":"Ruby","path":"context/"}` searches everything under the folder. To search a single file, pass `context/ruby.md` as `path`. To search the whole vault, omit `path`.

## Creating and saving

Use a unique `operationId` for each change and a constant `client` name within a conversation or client.
If you lose the response to a request, resend it with the same ID and arguments.
Do not reuse an earlier ID for a request with different content.

| Tool               | Main input and result                                                                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `create_file`      | `path`, optional `content`, `client`, and `operationId`. Does not overwrite an existing path.                    |
| `create_directory` | `path`, `client`, and `operationId`. Does not replace a different existing item.                                 |
| `save_text`        | `path`, `content`, the `baseRevision` you read, `client`, and `operationId`. Saves only if the revision matches. |

Before editing, retrieve the latest content and revision with `read_file`.
Preserve unrelated text and properties. If a conflict occurs, read the current revision again and adjust your change.
`save_text` has no option to force an overwrite or merge automatically.
After saving, read the file again and check that it has the intended content.

## Changes that require preview and confirmation

| Change                                   | Preview                     | Confirm                     |
| ---------------------------------------- | --------------------------- | --------------------------- |
| Save several documents                   | `preview_save_batch`        | `confirm_save_batch`        |
| Duplicate one or more items              | `preview_duplicate`         | `confirm_duplicate`         |
| Rename, or move one or more items        | `preview_move`              | `confirm_move`              |
| Repair links after an external move      | `preview_link_repair`       | `confirm_link_repair`       |
| Move to the trash                        | `preview_trash`             | `confirm_trash`             |
| Restore from the trash                   | `preview_restore_trash`     | `confirm_restore_trash`     |
| Restore from history                     | `preview_restore_revision`  | `confirm_restore_revision`  |
| Remove operation conflicts from the list | `preview_discard_conflicts` | `confirm_discard_conflicts` |

Show the user the targets and differences. After they approve, confirm with the same `client`, the returned `confirmationId`, and an `operationId` for the change. A confirmation ID works once and lasts for up to 5 minutes. Preview again if the revision of a target or referencing file changed, if the ID expired, or if the server restarted.

- For bulk saves, pass `path`, `baseRevision`, and `content` in `items`. For duplication, pass `sourcePath` and `destinationPath` in `items`. For moves, pass the reviewed `moves`.
- For moves to the trash, use the `items` with revisions that the preview returned. For restores from the trash or history, use the reviewed destination, target revision, and current revision.
- For link repair and discarding conflict records, the confirmation ID holds the targets. Specify the conflicts to discard with `operationIds` in the preview. Discarding keeps the vault, trash, history, recovery content, and device drafts. Slate also keeps the decision and the result for resent requests after a restart.

In previews of bulk saves and link repair, if the text before or after the change exceeds 50 MiB, Slate omits that text and returns its size and revision.

## Transfer attachments

1. Pass `path`, `byteLength`, the SHA-256 of the original bytes (`revision`), `operationId`, and `client` to `create_upload_url`.
2. Send the original bytes to the returned `url` with HTTP PUT. The sender must be able to reach the `SLATE_ALLOWED_ORIGIN` URL. The MCP tunnel does not relay attachments.

The URL works once, lasts for up to 5 minutes, and also expires when the server restarts. Slate checks the declared length and hash, and does not overwrite an existing path. File size is limited by free space at the destination. If you lose the response, you can request a new URL with the same ID and content and resend.

## Operation records

Open `/activity`, or use the action bar in the browser, to see the time, client, operation ID, tool, target, result, and created revision. From the action bar, you can view the records while keeping the document you are editing open. Slate keeps the latest 10,000 records from the past 90 days. It does not record text or arguments. To restore text, use the file's change history.
