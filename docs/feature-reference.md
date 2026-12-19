# Feature reference

English | [日本語](feature-reference.ja.md)

Slate saves ordinary files in the vault on the server. Until syncing finishes, the latest edits on a device can differ from the revision on the server. For how to use the screens, see the [user guide](user-guide.md). For features that are out of scope, see the [feature scope](implementation-status.md#explicit-non-goals).

## File operations and attachments

From the file list you can create folders and Markdown and HTML files (including .htm). You can also edit existing files in supported text formats. For a new path, Slate checks for collisions while ignoring differences in letter case and Unicode NFC, and saves the name as you typed it. For an invalid or duplicate name, it shows the reason and a suggested correction.

Hidden files are shown by default. `.obsidian` and `.git` still sync when you turn off the display of hidden files. Only the following names are excluded from the tree, scans, and syncing.

| Excluded name | Purpose |
| --- | --- |
| `.DS_Store`, `Thumbs.db` | OS metadata |
| Names ending in `.swp` or `~` | Swap and backup files |
| Names starting with `.slate-tmp-` | Slate's temporary files for recovery |
| `.__smb` followed by four uppercase hexadecimal digits | Files waiting for deletion over SMB (example: `.__smb0006`) |

The device remembers the sort order of the list, whether hidden files are shown, and which folders are expanded. Sorting by modification time puts newer files first and puts items without a time at the end in name order. Sorting by type puts files without an extension first.

With touch, pressing and holding an item, the empty space at the end of the list, or a tab for about 550 ms opens a menu, and you can lift your finger before choosing. During the long press, Slate suppresses the browser's text selection, callout, and dragging. The empty space at the end acts on the vault root.
For multiple selection you can use modifier keys or the touch selection mode. Bulk operations remove the overlap between a parent and the items under it. When you drop files to move or upload them, a folder row means inside that folder, a file row means its parent, and empty space means the vault root.

### Creating items offline

If the device has information about the parent folder, you can create and edit folders and Markdown and HTML files offline. The content remains after a reload. On reconnection, Slate sends the parent folder, the file creation, and the content save in that order.

If a folder with the same name exists at the destination, Slate merges the contents. If the destination of a folder creation is a file or a link, syncing stops. If a new file collides with text on the server, Slate keeps both revisions, and you can upload the device's revision under another name. You cannot undo a creation immediately after making it offline.

### Attachment folder and uploads

The attachment folder is a vault-relative path shared by all devices, and the default is `_assets/`. Slate creates missing parent folders when you attach a file. A change made online applies from the next attachment and leaves existing files and links as they are. **アセットとして扱うフォルダー** (Folders treated as assets) shows the default, current, and past attachment folders. Slate also uses past attachment folders for the unreferenced-file analysis and for excluding attachments from quick open.

The free space on the server and the device determines how much you can attach, upload, sync, and serve offline. Slate reports insufficient space as a failed save. An online attachment reuses an existing file whose SHA-256 and extension match. If the name is the same but the content differs, Slate adds a sequence number starting from `-2`. It embeds images in Markdown and HTML, and inserts links for other formats.

Even online, Slate first saves the request and the original data on the device. If the response is cut off, it checks the result with the same operation ID. When the destination is confirmed and you hold edit ownership of the original document, Slate inserts the link automatically. After you switch documents, reload, or hand over edit ownership, you can insert the confirmed attachment from the sync details. If the operation is rejected or partially completed, Slate stops sending automatically, and you can download the original and check the actual file list.

### Offline attachments and bulk uploads

Within the free space on the device, Slate can hold attachments added by selecting, dropping, pasting, or sharing from the OS as pending. Pasting requires the file itself. If the source application passes only a path, use file selection or drop the file.

Even if the device has a network connection, Slate saves a new upload on the device when it cannot reach the Slate server. For an operation that may already have been sent once, Slate checks the result after reconnection with the original operation ID and naming conditions.

Slate uses the last attachment folder it retrieved and separates files with the same name on the device with sequence numbers. The original data and content changes remain after a reload, and you can download them before they are sent. To preserve the link targets in the content, Slate does not reuse files or rename them automatically when sending. If names collide on the server, Slate keeps both revisions, and you can upload the device's revision under another name.

When you upload multiple files from the list, Slate stores all items and their original data in one IndexedDB transaction. On reconnection it first checks every path for collisions. If there is a collision, it stops the bulk operation, and you can retrieve the device's revision and any server revision that is available. If the upload fails partway, the server rolls it back and recovers. A single undo moves everything from a successful bulk upload to the trash.

### Attaching from the OS share menu

An installed PWA that supports [Web Share Target](https://developer.chrome.com/docs/capabilities/web-apis/web-share-target) saves files received from the OS to an inbox on the device. **この文書の末尾に添付** (Attach to the end of this document) removes items from the inbox one by one as it finishes saving their original data and the content. If you switch documents, Slate does not automatically insert the remaining items into the other document.

The inbox remains after an offline reload and is removed when you erase the device data. Slate checks an attachment that is waiting for its result with the same destination and ID. If you retry manually after a confirmed rejection, it uses the current attachment folder. If no file arrives from the sharing application, Slate keeps what it has already received and returns to the screen. If sharing fails, you can save the original on the device and add it with the attach button.

### Symbolic links

Slate also keeps the link's own name, target string, size, and modification time on the device, and you can view them offline. It does not scan, view, or edit the link target, or download it on its own. If the vault root or a parent in the operation path is a link, Slate rejects the request.

You can rename, move, duplicate, move to the trash, and restore links and folders that contain links. If link updating is enabled, moving or renaming also updates Markdown and wiki references. Both the operation and its undo use the revision of the link itself and the original bytes of the target string. If the necessary content has been downloaded, Slate can also hold duplicating, moving, and moving to the trash as pending offline.

### Duplicating, copying, and downloading

Duplicating a single item and copying and pasting selected items work on files, folders, and links.
Slate avoids duplicate names with `copy`, `copy 2`, and so on.
A duplicate keeps the character encoding, BOM, line endings, the original bytes of links, and empty folders.
For Markdown, the same process updates the managed timestamps on duplication, both online and offline.

Duplicating offline requires the full content and format of every target and information about the destination's parent.
Slate gives priority to the latest drafts and pending edits, and you can also edit the duplicate.
You can still view it after a reload, and Slate sends your edits based on the confirmed revision of each upload.
If names collide, Slate keeps both revisions, including edits made after duplicating.
You can cancel an unedited duplicate before sending starts or after it has been rejected with no changes made.
For old caches that lack the text format or the original link data, Slate downloads the content again online.

For an upload whose destination name was decided on the device, downloads return the device's revision until syncing finishes. You can retrieve the device's revision even while the server has a file with the same name and the collision is unresolved. If you edited or moved the file on the device, you get the content and name that reflect those changes.
For other files, Slate prepares the content saved on the device at the same time as it queries the server. If the server returns successful response headers within 1.5 seconds, Slate uses the server's revision. If the headers are late, it uses whichever revision becomes available first from that point. For files that are not on the device, it waits for the server's response.
Multiple selections, folders, and links themselves are packed into a ZIP file.
The ZIP file keeps the vault-relative hierarchy, empty folders, and original bytes, and does not follow link targets.
Internal links that you copy use the full name from the vault root, which distinguishes them from other files with the same name.
Over an HTTP connection within a LAN, Slate copies strings with the browser's copy command.

The regular HTTP file endpoint `/api/v1/content` supports byte `Range` requests.
It accepts a single range and returns the specified part of the original bytes with a 206 response and `Content-Range`.
It rejects invalid, out-of-range, and multiple-range requests with 416.

### Moving, renaming, and updating links

Automatic link updating is a vault-wide setting and is enabled by default. When it is enabled, Slate rewrites the Markdown and wiki references you confirmed together with the move or rename. When it is disabled, the referring files stay as they are. If the setting changes after you confirm, Slate requires a new preview. A confirmation ID works once and lasts up to 5 minutes. If the revision of a target or a referring file changes, Slate rejects the whole bulk operation.

| Condition while offline | How the move and syncing work |
| --- | --- |
| Moving synced files, folders, or links | Slate first saves the original revisions and all content on the device. If link updating is enabled, it also needs copies of all Markdown files. After a reload you can still edit at the new path. On reconnection, it checks the whole source, the referring files, and the setting, and then saves your edits on top of the revision that has the updated references. |
| Not enough free space on the device | You can display, search, and retrieve the content as it was before the move. Slate blocks duplicating and moving to the trash for the unfinished targets and their referring files, and you can keep using other documents. After space is freed, retrying continues the move and the reference updates. |
| Moving right after creating, uploading, or saving | The move uses the confirmed revision and content of the previous operation. Slate records the completion of the operation and the handover in the same transaction, and keeps the character encoding and BOM. If the previous operation conflicts, Slate does not move the item, and canceling the move still leaves the original work and the conflict. |
| Moving repeatedly | Slate passes the confirmed revisions and referring files to the next move. It saves edits that arrive late for an old path to the final path, and does not recreate files under intermediate names. If an earlier move conflicts, the later ones also stop. |
| A recovery draft exists | Slate acquires the edit lock and moves the file only if it can identify the revision. It applies the draft's differences to the merged result of the preceding save. If changes overlap, it keeps both revisions and stops the move. It keeps the content and the base revision after a disconnection or restart. |
| Adding items inside the destination | Slate sends creations, uploads, and duplicates after the move is confirmed. If you then move the folder to the trash, it checks the whole folder, including the confirmed revisions of the added items and empty folders. If you cancel the move to the trash before it is sent, the preceding work remains. |

You can cancel an unedited move before it is sent or after it is rejected in the check before sending. You step back through consecutive moves one at a time from the last, and an undo after syncing reverts only the last move. If there is an external change or a name collision, the process stops and keeps the content.

If only part of a move changed while it was being sent, use [move recovery](#recovering-from-deleted-destinations-and-moves). If Slate cannot roll back an online bulk move or bulk undo, it keeps unsaved edits, invalidates the synced copies, and reloads the server's file list. It closes documents that it cannot read again.

### Trash and undoing operations

Moving one or more items to the trash moves only the revisions you confirmed. You can restore to the original path or to another free path, and Slate does not overwrite existing items. Permanent deletion is a manual operation with a confirmation.

**Sorting.** The default is newest deletion time first. Folders and files are sorted together, items with the same time are in name order, and items without a time are at the end in name order. When you sort by name or type, folders come first. When you sort by type, files without an extension come before other files. The browser saves the trash sort order separately from the file list setting.

**Offline.** Slate can hold moves to the trash as pending for ordinary files, folders, and synced links whose full content has been downloaded, including mixed types and empty folders. After a reload you can still cancel them if they have not been sent. If a folder contains items that are not downloaded, in conflict, or not exposed, Slate does not hold the move.
When you move an ordinary file or folder to the trash after an unsynced creation, upload, save, or move, Slate creates items from the parent down and passes the confirmed revisions of all items together. It keeps those revisions even if the connection is cut off. If a preceding operation fails or conflicts, it does not send the move, and canceling before sending leaves the original edits. If the device's records do not determine which unsynced operation the move follows, Slate reports that it canceled the move to the trash and does not hold it. Try again after syncing finishes.

**Revision checks.** A folder's revision includes the paths under it and the revision of each file and link. If a child has been added, deleted, or updated, Slate stops and leaves everything in place. For a file conflict, you can retrieve both revisions. For a link, you can check both target strings and accept the server's revision. If moving a folder that contains no files is rejected, you can cancel the pending operation.

**Items that cannot be restored.** You cannot move a folder that contains special files to the trash. If the existing trash contains unsupported items, Slate still shows the other items, and for the unsupported ones it allows only permanent deletion, which does not follow link targets. If a restore to another file system stops partway, Slate keeps the original in the trash and the partially copied destination. You can restore it to another path.

| Last operation | Result of undo |
| --- | --- |
| Creation, duplication, upload from the list, restore | Moves the items to the trash. |
| Move to the trash, ordinary move | Returns the items to their original location. |
| Saving content, restoring from history | Returns to the revision just before the save, from the change history. |
| Attaching multiple files from the editor, reusing an existing attachment, permanent deletion | There is no undo for the operation. |

Except for pending operations that you can cancel before sending, undoing an operation requires a connection. For a bulk operation, Slate first validates every item and records each item and its reverse operation in the ledger. After an interruption, it resumes completion or rollback from the ledger. If external changes prevent it from reverting everything, it does not overwrite them and reports a partially completed conflict.

### Repairing links after external moves, and unreferenced files

Slate infers repair candidates from the content hashes it has kept and the history of both paths.
It also lists, as distinct kinds of candidates, copies with the same content and files that match only in history and whose current content has changed.
Because this does not guarantee that the files are the same, you choose the destination and review the differences for each file before confirming.
Slate checks that the old path is absent and checks the current revisions of the referring files and the destination, and rejects the repair if they have changed.
You do this online with no unsynced edits or conflicts, and you can undo a successful bulk repair.

In addition to Markdown and wiki links, Slate repairs `src`, `href`, `poster`, `object data`, and `srcset` in HTML,
style attributes and elements, `url` and `@import` in CSS, and HTML inside Markdown.
It leaves code examples and comments as they are, and normalizes attribute quotes, character references, and CSS URL quotes to a safe form.
It does not fully parse URLs with CSS numeric escapes.
A confirmation ID works once and lasts up to 5 minutes. If a repair fails partway, Slate reverts only what it wrote in that repair, and records a conflict if an external update prevents this.

Slate finds unreferenced candidates from the references within the vault in Markdown, HTML, and CSS.
To avoid deleting files by mistake, it may treat references in comments and code examples as in use.
If it cannot read a referring file, it does not settle on candidates and withholds judgment.
It does not fully parse CSS escapes and some HTML named character references.
It scans again when you select candidates and before you confirm the move to the trash, and it never deletes files automatically.
It keeps the reference history and the time of the check in SQLite.

Slate saves the link scan results for all files atomically to IndexedDB and displays them even after an offline reload.
You scan again online, after Slate first saves any unsaved content.
Slate excludes a file from the analysis and marks the results as incomplete if it cannot read the file or if one file has more than 8,192 link delimiter brackets.

## Editing and display

### Text, layout, and tabs

Slate preserves UTF-8, UTF-8 with BOM, UTF-16LE, and UTF-16BE, as well as LF and CRLF, when saving. By default it asks for confirmation before editing files over 10 MiB and does not allow editing files over 50 MiB. You can change both values in the vault-wide settings, and offline Slate uses the values it last retrieved.

By default, Markdown opens in the editor and HTML opens in the preview. New files always open in the editor. The view mode, split ratio, and pane widths and open state are kept per device. At a width of 800 px or less, Slate shows one pane, and at 801 px or more it restores the split setting. Changing line numbers or line wrapping keeps the content and the input undo history.

Slate restores the order, pinned state, selection, scroll position, and closed history of tabs for each window. A window without saved state starts from the device's last tab state. Right-clicking or long-pressing acts on the tab you pressed, and the action button and the palette act on the current tab. For bulk closing, left and right follow the displayed order, and pinned tabs stay open. Slate also keeps a tab open if saving or switching fails. A pin marks pinned tabs, and you can unpin them from the menu or the palette. On mobile, open files in their order and the closed history are listed separately, and choosing an entry from the history reopens it.

### Code syntax highlighting

Slate determines the language of code files and of the language names on Markdown fences, and uses the same colors in the editor and the preview.

| Category | Supported languages and formats |
| --- | --- |
| Ruby | Ruby, ERB. Gemfile, Rakefile, gemspec, and RSpec `.rb` files |
| Web | JavaScript, TypeScript, JSX, TSX, HTML, CSS, SCSS, Sass, Vue, Svelte, PHP |
| Shell | Bash, sh, zsh, PowerShell, Nushell, Windows batch, fish |
| Programming | Python, Go, Rust, C, C++, C#, Java, Kotlin, Swift, Lua |
| Data and configuration | JSON, JSONC, YAML, TOML, INI, XML, SVG, Nix, HCL, Terraform |
| Queries and communication | SQL, PostgreSQL, MySQL, SQLite, GraphQL, Protocol Buffers, HTTP |
| Build and operations | Dockerfile, Makefile, Nginx configuration, diff, patch |
| Documents and editor configuration | Markdown, Vim script, Emacs Lisp |

Slate accepts aliases such as `rb`, `js`, `yml`, `py`, `rs`, `cs`, `gql`, `proto`, `pwsh`, `nu`, and `cmd`.
For JavaScript and TypeScript, it also recognizes MJS, CJS, MTS, and CTS.
It chooses the language from the extension and from names such as Dockerfile, Makefile, and nginx.conf.
For ERB, Vue, and Svelte, it also highlights the embedded languages.
For an unknown or unspecified language it shows the source text in one color, and it treats Mermaid as a diagram.

SQL is highlighted with CodeMirror dialect definitions, and other code with Shiki definitions.
CodeMirror handles editing and syntax completion.
Because the language definitions are bundled, supported languages you have not used yet also display without further communication once offline preparation is done.
Slate does not run the code or check that it is correct.

### Markdown editing and embeds

Slate can insert headings, bold, italic, strikethrough, highlights, code, quotes, lists, callouts, footnotes, math, and Mermaid.
For tables, you can specify the number of rows and columns, format the table, add, delete, and move rows and columns, and set column alignment.
Tab and Shift+Tab move between cells, and pressing Enter, or pressing Tab in the last cell, adds a row.
When you type, delete, or paste, Slate formats the table with the width of Japanese characters taken into account, and it preserves your input during Japanese conversion.

`[[` and `Alt+Shift+K` show up to 100 file candidates and up to 100 heading candidates.
You can choose a wiki or Markdown link and use the selected text as the display name.
For a path that a wiki link cannot express safely, Slate uses a Markdown link.
The candidates include unsaved headings in the current document and headings in another document you select.
Tag completion uses the current content and frontmatter and the vault's hierarchical tags kept on the device.
When you edit HTML, Slate uses standard tag and attribute completion.

The preview handles GFM and sanitized HTML.
It displays wiki links, display names, heading links, tags, highlights, collapsible callouts, and footnotes, and hides Obsidian comments.
It preserves escapes and the original text.
Slate resolves a wiki link in this order: the same folder, an explicit path from the vault root, and a unique basename.
It leaves ambiguous and nonexistent targets unresolved.
Clicking a task list checkbox rewrites `[ ]` and `[x]` in the Markdown.
You cannot change checkboxes in documents you cannot edit or in embedded notes.

`![[note]]` and `![[note#heading]]` display a note or a section recursively.
A section in the current document uses the unsaved content, and other notes and attachments use downloaded content, also offline.
Circular references and other formats become links.
Images, PDFs, audio, and video can also be embedded in the content.
You can set an image width from 32 to 4096 px by dragging or with the keyboard, and Slate writes it back to the Markdown.
It keeps the aspect ratio and fits widths larger than the display area to the screen.
It converts a wiki embed to a Markdown image and keeps the display name.

Slate disables KaTeX commands that allow external resources.
For Mermaid it uses the strict setting and Shadow DOM isolation, and rejects external resource input and SVG.
The input can have up to 50,000 characters and up to 500 syntax elements. Blank lines and `%%` comments do not count as syntax elements. A flowchart can also have at most 500 edges.

The outline follows scrolling in the Markdown editor and in the Markdown and HTML previews.
In split view, Markdown scrolls in sync in both directions by heading and paragraph, and you can turn the syncing on or off per device.
Double-clicking the preview moves to the corresponding source.

### Pasting URLs as titles or cards

Slate creates titled links and OGP cards from public HTTP and HTTPS pages. Local, LAN, and tailnet pages and pages that require authentication are not supported. It saves cards as HTML and shows only text if it cannot retrieve the image. If it cannot retrieve the page, it leaves the URL. It pastes anything other than a URL as ordinary text. Pasting a card requires permission to read the clipboard.

### Displaying HTML sites

The regular preview does not run scripts.
It resolves relative CSS, images and `@import` in CSS, and `style` elements, and cuts circular imports.
It removes `style` attributes from the HTML.
Like a browser, it drops only the rules and declarations it cannot parse and applies the rest of the CSS. It also applies CSS nesting without `&`.
If it cannot read a CSS file, it does not apply that stylesheet and shows its path.
Relative links open inside the central viewer and move to the heading fragment.
Slate also sanitizes the destination, and does not allow external resources, forms, or navigation to the parent page or another window.
For pages saved with tools such as SingleFile, it displays images embedded with `data:` URLs (`src` and `srcset` of `img`, and `source` in `picture`) and images and fonts in CSS. It removes other `data:` URLs.
In the regular preview and in HTML execution, `srcset` keeps only candidates that are embedded images, and files in the vault are displayed through `src`. Slate does not load vault files in `srcset` as dependencies.
So that placeholder images for lazy loading do not cover the real ones, Slate keeps `srcset` only when none of the `img` elements it applies to has a `src`. For a `source` in a `picture`, it checks every `img` that follows it.
In HTML execution, the remaining `srcset` takes precedence even if the page's script sets `src` later. This matches how the original page displays in a browser.
Slate displays downloaded HTML, CSS, and original binaries offline as well.
Items that are not downloaded, or whose originals are not kept because of space limits, require a connection.

### Images, PDFs, audio, and video

Attachments, embeds, standalone display, and delivery all use the same extension check to classify media.
Slate also tries to display or play HEIC, HEIF, TIFF, Opus, MKV, AVI, and others if it recognizes the type.
Actual support depends on the browser and codecs.
On failure, Slate offers an explanation and a download of the original, and does not convert the format.
It displays SVG in an image element, which does not run scripts.

For images you can use fit to screen, actual size, zoom, rotation, panning, full screen, and download of the original.
These display changes do not rewrite the original.
Audio and video use the browser's standard controls.
For other binaries, Slate shows the path, MIME type, size, and modification time.

PDF.js renders with a worker and a canvas.
It offers page numbers, previous and next, thumbnails, zoom from 50% to 300%, search, text selection, download of the original, and full screen where supported.
The [user guide](user-guide.md#images-pdf-audio-and-video) lists the keys available when the PDF content has focus.
Search uses the text data in the PDF, is case-sensitive, and moves to and highlights matches.
Slate does not run OCR on pages that contain only images, and does not include PDF text in the vault's full-text search.
For a password-protected PDF, download the original and open it in a compatible application.
Slate does not offer PDF scripts, forms, or annotation operations.

The app bundles the fonts, character maps, and decoders for rendering PDFs.
The first download requires a connection, but once offline preparation is done and the original is kept, you can view a PDF without communication.

### HTML Run

**`HTML実行`** (Run HTML) fixes the editor content at that moment and its synced dependencies, and runs them in Run on a separate origin.
To run again, close the dialog and start it again.
It handles relative CSS, `@import`, images, fonts, scripts, relative imports in modules, and HTML audio and video.
It does not support computed import targets, `srcset`, circular CSS imports, or retrieving files with `fetch`.

Dependencies are limited to 256 files and 8 levels of recursion.
A limit of 50 MiB applies separately to the total of the originals, to the intermediate conversion, and to the final execution data including base64.
A dependency that is embedded repeatedly can reach the conversion limit before the total of the originals does.
If a dependency is unsynced, online-only, a link, or has unsaved edits or a conflict, Slate names it and refuses to run.

Run isolates the code in a further separate iframe with an opaque origin.
With Content Security Policy and Connection-Allowlist, it denies external communication, WebRTC, the Slate API, the parent DOM,
persistent storage, forms, pop-ups, and downloads.
Before starting, it checks that the communication restrictions are in force, and does not run user code in unsupported browsers.
[Connection-Allowlist is a feature of Chrome 152 and later](https://developer.chrome.com/blog/connection-allowlist-announcement).

If you display Main and Run once over HTTPS or localhost and keep the synced dependencies, you can run HTML offline.
The persistent cache on the Run side holds the execution host and does not store a snapshot of the vault.
The check of communication restrictions at startup, not the device name, decides whether running is supported.

## Search and replace

Quick open is a fuzzy search over file names and paths. It shows up to 100 candidates.
Full-text search covers names, titles, paths, tags and properties, headings, displayed text, and source text.
A space means AND, and quotation marks mean a phrase. It handles Japanese, combining characters, and emoji, and treats full-width and half-width characters and upper and lower case as the same.
The whole search input can be up to 4 KiB in UTF-8, and results cover up to 100 files.

Slate extracts the structure of Markdown and HTML up to 10 MiB in UTF-8.
For larger text, it searches the name, path, and source.
It treats phrases that span HTML tags, character references, and wiki display names as displayed text.
It searches hidden comments and scripts as source with a lower priority.
For files whose content is not downloaded and for binaries, it searches the name and path, and shows the number of items it could not retrieve.

The weight of each term runs in the order name, title, path, tags and properties, headings, content, and source.
Ties are decided by a valid Markdown `updated_at`, or the file modification time if there is none, and then by the path.
The server and the device match terms for each file in the search scope. They can reuse the analyzed entry if the content and modification time have not changed.
At startup the server reads the vault's content and keeps it in memory, and does not read the vault again for each search.
When a Slate operation or file watching reports a change, the server compares it with the file list and rereads only files whose size or modification time has changed.
Changes from an external editor appear in results from the first search after file watching detects them. Detection takes about 1 second for a vault on a NAS.
Even in an online search, Slate gives priority to the device's results for paths with drafts, unsynced edits, or conflicts. If it cannot get the server's results, for example because communication failed, it searches within the device and shows that scope.

You specify the search terms and the location separately. On the screen you use **検索語** (Search terms) and **検索対象パス** (Search path),
and in MCP and the HTTP API you use `query` and `path`.
The path is relative to the vault. A file means that one document, and a folder means everything under it, including subfolders.
Slate ignores a trailing `/`, so `context` and `context/` have the same scope.
`context-other` and `other/context` are not in the scope of `context`.
If you omit the path or leave the path field on the screen empty, the whole vault is the target.
Regular search, regular expressions, on-device search, and replace use the same scope, and the display of items that could not be retrieved is also limited to that scope.
If you select **現在のファイルだけ** (Current file only), the open document takes precedence and the path field is disabled.
`path:` within the search terms is not a filter, and Slate searches for it as an ordinary string.

| Syntax | Condition |
| --- | --- |
| `ext:md` | Extension. You can omit the leading `.` |
| `tags:work` | The specified tag and tags under it, such as `work/team` |
| `property:status` | The property exists |
| `property:status=done` | The property's value contains the text. For spaces, use `property:title="weekly note"` |

Regular expressions search the source with the RE2 engine, which the server and the device share.
Slate shows the first match in each file, for up to 100 files. A pattern can be up to 4 KiB in UTF-8.
It does not apply the conversion to displayed text, NFKC equivalence, or the filter syntax above.
Matching is case-sensitive, and you can use `(?i)` and `(?m)`.
Slate rejects lookahead, lookbehind, and backreferences before the search starts.
The device remembers the regular expression and current-document settings of the search and restores them after you close and reopen the search or reload offline.
If no document is open, the scope in **検索対象パス** (Search path) is the target.

For replace, you select individual candidates, view them 100 at a time, and review the differences for each file before confirming.
The limit is 100,000 candidates across all supported text, which is separate from the limit of 100 files for search results.
Slate expands `$1` to `$99`, `$<name>`, `$&`, and `$$`, and treats any other `$` as a character.
You start online with no unsynced edits or conflicts.
Slate rejects the replacement if something changes after you confirm, and updates Markdown managed timestamps by the same rules as an ordinary save.

Replacing in a single file uses the ordinary save, history, and undo.
Replacing across the vault validates all revisions, makes the before and after history and the ledger durable, and then applies everything together.
If it fails partway, it reverts only what it wrote this time, and after an interruption it recovers to completion or rollback.
You can revert a successful bulk replacement with a single undo.
If external updates prevent this reversal, Slate reports a conflict. Other applications may see an intermediate state while the files are being written one after another.

## Saving, syncing, and device data

### Saving and copies on the device

Each time you edit the content, the browser writes a recovery draft to IndexedDB. The writes run one at a time, and waiting writes for the same document are combined into the latest input. Slate saves the content 500 ms after you stop typing, and at intervals of up to 2 seconds while you type continuously. It also saves when focus is lost, when you switch documents, when the screen is hidden, on `pagehide`, and when you save explicitly. The SHA-256 of the original bytes is the content revision.

At startup, Slate first restores the edits on the device. It then downloads from the server in the order of metadata, text, images and PDFs, and other binaries. Items of the same rank are in path order. It stores content in OPFS, or in a dedicated IndexedDB database where OPFS is not supported. It uses IndexedDB for drafts, operations, conflicts, and metadata.

For file content kept for uploads, the trash, moves, and conflicts, Slate stores identical bytes only once in IndexedDB. The record of each operation refers to that content. For a move of a symbolic link, the bytes that represent the link target also stay in the move's record. File content that no record refers to any longer is removed at the next sync or startup.

On the first startup after an update, Slate migrates the device data saved by the old version to the new format. The editing screen does not open until the migration finishes. While a tab with the old version is open, Slate does not migrate and shows a retry screen. Even if the migration stops partway because of insufficient space or because the browser closes, the device's data is not lost. Migration continues from where it stopped when you choose **再試行** (Retry) or at the next startup.

If free space is insufficient, Slate removes copies of synced binaries, starting with the least recently used. If it cannot write drafts or pending content back to OPFS, it still starts and keeps the data already saved on the device. It gives priority to that content for display and single-file downloads, and tries again after space is freed.

**Vault 全体を同期** (Sync the whole vault) sends pending operations and downloads all the latest files. You can check progress and failures and retry from the sync button in the list. Slate does not interrupt a large transfer in progress for a periodic sync. Results from other tabs reach a visible tab as a notification, and a hidden tab retrieves them when you return to it.

### Waiting for communication and checking results

When you save, create, upload, duplicate, move, or move to the trash, Slate saves the request and the necessary original data on the device before sending, even online. If it loses the response, it checks the result with the same ID and content. It shows content you can use on the device separately from content that is waiting for the server's confirmation.

Restoring from history, replacing, converting properties, repairing timestamps and links, and restoring or permanently deleting from the trash start online after you confirm them. A request that has started remains after a reload, and you can use other documents while it waits.

| State | Behavior |
| --- | --- |
| Awaiting confirmation | Slate queries the result with the same request. |
| Completed | If the display is waiting to be reloaded, Slate says so. It also offers the corresponding undo for operations that completed late. |
| Rejected | Slate stops resending automatically. You can confirm again on the relevant screen. |
| Partially completed | Slate reloads the list. Retrying does not undo changes that have already completed. |

If the result of a change to the shared settings or shared property types is unknown, reload or retry on the settings screen. Slate does not automatically send the input after you close the screen.

### Editing text from multiple devices

An ordinary save in the browser automatically merges separate changes that start from a common old revision kept for the same path.
Slate also merges identical changes to the same range.
If there is no common old revision, if the ranges of different changes overlap, or if it cannot determine that the differences are independent, it stops autosaving and keeps both revisions.
It does not write conflict markers into the content.

Slate also merges input you added while waiting for the response to a merged save with the other device's changes again, and saves it.
If it cannot, it keeps the latest input and moves to the resolution screen.
Local undo in regions the other device did not change preserves the other device's changes.
Slate requires an exact revision match for pending saves that follow a base not yet confirmed by the server, and for recovery drafts whose base it cannot identify.
Content saved repeatedly offline may need to be resolved manually, and in that case too both revisions are kept.
When the corresponding pending save is confirmed, Slate brings the base into line while keeping the input you are editing.

The HTTP API merges only requests with `autoMerge: true`. Leaving it out or setting `false` requires an exact match.
Slate does not add the setting to a request that has already been sent, and it also requires an exact match for explicit conflict resolution.

If the destination becomes a binary, Slate keeps the device's text and the server's original even after a reload.
You can download both revisions, and the local revision is exported in its original character encoding, BOM, and line endings.
**サーバー版を使用** (Use the server version) switches to viewing and does not overwrite the binary with the device's edits.

### Multiple tabs in the same browser

With Web Locks and BroadcastChannel, Slate limits edit ownership of a file on the same site to one tab.
Other tabs follow the input and the saved content, and different files can be edited in their own tabs.
**このタブで編集** (Edit in this tab) pauses input in the current editor and hands over ownership after saving and protecting the draft.
Slate does not hand over if there is a failed save, a conflict, or attachment processing that is not yet protected.
It can hand over once an attachment is held as pending on the device, but it does not automatically insert the link into the former editing screen.
The tab that takes over gives priority to the unsynced content kept on the device.
When the owner closes or moves to another document, a waiting tab acquires edit ownership.

Web Locks requires HTTPS or localhost and a supported browser.
Where it is unavailable, such as over plain HTTP on a LAN, Slate shows the restriction and provides basic editing in a single tab.
Different browsers, profiles, and devices do not share the same lock, and use revisions and conflict handling instead.

### Recovering from deleted destinations and moves

When the destination of unsynced text has been deleted, Slate keeps the text as a restore candidate and does not treat it as empty content.
You can download the content, including additional input, in UTF-8, and the candidate remains after the download.
Slate does not recreate the file automatically. You restore it explicitly, while connected, to a free path inside an existing parent.
It does not overwrite an item with the same name, and you can retry with the same path and content after a communication failure or a reload.

Slate pauses input when the restore starts. If the wait for a response continues, it shows that the result is unconfirmed and resumes input.
It does not overwrite additional input with the result.
If there is no new input after success, it clears the candidate and the pending operation, and opens the restored file if the original document is still open.
If there is additional input, it keeps it together with the candidate.
After confirmation, **編集内容を破棄** (Discard edits) deletes the candidate, additional input, pending operations, and copies, and closes the tab.
You can do this offline, but you cannot undo it. It does not change the server, the trash, or the history.

For orphaned drafts and pending operations, Slate offers viewing the content, reapplying, copying to another path, and discarding with a confirmation.
Reapplying and copying to another path send the text that was kept.
You can recover a pending upload only while connected and only with **指定先へコピー** (Copy to the specified destination), which sends the original bytes to the path you specify.
For an upload of multiple files, Slate sends the first file to the path you specify, and the rest to the same folder under their original names.
It does not overwrite existing files, and keeps the pending operation and the original bytes on the device until the server accepts them.
Files that the server has accepted appear in the file list without waiting for the next sync.
You can neither reapply nor copy to another path a pending move to the trash, folder creation, or copy, and it stays among the candidates until you discard it.
If an offline move partially conflicts while it is being sent, Slate keeps all the original content and edits and stops later sends.
With **移動の競合から復旧** (Recover from a move conflict), you specify a new folder directly under the vault root, and Slate copies the following content there.

| Subfolder | Content kept |
| --- | --- |
| `before` | Content before the move |
| `local` | The device's copy |
| `pending` | Unsent saves, drafts, and conflicts |

Slate keeps the text format of ordinary files, binaries, the original bytes of links themselves, and empty folders.
After all copies are complete, it clears the pending operations and reads the server again. It does not overwrite existing files.
After a disconnection or a reload, it resends the unfinished copy with the same recovery destination and ID.
It saves input added before the retry to a separate `pending` group.

### Recovering permanent deletions after an interruption

Unfinished permanent deletions that remain in an old-format ledger are also covered by startup recovery.
Slate checks the saved revision and ownership information, and does not delete items that the operation does not own.

### Checking, protecting, and erasing storage

The settings show an estimate of this site's usage and capacity, the state of storage protection, and the online-only files with their sizes and reasons. You can refresh this offline too. Slate shows the file list even when it cannot estimate the capacity. It does not show a reason that is missing from an old record.

**保存の保護をリクエスト** (Request storage protection) asks the browser to protect the device's data from automatic deletion when space runs low. How permission is confirmed depends on the browser. Over HTTP, Slate directs you to HTTPS, and it shows the reason if protection is unsupported, denied, or fails. Sync unsynced content before you change the origin. Even with protection allowed, nothing prevents the user from deleting the site data.

Erasing the device data requires HTTPS or localhost and Web Locks. It does not start while another tab is using the data. After confirmation, Slate erases copies, drafts, pending operations, conflicts, recovery records, shared files that are not yet attached, and the device settings for the vault. Unsynced content is also lost, and you cannot undo this.
The server's content and shared settings, other devices, and the app for offline startup remain. You cannot cancel requests sent before the erasure. After the erasure, syncing stops, and **同期を再開** (Resume syncing) starts copying again. If the erasure fails partway, you can retry with syncing still stopped. Slate does not support remotely erasing an offline device.

### Updating the PWA

Slate checks for a new version at startup, when you return to the screen, when the connection returns, and every minute while it is visible. **更新を適用** (Apply update) pauses editing, saves the latest input on the device, and then updates. It does not wait to sync with the server, and it carries over unsynced edits, conflicts, and pending operations. If saving on the device fails, it does not reload and keeps the content. If applying the update fails, you can still edit and retry. [Updating from an old version](user-guide.md#activity-diagnostics-and-app-updates)

## Markdown properties

Properties use the YAML frontmatter and share drafts, autosave, and undo with the content.
You can edit strings, finite numbers, booleans, dates, date-times, internal links, and scalar lists.
You can add, change, rename, and delete keys and list items.
Slate keeps the key order, comments, scalar styles, line endings, and content as far as possible.
For invalid YAML, it shows the line and column and blocks changes in the form.
For unsupported values such as nesting, aliases, and custom tags, it keeps the original representation and makes them read-only.

### Timestamps on creation and editing

`created_at` records the device's date, time, and offset at creation, and `updated_at` records those at editing.
If you edit in another time zone, the modification time has the offset of the editing device.
On the web, regardless of the connection state, Slate applies them to the Markdown content and the timestamp display on the device at the moment you create or edit.
For a new file it records both, and when you edit it keeps the existing creation time and changes the modification time.
It also keeps the time of the operation through an offline reload and syncing.
The read-only display at the top of the content keeps the recorded offset, and these values are not included among the ordinary properties.
The clock and time zone settings of the device determine the values.

An ordinary save keeps the existing creation time.
If you break the delimiters or YAML of a valid property header while editing, Slate does not insert another header automatically and keeps what you are editing.
Even after you save and reload in that state, or sync from offline, repairing the header carries over the original creation time.
If you replace the whole file with content that has no property header, or delete a whole valid header, Slate inserts a header that keeps the original creation time.
In the HTTP API, creation, duplication, saving, and bulk operations can specify `authoredAt` with an offset.
When it is not specified, and for external changes, Slate uses the server time. The observation time in the operation ledger is also the server time.
To migrate old keys and UTC notation in bulk, run the [administration command](server-operations.md#migrate-timestamps-in-existing-notes) explicitly.

Slate detects external Markdown changes by watching and periodic scans, and updates `updated_at` to the server time if both managed timestamps are valid.
It keeps the external revision from before the timestamp update in the history, and does not change the content, creation time, or text format.
It does not overwrite a further change made in the meantime.
It does not change files on the first import, and if imported files change while Slate is stopped, it handles those changes at the next startup.
It does not change files with broken YAML or missing timestamps, and shows the file and the remedy in the diagnostics.

### Repairing missing timestamps

**管理日時の修復プレビュー** (Preview of managed timestamp repair) in the properties shows candidates, grounds, and the repair for the missing items only.
Candidates for the creation time are, in order, the file creation time, the oldest observation time kept, and the file modification time.
Slate does not use a creation candidate later than the modification time. The candidate for the modification time is the file modification time.
An estimated value does not guarantee the original creation time.
Slate keeps existing timestamps and content, and saves only the values you confirm. You can revert from the history.

You apply it online to files with no unsaved or unsynced edits and no conflicts.
A confirmation ID works once and lasts up to 5 minutes, and you must confirm again if the file changes.
Canceling does not change the file, and Slate does not repair invalid YAML automatically.
The first edit of an existing Markdown file also estimates a missing creation time by the same rules, and Slate records the source of the estimate in the ledger for ordinary saves, bulk saves, and link updates.
A save that does not change the content, including the result of an automatic merge, does not update the timestamps or the revision.

### Vault-wide types and bulk conversion

Slate saves the display type for each property name in SQLite and shares it with all devices.
It retrieves the types when you open a file, when the window gains focus, and when the connection returns, and offline it uses the last values.
If no type is set, it determines the type from the value in the file.
A shared type alone does not convert values. Slate shows a mismatch and blocks input.
You cannot change the shared type of the automatically managed timestamps.

**値の変換をプレビュー** (Preview value conversion) shows candidates with the same property name and the differences for each file.
After you select the targets, Slate saves them together online, using managed timestamps, history, recovery, and undo.
Numbers must be finite decimals, booleans must be `true` or `false`, and dates, date-times, and internal links must be valid strings.
You can convert between a scalar and a list with one item.
Slate keeps and excludes lists with multiple items, invalid YAML, and values that are unsupported or cannot be converted.
It rejects the conversion if something changes after you confirm.
Undoing the conversion of the content does not change the shared type setting.

## Comparing and restoring history

Slate keeps the content of saves and observed external changes as immutable files in `history/`, outside the vault.
Identical bytes are shared, and logical operations are recorded separately.
Through the import at startup and by reading external changes as streams, it keeps content that matches the observed revision.
It makes the old content durable before it proceeds with a save.
It does not delete history automatically.

Open the list of revisions in the right pane. For text, review the differences from the current revision, and for binaries, check the information and the original.
**この版を復元** (Restore this revision) puts back the original bytes after confirmation.
It also restores the character encoding, BOM, line endings, and the timestamps recorded in the Markdown.
Undo for the last content save or restore is in the same pane, and you undo input in the editor.
You do this online with no unsaved or unsynced edits and no conflicts.
Slate rejects the restore if the current revision has changed, and keeps input you made while waiting for the response as a conflict with the restored result.

You cannot restore content that was lost before the first import or external revisions that Slate did not observe.
For history that has only an identifier, Slate reports that the content cannot be retrieved.
To preserve your data, treat the vault, SQLite, and history as one set.
Follow [Back up and restore](server-operations.md#back-up-and-restore).
