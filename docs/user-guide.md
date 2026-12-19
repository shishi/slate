# Slate user guide

English | [日本語](user-guide.ja.md)

Select a note in the file list on the left to edit it in the center. Slate saves your input automatically. Edits you make offline stay on this device, and Slate sends them to the server after you reconnect.

Below, `Ctrl/Cmd` means Ctrl on Windows and Linux, and Command on macOS. On macOS, read Alt as Option.

## Screen layout and switching files

![File list on the left, editor and preview in the center, and document information on the right](images/user-guide/workspace.png)

| Place | What you can open |
| --- | --- |
| Action bar at the far left | New note, search, command palette, activity, settings |
| Left pane | Files, trash |
| Right pane | Outline, change history, properties, link relationships, diagnostics, unreferenced attachment candidates |

Open and close a pane with the button at its edge. To change its width, drag the border, or focus the border and use the arrow keys.

### Close and pin open files

Select a tab to switch to it, and close it with ×. On the desktop, you can drag tabs to reorder them.
To open the menu for a tab, right-click it, long-press it, or focus it and press `Shift+F10`. **タブの操作** (Tab actions) and the command palette act on the tab being displayed.

**右側のタブを閉じる** (Close tabs to the right) and **左側のタブを閉じる** (Close tabs to the left) close the tabs to the right or left of the target tab. **他のタブを閉じる** (Close other tabs) keeps the target tab. Pinned tabs show a pin and stay open through every bulk action. To close one, first unpin it from the menu. Tabs that fail to save or switch also stay open.

When you reload the window, the tab order, pins, selection, and scroll positions return. A new window starts from the tab state last saved on this device.

### Switching and panels on a smartphone

![A note opened on a smartphone](images/user-guide/mobile.png)

Open the file list and document information from the action bar at the top. Swipe right on the center of the header to open the list, or swipe left to open the document information. Tap outside a panel to close it.
At widths of 800 px or less, you switch between editing and preview. When you return to a wide screen, Slate restores the split setting.

Use **開いているファイル** (Open files) to switch documents. From **最近閉じたファイル** (Recently closed files), you can reopen files even after closing every tab. The adjacent **タブの操作** (Tab actions) lets you pin, unpin, and close tabs in bulk. The order of the open files determines which tabs are to the left and right.

![Open files and recently closed files](images/user-guide/mobile-tabs.png)

![Menu for pinning and closing tabs](images/user-guide/mobile-tab-menu.png)

## Find notes and actions

| What you want to find | Where to look |
| --- | --- |
| File name or path | Quick open (`Alt+Shift+O`) |
| Body text, tags, or properties | Full-text search (`Alt+Shift+F`) |
| Action name | Command palette (`Alt+Shift+P`) |

### Open by name

![Quick open candidates](images/user-guide/quick-open.png)

Type part of a name or path, choose a candidate with the up and down arrow keys, and press Enter. Press Esc to close. Quick open shows up to 100 items. To include the current and past attachment folders, select **添付ファイルを含める** (Include attachments).

### Search body text, tags, and properties

![Full-text search with a search term and a target path](images/user-guide/search.png)

Enter words in **検索語** (Search terms) to show up to 100 matching files. Slate searches file names, titles, paths, tags, properties, headings, and body text. Select a result to open the file.

| Example input | What matches |
| --- | --- |
| `設計 余白` | Contains both words |
| `"日々の発見"` | Contains the quoted words in sequence |
| `ext:md` | Has the extension md |
| `tags:design` | Has the tag design or a tag under it |
| `property:status` | Has a status property |
| `property:status=done` | The value of the status property contains done |
| `property:title="weekly note"` | The value of the title property matches a phrase that contains a space |

If **検索対象パス** (Search path) is empty, Slate searches the whole vault. `Projects` and `Projects/` both cover everything under the folder, and `Projects/note.md` covers only that file. Select **現在のファイルだけ** (Current file only) to search the open document.
For unsynced documents, Slate gives priority to the content on the device. If you see **この端末に保持したファイルを検索しています。** (Searching files kept on this device.), the results do not include body text that is not on the device.

