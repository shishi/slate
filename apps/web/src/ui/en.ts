import type { Messages } from "./messages";

function count(value: number, one: string, many = `${one}s`): string {
  return `${value} ${value === 1 ? one : many}`;
}

const list = (values: string[]) => values.join(", ");
const folder = (path: string) => path || "the vault root";

export const en: Messages = {
  commands: {
    editor: (label) => `Editor: ${label}`,
    files: (label) => `Files: ${label}`,
    viewer: (label) => `Viewer: ${label}`,
    openSettings: "Open settings",
    openLanguage: "Open language settings",
    openActivity: "Open activity",
    syncStatus: "Show sync status",
    diagnostics: "Show diagnostics",
    showToc: "Show the outline",
    showOrphans: "Show unreferenced files",
    showHistory: "Open change history",
    showProperties: "Open document properties",
    showLinks: "Show link relationships",
    runHtml: "Run current HTML",
    scrollSync: "Toggle scroll syncing",
    lineWrapping: "Toggle editor line wrapping",
    lineNumbers: "Toggle editor line numbers",
    downloadDocument: "Download current file",
    repairLinks: "Find link repair candidates",
    conflict: "Show conflict resolution for the current file",
    recovery: "Show recovery candidates for unsynced edits",
    persistence: "Open storage protection settings",
    eraseLocal: "Open the screen to erase data on this device",
  },
  common: {
    close: "Close",
    cancel: "Cancel",
    save: "Save",
    saving: "Saving…",
    source: "Edit",
    safePreview: "Preview",
    splitPreview: "Split view",
    unavailable: "Unavailable",
    bytes: "bytes",
    download: "Download",
    downloadFailed:
      "The file could not be downloaded. Check the connection and save status.",
    unknown: "Unknown",
    closeLabel: (label) => `Close ${label}`,
    list,
    parenthesized: (text) => ` (${text})`,
    sentences: (sentences) => sentences.join(" "),
  },
  shortcuts: {
    title: "Shortcut list",
    basic: "Basic editing",
    app: "Slate commands",
    table: "In Markdown tables",
    undo: "Undo typing",
    indent: "Indent or outdent (moves between cells in a table)",
    leaveEditor: "Move from the text editor to the next control",
    nextCell: "Move to the next cell",
    previousCell: "Move to the previous cell",
    modifiers:
      "Ctrl/Cmd is Ctrl on Windows and Linux, and Command (⌘) on macOS. Alt is Option on macOS.",
    help: "Press ? outside a text field to open this list. Press Esc or the close button to go back.",
  },
  settings: {
    textWarningMiB: "Large text warning threshold (MiB)",
    textMaxMiB: "Text editing limit (MiB)",
    title: "Settings",
    eraseTitle: "Erase data on this device",
    eraseLocal:
      "This erases the vault copy, drafts, pending operations, conflicts, recovery records, device settings for the vault, and unattached shared files that this browser keeps for this site. Unsynced content is lost, and you cannot undo this.",
    eraseServer:
      "This does not erase the vault, history, trash, or settings on the server, or data in other browsers, profiles, or devices. You cannot remotely erase the copy on an offline device.",
    eraseRequests:
      "Erasing sends no new changes to the server. Requests that were already sent cannot be canceled. The app files for offline startup remain.",
    erase: "Erase",
    languageTitle: "Language (表示言語)",
    languageBrowser: "Match the browser",
    languageHelp:
      "Slate reloads the page to switch languages. Unsynced edits stay on this device. With “Match the browser”, Slate uses Japanese or English, whichever comes first in the browser's language settings, and English if neither is listed.",
    languageBusy:
      "The language was not changed because an attachment is being prepared or an update is being applied. Try again when it has finished.",
    languageFailed:
      "The language was not changed because Slate could not confirm that your edits are saved on this device. Your edits are still here. Try again.",
    languageOffline:
      "The language was not changed because the page cannot be reloaded. Connect to the server, then try again.",
    languageUnsaved:
      "The language was not changed because “Files and links” has unsaved changes. Save them or restore the previous values, then try again.",
    languageStorageFailed:
      "The language was not changed because the browser could not save the setting. Allow this site to store data in the browser, then try again.",
    deviceScope:
      "Changes take effect immediately and are saved in this browser.",
    sharedScope:
      "These settings apply to all devices. Select “Save” after you change them.",
    deviceTitle: "Display and editor on this device",
    fontsTitle: "Fonts",
    uiFont: "Interface font",
    textFont: "Text font",
    codeFont: "Code font",
    uiFontName: "Interface font name",
    textFontName: "Text font name",
    codeFontName: "Code font name",
    bundledFonts: "Bundled fonts",
    localFonts: "Local fonts",
    loadLocalFonts: "Load local fonts",
    loadingLocalFonts: "Loading fonts…",
    localFontsHelp:
      "To use the fonts on this device, allow access if the browser asks. The list is not sent to the server.",
    localFontsUnavailable:
      "The fonts on this device cannot be listed here. Choose a bundled font or enter a font name.",
    localFontsFailed:
      "The fonts on this device could not be listed. Check that this site may access fonts, or enter a font name.",
    localFontsLoaded: (total) =>
      `Loaded ${count(total, "local font family", "local font families")}.`,
    customFont: "Enter font name…",
    fontHelp:
      "The text font applies to Markdown previews. The code font applies to the editor and code blocks. If a font is unavailable or lacks a character, the browser uses another font.",
    defaultFont: (family) => `Default (${family})`,
    resetFonts: "Reset fonts to default",
    lineWrapping: "Wrap long lines",
    lineNumbers: "Show line numbers",
    scrollSync: "Sync scrolling between the editor and preview",
    collapseExplorer: "Collapse the file list",
    collapseRightPane: "Collapse the right pane",
    markdownMode: "Markdown view mode",
    htmlMode: "HTML view mode",
    storageTitle: "Storage on this device",
    storageScope:
      "Usage and capacity are estimates for all browser storage of this site. They are not the vault's usage on the server.",
    persistenceTitle: "Protection for offline data",
    persistenceDescription:
      "This stops the browser from deleting the data automatically when the device runs low on space.",
    persistenceRequest: "Request storage protection",
    persistenceRequesting: "Requesting…",
    persistenceHelp:
      "Select the button, and allow the request if the browser asks. Some browsers decide without asking.",
    persistenceNeedsHttps:
      "Storage protection cannot be requested over this HTTP connection. Set up HTTPS on the server, then open Slate at the HTTPS URL. Each URL has its own storage, so sync unsynced edits before you switch.",
    persistenceUnsupported:
      "This browser cannot request storage protection. Open Slate in a regular window of a supported browser.",
    persistenceSuccess: "Storage protection was granted.",
    persistenceRejected:
      "The browser did not grant the request this time. If you declined it, review this site's permissions. If the browser decided by itself, Slate cannot force it. Sync unsynced edits while you are connected.",
    persistenceFailed:
      "Storage protection could not be requested. Allow this site to store data in the browser, then try again.",
    persistenceWarning:
      "Even with protection, data is lost if you delete the site data in the browser. It does not replace a backup.",
    usage: "Usage:",
    capacity: "Capacity:",
    persistence: "Storage protection:",
    persistenceUnknown: "Cannot be checked",
    persistenceGranted: "Granted",
    persistenceDenied: "Not granted",
    onlineOnly: "Online-only files",
    noOnlineOnly: "There are no online-only files.",
    excludedOld: "An old, unused copy was removed to free up space",
    excludedInitial: "Not enough space during the first copy",
    exclusionUnknown: "No reason recorded",
    storageLoading: "Loading storage information for this device.",
    storageUnavailable: "Storage information for this device is unavailable.",
    storageFailed:
      "Storage information for this device could not be loaded. Refresh to try again.",
    refresh: "Refresh",
    eraseVault: "Erase vault data on this device",
    eraseUnavailable:
      "This browser cannot guarantee a safe erase while several tabs are open, so you cannot erase data from the app.",
    sharedTitle: "Files and links",
    textLimitsTitle: "Large text files",
    excludedEntriesTitle: "File names excluded from sync",
    excludedEntries:
      "Slate does not sync .DS_Store, Thumbs.db, files ending in .swp or ~, files starting with .slate-tmp-, or files waiting for deletion over SMB (for example, .__smb0006). It syncs other hidden files, such as .obsidian and .git.",
    autoUpdateLinks: "Update links automatically on rename or move",
    linkUpdateDescription:
      "When you confirm a rename or move, Slate also updates Markdown and wiki links. When this is off, Slate leaves the linking files unchanged. You can repair links by hand at any time after an external move.",
    assetDirectory: "Attachment folder",
    assetDescription:
      "Enter a path relative to the vault (for example, media/images). Existing attachments are not moved.",
    assetFoldersTitle: "Folders treated as assets",
    assetFoldersButton: (total) => `Folders treated as assets (${total})`,
    currentAssetDirectory: "Current attachment folder",
    assetFoldersDescription:
      "This list keeps the default _assets folder and every attachment folder you have set. Slate checks everything under these folders for unreferenced files. Quick open leaves them out when “Include attachments” is off.",
    loading: "Loading settings.",
    loadFailed:
      "Settings could not be loaded. Check the connection, then open them again.",
    saved: "Settings saved.",
    saveFailed:
      "Settings could not be saved. Check the connection and attachment folder.",
    saveUnconfirmed:
      "Slate could not confirm that the settings were saved. Your input is still here. When the connection returns, try again with the same values.",
  },
  app: {
    activity: "Activity",
    activityRecords: "Operation records",
    workspaceWelcome: "Workspace",
    editLargeText: "Edit large text",
    invalidPathSuggestion: (path) =>
      `Change characters that are not allowed, trailing spaces or periods, and reserved names. Suggestion: ${path}`,
    occupiedPathSuggestion: (path) =>
      `An item with the same name exists. Suggestion: ${path}`,
    copyQueued:
      "The copy is kept on this device. It will sync when you reconnect.",
    moveQueued:
      "The move is kept on this device. It will sync when you reconnect.",
    moveRejected:
      "The move cannot be synced because the source, the destination, or a linking file changed. The content on this device is kept.",
    moveRecoveryTitle: "Recover from a move conflict",
    moveRecoveryDescription:
      "Slate copies the content from before the pending move to “before”, this device's copy to “local”, and unsent saves, drafts, and conflicts to “pending”. After the copy finishes, it clears the pending move and loads the current state from the server. It does not overwrite existing files on the server.",
    moveRecoveryPath: "Recovery folder name (directly under the vault)",
    recoverMove: "Save recovery copies and resolve the conflict",
    recoveringMove: "Saving recovery copies",
    moveRecoveryFailed:
      "The recovery copies could not be completed. The content on this device and the pending move are kept. Check the connection and recovery folder, then run the same operation again.",
    moveRecoveryRefreshFailed:
      "The recovery copies were saved, but the current state could not be loaded from the server. Refresh the list after you reconnect.",
    moveRecovered: (path) =>
      `Saved the content on this device to ${path} and cleared the pending move.`,
    moveUnavailable:
      "To move items offline, this device must hold all the content in them, the destination folder, and the server settings. If link updates are on, it must also hold every Markdown file in the vault.",
    copiedItems: (total) => `Duplicated ${count(total, "item")}.`,
    copyRejected:
      "The copy is on hold because an item with the same name exists at the destination. The saved local version is kept.",
    copyRejectedUndo:
      "You can cancel the pending copy if you have not edited it.",
    copyUnavailable:
      "To duplicate items offline, this device must hold the content and type of every file in them, the link information, and the destination folder.",
    copyConflictHelp:
      "Syncing stopped because the copy conflicts with an item at the destination. Both versions are kept. You can download the local version and upload it under another name.",
    moveItems: (total) => `Move ${count(total, "item")}`,
    confirmTrashItems: (total) =>
      `Confirm moving ${count(total, "item")} to the trash`,
    rejectedTrash: (paths, conflict) =>
      `The move to the trash was stopped because the server no longer matches the versions you confirmed: ${list(paths)}. ${
        conflict
          ? "Open the files in conflict and choose a version, then move the items to the trash again."
          : "Check the updated list, then move the items to the trash again."
      }`,
    trashedItems: (total) => `Moved ${count(total, "item")} to the trash.`,
    uploadTarget: (parent, total) =>
      `${count(total, "file")} in ${folder(parent)}`,
    uploadedFiles: (parent, total) =>
      `Uploaded ${count(total, "file")} to ${folder(parent)}.`,
    batchExplorerFailed: (action) =>
      `${action}: completed, but the file list could not be updated. Check the connection, then reload.`,
    batchInvalidYaml: (action) =>
      `${action}: completed. Managed timestamps were not updated in files with invalid YAML.`,
    batchEditsRetained: (action) =>
      `${action}: completed. Edits you made meanwhile are kept. Check the current content.`,
    batchRefreshFailed: (action) =>
      `${action}: completed, but the current content could not be loaded again. Reopen the file.`,
    clipboardReady: (paths, action) => `${action}: ${list(paths)}.`,
    copiedText: (text) => `Copied ${text}.`,
    downloadStarted: (path) => `Started downloading ${path}.`,
    downloadsStarted: (total) =>
      `Started downloading ${count(total, "selected item")} as a ZIP file.`,
    undoBusy: (action) =>
      `${action}: could not be undone because a file operation is running.`,
    undoPending: (action) =>
      `${action}: could not be undone because there are unresolved edits.`,
    undoSaveFailed: (action) =>
      `${action}: could not be undone because your edits could not be saved.`,
    undoAttachmentsBusy: (action) =>
      `${action}: could not be undone because attachments are being processed.`,
    undoPartialRefreshed: (action) =>
      `${action}: only partly undone. The file list is updated, so check the items there.`,
    undoPartialRefreshFailed: (action) =>
      `${action}: only partly undone. The file list could not be updated, so reload and check the items.`,
    undoFailed: (action) =>
      `${action}: could not be undone. Check whether the items changed after the operation.`,
    pasted: (paths, parent, action) =>
      `${action}: ${list(paths)} → ${folder(parent)}.`,
    partialRefreshed: (description) =>
      `${description} The file list is updated, so check the items there.`,
    partialRefreshFailed: (description) =>
      `${description} The file list could not be updated either.`,
    moved: (source, destination) => `Moved ${source} to ${destination}.`,
    destinationOccupied: (path) => `${path} already exists.`,
    movedItems: (total, parent) =>
      `Moved ${count(total, "item")} to ${folder(parent)}.`,
    trashItemsQueued: (total) =>
      `Moving ${count(total, "item")} to the trash is kept on this device. You can undo it until it is sent. It will sync when you reconnect.`,
    recovered: (path) => `Applied the recovered content to ${path}.`,
    uploadsQueued: (total) =>
      `${count(total, "file is", "files are")} kept on this device and will be uploaded when you reconnect.`,
    attachmentsPending:
      "The attachments are kept on this device. If you stay on this editing screen, links are inserted once the destination is confirmed. If you leave it, you can attach the files from the sync details.",
    attachmentsReady:
      "The upload is complete. You can attach the files to the end of the current document from the sync details.",
    attachmentsFailed: (total) =>
      `${count(total, "file")} could not be attached.`,
    attached: (total) => `Attached ${count(total, "file")}.`,
    restored: (path) => `Restored ${path}.`,
    undoTarget: (action) => `Can be undone: ${action} — `,
    operationNotice: "Operation notice",
    operationProcessing: "Processing…",
    closeOperationNotice: "Close operation notice",
    undoHelp:
      "Undo may not be possible if the items changed or an item with the same name is in the original location.",
    recoveryLabel: (path) => `Edits from before the move: ${path}`,
    originalPath: "Original path: ",
    tabActions: (path) => `Tab actions for ${path}`,
    tabMenu: "Tab actions",
    closeFile: (label) => `Close ${label}`,
    orphanLabel: (total) => `Unreferenced files ${total}`,
    orphanCount: (total) => `Unreferenced files ${total}`,
    updateLinks: (total) => `Updates ${count(total, "link")}`,
    linkOccurrences: (total) => ` (${total})`,
    executeTrashItems: (total) => `Move ${count(total, "item")} to the trash`,
    create: "Create",
    copyBatch: "Copy several items",
    upload: "Upload",
    trashAction: "Move to trash",
    trashBatch: "Move several items to trash",
    replaceBatch: "Replace in several files",
    convertBatch: "Convert properties in several files",
    repairBatch: "Repair several links",
    restore: "Restore",
    confirmTrash: "Confirm moving to the trash",
    largeFile: "This file is large. Editing may be slow.",
    readOnlyLarge: "This file is too large to edit, so it is read-only.",
    unsupportedEditing: "The text of this file type cannot be edited.",
    loadReferencesFailed: "Link relationships could not be loaded.",
    loadVaultFailed: "The vault could not be loaded.",
    scanStatusFailed: "The scan status could not be checked.",
    refreshScanFailed: "The scan status could not be updated.",
    scanRecoveryHelp:
      "The latest check results for files and links are unavailable. Check the connection, then select “Check status again”. If this continues, check that the server is running.",
    retryScanStatus: "Check status again",
    checkingScanStatus: "Checking status…",
    trashConflictRefreshFailed:
      "The list could not be updated after the trash conflict.",
    trashed: "Moved to the trash.",
    unconfirmedOperationCompleted:
      "The operation with the unconfirmed result has completed.",
    trashAlreadyRemoved:
      "The item is no longer on the server, so it was removed from the list.",
    ownershipOperationBusy:
      "Editing could not be handed over because a file operation is running.",
    ownershipConflict: "Resolve the conflict before you hand over editing.",
    noOwnership: "This tab cannot edit the file.",
    operationBusy: "Wait until the file operation finishes.",
    operationOffline: "You cannot change files with this operation offline.",
    operationPending:
      "Save your edits and resolve conflicts before you run this operation.",
    operationRefreshFailed:
      "The server completed the operation, but the current content could not be loaded again. Reopen the file.",
    operationEditsRetained:
      "The server completed the operation. Edits you made meanwhile are kept. Check the current content.",
    referencesPending:
      "Link relationships cannot be updated because there are unresolved edits.",
    referencesSaveFailed:
      "Link relationships cannot be updated because the file you are editing could not be saved.",
    refreshReferencesFailed: "Link relationships could not be updated.",
    switchAttachmentsBusy:
      "Slate did not switch files because attachments are being processed.",
    switchPending:
      "Slate did not switch files because there are unresolved edits.",
    readFileFailed: "The file could not be loaded.",
    readServerFailed:
      "The latest version could not be retrieved from the server.",
    conflictAgain:
      "There is another conflict. Retrieving the latest version from the server.",
    conflictSelectionChanged:
      "The content to resolve has changed. Check the latest content, then choose again.",
    saveLocalFailed: "The local version could not be saved.",
    resolveFailed: "The conflict could not be resolved. Choose again.",
    orphanPending:
      "The check for unreferenced files was stopped because there are unresolved edits.",
    orphanSaveFailed:
      "The check for unreferenced files was stopped because the file you are editing could not be saved.",
    orphanUnreadable:
      "Slate could not confirm whether the file is unreferenced because some linking files cannot be read.",
    orphanReferenced:
      "The move to the trash was stopped because the latest scan found a reference.",
    orphanScanFailed:
      "The move to the trash was stopped because the latest references could not be checked.",
    cutDone: "Cut",
    copyDone: "Copied",
    clipboardFailed: "Could not copy to the clipboard.",
    moveAttachmentsBusy:
      "The move was stopped because attachments are being processed.",
    movePending: "The move was stopped because there are unresolved edits.",
    moveSaveFailed:
      "The move was stopped because your edits could not be saved.",
    moveRefreshFailed:
      "The move is complete, but the updated file could not be loaded again.",
    fileOperation: "File operation",
    move: "Move",
    moving: "Moving…",
    copying: "Copying…",
    uploading: "Uploading…",
    undoneFile: "The file operation was undone.",
    undoFileRefreshFailed:
      "The file operation was undone, but the file list could not be updated.",
    undoBatchMoveRefreshFailed:
      "The move of several items was undone, but the restored files could not be loaded again.",
    undoMoveRefreshFailed:
      "The move was undone, but the restored file could not be loaded again.",
    undoneMove: "The move was undone.",
    refreshExplorerFailed: "The file list could not be updated.",
    moveBatch: "Move several items",
    batchMoveAttachmentsBusy:
      "The items were not moved because attachments are being processed.",
    batchMovePending:
      "The items were not moved because there are unresolved edits.",
    batchMoveSaveFailed:
      "The items were not moved because your edits could not be saved.",
    batchMoveRefreshFailed:
      "The items were moved, but the file you are editing could not be loaded again.",
    copyAttachmentsBusy:
      "The copy was stopped because attachments are being processed.",
    copyPending: "The copy was stopped because there are unresolved edits.",
    copySaveFailed:
      "The copy was stopped because your edits could not be saved.",
    batchCopyAttachmentsBusy:
      "The items were not copied because attachments are being processed.",
    batchCopyPending:
      "The items were not copied because there are unresolved edits.",
    batchCopySaveFailed:
      "The items were not copied because your edits could not be saved.",
    copySourceMissing: "The item to copy was not found.",
    pasteIntoSelf: "You cannot paste a folder into itself.",
    pasteSamePath:
      "Nothing was moved because the item is already in that location.",
    pasteOccupied:
      "An item with the same name exists where you are trying to paste.",
    batchMovePartial:
      "Only some of the items were moved, and the change could not be undone.",
    batchCopyPartial:
      "Only some of the items were copied, and the change could not be undone.",
    pasteFailed: "The paste could not be completed.",
    moveExpired: "The confirmation for the move has expired. Confirm it again.",
    moveChanged: "The details of the move have changed. Confirm it again.",
    moveLocalPending:
      "The move was stopped because there are unresolved local edits.",
    batchMovePartialRefreshed:
      "Only some of the items were moved, and the change could not be undone. The file list is updated, so check the items there.",
    batchTrashPartialRefreshed:
      "Only some of the items were moved to the trash, and they could not be put back. Check the file list and the trash.",
    recoveryUnconfirmed:
      "Slate could not confirm the result of the restore. The original content is kept on this device. Try again with the same destination to check the result.",
    operationPartiallyCompleted:
      "Some changes are complete. Check the sync details and the list.",
    operationRefreshPending:
      "The server completed the operation. The latest view appears automatically. You can keep working.",
    operationUnconfirmed:
      "Slate could not confirm the result of the operation. The request is kept on this device. Retry sending it from the sync details to check.",
    scanUnconfirmed:
      "Slate could not confirm that the scan started. You can keep using the lists you already have. Run the scan again if needed after the connection returns.",
    operationFailed: "The operation could not be completed.",
    fileCreatedLocally: (path) =>
      `Created “${path}” on this device. It is waiting to sync to the server.`,
    directoryCreatedOffline:
      "The folder was created on this device. It will sync when you reconnect.",
    batchMoveNamesCollide:
      "The items cannot be moved there together because some have the same name.",
    alreadyMoved: "The selected items are already in that folder.",
    trashAttachmentsBusy:
      "The move to the trash was stopped because attachments are being processed.",
    trashPending:
      "The move to the trash was stopped because there are unresolved edits.",
    trashSaveFailed:
      "The move to the trash was stopped because your edits could not be saved.",
    trashQueued:
      "The move to the trash is kept on this device. You can undo it until it is sent. It will sync when you reconnect.",
    batchTrashAttachmentsBusy:
      "The items were not moved to the trash because attachments are being processed.",
    batchTrashPending:
      "The items were not moved to the trash because there are unresolved edits.",
    batchTrashSaveFailed:
      "The items were not moved to the trash because your edits could not be saved.",
    batchTrashPartial:
      "Only some of the items were moved to the trash, and they could not be put back.",
    trashUnsynced:
      "The move to the trash was stopped because the pending content cannot be settled, or there is a conflict or another trash operation.",
    trashRequiresCache:
      "To move items to the trash offline, this device must hold their content. Unsynced new files and edits are settled first. The content that links point to is not moved.",
    recoveryOpen:
      "Open the destination file, and take over editing in this tab.",
    recoveryOwnership:
      "Take over editing in this tab before you recover the content.",
    recoveryFailed:
      "The recovered content could not be applied. Check the path and the connection.",
    recoveryDiscardConfirm:
      "This discards the recovery data kept on this device. You cannot undo this.",
    recoveryDiscarded: "The edits kept for recovery were discarded.",
    recoveryDiscardFailed:
      "The edits kept for recovery could not be discarded.",
    uploadUnavailable: "The file cannot be uploaded.",
    uploadBusy: "The upload was stopped because a file operation is running.",
    uploadPartialRefreshed:
      "Only some of the files were uploaded. The file list is updated, so check the items there.",
    uploadPartialRefreshFailed:
      "Only some of the files were uploaded, and the file list could not be updated. Reload and check the items.",
    uploadFailed: "The file could not be uploaded.",
    closePending: "The tab was not closed because there are unresolved edits.",
    closeSaveFailed:
      "The tab was not closed because your edits could not be saved.",
    quickOpen: "Quick open",
    includeAssets: "Include attachments",
    newNote: "Create new note",
    saveFile: "Save current file",
    deleteFile: "Delete current file",
    togglePreview: "Switch between editing and preview",
    splitView: "Use split view",
    closeTab: "Close current tab",
    closeOtherTabs: "Close other tabs",
    closeRightTabs: "Close tabs to the right",
    closeLeftTabs: "Close tabs to the left",
    closeAllTabs: "Close all tabs",
    unpinTab: "Unpin current tab",
    pinTab: "Pin current tab",
    expandExplorer: "Expand the file list",
    expandRightPane: "Expand the right pane",
    restoreRefreshFailed: "The vault could not be loaded after the restore.",
    attachmentFailed: "The file could not be attached.",
    mobilePanels: "Mobile panels",
    closeRightPane: "Close the right pane",
    openRightPane: "Open the right pane",
    commandPalette: "Command palette",
    searchCommands: "Search commands",
    searchFiles: "Enter a file name or path",
    undoing: "Undoing…",
    undoFile: "Undo file operation",
    undoMove: "Undo move",
    recoveryPreview: "Preview of the recovered content",
    closeRecovery: "Close the recovered content",
    showRecovery: "Show all recovered content",
    openTrash: "Open trash",
    showFiles: "Show files",
    explorerUpload: "Upload files to the file list",
    resizeExplorer: "Resize the file list",
    openFiles: "Open files",
    unpin: "Unpin",
    pin: "Pin",
    pinned: "Pinned",
    unpinBeforeClose: "Unpin the tab before you close it.",
    recentClosedFiles: "Recently closed files",
    selectFile: "Select a file",
    displayMode: "View mode",
    scrollSync: "Sync scrolling",
    scrollSyncHelp:
      "Sync scrolling between the editor and preview in split view",
    ownershipHandingOver: "Saving and handing over editing.",
    ownershipRefreshing: "Retrieving the latest edits.",
    ownershipOtherTab:
      "Another tab is editing this file. This tab is read-only.",
    trashConflictHelp:
      "The move to the trash was stopped. The original local version is kept, along with the server version if it could be retrieved. Check the content, then move it to the trash again.",
    uploadConflictHelp:
      "The upload of several files was stopped. The local versions are kept. You can download them and upload them under other names.",
    deletedConflictHelp:
      "Your edits to the deleted file are kept on this device. You can restore them to the original path or another path. Files with the same name are not overwritten. Restoring needs a connection.",
    deletedRecoveryPath: "Restore to path",
    restoreDeletedEdits: "Restore edits",
    discardDeletedEdits: "Discard edits",
    deletedEditsDiscarded: "The edits kept on this device were discarded.",
    deletedDiscardFailed: "The edits could not be discarded. Try again.",
    deletedRecoveryOccupied: "A file exists at that path. Enter another path.",
    deletedRecoveryFailed:
      "The edits could not be restored. They are still kept. Check the connection and the path, then try again.",
    createConflictHelp:
      "Creating the file was stopped because the server has a file with the same name. You can download the local version and upload it under another name.",
    attachmentConflictHelp:
      "The attachment folder has a file with the same name. Both versions are kept. You can download the local version and upload it under another name.",
    binaryReplacementConflictHelp:
      "The file on the server was changed to a type that cannot be edited. Your edits on this device and the server version are both kept. You can download both. If you use the server version, the file opens in a viewer.",
    textConflictHelp:
      "Your local edits are kept. Check the server version, then choose how to resolve the conflict.",
    resizePreview: "Resize the editor and preview",
    resizeRightPane: "Resize the right pane",
    rightPane: "Right pane",
    documentInfo: "Document information",
    scanFailed: "The scan could not be run.",
    newFilePath: "Path of the new file",
    newDirectoryPath: "Path of the new folder",
    movePath: "Move to path",
    moveDirectory: "Destination folder",
    duplicatePath: "Path of the copy",
    linkImpact: "Links that will be updated",
    executeTrash: "Move to the trash",
    moveWithLinks: "Update links and move",
    openExplorer: "Open the file list",
    recoveryTitle: "Recover edits from before the move",
    recoveryHelp:
      "This content could not be saved automatically. Reapply it to the current file, or copy it to another path.",
    recoveryUploadHelp:
      "The files to upload are kept on this device. Enter a destination path to save the original content there.",
    recoveryRetainedHelp:
      "This operation is kept on this device. You cannot choose where to recover it, so keep this item until you have checked the files you need.",
    recoveryContent: "Recovered content",
    recoveryApply: "Reapply to the current file",
    recoveryCopyPath: "Destination path",
    recoveryCopy: "Copy to the specified destination",
    recoveryDiscardHelp:
      "If you discard this, the recovery data kept on this device is deleted.",
    discard: "Discard",
    loadingTree: "Loading the file list",
    capacityError: "Storage error",
    staleRecovery: "Recover edits",
    draftError: "Draft save error",
    draftSaving: "Saving draft",
    saveStatus: "Save status of the current document",
    unsynced: "Unsynced",
    serverSaveErrorHelp:
      "The draft is kept on this device, but saving to the server failed. Check the connection and the server, then retry saving and syncing.",
    savingUnsynced: "Saving, not synced",
    savedUnsynced: "Saved, not synced",
    savedOnDevice: "Saved on this device, not synced",
    unsyncedHelp:
      "Slate has not confirmed that this is saved on the server. Check the connection, then retry saving and syncing.",
    serverSavedHelp: "Slate has confirmed that this is saved on the server.",
    saveFailureHelp:
      "Copy the text to keep it safe. Check the connection and the free space on this device, then retry saving.",
    staleRecoveryHelp:
      "Edits from before the move are kept. Reopen the file, then choose where to recover them.",
    saveConflictHelp:
      "Open conflict resolution, check the versions that were kept, and choose which one to use.",
    retrySave: "Retry saving and syncing",
    localPending: "Pending locally",
    offline: "Offline",
    loadingFile: "Loading the file",
    editHere: "Edit in this tab",
    ownershipUnsupported:
      "Slate cannot protect edits across several tabs here. Edit each file in only one tab.",
    resolveTitle: "Resolve the save conflict",
    loadingServer: "Retrieving the latest version from the server",
    refreshServer: "Retrieve the server version again",
    selectExplorerFile: "Select a file from the file list.",
    propertiesHelp:
      "Properties appear when you open a Markdown file that can be edited.",
    diagnostics: "Diagnostics",
  },
  status: {
    title: "Diagnostics",
    scan: (completed, total) => `Scan: ${completed} / ${total}`,
    issues: (total) => `Items to check: ${total}`,
    checking: "Checking the scan status",
    offline:
      "Diagnostics need a connection to the server to update. Slate checks again when the connection returns.",
    running: "A scan is running. Items are updated as it goes.",
    idle: "No scan has run yet. Select “Check again” to start one.",
    previousResults: "These are the results from the last time.",
    noIssues: "No problems were found.",
    refresh: "Check again",
    refreshing: "Checking…",
    vault: "Whole vault",
    openFile: "Open file",
    openSource: "Open the editor",
    openProperties: "Open properties",
    openLinks: "Open link relationships",
    issueDetails: {
      invalid_frontmatter: {
        title: "The properties at the top of the document are invalid",
        help: "In the editor, check the properties between the --- lines at the top, and fix the YAML syntax. The original content is kept.",
      },
      missing_timestamp: {
        title: "The created or updated time is missing",
        help: "Open “Preview of managed timestamp repair” in the properties. Check the estimated values and changes before you repair them.",
      },
      broken_wikilink: {
        title: "The target of a wiki link was not found",
        help: "Check the broken link in the link relationships. Then fix the target in the text, or create the missing file.",
      },
      broken_markdown_link: {
        title: "The target of a Markdown link was not found",
        help: "Check the broken link in the link relationships. Then fix the target in the text, or create the missing file.",
      },
      reference_history_unavailable: {
        title: "The history of attachment references cannot be read or written",
        help: "Check the free space and permissions where the server keeps its state, then check again. Some past references may be missing, so check how an attachment is used before you delete it.",
      },
      reference_source_too_complex: {
        title: "The document has too many links to analyze",
        help: "The document has more link delimiters than Slate can analyze. Split the document, then check again. The link relationships of this document are incomplete.",
      },
      reference_source_unreadable: {
        title: "A file that refers to attachments cannot be read as text",
        help: "Check the character encoding and size of the file. Save it in a supported encoding, or split a large document, then check again. Slate does not decide which files are unreferenced until then.",
      },
      symlink_unsupported: {
        title: "A symbolic link cannot be analyzed",
        help: "Slate does not analyze what the link points to. If the file must be analyzed, copy the actual file into the vault, then check again.",
      },
      unsupported_encoding: {
        title: "The character encoding is not supported",
        help: "The original file is kept. Check the encoding in an external editor, save the file as UTF-8, then check again.",
      },
      unsupported_path: {
        title: "The file name has a character that cannot be used",
        help: "Remove the backslash (\\) from the name on the server, then check again. Slate cannot open this path.",
      },
      vault_unavailable: {
        title: "A file or folder cannot be read",
        help: "On the server, check that the item exists, that it can be read, and that the vault is connected. Then check again.",
      },
    },
    unknownIssue: {
      title: "Slate does not recognize this diagnostic item",
      help: "If it remains after you check again, give the administrator the item and the diagnostic code below.",
    },
  },
  sync: {
    synchronize: "Sync the whole vault",
    syncing: "Syncing the whole vault",
    vaultStatus: "Whole vault sync",
    pendingOperation: "Waiting to confirm the operation",
    confirmedOperation: "The operation was confirmed",
    rejectedOperation:
      "The operation was not accepted. Check the item on its screen, then try the operation again.",
    downloadRetainedUpload: "Download the original file",
    retrySending: "Retry sending",
    pendingUpload:
      "Waiting to confirm the upload. The destination is not settled yet.",
    confirmedUpload: "Sent",
    insertUpload: "Attach to the end of the current document",
    partial:
      "Some files could not be retrieved. Select the sync button to try again.",
    unavailableFiles: "Files that could not be retrieved",
    failed: "Syncing failed. Check the connection, then try again.",
    conflict: (path) => `Sync conflict: ${path}`,
    local: "Local version",
    server: "Server version",
    bytes: (size) => `${size ?? ""} bytes`,
    serverDeleted: "Deleted on the server",
    downloadLocal: "Download the local version",
    downloadEdits: "Download the edits",
    keepLocal: "Keep the local version",
    downloadServer: "Download the server version",
    useServer: "Use the server version",
    updateTitle: "App update",
    updateAvailable: "An update is available.",
    updatePending:
      "Slate saves pending edits and operations on this device before it updates.",
    updateApplying: "Saving your edits on this device and applying the update.",
    updateAttachmentBusy:
      "An attachment is being prepared. Update when it is ready.",
    updateSaveFailed:
      "Slate did not update because it could not confirm that your edits are saved on this device. Your edits are still here. Try again.",
    updateUnavailable:
      "Slate could not find the update to apply. Your edits are kept. Try again.",
    updateFailed:
      "Slate could not confirm that the update was applied. Your edits are kept. Try again.",
    applyUpdate: "Apply update",
    resumeBusy:
      "Another Slate tab is busy. Resume syncing when it has finished.",
    resumeFailed: "Syncing could not be resumed. Try again.",
    erased: "The vault data on this device was erased",
    erasedHelp:
      "The data on the server and other devices remains. Slate does not copy the vault to this device until you resume syncing.",
    resume: "Resume syncing",
    preparingErase: "Preparing to erase the data on this device.",
    eraseBlocked:
      "Another Slate tab is open. The data on this device was not erased. Close the other tabs, then try again.",
    eraseFailed:
      "Erasing the data on this device is not complete. Try erasing it again.",
    retryErase: "Try erasing again",
    contentReaderUpdate:
      "The app must be updated to read the files on this device. Select “Retry” to apply the update.",
    initializationBlocked: "Close other Slate tabs, then try again.",
    initializationFailed: "Local data could not be prepared. Try again.",
    initializationStorageFull:
      "Moving the data to the new format stopped because this device does not have enough free space. The data is still on this device. Free up space, then try again.",
    retry: "Retry",
    initializing: "Preparing local data",
  },
  properties: {
    title: "Properties",
    types: {
      text: "Text",
      number: "Number",
      boolean: "True or false",
      date: "Date",
      datetime: "Date and time",
      link: "Internal link",
      list: "List",
    },
    invalidYaml: (line, column) =>
      `The YAML is invalid at line ${line}, column ${column}. Fix it in the text.`,
    managedError:
      "created_at and updated_at are managed automatically, so you cannot change them.",
    duplicateError: "A property with the same name already exists.",
    unsupportedError:
      "Nothing was changed because the type of the value could not be kept.",
    staleError:
      "The properties have been updated. Check the current value, then try again.",
    missingError: "The property was not found.",
    serializationError:
      "The YAML could not be written back safely. The text was not changed.",
    invalidName:
      "Enter a property name that is not empty and has no line breaks.",
    selectKind: "Select a type",
    item: (index) => `Item ${index}`,
    deleteItem: (index) => `Delete item ${index}`,
    addItemKind: "Type of the item to add",
    addItemValue: "Value of the item to add",
    addItem: "Add item",
    property: (key) => `Property ${key}`,
    name: "Property name",
    rename: "Rename property",
    remove: "Delete property",
    managed: "Managed automatically, read-only",
    timestamps: "Managed timestamps",
    timestampLabels: { created_at: "Created", updated_at: "Updated" },
    timestampMissing: "Not set",
    timestampInvalid: "The date and time are invalid",
    timestampInvalidYaml: "The YAML is invalid",
    sharedType: "Vault-wide type",
    inferType: "Infer from the value in the file",
    unsupportedYaml: "Unsupported YAML",
    mismatch: (actual, declared) =>
      `The types do not match. The value is ${actual}, and the vault-wide type is ${declared}. The value is kept and is read-only until you convert it.`,
    previewConversion: "Preview value conversion",
    readOnlyYaml: "Read-only YAML",
    value: "Value",
    loadTypesFailed:
      "Vault-wide types could not be retrieved. You can set types after you reconnect.",
    savedType:
      "The vault-wide type was saved. Values in documents are not converted automatically.",
    saveTypeFailed:
      "The vault-wide type could not be saved. Check the connection.",
    saveTypeUnconfirmed:
      "Slate could not confirm that the vault-wide type was saved. When the connection returns, check the current type and set it again if needed.",
    repairPreviewFailed: (error) =>
      `The repair preview could not be retrieved. Check the connection, then preview again. (Code: ${error})`,
    repaired:
      "The managed timestamps were repaired. You can undo this from the history.",
    repairFailed: (error) =>
      `The managed timestamps could not be repaired. Start again from the preview. (Code: ${error})`,
    finiteNumber: "Enter a finite number.",
    missingManaged: (keys) =>
      `${keys.join(" and ")} ${keys.length === 1 ? "is" : "are"} not set. Slate records the updated time when you edit, and estimates a missing created time when it saves online.`,
    previewRepair: "Preview of managed timestamp repair",
    repairTitle: "Repair managed timestamps",
    estimates: "Estimated managed timestamps",
    estimateHelp:
      "These values are not guaranteed to be the actual created time. Check where each estimate comes from and the repaired content.",
    estimate: (field) => `${field} (estimate)`,
    birthtime: "File creation time",
    observation: "Earliest recorded time",
    mtime: "File modification time",
    repairedDocument: "Document after the repair",
    confirmRepair: "Repair with the estimates you checked",
    cancelRepair: "Cancel the repair",
    empty: "There are no properties to edit yet.",
    add: "Add property",
    newName: "New property name",
    newKind: "New property type",
    newValue: "New property value",
  },
  conversion: {
    invalidYaml: (path) => `${path}: not converted because the YAML is invalid`,
    unsupported: (path) => `${path}: values that cannot be converted are kept`,
    loadFailed:
      "Values to convert could not be loaded. Check the connection, then open this again.",
    failed:
      "The conversion could not be completed. Check for changed values, unsynced edits, and the connection, then start again from the preview.",
    title: (key) => `Convert the type of ${key}`,
    help: (kind) =>
      `Check the changes for values that can be converted to ${kind} across the vault. Values that cannot be converted are kept. Setting a vault-wide type and converting values are separate operations.`,
    checking: "Checking for values to convert.",
    applying: "Converting values.",
    empty: "There are no values to convert.",
    selectFile: (path) => `Convert ${path}`,
    showDiff: "Show changes",
    fileDiff: (path) => `Conversion changes in ${path}`,
    comparison: "Comparison before and after the conversion",
    comparisonCaption: "Before / after conversion",
    apply: "Convert selected values",
  },
  explorer: {
    hideHidden: "Hide hidden files",
    noSelection: "Select an item in the file list",
    vaultRoot: "Vault root",
    destination: (path) => `Target: ${path}`,
    actions: (label) => `Actions for ${label}`,
    selectedItems: (total) => count(total, "item"),
    cutSelection: "Cut selected items",
    copySelection: "Copy selected items",
    moveSelection: "Move selected items",
    downloadSelection: "Download selected items",
    trashSelection: "Move selected items to trash",
    createFile: "Create file",
    createDirectory: "Create folder",
    upload: "Upload files",
    paste: "Paste",
    renameMove: "Rename or move",
    duplicate: "Duplicate",
    cut: "Cut",
    copy: "Copy",
    copyPath: "Copy path",
    copyLink: "Copy internal link",
    trash: "Move to trash",
    endSelection: "Stop selecting several items",
    startSelection: "Select several items",
    expandAll: "Expand all folders",
    collapseAll: "Collapse all folders",
    showHidden: "Show hidden files",
    sort: "Sort",
    name: "Name",
    files: "File list",
  },
  trash: {
    loadFailed: "The trash could not be loaded.",
    title: "Trash",
    previewTitle: "Content in the trash",
    previewHelp:
      "You can check the content without restoring it. Restore it to edit it.",
    previewFailed:
      "The content could not be loaded. Check the connection and the trash list.",
    emptyDirectory: "This folder is empty.",
    occupied:
      "The original location is in use. Choose another place to restore to.",
    missing: "The item was not found in the trash. Refresh the list.",
    changed:
      "The trash has changed since the list was shown. Refresh the list.",
    failed: (code) =>
      `The operation could not be completed. Check the connection and the server, refresh the list, then try again. (Code: ${code})`,
    count: (total) => count(total, "item"),
    deletedAt: "Deleted",
    refresh: "Refresh",
    loading: "Loading the trash",
    empty: "The trash is empty",
    items: "Items in the trash",
    unknownPath: "The original path is unknown",
    restoreOriginal: "Restore to original location",
    restoreElsewhere: "Restore to another location",
    purge: "Delete permanently",
    destination: "Restore to",
    restoreHere: "Restore here",
    confirmPurge: "Confirm permanent deletion",
    purgeWarning: (name) =>
      `This permanently deletes ${name}. You cannot undo this.`,
    executePurge: "Delete permanently now",
  },
  history: {
    comparison: "Comparison of the history and the current content",
    comparisonCaption: "Selected revision / current content",
    loadFailed:
      "The history could not be retrieved. Check the connection, then refresh.",
    versionFailed: "The content of this revision could not be retrieved.",
    restored: "Restored.",
    undone: "Undone.",
    operationFailed:
      "The history operation failed. Check the current content, then try again.",
    title: "Change history",
    heading: "Change history",
    openFile: "Open a file to see its history.",
    unavailable: "History is unavailable.",
    refresh: "Refresh",
    loading: "Loading the history",
    undo: "Undo last save or restore",
    empty: "No history is kept.",
    contentUnavailable: "Content not kept (cannot be restored)",
    kinds: {
      save: "Save",
      batch_save: "Save several files",
      restore_revision: "Restore an earlier revision",
      create_file: "Create file",
      upload: "Upload",
      batch_upload: "Upload several files",
      batch_duplicate: "Duplicate several items",
      create_directory: "Create folder",
      move: "Move or rename",
      batch_move: "Move or rename several items",
      batch_trash: "Move several items to trash",
      undo: "Undo an operation",
      duplicate: "Duplicate",
      trash: "Move to trash",
      restore: "Restore from trash",
      purge: "Delete permanently from trash",
      external: "Change made outside Slate",
      discard_conflict: "Discard conflict records",
    },
    binary: "Binary",
    binaryInfo: (type, size) =>
      `This revision: ${type} / ${size} bytes (cannot be compared as text)`,
    download: "Download this revision",
    restore: "Restore this revision",
    confirmRestore: "Confirm the restore",
    confirmUndo: "Confirm the undo",
    confirmPath: (path) => `The current content of ${path} `,
    replaceVersion: (revision) =>
      `will be replaced with the selected revision ${revision}.`,
    returnBefore:
      "will go back to what it was before the last save or restore.",
    executeRestore: "Restore now",
    executeUndo: "Undo now",
  },
  references: {
    title: "Link relationships",
    openFile: "Open a file to see its link relationships.",
    noOutgoing: "There are no outgoing links",
    noBacklinks: "There are no backlinks",
    noBroken: "There are no broken links",
    findRepair: "Find repair candidates",
    rescan: "Rescan",
    types: "Link types",
    outgoingLabel: (total) => `Outgoing links ${total}`,
    backlinksLabel: (total) => `Backlinks ${total}`,
    brokenLabel: (total) => `Broken links ${total}`,
    outgoingCount: (total) => `Outgoing links ${total}`,
    backlinksCount: (total) => `Backlinks ${total}`,
    brokenCount: (total) => `Broken links ${total}`,
    occurrences: (total) => count(total, "occurrence"),
    rescanning:
      "A rescan is running. These link relationships are from the last scan.",
    loading: "Loading links.",
    unreadable:
      "The link relationships are incomplete because some linking files cannot be read.",
    scanning:
      "The link relationships are not final because a vault scan is running.",
    incomplete:
      "The link relationships are not final because the vault scan is not complete.",
  },
  repair: {
    title: "Repair broken links",
    help: "Repair references in Markdown, wiki links, HTML, and CSS across the vault. Slate estimates where each file moved by matching content kept in the history. Copies with the same content are also listed, so check the destination and the changes.",
    loadFailed:
      "Repair candidates could not be retrieved. Check the connection, then open this again.",
    previewFailed:
      "The repair changes could not be prepared. The content of a candidate may have changed. Open this again and check.",
    refreshFailed:
      "The server completed the repair, but the content on this device could not be updated. Reload and check the content.",
    failed:
      "The repair could not be completed. Check for changed files, unsynced edits, an expired confirmation, and the connection, then check the candidates again.",
    busy: "Processing.",
    empty: "No repair candidates match the history that is kept.",
    destination: (path) => `Where ${path} moved to`,
    skip: "Do not repair",
    latestMatch: "matches the last content kept",
    historicalMatch: "matches content kept in the past",
    changedMatch: "the histories of both paths match, but it has changed since",
    reference: (path, total) => `${path} (${count(total, "occurrence")})`,
    preview: "Preview repair",
    summary: (files, total, expires) =>
      `${count(total, "occurrence")} in ${count(files, "file")}. This confirmation expires at ${expires} (within 5 minutes).`,
    comparison: "Comparison before and after the repair",
    comparisonCaption: "Before the repair / content to save after you confirm",
    apply: "Repair the links you checked",
  },
  orphans: {
    title: "Unreferenced files",
    scanning: "Scanning",
    help: "These candidates are in the default _assets folder and the attachment folders you have set, including earlier ones. No Markdown, HTML, or CSS file referred to them at the last scan. Slate checks again just before it moves a file to the trash.",
    analyzing: "Checking which files are unreferenced.",
    incomplete:
      "Slate has not decided which files are unreferenced because some linking files cannot be read.",
    empty: "There are no candidates",
    open: (path) => `Open ${path}`,
    currentInfo: (size) => `No current references, ${size}`,
    pastReferences: (total) => `Past references ${total}`,
    pastReference: (kind, seenAt) => `${kind}, ${seenAt}`,
    unknownHistory: "No known references in the past",
    trash: (path) => `Move ${path} to trash`,
    rechecking: "Checking again",
  },
  editor: {
    undo: "Undo",
    redo: "Redo",
    title: "Text editor",
    heading1: "Heading 1",
    heading2: "Heading 2",
    heading3: "Heading 3",
    heading4: "Heading 4",
    heading5: "Heading 5",
    heading6: "Heading 6",
    blockquote: "Quote",
    bulletList: "Bulleted list",
    orderedList: "Numbered list",
    taskList: "Task list",
    strikethrough: "Strikethrough",
    highlight: "Highlight",
    inlineCode: "Inline code",
    inlineMath: "Inline math",
    callout: "Callout",
    footnote: "Footnote",
    codeBlock: "Code block",
    mathBlock: "Math block",
    mermaid: "Mermaid",
    insertTable: "Insert table",
    tableRows: "Body rows",
    tableColumns: "Columns",
    formatTable: "Format table",
    rowBefore: "Add row above",
    rowAfter: "Add row below",
    deleteRow: "Delete row",
    rowUp: "Move row up",
    rowDown: "Move row down",
    columnBefore: "Add column to the left",
    columnAfter: "Add column to the right",
    deleteColumn: "Delete column",
    columnLeft: "Move column left",
    columnRight: "Move column right",
    alignLeft: "Align left",
    alignCenter: "Align center",
    alignRight: "Align right",
    bold: "Bold",
    boldShortcut: "Bold (Ctrl/Cmd+B)",
    italic: "Italic",
    italicShortcut: "Italic (Ctrl/Cmd+I)",
    markdownInsert: "Insert Markdown",
    insertMenu: "Insert…",
    tableEdit: "Edit table",
    tableMenu: "Table…",
    insertLink: "Insert link",
    pasteTitleLink: "Paste as a link with its title",
    pasteLinkCard: "Paste as a link card",
    linkMetadataLoading: "Retrieving link information…",
    linkMetadataFailed:
      "The URL was left as it is because the link information could not be retrieved.",
    linkClipboardFailed:
      "The clipboard could not be read. Allow reading in the browser, then paste again.",
    linkShortcut: "Insert link (Alt+Shift+K)",
    link: "Link",
    attachment: "Attach",
    selectAttachment: "Select a file to attach",
    linkStyle: "Link style",
    wikiStyle: "Wiki",
    markdownStyle: "Markdown",
    linkTarget: "Link target",
    targetPlaceholder: "Vault path, #heading, file name#heading, or URL",
    linkLabel: "Link text",
    labelPlaceholder: "Link text (optional)",
    insert: "Insert",
    code: "code",
    math: "math",
    content: "Content",
    calloutBody: "> Content",
    calloutHeading: "> [!NOTE] Heading\n",
    column: "Column",
  },
  workspace: {
    readOnly: "Read-only",
    savePending: "Waiting to save",
    saving: "Saving",
    synced: "Synced",
    conflict: "Conflict",
    saveError: "Save error",
    tocTitle: "Document outline",
    toc: "Outline",
    noHeadings: "There are no headings",
    noMatches: "Nothing matches",
    ownershipContentFailed:
      "The latest edits could not be retrieved. Reopen the file.",
    ownershipFailed: "This tab could not take over editing.",
    handoffFailed:
      "Editing could not be handed over because your edits could not be saved.",
    sharesRetentionFailed:
      "Some of the shared files could not be kept. Share them again from the original app.",
    sharesMissing:
      "No files arrived from the app that shared them. Save the original files on this device, then select them with the attach button.",
    sharesLoadFailed: "The shared files could not be loaded.",
    sharesPartialFailure:
      "The files that could not be attached are kept. Try again.",
    sharesAttachFailed:
      "The shared files could not be attached. The files are kept.",
    sharesTitle: "Shared files",
    sharesOpenDocument: "Open the document to attach the files to.",
    sharesOffline:
      "You can attach the files offline and sync them after you reconnect.",
    sharesAppend: "Attach to the end of this document",
    sharesPending:
      "Slate is confirming the result. The original files are kept. You can work in other documents. Select this button to send the same request again.",
  },
  preview: {
    embedLoading: "Loading the embed…",
    embedFailed:
      "The embed could not be loaded. Use the link to check the file.",
    markdownTitle: "Markdown preview",
    htmlTitle: "HTML preview",
    resizeImage: "Resize image",
    cssFailure: (paths) => `CSS could not be loaded: ${paths}`,
    mermaidTitle: "Mermaid diagram",
    mermaidLoading: "Drawing the Mermaid diagram…",
    mermaidSourceLimit: (limit) =>
      `Mermaid diagrams longer than ${limit} characters cannot be drawn`,
    mermaidSyntaxLimit: (limit) =>
      `Mermaid diagrams with more than ${limit} syntax elements cannot be drawn`,
    mermaidExternalResource:
      "Mermaid diagrams that load external resources cannot be drawn",
    renderError: "Drawing error",
    mermaidFailed: (message) =>
      `The Mermaid diagram cannot be drawn: ${message}`,
  },
  run: {
    title: "Run HTML",
    hostTitle: "HTML run host",
    frameTitle: "HTML run frame",
    unconfigured: "The service that runs HTML is not set up.",
    browserUnsupported:
      "This browser does not support the network isolation needed to run HTML. Open Slate in a supported browser, such as Chrome 152 or later.",
    secureContextRequired:
      "Running HTML needs a connection over HTTPS or to localhost.",
    dependencyUnavailable:
      "A synced file that this page depends on is unavailable. Sync online, then run it again.",
    dependencyLimit: "The page depends on more than 256 files.",
    sizeLimit: "The data to run is larger than 50 MiB.",
    depthLimit: "The dependencies are nested more than 8 levels deep.",
    cssCycle: "CSS files that load each other in a loop are not supported.",
    dynamicImport:
      "A module path that is computed at run time cannot be resolved. Write it as a string.",
    hostUnavailable:
      "The service that runs HTML did not get ready. Check the connection, then run it again.",
    preparationFailed: "The HTML could not be prepared to run.",
    errorTarget: (path) => ` File: ${path}`,
    snapshot:
      "This run uses the dependency files as they are now. To run it again, close this and select Run HTML.",
    iosUnverified: "This has not been tested on actual iOS or iPadOS devices.",
    preparing: "Preparing to run.",
    running: (dependencies) =>
      `Running · ${dependencies ?? ""} / up to 256 dependency files`,
  },
  image: {
    loadFailed:
      "The image cannot be shown. This browser does not support the format, or the file could not be loaded.",
    title: "Image viewer",
    toolbar: "Image controls",
    stage: "Image area",
    zoomIn: "Zoom in",
    zoomOut: "Zoom out",
    actualSize: "Actual size",
    fit: "Fit to screen",
    rotateLeft: "Rotate left",
    rotateRight: "Rotate right",
    fullscreen: "Full screen",
    fullscreenFailed: "Full screen could not be started.",
  },
  media: {
    audioTitle: "Audio viewer",
    videoTitle: "Video viewer",
    audioFailed:
      "The audio cannot be played. This browser does not support the format, or the file could not be loaded.",
    videoFailed:
      "The video cannot be played. This browser does not support the format, or the file could not be loaded.",
    infoTitle: "File information",
    symlinkInfo:
      "This is a symbolic link. Slate shows information about the link itself and does not open its target.",
    path: "Path",
    type: "Type",
    symlink: "Symbolic link",
    linkTarget: "Link target",
    size: "Size",
    updatedAt: "Updated",
  },
  pdf: {
    title: "PDF viewer",
    fullscreen: "Full screen",
    exitFullscreen: "Exit full screen",
    fullscreenFailed:
      "Full screen could not be switched. Check that the browser supports and allows it.",
    pageCanvas: (number) => `Page ${number}`,
    pageFailed: "This page could not be drawn.",
    passwordProtected:
      "Password-protected PDFs cannot be shown. Download the file to open it.",
    loadFailed: "The PDF could not be loaded. You can download it to check it.",
    searchFailed: "The text of the PDF could not be searched.",
    previousPage: "Previous page",
    page: "Page",
    nextPage: "Next page",
    scale: "Zoom",
    search: "Search in PDF",
    searchCaseHint: "Case-sensitive with uppercase",
    previousMatch: "Previous match",
    nextMatch: "Next match",
    searching: "Searching the text.",
    matchCount: (selected, total) => `${selected} / ${total}`,
    loading: "Loading the PDF.",
    thumbnails: "PDF thumbnails",
    thumbnail: (number) => `Thumbnail of page ${number}`,
  },
  search: {
    help: "Search tips",
    title: "Full-text search",
    query: "Search terms",
    path: "Search path",
    pathPlaceholder: "Empty: whole vault. E.g. context",
    regex: "Regular expression (RE2)",
    currentFileOnly: "Current file only",
    regexHelp:
      "Searches the text with an RE2-compatible regular expression of up to 4 KiB, and shows up to 100 files. Uppercase literals make the search match case by default. Use (?i) or (?-i) to set case matching explicitly. Use (?m) so ^ and $ match line boundaries.",
    textHelp:
      "Searches file names, titles, paths, tags, properties, headings, and text. Words separated by spaces must all match. Use quotation marks to search for a phrase. The search matches case when your query includes an uppercase letter. Shows up to 100 results.",
    filtersHelp:
      "Filters: ext:md, tags:work, property:status=done. Put values with spaces in quotation marks. Set the location with the search path, such as context or context/ruby.md. A folder includes everything under it, and a trailing / is ignored.",
    currentReplacement: "Replace in the current file",
    vaultReplacement: "Replace in the search range",
    replacement: "Replace with",
    replacementHelp:
      "You can use captures such as $1, $&, $<name>, and $$. Up to 100,000 candidates are listed. To apply them, go online and resolve unsynced edits and conflicts first.",
    preview: "Preview replacement",
    candidateSummary: (total, selected) =>
      `${count(total, "candidate")}, ${selected} selected`,
    selectAll: "Select all",
    clearSelection: "Clear selection",
    candidate: (index) => `Replacement candidate ${index}`,
    emptyText: "empty text",
    deletion: "deletion",
    previousCandidates: "Previous candidates",
    nextCandidates: "Next candidates",
    comparisonFile: "File to show changes for",
    comparison: "Comparison before and after the replacement",
    comparisonCaption: "Before / after replacing the selected candidates",
    apply: "Replace selected candidates",
    loading: "Searching.",
    localScope: "Searching files kept on this device.",
    unavailableFiles: (total) =>
      `Files whose text cannot be searched: ${total}`,
    noMatches: "No files match",
    localConflict: "Local version in conflict",
    unsyncedContent: "Unsynced content",
    candidateLimit:
      "There are more than 100,000 replacement candidates. Narrow the search range or the regular expression.",
    previewFailed:
      "The replacement could not be previewed. Check the regular expression and the connection.",
    stalePreview: "The content has changed. Preview the replacement again.",
    replacementFailed:
      "The replacement failed. Check the connection, and reopen the file if it has changed.",
    invalidPattern:
      "Enter a regular expression that RE2 supports. Lookahead, lookbehind, and backreferences are not available.",
    failed: "The search failed. Check the search terms and the connection.",
  },
};
