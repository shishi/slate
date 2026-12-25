# Feature scope

English | [日本語](implementation-status.ja.md)

Slate is an app in which one user works on one vault from both browsers and external editors. The [user guide](user-guide.md) explains how to use the screens, and the [feature reference](feature-reference.md) covers limits, conflicts, and recovery conditions.

## Product and storage

| Item         | Scope                                                                                                                                                                                     |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vault        | Slate reads and writes ordinary files and folders directly. You set the location at startup.                                                                                              |
| Server state | SQLite, history, and the trash live on a local disk outside the vault.                                                                                                                    |
| Access       | Slate listens on localhost by default. It has no built-in authentication. The host handles TLS and device access control.                                                                 |
| Runtime      | A Bun and Hono server with a React and Vite interface. Orval generates the client from OpenAPI 3.1. Development and checks use Nix, and OCI containers are also available for deployment. |
| Display      | English and Japanese UI with a dark theme. The language follows the browser or the device setting. API and MCP identifiers and logs are in English.                                       |

## Workspace, editing, and viewing

| Feature                   | Scope                                                                                                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Switching documents       | Reorder and pin tabs, close one or many, and reopen from the closed-tab history. Pinned tabs survive bulk closing.                                                                           |
| Layout                    | The device stores whether the side panes are open, their widths, the display mode, and the split ratio. Each window restores its own tabs and reading position.                              |
| Mobile                    | At widths of 800 px or less, Slate shows one view at a time. It supports side panels, taps, long presses, and multiple selection.                                                            |
| Text editing              | CodeMirror edits Markdown, HTML, and supported text files, and preserves UTF-8, UTF-16 with BOM, and line endings.                                                                           |
| Markdown input            | Formatting, continuation of lists and quotes, indentation, table row and column operations and alignment, links to files and headings, and tag completion.                                   |
| Markdown preview          | Displays GFM, wiki links, callouts, footnotes, KaTeX, and Mermaid. You can embed notes, sections, and media. Obsidian comments are hidden.                                                   |
| Code                      | Slate highlights code files and fenced code in both the editor and the preview. [Supported languages](feature-reference.md#code-syntax-highlighting)                                         |
| Moving within a document  | An outline with the current heading, two-way scroll sync for Markdown, and jumps from the preview to the source.                                                                             |
| HTML                      | The normal preview shows relative CSS, images, and internal links. Running scripts requires Run on a separate origin, a browser that supports network restrictions, and synced dependencies. |
| Images and PDF            | Original download, zoom, and full screen. Images support actual size, fit to screen, panning, and rotation. PDF supports page and thumbnail navigation, text search, and selection.          |
| Audio, video, and others  | Standard players, either standalone or embedded. Other binary files show their information and offer the original for download. Symbolic links show information about the link itself.       |
| Finding files and actions | Quick open by name and path, a command palette that adapts to the selection, and a shortcut list.                                                                                            |

Markdown opens in the editor by default, and HTML opens in the preview. New files open in the editor. Wide screens return to the saved split setting. [Editing and display](feature-reference.md#editing-and-display)

## Search, links, and properties

| Feature                       | Scope                                                                                                                                                                                                                                                           |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full-text search              | Searches names, titles, paths, tags, properties, headings, displayed text, and source. You can narrow results with AND, phrases, properties, and other filters.                                                                                                 |
| Regular expressions and scope | Searches the source with RE2. As in normal search, you can limit it to a file, a folder, or the current document. Unsynced content on the device takes priority, and device-only searches show their scope.                                                     |
| Replace                       | Choose candidates, review differences by file, check revisions, and use history and bulk undo. [Search and replace limits](feature-reference.md#search-and-replace)                                                                                             |
| Links                         | Shows outgoing links, backlinks, and broken references. The server performs rescans, and the last result remains readable offline.                                                                                                                              |
| Link updates and repair       | A shared setting controls whether moves update Markdown and wiki links. After an external move, Slate finds candidates from history and other sources. You can review the differences, repair Markdown, wiki, HTML, and CSS links, and undo the repair in bulk. |
| Unreferenced attachments      | Lists candidates from current and past attachment folders. Files move to the trash after you review the content and Slate rescans references. Slate never deletes them automatically.                                                                           |
| Markdown properties           | Edit, rename, and delete strings, numbers, booleans, dates, date-times, internal links, and scalar lists. Slate keeps key order, comments, and notation where possible.                                                                                         |
| Shared property types         | All devices share the display type for properties with the same name. Slate shows mismatched values unchanged. You can convert only the files you reviewed, in bulk, and undo the conversion.                                                                   |
| Managed timestamps            | The top of the document shows the device's date, time, and UTC offset at creation and editing. For missing values, you review the estimate and its source before repair, and you can restore from history.                                                      |

Slate shows the line and column of invalid YAML and keeps unsupported values as read-only. It applies an edit time to an external Markdown change only when the YAML contains both valid managed timestamps. The external revision from before that processing stays in history. [Property behavior](feature-reference.md#markdown-properties)

## File organization, attachments, and trash

| Feature                     | Scope                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File list                   | Real folders, icons by type, hidden file display, sorting, remembered expansion, and multiple selection.                                                                                    |
| Creating and organizing     | Create files and folders, move one or many, duplicate, copy, cut, and paste, and drag to move or upload.                                                                                    |
| Copying and downloading     | Copy relative paths and internal links, download originals, and create ZIP files that preserve the hierarchy, empty folders, and links themselves.                                          |
| Attachments                 | File selection, drag and drop, paste, and OS sharing in supported PWAs. All devices share the attachment folder, and Slate reuses identical content when online.                            |
| Trash                       | Move one or many items, preview by format, and restore to the original or another path. Slate does not overwrite an item with the same name. You can sort by deletion date, name, and type. |
| Permanent deletion and undo | Permanent deletion asks for confirmation and cannot be undone. You can undo the most recent create, upload from the file list, duplicate, move, trash, or restore operation.                |
| Symbolic links              | Slate moves, duplicates, and restores the link itself. It refuses the operation if the vault root or a parent is a link.                                                                    |

Path collision checks treat letter case and Unicode NFC equivalents as the same. Ordinary hidden files are synced. [File operations and attachments](feature-reference.md#file-operations-and-attachments) defines the excluded names and the differences between online and offline operations.
The confirmation before editing large text and the editing limit are shared settings. The capacity for attachments, syncing, and offline delivery depends on free space on the device and server.

## Saving, offline use, and recovery

| Feature                                  | Scope                                                                                                                                                                                                                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Saving text                              | Slate checks saved content by its SHA-256 and base revision. Resending the same operation ID returns the same result. Saving identical text again does not change the managed timestamps or revision.                                                       |
| History                                  | Keeps the original bytes of saves and detected external changes. It supports comparison, original download, confirmed restore, and undoing a save. In addition to watching for external changes, Slate rescans 60 seconds after the previous scan finishes. |
| Device storage                           | File content goes to OPFS first, or to a dedicated IndexedDB where OPFS is unavailable. Drafts, pending operations, conflicts, and recovery records go to IndexedDB.                                                                                        |
| Offline                                  | After the initial setup, you can open downloaded files. Slate can hold text edits, new files, attachments, and uploads. It can also hold duplicate, move, and trash operations when the required content and revisions are available.                       |
| Reconnecting and consecutive operations  | Slate resends the same request and passes the revision confirmed by one operation to the next. A conflict in an earlier operation stops those that follow. Moves that update links require all Markdown files to be stored on the device.                   |
| Multiple devices                         | Slate merges independent edits and identical changes made from a common earlier revision. When different edits overlap, among other cases, it keeps both revisions for you to resolve.                                                                      |
| Multiple tabs in one browser             | Web Locks and BroadcastChannel give edit ownership to one tab. Other tabs show the content and can take over after it is saved.                                                                                                                             |
| Conflicts with deletion and binary files | You can download unsynced text whose destination was deleted, restore it to another path, or discard it after confirmation. If the destination became a binary file, you can retrieve both the device text and the server original.                         |
| Interruptions and partial completion     | Slate uses the ledger and saved bytes to complete, roll back, or report a conflict. For a partial conflict in an offline move, it copies the original, the device revision, and unsent edits to a new folder before it clears the pending operation.        |

Reads through Slate never return a partially saved state. What external apps can see depends on the storage. [Conditions for using a NAS](server-operations.md#use-a-nas-as-the-vault), [Saving and recovery](feature-reference.md#saving-syncing-and-device-data)

## Settings, diagnostics, operations, and integrations

| Feature                 | Scope                                                                                                                                                                                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Device settings         | Display language, display mode, line numbers, wrapping, scroll sync, and separate fonts for the interface, text, and code. Slate bundles six fonts, and you can choose local fonts, enter a font name, or reset.                                                       |
| Storage                 | Estimated capacity, storage protection, and online-only files with reasons. Slate refuses to erase device data while another tab is using it. After erasing, syncing stays stopped until you resume it explicitly.                                                     |
| Updates and diagnostics | Notifies you of new versions, updates while keeping unsynced edits and conflicts, and lets you retry failures. Diagnostics show the target, reason, and remedy, and can be checked again.                                                                              |
| Activity                | Shows operation records in HTML and filters them by client and type. It does not record text or arguments.                                                                                                                                                             |
| MCP                     | Reads and writes the vault on the server. Normal edits check the base revision, and bulk or structural changes require confirmation through a preview. Attachments require an HTTP PUT to a private URL. [MCP connection requirements and all tools](mcp-reference.md) |
| Backup and restore      | Copies a stopped vault and its server state as a pair, and checks checksums and SQLite integrity. Restore supports dry runs and resuming after interruption, and the server refuses to start until both locations are ready.                                           |
| Migration               | Before changing the database format, the server makes a backup automatically. On failure it rolls back and shows how to restore. A dedicated command converts old managed timestamps in Markdown to JST. [Server operations](server-operations.md)                     |

## Supported environments and limits

Web Locks, storage protection, and PWA features require a supported browser and either HTTPS or localhost. HTML Run works only where network isolation can be enforced. Playable media formats depend on the browser and OS. Slate renders PDF files with a worker and canvas, and does not support forms, annotations, or script actions.
The development environment includes checks for desktop, mobile emulation, and real Android devices. Check OS sharing, installation, keyboards, codecs, and storage capacity on the devices you use. [Test environments](development.md#checks-by-browser)

## Explicit non-goals

- Using several vaults at once
- Built-in authentication
- LLM providers and an agent runtime
- Separate agent integration for clients without MCP support
- MCP exposed to the internet
- Obsidian community plugins and a general plugin API
- Equivalents of Obsidian's Dataview, Canvas, Bases, block references, graph visualization, and Live Preview
- Arbitrary vertical and horizontal splits, and custom shortcuts
- A light theme
- Scanning, viewing, or editing the targets of symbolic links, and automatic trash cleanup
- Extracting or exporting PDF text, including it in vault search, and OCR
- External network access and persistent storage from HTML Run

## Conditions for updates and completion

Implement every adopted feature, and then check it through normal use. Check the display and results, the response time, the content after a reload, and any recovery it needs. When you change a feature, also update its reference and user instructions.

Documenting a limitation does not cancel a requirement. The user decides whether to move a feature out of scope.