### Search and replace with regular expressions

![Text after replacement and the selected candidates](images/user-guide/replace.png)

1. In full-text search, select **正規表現（RE2）** (Regular expression (RE2)) and enter a pattern in **検索語** (Search terms). You can narrow the scope with **検索対象パス** (Search path) or **現在のファイルだけ** (Current file only).
2. Fill in **置換後** (Replace with) and press **置換をプレビュー** (Preview replacement). You can use captures such as `$1`.
3. Check the diff and the checkboxes for each file, then press **選択した候補を置換** (Replace selected candidates). If a target has changed, create the preview again.

Regular expressions search the source of each file. You cannot use filter syntax such as `ext:`. Use `(?i)` for case-insensitive search and `(?m)` to match the start and end of each line. You cannot use lookahead, lookbehind, or backreferences.
Replacement requires an online connection. Resolve unsynced edits and conflicts first. A replacement can have up to 100,000 candidates in total, and each page shows 100.

### Run an action by name

![Command candidates that match the document and the file selection](images/user-guide/commands.png)

Type an action name in the palette. Check the target in the candidate's description. File actions apply to the items selected in the list. Formatting and table actions apply to the open document and the selected range in its body. **現在のファイルを削除** (Delete current file) moves the displayed document to the trash.
To restore, repair, resolve conflicts, or erase device data, check the target on the corresponding screen before you run the action.

## Organize files and folders

![Action menu in the file list](images/user-guide/explorer-menu.png)

Right-click an item in the list. On a touch screen, long-press it, lift your finger, and choose from the menu. To create or upload directly under the vault root, open the menu in the empty space below the last item.

| What you want to do | How |
| --- | --- |
| Create a note or folder | Use the new note button in the action bar or `Alt+Shift+N` to open a Markdown note. From a folder's menu, you can create Markdown, HTML, and folders. If the name is taken, Slate adds a sequential number. |
| Upload or move | Choose files from the menu or drop them. Where you do this decides the destination: inside the folder for a folder row, the same level for a file row, and the vault root for empty space. |
| Duplicate, copy, or cut | Use the item's menu or the standard keys in the list. Select the folder to paste into. Duplicates with the same name get `copy`, then `copy 2`. |
| Copy a path or internal link | Paths are relative to the vault. Internal links are Markdown links that use the file name with its path from the vault root. |
| Download | A single regular file downloads as the original. Multiple items, folders, and symbolic links download as a ZIP. The ZIP keeps the hierarchy, empty folders, and the links themselves. |

For multiple selection, use `Ctrl/Cmd`+click. Use Shift+click to select a range and `Ctrl+Space` to toggle a selection. On a touch screen, use the list's selection mode. If you select both a parent folder and items under it, Slate does not process them twice.
Use the eye button in the list to show or hide hidden files. Slate also syncs the files you hide. You can sort by name, modified time, or type.

### Move files and update references

Choose **名前変更・移動** (Rename or move) from the list menu and specify a new vault-relative path. Check the items to move and the referring files whose links Slate will rewrite, then confirm. If **名前変更・移動時にリンクを自動更新** (Update links automatically on rename or move) is on, Slate also updates Markdown and wiki links. If you moved a file in an external editor, use [link repair](#outline-links-and-unreferenced-files).

### Trash, restore, and undo

Open the trash at the top of the list. It first shows the most recently deleted items at the top. When you choose name, deletion time, or type in **並べ替え** (Sort), this browser remembers your choice.
Select an item to check its contents before restoring it. For a folder, open it and choose a document or media file inside. Restore with **元の場所へ復元** (Restore to original location) or **別の場所へ復元** (Restore to another location). If an item with the same name exists at the destination, choose another path.

You can undo the most recent file action if it was a create, duplicate, move, restore, upload from the list, or move to trash. If the target has changed since then, Slate stops the undo without overwriting it. To undo a saved change to body text, use [change history](#compare-and-restore-history).

**完全に削除** (Delete permanently) runs only when you confirm it manually, and you cannot undo it. The trash has no automatic deletion deadline.

## Edit and display documents

![Markdown editor and document toolbar](images/user-guide/editor.png)

At the top of the document, choose **編集** (Edit), **プレビュー** (Preview), or **分割表示** (Split view). Markdown first opens in edit mode and HTML in preview. New documents open in edit mode. In split view, drag the border to change the widths. **スクロール連動** (Sync scrolling) keeps the editor and preview at the same position. Double-click the Markdown preview to go to the corresponding source.

### Input and formatting

| Where to start | What it does |
| --- | --- |
| **B** / *I* | Makes the selection bold or italic. |
| **挿入…** (Insert…) menu | Inserts headings, emphasis, quotes, lists, code, footnotes, math, Mermaid, and more. |
| **表…** (Table…) menu / `Alt+Shift+M` | Creates and formats tables. You can also add, delete, and move rows and columns, and set column alignment. |
| **リンク** (Link) / `Alt+Shift+K` / `[[` | Lets you choose a file and heading, then inserts a wiki or Markdown link. You can use the selected text as the display name. |
| **添付** (Attach) | Imports a file and inserts an image or link into the body. |

Tab indents by 2 spaces, and Shift+Tab removes the indentation. Enter carries over indentation and list or quote markers. Press Enter on an empty list item to end that level. To move focus out of the editor, press Esc and then Tab.
Inside a table, Tab and Shift+Tab move between cells, and Enter adds a row. Slate aligns the column widths after you commit Japanese input.

If you specify a language name such as `ruby` or `js` on a code block, Slate highlights it in both the editor and the preview. For the languages you can specify, see [Supported languages](feature-reference.md#code-syntax-highlighting).
Text can be UTF-8 or UTF-16 with a BOM, and Slate keeps the original BOM and line endings. Slate asks for confirmation before you edit a file over the warning size, and you cannot edit a file over the editing limit. The defaults are 10 MiB and 50 MiB, and you can change both in the vault-wide settings.

### Paste URLs

Copy the URL of a public page, then press `Ctrl/Cmd+Shift+V` to insert a link with its title. Press `Ctrl/Cmd+Alt+V` to insert an HTML card with its title, description, and image. Cards require permission to read the clipboard. If there is no image, the card shows only text. Slate does not fetch local, LAN, or tailnet pages, or pages that require authentication. If fetching fails, Slate leaves the URL as is.

### Markdown preview

| Syntax | Display |
| --- | --- |
| `[[ノート]]`, `[[ノート\|表示名]]` | Internal link. You can also specify a heading. |
| `![[ノート]]`, `![[ノート#見出し]]` | Embeds a whole note or a section. Circular embeds become links. |
| `![[画像やメディアの名前]]` | Image, PDF, or audio and video player |
| `==強調==`, `> [!note]` | Highlight, callout |
| GFM tables and task lists, footnotes, Obsidian comments | Shows tables, checkboxes, and footnotes, and hides comments. |
| Math, `mermaid` code blocks | KaTeX math, Mermaid diagrams |

Links with no target and links with several candidates appear as unresolved. When you drag an image's handle or use the keyboard to change its width, Slate saves the width in the Markdown. Other devices use the same width setting.
When you press a task list checkbox, Slate rewrites `[ ]` and `[x]` in the Markdown. You cannot change checkboxes in documents you cannot edit or in embedded notes.

### Add attachments

Choose a file from **添付** (Attach) or drop it on the body. You can also paste when the browser can receive the file itself. If you copied a file in a file manager and cannot attach it, choose or drop the file instead.
The default attachment folder is `_assets/`. Images are embedded, and other files become links. Online, Slate reuses an attachment that has the same content and extension, and adds a sequential number to a file that has the same name but different content.

Online, the original data also stays on the device while Slate waits for the destination to be finalized. If you are still editing the original document at that point, Slate inserts the link into the body. If you have switched documents, reloaded, or handed editing to another tab, open the original document. Then choose **現在の文書の末尾に添付** (Attach to the end of the current document) in the sync details.
Offline, the device keeps the attachment and the body text, and Slate sends them after you reconnect. If the server rejects the upload or only part of it completes, get the original with **元のファイルをダウンロード** (Download the original file) in the sync details. Check the file list before sending it again. Do not clear the browser's site data until both the body text and the attachment are in place.

### HTML preview and execution

The preview shows relative CSS, images, and internal links. Scripts, form submission, and loading of external resources are disabled. Write styles in a CSS file or a `style` element.
To run scripts, choose **`HTML実行`** (Run HTML). Your browser runs the body text at that moment and the synced dependency files in an isolated page. The Run server, which you deploy separately, provides that page. Save and sync any dependencies you are editing first. See the [HTML Run specification](feature-reference.md#html-run) for supported browsers and limits.

## Properties, creation time, and modified time

![Property form in the right pane](images/user-guide/properties.png)

Use **属性** (Properties) in the right pane to edit the YAML frontmatter at the top of a Markdown file. You can add, edit, and delete strings, numbers, booleans, dates, date-times, internal links, and lists. Slate saves the changes automatically with the body text. If a YAML error appears, fix the source at the line and column shown. Unsupported values, such as nested ones, are read-only.

`created_at` and `updated_at` at the top of the body are the times on the device that created and edited the document. Slate shows them with the UTC offset recorded at that time. If a time is missing, check the estimated value and its source in **管理日時の修復プレビュー** (Preview of managed timestamp repair) before saving.
**`Vault共通型`** (Vault-wide types) are the property display types that all devices use. If a value does not match the setting, Slate shows the mismatch and keeps the original value. To change the values too, open **値の変換をプレビュー** (Preview value conversion) while online. Check the diffs, select the targets, and apply the conversion.

## Outline, links, and unreferenced files

From the outline in the right pane, you can jump to headings in Markdown and HTML. As you scroll, Slate highlights the current heading.

![Outgoing links, backlinks, and broken links](images/user-guide/links.png)

**リンク関係** (Link relationships) shows the links from the current document, the backlinks from referring documents, and the broken links. **再スキャン** (Rescan) saves unsaved edits and then checks the references again. Offline, Slate shows the previous results.

If you moved a file in an external editor, choose **修復候補を探す** (Find repair candidates). Select a destination whose content or history matches, review the diffs in the referring files, and apply them. You can use this even if automatic link updates are off.
**未参照ファイル** (Unreferenced files) shows candidates found in places such as the current and past attachment folders. Check the contents before moving the ones you do not need to the trash. Slate checks the references again immediately before the move. If it cannot read a referring file, it does not yet decide whether files are unreferenced.

## Images, PDF, audio, and video

![Zooming, rotating, and full-screen display of an image](images/user-guide/image.png)

When you open an image, it fits the screen. You can choose actual size, zoom in or out, rotate left or right, go full screen, or download. Drag to pan. These display actions do not change the original. HEIC, HEIF, TIFF, and similar formats appear if the browser supports them. Download the original if a format does not open.

![Page navigation, text search, and thumbnails in a PDF](images/user-guide/pdf.png)

In a PDF, you can move between pages with the page number, the previous and next buttons, and the thumbnails. The zoom range is 50–300%. You can select and search text, use full screen in supported environments, and get the original. Search is case-sensitive and covers only pages that contain text data. For a password-protected PDF, open the original in an app that supports it. Slate does not support working with forms or annotations.

| Keys when the PDF body has focus | Action |
| --- | --- |
| Up / Down arrow | Scroll |
| Left / Right arrow, PageUp / PageDown | Previous / next page |
| Space / Shift+Space | Next / previous page |
| Home / End | First / last page |
| `+`, `-`, `0` | Zoom in, zoom out, 100%. These also work while you hold `Ctrl/Cmd`. |
| `Ctrl/Cmd+F` | Search in the PDF. In the search box, Enter / Shift+Enter goes to the next / previous match, and Esc returns to the body. |

Audio and video play in the standard player, whether you open them alone or embed them in a document. If the device does not support the format or codec, you can download the original. For other binaries, you can check the path, type, size, and modified time. For symbolic links, you can check the link target string.

## Saving, syncing, and recovery

### Save status

Slate saves 500 ms after you stop typing, and at intervals of up to 2 seconds while you keep typing. It also saves when you switch documents or move focus away. To save immediately, press `Ctrl/Cmd+S`, or use **保存** (Save) in the document toolbar on a smartphone.

When you save manually, **保存中** (Saving) appears at the top of the body. It changes to **保存済み・未同期** (Saved, not synced) if the content is saved only on the device, or to **同期済み** (Synced) once the server confirms it. The normal display returns the next time you edit the body. You can check the progress of automatic saves in the details. To open the details, choose **現在の文書の保存状態** (Save status of the current document) to the right of the preview switch, or the item with the same name in the command palette. Close them with Esc or a tap outside.

| Display or situation | Meaning and what to do |
| --- | --- |
| **同期済み** (Synced) | The server has finished saving. |
| **未同期** (Unsynced) | You are offline, or 5 seconds have passed and Slate has not confirmed the save. The details show what is saved on the device. |
| **保存エラー** (Save error) or **容量エラー** (Storage error) | Check the cause and the content that remains on the device, check the connection and free space, and try again. |
| **競合** (Conflict), or edits waiting for recovery | Read both contents, then choose the revision to keep or the restore destination. |

### Sync the whole vault

**Vault 全体を同期** (Sync the whole vault), to the left of the trash in the list, sends pending changes and gets the latest files. You can use it without opening a document. Use the sync button to open the details of progress and failures. Syncing continues after you close the details.

At startup, Slate restores the edits on the device first. Offline, you can open the files already downloaded. **オンライン限定ファイル** (Online-only files) in **設定** (Settings) lists the files whose originals are not on the device, with the reasons.
The following table shows which operations Slate can hold as pending offline and which require a connection.

| Operation | Offline |
| --- | --- |
| Edit, create, attach, upload | Slate holds them as pending on the device. |
| Duplicate, move, or trash items already downloaded | Slate holds them as pending on the device. A move that updates links requires copies of all Markdown files on the device. |
| Replace, rescan, repair links, convert properties in bulk, restore history | Requires a connection. |
| Restore from the trash or delete permanently | Requires a connection. |

While the screen is visible, Slate checks the connection to the server regularly. When the connection returns, it resumes sending and receiving. A hidden tab resumes when it becomes visible again.

### Operations with an unknown result

If the response is cut off after an operation, the request you confirmed stays on the device. Even after you close the screen or reload, you can check the result of the same request with **送信を再試行** (Retry sending) in the sync details.
Redo a rejected operation on its own screen. If the confirmation has expired, create the preview again. If Slate reports that only part of an operation completed, check the file list or the recovery screen to see how much has changed.

### Multiple devices and other tabs in the same browser

If you edit different parts of the same file on another device, Slate merges the changes based on the earlier revision that both share. If it cannot merge them, it keeps both the device and server revisions and opens the conflict screen. You can also download both if the file on the server has become a binary.

If you open the same file in several tabs of the same browser, one tab does the editing in supported environments and the other tabs show the changes. When you press **このタブで編集** (Edit in this tab), the tab takes over editing after saving and draft protection finish. This requires HTTPS or localhost, plus Web Locks and BroadcastChannel in the browser. If Slate says that edit protection is unavailable, edit in only one tab.

### When the saved file is deleted or moved

If the saved file is deleted on the server, unsynced body text stays on the device. Download it, or put it back at an unused path with **編集内容を復元** (Restore edits). If only a draft remains, you can also check its content and choose to reapply it, copy it to another path, or discard it. You cannot undo a discard.

In **移動の競合から復旧** (Recover from a move conflict), specify a new recovery folder. Slate saves the content before the move in `before`, the device copy in `local`, and unsent edits in `pending`. After it copies everything, it clears the pending operation and reads the server's list again.

## Compare and restore history

![Comparison of the selected revision with the current content](images/user-guide/history.png)

1. Open a file and choose a revision in **変更履歴** (Change history) in the right pane. Use **表示を更新** (Refresh) to reload the list.
2. For text, check the diff against the current revision. For a binary, check its information and download the original if you need it.
3. Press **この版を復元** (Restore this revision) and confirm on the confirmation screen. You can return to the previous state with **直前の保存・復元を取り消す** (Undo last save or restore).

You cannot restore while there are unsaved or unsynced edits or conflicts. If the current revision has changed, Slate stops the restore without overwriting it. The history contains saves made in Slate and external changes that Slate finds by watching and scanning. You cannot restore revisions lost before you started using Slate or between scans.

## Settings and device storage

Press the gear in the action bar. On a smartphone, it is at the top.

![Display settings for the device and file settings shared across the vault](images/user-guide/settings.png)

### Display and editor on this device

This browser saves line wrapping, line numbers, synced scrolling, and the display modes for Markdown and HTML as soon as you change them.

You can choose fonts for each place.

| Place | Fonts to choose from | Default |
| --- | --- | --- |
| Screen, body of the Markdown preview | Noto Sans JP, BIZ UDPGothic, BIZ UDPMincho, Noto Serif JP | Noto Sans JP |
| Editor, code blocks, inline code, shortcuts | NOTONOTO, UDEV Gothic NF (both monospaced) | NOTONOTO |

Slate downloads about 30.5 MiB of bundled fonts the first time, and they also work offline. In supported desktop browsers, you can choose fonts on the device with **ローカルフォントを読み込む** (Load local fonts). In other browsers, use **フォント名を入力…** (Enter font name…). Slate shows a fallback font for fonts that are unavailable and for characters that a font lacks. The font list and settings stay only in this browser. **フォントを標準に戻す** (Reset fonts to default) restores the initial values.

### Files and links

These settings apply to all devices that use the same vault. You can change the attachment folder, automatic link updates on move, and the warning size and editing limit for large text. After you change them, press **保存** (Save). A change to the attachment folder applies from the next attachment. If the server does not respond, try again after you connect. If you closed the settings, reopen them to check the current values.

Check the exclusion rules under **同期対象外のファイル名** (File names excluded from sync). As a rule, Slate also syncs hidden files such as `.git` and `.obsidian`. For the exceptions, see the [list of excluded names](feature-reference.md#file-operations-and-attachments).

### Storage protection and capacity

![Device usage, online-only files, and storage protection](images/user-guide/storage.png)

The usage and capacity are estimates of the space this site uses in the browser. **オンライン限定ファイル** (Online-only files) shows the files whose originals are not on the device, with the reasons.

**保存の保護をリクエスト** (Request storage protection) asks the browser to protect the site data from automatic deletion when space runs low. The browser may decide automatically without asking you. You can check in the settings whether it granted the request. If you clear the site data yourself, you also lose unsynced edits.
If the browser does not grant the request, check the permissions for this site in the browser. Use Slate in a normal window over HTTPS or localhost. If the origin you connect to changes, the storage area on the device changes too, so finish syncing before you switch.

### Erase device data

**この端末の Vault データを消去** (Erase vault data on this device) erases the following data from this browser.

- Copies of the vault, and device settings for the vault
- Drafts, pending operations, conflicts, and recovery records
- Shared files not yet attached

You also lose unsynced content, and you cannot undo this. Close other Slate tabs and check what will be erased before you run it.

The files, history, and trash on the server remain, as does the app data for offline startup. To copy files to the device again, choose **同期を再開** (Resume syncing).

## Activity, diagnostics, and app updates

Open activity with the waveform button in the action bar. It shows the operation history 100 items at a time, newest first. In **記録の詳細** (Record details), you can read the operation ID, the resulting revision, and more. Filter with **実行元** (Source) and **操作種別** (Operation type), and go to the next page with **古い記録** (Older records). **最新の記録を表示** (Show latest records) reloads while keeping the filters. While connected, you can also read it at `/activity`. To restore body text, use change history.

**診断情報** (Diagnostics) in the right pane shows the path, reason, and remedy for each problem. Fix the problem and choose **再確認** (Check again). While Slate cannot get the latest diagnostics, it shows the previous results.

When a notice of a new version appears, choose **更新を適用** (Apply update). Slate saves your latest edits on the device before it updates, so you can apply the update even with unsynced edits or conflicts. Editing pauses during preparation. If saving to the device or updating fails, check the reason shown and try again with the same button.

If you see **端末のファイルを読み取るにはアプリの更新が必要です。** (The app must be updated to read the files on this device.), choose **再試行** (Retry). You can apply an update that is already downloaded even while offline. If the update is not downloaded yet, restore the connection and then try again.

If you see **別の Slate タブを閉じてから再試行してください。** (Close other Slate tabs, then try again.) after an update, a Slate tab with the old version is open. Close the other Slate tabs and the installed app, then choose **再試行** (Retry). You do not lose unsynced edits on the device when this message appears.

**If an old version shows "保留中の編集を同期してから適用できます" (You can apply this after syncing pending edits)**

1. For a document that shows **下書き保存エラー** (Draft save error) or **容量エラー** (Storage error), copy the latest full text to a separate file on the device before you close it.
2. Keep the browser running, close all Slate tabs and the installed app, and open Slate again. It carries over unsynced edits and conflicts already saved on the device.
3. If the same notice appears again, an intermediate version was applied first. Repeat from step 1, and put any text you need back into the reopened document from your copy.

## PWA, OS sharing, and MCP

You can open Slate as a PWA by installing it or adding it to the home screen in a supported browser. If Slate appears as a file sharing target in the OS, you can share files to it. Choose the document to attach them to, and press **この文書の末尾に添付** (Attach to the end of this document). If the file does not arrive, save the original on the device and choose it from **添付** (Attach) in the document.

MCP can work only with content that has reached the server. If you want ChatGPT to read edits that exist only on a device, finish syncing them first. For the tools and how to connect, see the [MCP reference](mcp-reference.md) and the [ChatGPT connection guide](chatgpt-private-mcp.md).

## Shortcut quick reference

Press `?` outside an input field, or open **ショートカット一覧** (Shortcut list) in the command palette.

| Key | Action |
| --- | --- |
| `Ctrl/Cmd+S` / `Ctrl/Cmd+Z` | Save the document / undo editor input |
| `Ctrl/Cmd+B` / `Ctrl/Cmd+I` | Bold / italic |
| `Ctrl/Cmd+X` / `Ctrl/Cmd+C` / `Ctrl/Cmd+V` | Cut / copy / paste in the body or the list |
| `Ctrl/Cmd+Shift+V` / `Ctrl/Cmd+Alt+V` | Paste a link with its title / paste a link card |
| `Alt+Shift+O` / `Alt+Shift+F` / `Alt+Shift+P` | Quick open / full-text search / command palette |
| `Alt+Shift+N` / `Alt+Shift+E` / `Alt+Shift+W` | New note / switch between edit and preview / close the current tab |
| `Alt+Shift+K` / `Alt+Shift+M` | Insert a link / table |
| `Alt+Shift+H` / `Alt+Shift+X` | Highlight / strikethrough |

## Troubleshooting

| Situation | Where to check |
| --- | --- |
| Not in the search results | **検索対象パス** (Search path), **現在のファイルだけ** (Current file only), **正規表現（RE2）** (Regular expression (RE2)), and whether Slate is searching only the device |
| Not in the list | Hidden file display, folder expansion, trash |
| Cannot open offline | **オンライン限定ファイル** (Online-only files) in the settings |
| Saving stops | The document's save status, the details of the whole-vault sync, and conflict or recovery notices |
| Links broke after a move | Rescan and repair in **リンク関係** (Link relationships) in the right pane |
| Cannot edit a property | The line and column of the YAML error, a mismatch with the vault-wide type, or a read-only value |
| Changing, backing up, or restoring the vault | [Server configuration and operations](server-operations.md) |
