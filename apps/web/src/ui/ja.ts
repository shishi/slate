export const ja = {
  activity: {
    title: "アクティビティ",
    scope:
      "MCPの操作記録を新しい順に表示します。本文は記録せず、最大90日かつ10,000件を保持します。",
    refresh: "最新の記録を更新",
    loading: "記録を読み込み中…",
    failed: "アクティビティを読み込めませんでした。接続後に更新してください。",
    empty: "保持している記録はありません。",
    date: "日時",
    client: "クライアント",
    tool: "操作",
    target: "対象",
    result: "結果",
    operation: "操作ID",
    revision: "生成リビジョン",
    success: "成功",
    failure: "失敗",
    newer: "新しい記録",
    older: "古い記録",
  },
  common: {
    close: "閉じる",
    cancel: "キャンセル",
    save: "保存",
    saving: "保存中…",
    source: "ソース",
    safePreview: "Safe Preview",
    splitPreview: "ソースとSafe Preview",
    unavailable: "取得不可",
    bytes: "バイト",
    download: "ダウンロード",
    unknown: "不明",
    closeLabel: (label: string) => `${label}を閉じる`,
  },
  settings: {
    textWarningMiB: "大容量テキストの警告閾値 (MiB)",
    textMaxMiB: "テキスト編集の上限 (MiB)",
    title: "設定",
    eraseTitle: "端末内データの消去",
    eraseLocal:
      "このブラウザーのこのサイトにある Vault の複製、下書き、保留操作、競合、復旧記録と Vault に関する端末設定と未添付の共有ファイルを消去します。未同期の内容は失われ、Undo できません。",
    eraseServer:
      "サーバーの Vault・履歴・Trash・設定、別のブラウザー・プロファイル・端末のデータは消去しません。オフライン端末の複製は遠隔消去できません。",
    eraseRequests:
      "消去のために新たなサーバー変更は送信しません。すでに送信済みの処理は取り消せません。オフライン起動用のアプリは残ります。",
    erase: "消去する",
    scope:
      "添付先はサーバー共通で、リンク自動更新とともにすべての端末に適用されます。表示とエディターの設定はこのブラウザーに保存され、オフラインでもすぐ反映されます。",
    deviceTitle: "この端末の表示とエディター",
    lineWrapping: "長い行を折り返す",
    lineNumbers: "行番号を表示",
    searchRegex: "検索に正規表現を使う",
    searchCurrentFileOnly: "検索を現在のファイルに絞る",
    scrollSync: "ソースとプレビューのスクロールを連動",
    collapseExplorer: "Explorerを折りたたむ",
    collapseRightPane: "右ペインを折りたたむ",
    markdownMode: "Markdownの表示モード",
    htmlMode: "HTMLの表示モード",
    storageTitle: "この端末のストレージ",
    storageScope:
      "使用量と容量は、このサイト全体のブラウザ保存領域の概算です。サーバーの Vault 使用量ではありません。",
    persistenceWarning:
      "永続化が許可されても、ブラウザのデータ消去でオフライン用データが失われることがあります。",
    usage: "使用量:",
    capacity: "容量:",
    persistence: "永続化:",
    persistenceUnknown: "確認不可",
    persistenceGranted: "許可済み",
    persistenceDenied: "未許可",
    onlineOnly: "オンライン限定ファイル",
    noOnlineOnly: "オンライン限定ファイルはありません。",
    excludedOld: "容量不足で古く使っていない複製を除外",
    excludedInitial: "初期複製時の容量不足",
    exclusionUnknown: "理由の記録なし",
    storageLoading: "端末のストレージ情報を読み込んでいます。",
    storageUnavailable: "端末のストレージ情報は取得できません。",
    storageFailed:
      "端末のストレージ情報を読み込めませんでした。表示を更新して再試行してください。",
    refresh: "表示を更新",
    eraseVault: "この端末の Vault データを消去",
    eraseUnavailable:
      "このブラウザーでは複数タブ間の安全な消去を保証できないため、アプリ内からの消去は利用できません。",
    sharedTitle: "サーバー共通の添付先とリンク",
    excludedEntriesTitle: "同期対象外のファイル名",
    excludedEntries:
      ".DS_Store、Thumbs.db、末尾が .swp または ~ のファイル、先頭が .slate-tmp- のファイルは同期しません。その他の隠しファイル（.obsidian、.git など）は同期します。",
    autoUpdateLinks: "改名・移動時にリンクを自動更新",
    linkUpdateDescription:
      "有効な場合、確認したMarkdown・Wikiの参照を改名・移動と一緒に更新します。無効な場合、参照元の本文は変更しません。外部移動で壊れたリンクの手動修復はどちらでも使えます。",
    assetDirectory: "添付先ディレクトリー",
    assetDescription:
      "Vault 相対のパスを指定します（例: media/images）。既存の添付ファイルは移動しません。",
    loading: "設定を読み込んでいます。",
    loadFailed:
      "設定を読み込めませんでした。接続を確認して開き直してください。",
    saved: "設定を保存しました。",
    saveFailed: "設定を保存できませんでした。接続と添付先を確認してください。",
  },
  app: {
    editLargeText: "大容量テキストを編集",
    invalidPathSuggestion: (path: string) =>
      `使用できない文字、末尾の空白・ピリオド、予約名を変更してください。候補: ${path}`,
    occupiedPathSuggestion: (path: string) =>
      `同じ名前の項目があります。候補: ${path}`,
    copyQueued: "複製を端末に保持しました。再接続後に同期します。",
    moveQueued: "移動を端末に保持しました。再接続後に同期します。",
    moveRejected:
      "移動元・参照元・移動先が変わったため、移動を同期できません。端末の内容は保持しています。",
    moveRecoveryTitle: "移動の競合から復旧",
    moveRecoveryDescription:
      "保留中の移動前の内容をbefore、端末の複製をlocal、未送信の保存・下書き・競合をpendingへコピーします。コピーが完了してから移動の保留を解消し、サーバーの現在の状態を読み込みます。既存のサーバーファイルは上書きしません。",
    moveRecoveryPath: "復旧先のディレクトリー名（Vault直下）",
    recoverMove: "復旧コピーを保存して競合を解消",
    recoveringMove: "復旧コピーを保存中",
    moveRecoveryFailed:
      "復旧コピーを完了できませんでした。端末の内容と移動の保留は保持しています。接続と復旧先を確認して、同じ操作を再実行してください。",
    moveRecoveryRefreshFailed:
      "復旧コピーは保存しましたが、サーバーの現在の状態を読み込めませんでした。接続後に一覧を更新してください。",
    moveRecovered: (path: string) =>
      `端末の内容を${path}へ保存し、移動の保留を解消しました。`,
    moveUnavailable:
      "オフライン移動には、配下の全内容、移動先の親ディレクトリーとサーバー設定を端末に保持する必要があります。リンク修復が有効な場合は、Vault内の全Markdownの内容も必要です。",
    copiedItems: (count: number) => `${count}項目を複製しました。`,
    copyRejected:
      "複製先に同名の項目があるため、複製を保留しています。保存したローカル版を保持しており、複製後に編集していなければ保留を取り消せます。",
    copyUnavailable:
      "オフライン複製には、配下の全ファイルの内容と形式、リンクの情報、複製先の親ディレクトリーをこの端末に保持する必要があります。",
    copyConflictHelp:
      "複製先との衝突で同期を停止しました。両版を保持しています。ローカル版をダウンロードし、別の名前でアップロードできます。",
    moveItems: (count: number) => `${count}項目を移動`,
    confirmTrashItems: (count: number) => `${count}項目のTrashへの移動を確認`,
    downloadItems: (count: number) => `${count}項目をダウンロード`,
    rejectedTrash: (paths: string[]) =>
      `${paths.join("、")} の確認した版とサーバーの状態が一致しないため、Trashへの移動を停止しました。「ファイル操作を元に戻す」で保留を取り消せます。`,
    trashedItems: (count: number) => `${count}項目をTrashへ移動しました。`,
    uploadTarget: (parent: string, count: number) =>
      `${parent || "Vaultルート"} の${count}件`,
    uploadedFiles: (parent: string, count: number) =>
      `${parent ? `${parent} に` : "Vaultルートへ"}${count}件のファイルをアップロードしました。`,
    batchExplorerFailed: (action: string) =>
      `${action}は完了しましたが、Explorerを更新できませんでした。接続を確認して再読込してください。`,
    batchInvalidYaml: (action: string) =>
      `${action}は完了しました。YAMLが不正なファイルの管理日時は更新していません。`,
    batchEditsRetained: (action: string) =>
      `${action}は完了しました。操作中の編集を保持しています。現在の内容を確認してください。`,
    batchRefreshFailed: (action: string) =>
      `${action}は完了しましたが、現在の内容を再取得できませんでした。ファイルを開き直してください。`,
    clipboardReady: (paths: string[], action: string) =>
      `${paths.join("、")} を${action}。`,
    copiedText: (text: string) => `${text} をコピーしました。`,
    downloadStarted: (path: string) => `${path} のダウンロードを開始しました。`,
    downloadsStarted: (count: number) =>
      `${count}項目のダウンロードを開始しました。`,
    undoBusy: (action: string) =>
      `ファイル操作中のため、${action}を元に戻せませんでした。`,
    undoPending: (action: string) =>
      `未解決の編集があるため、${action}を元に戻せませんでした。`,
    undoSaveFailed: (action: string) =>
      `保存できなかったため、${action}を元に戻せませんでした。`,
    undoAttachmentsBusy: (action: string) =>
      `添付処理中のため、${action}を元に戻せませんでした。`,
    undoPartialRefreshed: (action: string) =>
      `${action}のUndoが一部だけ完了しました。Explorerを更新したので対象を確認してください。`,
    undoPartialRefreshFailed: (action: string) =>
      `${action}のUndoが一部だけ完了しました。Explorerを更新できなかったため、再読込して対象を確認してください。`,
    undoFailed: (action: string) =>
      `${action}を元に戻せませんでした。操作後に対象が変更されていないか確認してください。`,
    pasted: (paths: string[], parent: string, action: string) =>
      `${paths.join("、")} を ${parent || "Vaultルート"} へ${action}しました。`,
    partialRefreshed: (description: string) =>
      `${description}Explorerを更新したので対象を確認してください。`,
    partialRefreshFailed: (description: string) =>
      `${description}Explorerの更新にも失敗しました。`,
    moved: (source: string, destination: string) =>
      `${source} を ${destination} へ移動しました。`,
    destinationOccupied: (path: string) => `${path} は既に存在します。`,
    movedItems: (count: number, parent: string) =>
      `${count}項目を ${parent || "Vaultルート"} へ移動しました。`,
    trashItemsQueued: (count: number) =>
      `${count}項目のTrashへの移動を端末に保持しました。送信前なら元に戻せます。再接続後に同期します。`,
    recovered: (path: string) => `${path} に復旧内容を適用しました。`,
    uploadsQueued: (count: number) =>
      `${count}件のファイルを端末に保持しました。再接続後にアップロードします。`,
    attachmentsFailed: (count: number) =>
      `${count}件のファイルを添付できませんでした。`,
    attached: (count: number) => `${count}件のファイルを添付しました。`,
    restored: (path: string) => `${path} を復元しました。`,
    undoable: (action: string) => `元に戻せる操作: ${action} — `,
    recoveryLabel: (path: string) => `移動前の編集 ${path}`,
    originalPath: "元のパス: ",
    unpinFile: (label: string) => `${label} の固定を解除`,
    pinFile: (label: string) => `${label} を固定`,
    closeFile: (label: string) => `${label} を閉じる`,
    edit: "編集",
    preview: "プレビュー",
    split: "分割",
    orphanLabel: (count: number) => `未参照アセット ${count}`,
    orphanCount: (count: number) => `未参照 ${count}`,
    trashWarning: (target: string) =>
      `${target} を物理削除せず Trash へ移動します。`,
    updateLinks: (count: number) => `${count}件のリンクを更新します`,
    linkOccurrences: (count: number) => `（${count}件）`,
    executeTrashItems: (count: number) => `${count}項目をTrashへ移動する`,
    create: "作成",
    copyBatch: "一括コピー",
    upload: "アップロード",
    trashAction: "Trashへの移動",
    trashBatch: "一括Trash",
    replaceBatch: "一括置換",
    convertBatch: "属性の一括変換",
    repairBatch: "一括リンク修復",
    restore: "復元",
    confirmTrash: "Trashへの移動を確認",
    largeFile: "大きなファイルです。編集時の負荷に注意してください。",
    readOnlyLarge: "ファイルが大きすぎるため読み取り専用です。",
    unsupportedEditing: "このファイル形式はソース編集できません。",
    loadReferencesFailed: "リンク関係を読み込めませんでした。",
    loadVaultFailed: "Vaultを読み込めませんでした。",
    scanStatusFailed: "スキャン状態を確認できませんでした。",
    refreshScanFailed: "スキャン状態を更新できませんでした。",
    trashConflictRefreshFailed: "Trashの競合後に一覧を更新できませんでした。",
    trashed: "Trashへ移動しました。",
    ownershipOperationBusy:
      "ファイルの操作中のため、編集権を引き渡せませんでした。",
    ownershipConflict: "競合を解消してから編集権を引き渡してください。",
    noOwnership: "このタブには編集権がありません。",
    operationBusy: "ファイルの操作が完了するまでお待ちください。",
    operationOffline: "オフラインではファイルを変更する操作を実行できません。",
    operationPending: "編集を保存し、競合を解消してから操作してください。",
    operationRefreshFailed:
      "サーバーの操作は完了しましたが、現在の内容を再取得できませんでした。ファイルを開き直してください。",
    operationEditsRetained:
      "サーバーの操作は完了しました。操作中の編集を保持しています。現在の内容を確認してください。",
    referencesPending: "未解決の編集があるため、リンク関係を更新できません。",
    referencesSaveFailed:
      "編集中のファイルを保存できないため、リンク関係を更新できません。",
    refreshReferencesFailed: "リンク関係を更新できませんでした。",
    switchAttachmentsBusy: "添付処理中のため、ファイルを切り替えませんでした。",
    switchPending: "未解決の編集があるため、ファイルを切り替えませんでした。",
    readFileFailed: "ファイルを読み込めませんでした。",
    readServerFailed: "サーバーの最新版を取得できませんでした。",
    conflictAgain: "再び競合しました。サーバーの最新版を再取得しています。",
    saveLocalFailed: "ローカル版を保存できませんでした。",
    resolveFailed: "競合を解決できませんでした。もう一度選択してください。",
    orphanPending:
      "未解決の編集があるため、未参照アセットの再確認を中止しました。",
    orphanSaveFailed:
      "編集中のファイルを保存できないため、未参照アセットの再確認を中止しました。",
    orphanUnreadable:
      "読み取れない参照元があるため、未参照かどうかを確認できませんでした。",
    orphanReferenced:
      "最新のスキャンで参照が見つかったため、Trashへの移動を中止しました。",
    orphanScanFailed:
      "最新の参照状態を確認できないため、Trashへの移動を中止しました。",
    cutDone: "切り取りました",
    copyDone: "コピーしました",
    clipboardFailed: "クリップボードへコピーできませんでした。",
    moveAttachmentsBusy: "添付処理中のため、移動を中止しました。",
    movePending: "未解決の編集があるため、移動を中止しました。",
    moveSaveFailed: "保存できなかったため、移動を中止しました。",
    moveRefreshFailed:
      "移動は完了しましたが、更新したファイルを再読込できませんでした。",
    fileOperation: "ファイル操作",
    move: "移動",
    undoneFile: "ファイル操作を元に戻しました。",
    undoFileRefreshFailed:
      "ファイル操作は元に戻りましたが、Explorerを更新できませんでした。",
    undoBatchMoveRefreshFailed:
      "一括移動は元に戻りましたが、復元したファイルを再読込できませんでした。",
    undoMoveRefreshFailed:
      "移動は元に戻りましたが、復元したファイルを再読込できませんでした。",
    undoneMove: "移動を元に戻しました。",
    refreshExplorerFailed: "Explorerを更新できませんでした。",
    moveBatch: "一括移動",
    batchMoveAttachmentsBusy: "添付処理中のため、一括移動を中止しました。",
    batchMovePending: "未解決の編集があるため、一括移動を中止しました。",
    batchMoveSaveFailed: "保存できなかったため、一括移動を中止しました。",
    batchMoveRefreshFailed:
      "一括移動は完了しましたが、編集中のファイルを再読込できませんでした。",
    copyAttachmentsBusy: "添付処理中のため、コピーを中止しました。",
    copyPending: "未解決の編集があるため、コピーを中止しました。",
    copySaveFailed: "保存できなかったため、コピーを中止しました。",
    batchCopyAttachmentsBusy: "添付処理中のため、一括コピーを中止しました。",
    batchCopyPending: "未解決の編集があるため、一括コピーを中止しました。",
    batchCopySaveFailed: "保存できなかったため、一括コピーを中止しました。",
    copySourceMissing: "コピー元が見つかりません。",
    pasteIntoSelf: "ディレクトリを自分自身の配下へ貼り付けることはできません。",
    pasteSamePath: "切り取り元と貼り付け先が同じため、移動しませんでした。",
    pasteOccupied: "貼り付け先に同じ名前の項目が存在します。",
    batchMovePartial: "一括移動の一部だけが完了し、元に戻せませんでした。",
    batchCopyPartial: "一括コピーの一部だけが完了し、元に戻せませんでした。",
    pasteFailed: "貼り付けを完了できませんでした。",
    moveExpired: "移動の確認期限が切れました。もう一度確認してください。",
    moveChanged: "移動内容が変わりました。もう一度確認してください。",
    moveLocalPending: "未解決のローカル編集があるため、移動を中止しました。",
    batchMovePartialRefreshed:
      "一括移動の一部だけが完了し、元に戻せませんでした。Explorerを更新したので対象を確認してください。",
    batchTrashPartialRefreshed:
      "一括Trashの一部だけが完了し、元の場所へ戻せませんでした。ExplorerとTrashを確認してください。",
    operationFailed: "操作を完了できませんでした。",
    fileCreatedOffline:
      "ファイルをこの端末に作成しました。再接続後に同期します。",
    directoryCreatedOffline:
      "ディレクトリーをこの端末に作成しました。再接続後に同期します。",
    batchMoveNamesCollide:
      "同じ名前の項目が含まれるため、この移動先へ一括移動できません。",
    alreadyMoved: "選択項目は既に移動先にあります。",
    trashAttachmentsBusy: "添付処理中のため、Trashへの移動を中止しました。",
    trashPending: "未解決の編集があるため、Trashへの移動を中止しました。",
    trashSaveFailed: "保存できなかったため、Trashへの移動を中止しました。",
    trashQueued:
      "Trashへの移動を端末に保持しました。送信前なら元に戻せます。再接続後に同期します。",
    batchTrashAttachmentsBusy:
      "添付処理中のため、Trashへの一括移動を中止しました。",
    batchTrashPending:
      "未解決の編集があるため、Trashへの一括移動を中止しました。",
    batchTrashSaveFailed:
      "保存できなかったため、Trashへの一括移動を中止しました。",
    batchTrashPartial:
      "一括Trashの一部だけが完了し、元の場所へ戻せませんでした。",
    trashUnsynced:
      "保留内容が確定できないか、競合や別のTrash操作があるため、Trashへの移動を中止しました。",
    trashRequiresCache:
      "オフラインのTrashには、対象の内容を端末に保持する必要があります。未同期の作成や編集は先に確定します。リンク先の内容は移動しません。",
    recoveryOpen:
      "復旧先のファイルを開き、このタブで編集権を取得してください。",
    recoveryOwnership: "このタブで編集権を取得してから復旧してください。",
    recoveryFailed:
      "復旧内容を適用できませんでした。対象パスと接続状態を確認してください。",
    recoveryDiscardConfirm:
      "復旧用に保持した編集内容を完全に破棄します。この操作は取り消せません。",
    recoveryDiscarded: "復旧用の編集内容を破棄しました。",
    recoveryDiscardFailed: "復旧用の編集内容を破棄できませんでした。",
    uploadUnavailable: "ファイルをアップロードできません。",
    uploadBusy: "ファイル操作中のため、アップロードを中止しました。",
    uploadPartialRefreshed:
      "アップロードの一部だけが完了しました。Explorerを更新したので対象を確認してください。",
    uploadPartialRefreshFailed:
      "アップロードの一部だけが完了し、Explorerの更新にも失敗しました。再読込して対象を確認してください。",
    uploadFailed: "ファイルをアップロードできませんでした。",
    closePending: "未解決の編集があるため、タブを閉じませんでした。",
    closeSaveFailed: "保存できなかったため、タブを閉じませんでした。",
    quickOpen: "クイックオープン",
    newNote: "新しいノートを作成",
    saveFile: "現在のファイルを保存",
    togglePreview: "編集とプレビューを切り替える",
    splitView: "分割表示にする",
    closeTab: "現在のタブを閉じる",
    unpinTab: "現在のタブの固定を解除",
    pinTab: "現在のタブを固定",
    expandExplorer: "Explorerを展開",
    expandRightPane: "右ペインを展開",
    restoreRefreshFailed: "復元後のVaultを読み込めませんでした。",
    attachmentFailed: "ファイルを添付できませんでした。",
    mobilePanels: "モバイルパネル",
    closeRightPane: "右ペインを閉じる",
    openRightPane: "右ペインを開く",
    commandPalette: "コマンドパレット",
    searchCommands: "コマンドを検索",
    searchFiles: "ファイル名またはパスを入力",
    undoing: "元に戻しています…",
    undoFile: "ファイル操作を元に戻す",
    undoMove: "移動を元に戻す",
    recoveryPreview: "復旧内容のプレビュー",
    closeRecovery: "復旧内容を閉じる",
    showRecovery: "復旧内容をすべて表示",
    openTrash: "Trashを開く",
    showFiles: "ファイルを表示",
    explorerUpload: "Explorerへファイルをアップロード",
    resizeExplorer: "Explorer幅を変更",
    openFiles: "開いているファイル",
    unpin: "固定を解除",
    pin: "固定",
    recentFiles: "最近開いたファイル",
    selectFile: "ファイルを選択してください",
    displayMode: "表示モード",
    scrollSync: "スクロール同期",
    scrollSyncHelp: "分割表示のソースとプレビューを同期",
    mobileEditing: "モバイル編集",
    ownershipHandingOver: "保存して編集権を引き渡しています。",
    ownershipRefreshing: "最新の編集内容を取得しています。",
    ownershipOtherTab: "別のタブで編集中です。このタブは読み取り専用です。",
    trashConflictHelp:
      "Trashへの移動を停止しました。元のローカル版と取得できたサーバー版を保持しています。内容を確認してから改めてTrashへ移動できます。",
    uploadConflictHelp:
      "一括アップロードを停止しました。ローカル版を保持しています。ダウンロードして別の名前でアップロードできます。",
    deletedConflictHelp:
      "削除されたファイルの編集内容を端末に保持しています。元のパスまたは別のパスへ復元できます。同名ファイルは上書きしません。復元には接続が必要です。",
    deletedRecoveryPath: "復元先のパス",
    restoreDeletedEdits: "編集内容を復元",
    discardDeletedEdits: "編集内容を破棄",
    deletedEditsDiscarded: "保持していた編集内容を破棄しました。",
    deletedDiscardFailed:
      "編集内容を破棄できませんでした。再試行してください。",
    deletedRecoveryOccupied:
      "復元先にファイルがあります。別のパスを指定してください。",
    deletedRecoveryFailed:
      "復元できませんでした。編集内容は保持しています。接続と復元先を確認して再試行してください。",
    createConflictHelp:
      "同じ名前のサーバーファイルがあるため、新規作成を停止しました。ローカル版をダウンロードし、別の名前でアップロードできます。",
    attachmentConflictHelp:
      "添付先に同じ名前のファイルがあります。両版を保持しています。ローカル版をダウンロードし、別の名前でアップロードできます。",
    binaryReplacementConflictHelp:
      "サーバーのファイルが編集できない形式へ変更されました。端末の編集とサーバー版を保持しています。両版をダウンロードでき、サーバー版を採用すると閲覧へ切り替わります。",
    textConflictHelp:
      "ローカル編集を保持しています。サーバー版を確認して解決方法を選んでください。",
    resizePreview: "編集・プレビュー幅を変更",
    resizeRightPane: "右ペイン幅を変更",
    rightPane: "右ペイン",
    scanFailed: "スキャンを実行できませんでした。",
    newFilePath: "新しいファイルのパス",
    newDirectoryPath: "新しいディレクトリのパス",
    movePath: "移動先のパス",
    moveDirectory: "移動先ディレクトリ",
    duplicatePath: "複製先のパス",
    linkImpact: "リンク更新の影響",
    executeTrash: "Trashへ移動する",
    moveWithLinks: "リンクを更新して移動",
    openExplorer: "Explorerを開く",
    recoveryTitle: "移動前の編集を復旧",
    recoveryHelp:
      "自動保存できなかった内容です。現在のファイルへ再適用するか、別のパスへコピーしてください。",
    recoveryContent: "復旧内容",
    recoveryApply: "現在のファイルへ再適用",
    recoveryCopyPath: "コピー先のパス",
    recoveryCopy: "指定先へコピー",
    recoveryDiscardHelp:
      "破棄すると、保持している編集内容をローカルから削除します。",
    discard: "破棄",
    loadingTree: "ファイル一覧を読み込み中",
    sync: "同期",
    capacityError: "容量エラー",
    staleRecovery:
      "移動前の編集を復旧用に保持しました。ファイルを開き直してください。",
    draftError: "下書き保存エラー",
    draftSaving: "下書き保存中",
    draftSaved: "下書き保存済み",
    localPending: "ローカル保留",
    offline: "オフライン",
    command: "コマンド",
    loadingFile: "ファイルを読み込み中",
    editHere: "このタブで編集",
    ownershipUnsupported:
      "この環境では複数タブの編集保護を利用できません。同じファイルは一つのタブで編集してください。",
    resolveTitle: "保存競合の解決",
    loadingServer: "サーバーの最新版を取得中",
    refreshServer: "サーバー版を再取得",
    selectExplorerFile: "Explorerからファイルを選択してください。",
    propertiesHelp: "編集可能なMarkdownファイルを開くと表示されます。",
    openDocumentProperties: "本文上部の属性を開く",
    diagnostics: "診断情報",
  },
  status: {
    title: "状態",
    scan: (completed: number, total: number) =>
      `スキャン: ${completed} / ${total}`,
    issues: (count: number) => `問題: ${count}件`,
    checking: "スキャン状態を確認中",
    repair: "修復が必要",
    invalidYaml:
      "YAML が不正です。内容を変更せず保持しています。修復してください。",
    missingTimestamp:
      "管理日時が不足しています。推定値の確認付き修復が必要です。",
    availableTitle: "利用可能 — Available",
    limitedTitle: "制限付きで利用可能 — Available with limitations",
    plannedTitle: "計画中 — Planned",
    unsupportedTitle: "非対応 — Unsupported",
    temporaryTitle: "一時的に利用不可 — Temporarily unavailable",
    empty: "現在報告されている項目はありません。",
    available: [
      {
        label: "safe database migration",
        description:
          "既存 DB の形式更新前に自動バックアップし、DB 移行を単一トランザクションで実行。失敗時はロールバックして起動を中止し、別ディレクトリーへの復元手順を表示",
      },
      {
        label: "consistent backup and restore",
        description:
          "停止中の Vault・SQLite・履歴・Trash・設定を manifest と SHA-256 付きで保存。別の未作成ディレクトリーへ dry-run 付きで復元し、中断後は検証して再開",
      },
      {
        label: "OCI and Tailscale deployment",
        description:
          "MainとRunを別コンテナーで起動し、固定した二つのHTTPSホストへ公開する構成例。RunにはVault・SQLite・認証情報をマウントしない",
      },
      {
        label: "real-file Vault",
        description: "通常のファイルを直接扱う Vault",
      },
      { label: "Explorer operations", description: "Explorer の基本操作" },
      {
        label: "Explorer drag and drop",
        description: "ファイルとディレクトリーの内部ドラッグ＆ドロップ移動",
      },
      {
        label: "Explorer sorting and mobile state",
        description: "並べ替え、長押しメニュー、展開状態の保存",
      },
      {
        label: "Explorer clipboard and uploads",
        description:
          "任意ディレクトリーへのアップロード、切り取り、コピー、貼り付け",
      },
      {
        label: "Explorer batch operations",
        description:
          "キーボード・タッチ対応の複数選択、一括移動、一括コピー・切り取り貼り付け、一括ダウンロード、複数アップロードの操作単位Undo",
      },
      {
        label: "hidden-file default setting",
        description: "隠しファイルを既定表示し、端末設定で非表示にする",
      },
      {
        label: "shared attachment directory",
        description:
          "Vault相対の添付先を全端末で共有し、次の添付から適用。既存アセットは移動せず、使用済み添付先も未参照検出の対象に保持する",
      },
      {
        label: "periodic external-change scan",
        description:
          "監視が取りこぼした新規・変更ファイルを走査完了後60秒間隔で検出し、同じリビジョンは重複記録しない",
      },
      {
        label: "Source editing",
        description: "Markdown、HTML、テキストのソース編集",
      },
      {
        label: "extended syntax highlighting",
        description:
          "Markdown、HTML、JSON、CSS、JavaScript／JSX、TypeScript／TSX の構文強調",
      },
      {
        label: "tabs and session restore",
        description:
          "タブ順、固定、選択、スクロール位置とモバイルの最近開いたファイルを端末保存",
      },
      {
        label: "resizable workspace",
        description:
          "Explorer、編集・プレビュー、TOCの幅と折り畳み、表示モードを端末保存",
      },
      {
        label: "source/preview scroll sync",
        description:
          "Markdownの見出し・段落単位の双方向同期、端末別切替、プレビューからソースへの移動",
      },
      {
        label: "automatic timestamps",
        description: "Markdown の日時プロパティー更新",
      },
      { label: "recovery drafts", description: "IndexedDB の復旧用下書き" },
      {
        label: "basic offline replica/sync",
        description:
          "基本的なオフライン複製と同期。初期複製はメタデータ、テキストとHTML、画像とPDF、その他バイナリーの順。保持した共通旧版でテキストを自動統合。ディレクトリーとMarkdown・HTMLの作成、編集、再読込、再接続同期に対応。同名テキストとの競合は両版を保持する。添付とExplorerの一括アップロード、保持した通常ファイル・ディレクトリー・リンクの単一・一括コピー、未同期も含む通常ファイル・ディレクトリーと同期済みリンクのTrashもオフラインで保留できる",
      },
      {
        label: "conflict preservation",
        description:
          "競合した両版の保持と、削除された保存先への編集内容の保持・ダウンロード・指定パスへの復元・確認付きの破棄",
      },
      {
        label: "Markdown Safe Preview",
        description: "サニタイズした Markdown プレビュー",
      },
      {
        label: "Obsidian syntax rendering",
        description:
          "wikiリンク、alias、見出しリンク、ノート・見出し・画像・PDF・音声・動画の埋め込み、タグ、callout、脚注、ハイライト、コメント",
      },
      {
        label: "math and Mermaid rendering",
        description: "KaTeX数式と隔離したMermaidダイアグラムの描画",
      },
      {
        label: "HTML Safe Preview",
        description: "sandbox 内の HTML プレビュー",
      },
      {
        label: "image/PDF standalone viewing",
        description:
          "画像と PDF の単独表示。PDF のページ移動、サムネイル、拡大縮小、文字選択、文書内検索に対応。OCR は行わない",
      },
      { label: "document TOC", description: "Markdown と HTML の文書内目次" },
      {
        label: "command palette and quick open",
        description:
          "最大100件のファイル候補をあいまい検索するクイックオープン、コマンドパレット、固定ショートカット、モバイルコマンドツールバー",
      },
      {
        label: "Markdown editing helpers",
        description:
          "主要な Markdown 構文の挿入支援、本文・frontmatter由来のタグ候補補完、固定ショートカット、モバイル編集ツールバー",
      },
      {
        label: "Markdown table helpers",
        description:
          "GFM表の挿入、整形、行列操作、配置変更、Tab・Shift-Tabのセル移動、Enterの行追加、モバイル編集ツールバー",
      },
      {
        label: "Markdown link helpers",
        description:
          "[[・Mod-Kからのファイル・現文書と別文書の見出し補完、Wiki・標準Markdownリンク、選択alias、モバイル編集ツールバー",
      },
      {
        label: "image/audio/video/file viewers",
        description:
          "画像のpan・fullscreen・SVG表示、音声・動画の標準controls、その他バイナリーファイルの情報表示",
      },
      {
        label: "Markdown image resizing",
        description:
          "プレビュー上のドラッグ・キーボード操作、32〜4096pxのMarkdown書き戻し、縦横比と画面幅の維持",
      },
      {
        label: "Japanese UI catalog",
        description:
          "ワークスペース、設定、Explorer、属性、履歴、参照、同期、状態、エディターとビューアーの文言を型付き日本語カタログへ集約。パス・件数・期限付きの通知と確認文も共通に保持する",
      },
      {
        label: "MCP audit activity",
        description:
          "本文を除くMCP操作記録を最大90日かつ10,000件保持し、アクティビティ画面で100件ずつ表示する",
      },
    ],

    availableWithLimitations: [
      {
        label: "symlink metadata",
        description:
          "リンク先を辿らず、リンク自体をツリー・情報タブで表示し、情報だけ端末へ複製。オフライン再読込にも対応。オンラインでリンク自体を改名・復元・Undo。リンクとリンクを含むディレクトリーの複製・Trashはオフラインでも保留できる",
      },
      {
        label: "external link repair",
        description:
          "外部移動で切れたMarkdown・Wiki・HTML・CSSの参照を内容ハッシュと履歴から推定し、移動先選択・差分確認後に一括修復。オンラインで未同期編集がない場合だけ適用し、一括Undoに対応",
      },
      {
        label: "HTML site Safe Preview",
        description:
          "相対CSS・import・画像とHTMLリンクを中央ビューアーで解決。スクリプト・外部リソース・フォームは拒否。style属性は除去し、端末に保持した原データはオフラインでも取得",
      },
      {
        label: "HTML Run isolation",
        description:
          "明示開始する別オリジンの隔離実行。外部通信・WebRTC・ストレージ・API・親DOMなどを拒否。同期済み依存は最大256件・50 MiB・再帰8段で固定し、オフライン実行に対応。通信制限が効かないブラウザーは実行不可。iOS・iPadOS実機は未確認",
      },
      {
        label: "single-writer tab coordination",
        description:
          "同じブラウザーの同一サイト・同一ファイルを一つのタブで編集し、ほかのタブは読み取り追従。保存と下書き保全後に編集権を引き継ぐ。Web LocksとBroadcastChannel対応環境のみ",
      },
      {
        label: "timestamp repair",
        description:
          "選択したMarkdownの不足日時を、ファイル作成・更新日時または保持した履歴から推定し、プレビューで確認して明示修復。オンラインのみ。既存値と不正なYAMLは変更しない",
      },
      {
        label: "external-change reconciliation",
        description:
          "管理日時のある外部 Markdown 更新で updated_at を反映。不正な YAML と不足した日時は変更せず、スキャン結果で修復を要求する",
      },
      {
        label: "frontmatter properties",
        description:
          "ファイル単位のloss-aware編集。未対応のYAML値と自動管理日時は読み取り専用。Vault共通型と不一致表示、ファイル別差分確認付きの一括変換・Undo。共通型はオフライン保持し、設定・変換はオンライン",
      },
      {
        label: "large text editing",
        description:
          "既定10 MiB超は明示操作で編集を開始し、既定50 MiB超は読み取り専用。両値は全端末共有の設定から変更でき、取得済みの値はオフラインでも使用する",
      },
      {
        label: "UTF-16 editing",
        description: "BOM がある UTF-16LE と UTF-16BE のみ編集できる",
      },
      {
        label: "offline binary cache",
        description: "ブラウザー容量内で同期済みバイナリーを保持する",
      },
      {
        label: "persistent browser storage",
        description: "ブラウザーが永続化を許可した場合に限り有効になる",
      },
      {
        label: "local replica storage",
        description:
          "OPFS 対応ブラウザーでは OPFS を使い、非対応ブラウザーでは IndexedDB へフォールバックする",
      },
      {
        label: "replica priority and storage UI",
        description:
          "設定から端末の概算使用量・容量、永続化許可、オンライン限定ファイルと容量不足の除外理由を確認。初期複製はテキスト、画像・PDF、その他バイナリーの順。容量が取得できないブラウザーでも一覧を表示する",
      },
      {
        label: "local replica erase",
        description:
          "確認後にこのブラウザーの複製・下書き・保留操作を消去し、明示再開まで同期を停止。Web Locks対応環境で、ほかのSlateタブを閉じて実行。サーバーと別端末は消去せず、オフライン複製の遠隔消去はできない",
      },
      {
        label: "full-text bigram search",
        description:
          "AND・フレーズ・4種類の絞り込み、RE2ソース検索と現在ファイル・Vault全体の候補選択・差分付き置換。検索は最大100件、置換候補は最大100,000件。置換はオンラインで未同期編集と競合がない場合だけ適用",
      },
      {
        label: "attachments",
        description:
          "設定した添付先へ、添付ボタン、ファイルドロップ、貼り付け、OS共有から添付。オフラインでも端末の保存容量内で原データと本文を保持して再接続後に同期。同名衝突は両版を保持し、オンライン添付は重複排除に対応",
      },
      {
        label: "orphan asset detection",
        description:
          "Markdown・HTML・CSSの参照解析、SQLiteの既知参照履歴、内容確認、確認付きTrash。CSSのエスケープ表現と一部のHTML名前付き文字参照は完全には解析しない",
      },
      {
        label: "references pane",
        description:
          "TOC、未参照アセット、属性、バックリンク、外向きリンク、壊れたリンクを切り替える右ペイン。リンク関係はサーバースキャン後に更新し、最新の完了結果を全ファイル分オフライン保持する",
      },
      {
        label: "move link maintenance",
        description:
          "単一・一括移動前の標準Markdown・wikiリンク影響確認、確認後の一括更新、クラッシュ復旧、対象が変わっていない場合の操作単位Undo。自動更新は既定で有効で、サーバー共通設定から切り替えられる",
      },
      {
        label: "recoverable file Undo",
        description:
          "作成、単一・一括複製、Explorer単一・複数アップロード、単一Trash、復元と一括Trashを、対象が変わっていない場合だけ元に戻す。複数項目の作成処理は1操作として扱い、作成途中の失敗は補償する。Undo中に外部変更で一部だけ処理できた場合は上書きせず部分競合にする",
      },
      {
        label: "Trash restore and manual purge",
        description:
          "元パス・別パスへの復元、競合時の復元先選択、確認付き完全削除。別ファイルシステムのコピー途中停止時は両方を保持して競合にする",
      },
      {
        label: "durable online batch Trash",
        description:
          "1 回の確認と HTTP リクエストで実行し、サーバーの親子操作台帳から途中失敗、応答喪失、タブ終了、プロセス停止後も完了または補償復元へ収束する。外部変更で補償できない場合は上書きせず競合にする",
      },
      {
        label: "revision content store and UI",
        description:
          "保存と観測した外部更新の旧内容を保持し、履歴ペインで比較、確認付き復元、直前の保存・復元のUndo。初回取り込み前の旧内容は復元不可。履歴の参照と操作はオンライン",
      },
      {
        label: "Remote MCP",
        description:
          "tailnet内のStreamable HTTP。Vault参照、検索、通常編集・作成、確認付き一括保存・複製・移動・Trash・復元・リンク修復、表示テキストとHTML依存一覧、最大50 MiBの内容取得と期限付き添付URL。端末内ドラフトは参照できない",
      },
      {
        label: "full offline mutations",
        description:
          "作成、添付、一括アップロード、複製、Trash、単一・一括移動と改名を端末へ保持して再接続後に同期。競合した移動は確認した原本とローカル内容を別の復旧先へコピーして再開する",
      },
      {
        label: "multi-device merge",
        description:
          "同名添付・アップロード・複製の両版保持と、外部バイナリー変更との競合時の原バイトの取得・サーバー版採用。競合を強制上書きしない",
      },
      {
        label: "cross-browser release tests",
        description:
          "Desktop Chrome・Edge、Pixel 7・iPhone 13・iPad Pro 11 の端末エミュレーションで操作・オフライン起動・編集保持・再同期・競合を検査。実機は必須にせず、OS 統合機能は検証範囲外",
      },
    ],

    planned: [],

    unsupported: [
      { label: "multiple Vaults", description: "複数 Vault の同時利用" },
      {
        label: "built-in authentication and agents",
        description: "Slate 内蔵の認証と agent ランタイム",
      },
      {
        label: "non-MCP agent integration",
        description: "MCP を使えないクライアント専用の agent 連携経路",
      },
      {
        label: "Obsidian community plugins",
        description: "Obsidian コミュニティープラグイン",
      },
      { label: "Dataview", description: "Obsidian Dataview" },
      { label: "Canvas", description: "Obsidian Canvas" },
      { label: "Bases", description: "Obsidian Bases" },
      { label: "block references", description: "ブロック参照" },
      { label: "graph visualization", description: "グラフの可視化" },
      {
        label: "arbitrary app plugins",
        description: "任意のアプリプラグイン",
      },
      {
        label: "inline editor Live Preview",
        description: "Obsidian 式のエディター内 Live Preview",
      },
      { label: "arbitrary split panes", description: "任意の縦横分割ペイン" },
      { label: "arbitrary shortcuts", description: "ショートカットの任意変更" },
      { label: "symlink traversal", description: "シンボリックリンクの走査" },
      { label: "automatic Trash purge", description: "Trash の自動空化" },
      {
        label: "PDF text extraction/search and OCR",
        description: "PDF 本文抽出、PDF の Vault 全文検索、OCR",
      },
      {
        label: "HTML Run network and storage",
        description: "HTML Run からの外部通信と永続ストレージ",
      },
      {
        label: "public Internet MCP",
        description: "公開インターネットから到達できる MCP",
      },
      { label: "light theme", description: "ライトテーマ" },
    ],
  },
  sync: {
    conflict: (path: string) => `同期競合: ${path}`,
    local: "ローカル版",
    server: "サーバー版",
    bytes: (size: string | undefined) => `${size ?? ""} バイト`,
    serverDeleted: "サーバーでは削除されています",
    downloadLocal: "ローカル版をダウンロード",
    downloadEdits: "編集内容をダウンロード",
    keepLocal: "ローカル版を保持",
    downloadServer: "サーバー版をダウンロード",
    useServer: "サーバー版を使用",
    updateTitle: "アプリ更新",
    updateAvailable: "更新を利用できます。",
    updatePending: "保留中の編集を同期してから適用できます。",
    applyUpdate: "更新を適用",
    persistence: (status: string) => `永続ストレージ: ${status}`,
    checking: "確認中",
    allowed: "有効",
    denied: "未許可",
    resumeBusy:
      "ほかの Slate タブが処理中です。処理が終わってから、同期を再開してください。",
    resumeFailed: "同期を再開できませんでした。再試行してください。",
    erased: "この端末の Vault データを消去しました",
    erasedHelp:
      "サーバーとほかの端末のデータは残っています。同期を再開するまで、この端末には複製しません。",
    resume: "同期を再開",
    preparingErase: "端末内データの消去を準備しています。",
    eraseBlocked:
      "ほかの Slate タブが開いています。端末内データは消去していません。ほかのタブを閉じて再試行してください。",
    eraseFailed:
      "端末内データの消去は完了していません。消去を再試行してください。",
    retryErase: "消去を再試行",
    initializationBlocked: "別の Slate タブを閉じてから再試行してください。",
    initializationFailed:
      "ローカルデータを準備できませんでした。再試行してください。",
    retry: "再試行",
    initializing: "ローカルデータを準備中",
  },
  properties: {
    title: "属性",
    types: {
      text: "テキスト",
      number: "数値",
      boolean: "真偽値",
      date: "日付",
      datetime: "日時",
      link: "内部リンク",
      list: "リスト",
    },
    invalidYaml: (line: number, column: number) =>
      `${line}行${column}列のYAMLが不正です。ソースを修正してください。`,
    managedError:
      "created_at と updated_at は自動管理されるため変更できません。",
    duplicateError: "同じ名前の属性がすでにあります。",
    unsupportedError: "入力値の種類を維持できないため変更しませんでした。",
    staleError:
      "属性が更新されています。現在の値を確認してやり直してください。",
    missingError: "対象の属性が見つかりません。",
    serializationError:
      "YAMLを安全に書き戻せませんでした。ソースは変更していません。",
    invalidName: "空でなく、改行を含まない属性名を入力してください。",
    selectKind: "種類を選択",
    item: (index: number) => `項目 ${index}`,
    deleteItem: (index: number) => `項目 ${index}を削除`,
    addItemKind: "追加する項目の種類",
    addItemValue: "追加する項目の値",
    addItem: "項目を追加",
    property: (key: string) => `プロパティー ${key}`,
    name: "属性名",
    rename: "属性名を変更",
    remove: "属性を削除",
    managed: "自動管理・読み取り専用",
    sharedType: "Vault共通型",
    inferType: "ファイルの値から判断",
    unsupportedYaml: "未対応のYAML",
    mismatch: (actual: string, declared: string) =>
      `型が不一致です。値は ${actual}、共通型は ${declared} です。値を保持し、変換まで読み取り専用にします。`,
    previewConversion: "値の変換をプレビュー",
    readOnlyYaml: "読み取り専用のYAML",
    value: "値",
    loadTypesFailed:
      "Vault共通型を取得できませんでした。型の設定は接続後に行えます。",
    savedType: "共通型を保存しました。文書の値は自動変換しません。",
    saveTypeFailed: "共通型を保存できませんでした。接続を確認してください。",
    repairPreviewFailed: (error: string) =>
      `修復プレビューを取得できませんでした: ${error}`,
    repaired: "管理日時を修復しました。履歴から元に戻せます。",
    repairFailed: (error: string) =>
      `管理日時を修復できませんでした。プレビューからやり直してください: ${error}`,
    finiteNumber: "有限の数値を入力してください。",
    missingManaged: (keys: string[]) =>
      `${keys.join(" と ")} は次の保存成功時に作成されます。`,
    previewRepair: "管理日時の修復プレビュー",
    repairTitle: "管理日時の修復",
    estimates: "管理日時の推定値",
    estimateHelp:
      "実際の作成日時を保証する値ではありません。推定元と修復後の内容を確認してください。",
    estimate: (field: string) => `${field}（推定値）`,
    birthtime: "ファイル作成日時",
    observation: "保持された最古の観測日時",
    mtime: "ファイル更新日時",
    repairedDocument: "修復後のドキュメント",
    confirmRepair: "確認した推定値で修復",
    cancelRepair: "修復をキャンセル",
    empty: "編集できる属性はまだありません。",
    add: "属性を追加",
    newName: "新しい属性名",
    newKind: "新しい属性の種類",
    newValue: "新しい属性の値",
  },
  conversion: {
    invalidYaml: (path: string) => `${path}: YAMLが不正なため変換しません`,
    unsupported: (path: string) => `${path}: 変換できない値を保持します`,
    loadFailed:
      "変換候補を読み込めませんでした。接続を確認して開き直してください。",
    failed:
      "変換を完了できませんでした。値の変更、未同期の編集、接続を確認し、プレビューからやり直してください。",
    title: (key: string) => `${key} の型変換`,
    help: (kind: string) =>
      `Vault全体で ${kind} に変換できる値の差分を確認します。変換できない値は保持します。共通型の設定と値の変換は別の操作です。`,
    checking: "候補を確認しています。",
    applying: "値を変換しています。",
    empty: "変換する値はありません。",
    selectFile: (path: string) => `${path} を変換`,
    showDiff: "差分を表示",
    fileDiff: (path: string) => `${path} の変換差分`,
    comparison: "属性変換前と変換後の比較",
    comparisonCaption: "変換前 / 変換後",
    apply: "選択した値を変換",
  },
  explorer: {
    actions: (label: string) => `${label} の操作`,
    selectedItems: (count: number) => `${count}項目`,
    cutSelection: "選択項目を切り取り",
    copySelection: "選択項目をコピー",
    moveSelection: "選択項目を移動",
    downloadSelection: "選択項目をダウンロード",
    trashSelection: "選択項目をTrashへ移動",
    createFile: "ファイルを作成",
    createDirectory: "ディレクトリを作成",
    upload: "ファイルをアップロード",
    paste: "貼り付け",
    renameMove: "名前変更・移動",
    duplicate: "複製",
    cut: "切り取り",
    copy: "コピー",
    copyPath: "パスをコピー",
    copyLink: "内部リンクをコピー",
    trash: "Trashへ移動",
    root: "ルート",
    endSelection: "複数選択を終了",
    startSelection: "複数選択を開始",
    showHidden: "隠しファイルを表示",
    sort: "並べ替え",
    name: "名前",
    files: "ファイル",
  },
  trash: {
    occupied: "元の場所は使用中です。別の復元先を指定してください。",
    missing: "Trashの対象が見つかりません。一覧を更新してください。",
    changed: "Trashの内容が一覧表示後に変わりました。一覧を更新してください。",
    failed: (code: string) => `操作に失敗しました: ${code}`,
    count: (count: number) => `${count}件`,
    refresh: "更新",
    loading: "Trashを読み込み中",
    empty: "Trashは空です",
    items: "Trashの項目",
    unknownPath: "元のパスは不明",
    restoreOriginal: "元の場所へ復元",
    restoreElsewhere: "別の場所へ復元",
    purge: "完全に削除",
    destination: "復元先",
    restoreHere: "この場所へ復元",
    confirmPurge: "完全削除の確認",
    purgeWarning: (name: string) =>
      `${name} を完全に削除します。元に戻せません。`,
    executePurge: "完全削除を実行",
  },
  history: {
    comparison: "履歴と現在の比較",
    comparisonCaption: "選択した版 / 現在の内容",
    loadFailed: "履歴を取得できませんでした。接続を確認して更新してください。",
    versionFailed: "この版の内容を取得できませんでした。",
    restored: "復元しました。",
    undone: "取り消しました。",
    operationFailed:
      "履歴の操作に失敗しました。現在の内容を確認して再試行してください。",
    title: "変更履歴",
    heading: "履歴",
    openFile: "履歴を確認するファイルを開いてください。",
    unavailable: "履歴を利用できません。",
    refresh: "履歴を更新",
    loading: "履歴を読み込み中",
    undo: "直前の保存・復元を取り消す",
    empty: "保持された履歴はありません。",
    contentUnavailable: "内容未保持（復元不可）",
    binary: "バイナリ",
    binaryInfo: (type: string, size: string) =>
      `この版: ${type} / ${size} bytes（テキスト比較不可）`,
    download: "この版をダウンロード",
    restore: "この版を復元",
    confirmRestore: "履歴の復元を確認",
    confirmUndo: "履歴操作の取り消しを確認",
    confirmPath: (path: string) => `${path} の現在の内容を`,
    replaceVersion: (revision: string) =>
      `選択した版 ${revision} で置き換えます。`,
    returnBefore: "直前の保存・復元前の内容へ戻します。",
    executeRestore: "復元を実行",
    executeUndo: "取り消しを実行",
  },
  references: {
    title: "リンク関係",
    openFile: "リンク関係を確認するファイルを開いてください。",
    noOutgoing: "外向きリンクはありません",
    noBacklinks: "バックリンクはありません",
    noBroken: "壊れたリンクはありません",
    findRepair: "修復候補を探す",
    rescan: "再スキャン",
    types: "リンク種別",
    outgoingLabel: (count: number) => `外向きリンク ${count}`,
    backlinksLabel: (count: number) => `バックリンク ${count}`,
    brokenLabel: (count: number) => `壊れたリンク ${count}`,
    outgoingCount: (count: number) => `外向き ${count}`,
    backlinksCount: (count: number) => `被リンク ${count}`,
    brokenCount: (count: number) => `壊れ ${count}`,
    occurrences: (count: number) => `${count} 箇所`,
    rescanning: "再スキャン中です。表示中のリンク関係は前回の結果です。",
    loading: "リンクを読み込み中です。",
    unreadable: "読み取れない参照元があるため、リンク関係は不完全です。",
    scanning: "Vaultスキャン中のため、リンク関係はまだ確定していません。",
    incomplete:
      "Vaultスキャンが完了していないため、リンク関係はまだ確定していません。",
  },
  repair: {
    title: "壊れたリンクを修復",
    help: "Vault全体のMarkdown・Wiki・HTML・CSSの参照を修復します。候補は履歴に保持した内容との一致から推定した移動先です。同じ内容のコピーも含まれるため、移動先と差分を確認してください。",
    loadFailed:
      "修復候補を取得できませんでした。接続を確認して開き直してください。",
    previewFailed:
      "修復差分を作成できませんでした。候補の内容が変わった可能性があります。開き直して再確認してください。",
    refreshFailed:
      "サーバーの修復は完了しましたが、端末の内容を更新できませんでした。再読込して内容を確認してください。",
    failed:
      "修復を完了できませんでした。対象の変更、未同期の編集、確認期限、接続を確認し、候補から再確認してください。",
    busy: "処理中です。",
    empty: "保持された履歴と一致する修復候補はありません。",
    destination: (path: string) => `${path} の移動先`,
    skip: "修復しない",
    latestMatch: "最後に保持した内容と一致",
    historicalMatch: "過去に保持した内容と一致",
    changedMatch: "両パスの履歴が一致・現在は変更あり",
    reference: (path: string, count: number) => `${path} (${count} 箇所)`,
    preview: "修復をプレビュー",
    summary: (files: number, count: number, expires: string) =>
      `${files} ファイル・${count} 箇所。確認の有効期限: ${expires}（最大5分）`,
    comparison: "修復前と修復後の比較",
    comparisonCaption: "修復前 / 確認後に保存する内容",
    apply: "確認したリンクを一括修復",
  },
  orphans: {
    title: "未参照アセット",
    scanning: "スキャン中",
    help: "既定の _assets と、設定した添付先（変更前のものも含む）の候補です。 最後のスキャン時点で Markdown・HTML・CSS から参照がないファイルを表示します。Trash の直前にも再確認します。",
    analyzing: "未参照アセットを判定中です。",
    incomplete:
      "読み取れない参照元があるため、未参照かどうかの判定を保留しています。",
    empty: "候補はありません",
    open: (path: string) => `${path} を開く`,
    currentInfo: (size: string) => `現在の参照なし・${size}`,
    pastReferences: (count: number) => `過去の参照 ${count}`,
    unknownHistory: "既知の参照履歴なし",
    trash: (path: string) => `${path} をTrashへ移動`,
    rechecking: "再確認中",
  },
  editor: {
    title: "ソースエディター",
    heading1: "見出し1",
    heading2: "見出し2",
    heading3: "見出し3",
    heading4: "見出し4",
    heading5: "見出し5",
    heading6: "見出し6",
    blockquote: "引用",
    bulletList: "箇条書き",
    orderedList: "番号付きリスト",
    taskList: "タスクリスト",
    strikethrough: "取り消し線",
    highlight: "ハイライト",
    inlineCode: "インラインコード",
    inlineMath: "インライン数式",
    callout: "Callout",
    footnote: "脚注",
    codeBlock: "コードブロック",
    mathBlock: "数式ブロック",
    mermaid: "Mermaid",
    insertTable: "表を挿入",
    tableRows: "本文行数",
    tableColumns: "列数",
    formatTable: "表を整形",
    rowBefore: "上に行を追加",
    rowAfter: "下に行を追加",
    deleteRow: "行を削除",
    rowUp: "行を上へ移動",
    rowDown: "行を下へ移動",
    columnBefore: "左に列を追加",
    columnAfter: "右に列を追加",
    deleteColumn: "列を削除",
    columnLeft: "列を左へ移動",
    columnRight: "列を右へ移動",
    alignLeft: "左揃え",
    alignCenter: "中央揃え",
    alignRight: "右揃え",
    bold: "太字",
    boldShortcut: "太字 (Mod+B)",
    italic: "斜体",
    italicShortcut: "斜体 (Mod+I)",
    markdownInsert: "Markdown挿入",
    insertMenu: "挿入…",
    tableEdit: "表編集",
    tableMenu: "表…",
    insertLink: "リンクを挿入",
    linkShortcut: "リンクを挿入 (Mod+K)",
    link: "リンク",
    attachment: "添付",
    selectAttachment: "添付ファイルを選択",
    linkStyle: "リンク形式",
    wikiStyle: "Wiki",
    markdownStyle: "Markdown",
    linkTarget: "リンク先",
    targetPlaceholder: "Vaultパス、#見出し、ファイル名#見出し、URL",
    linkLabel: "リンク表示名",
    labelPlaceholder: "表示名（省略可）",
    insert: "挿入",
    code: "コード",
    math: "数式",
    content: "内容",
    calloutBody: "> 内容",
    calloutHeading: "> [!NOTE] 見出し\n",
    column: "列",
  },
  workspace: {
    readOnly: "読み取り専用",
    savePending: "保存待ち",
    saving: "保存中",
    synced: "同期済み",
    conflict: "競合",
    saveError: "保存エラー",
    tocTitle: "文書の目次",
    toc: "目次",
    noHeadings: "見出しはありません",
    noMatches: "一致する項目がありません",
    ownershipContentFailed:
      "最新の編集内容を取得できませんでした。ファイルを開き直してください。",
    ownershipFailed: "編集権を取得できませんでした。",
    handoffFailed: "保存できないため、編集権を引き渡せませんでした。",
    sharesRetentionFailed:
      "共有ファイルをすべて保持できませんでした。元のアプリから再共有してください。",
    sharesLoadFailed: "共有ファイルを読み込めませんでした。",
    sharesPartialFailure:
      "添付できなかったファイルは保持しています。再試行してください。",
    sharesAttachFailed:
      "共有ファイルを添付できませんでした。ファイルは保持しています。",
    sharesTitle: "共有されたファイル",
    sharesOpenDocument: "添付先の文書を開いてください。",
    sharesOffline: "オフラインで添付し、再接続後に同期できます。",
    sharesAppend: "この文書の末尾に添付",
  },
  preview: {
    embedLoading: "埋め込みを読み込み中…",
    embedFailed:
      "埋め込みを読み込めませんでした。リンクからファイルを確認してください。",
    markdownTitle: "Markdown Safeプレビュー",
    htmlTitle: "HTML Safeプレビュー",
    resizeImage: "画像幅を変更",
    cssFailure: (paths: string) => `CSSを読み込めませんでした: ${paths}`,
    mermaidTitle: "Mermaidダイアグラム",
    mermaidLoading: "Mermaidを描画中…",
    mermaidSourceLimit: (count: string) =>
      `${count} 文字を超えるMermaidは描画できません`,
    mermaidSyntaxLimit: (count: string) =>
      `${count} 構文要素を超えるMermaidは描画できません`,
    mermaidExternalResource: "外部リソースを読み込むMermaidは描画できません",
    renderError: "描画エラー",
    mermaidFailed: (message: string) => `Mermaidを描画できません: ${message}`,
  },
  run: {
    title: "HTML Run",
    hostTitle: "HTML Run ホスト",
    unconfigured: "実行サービスが設定されていません。",
    browserUnsupported:
      "このブラウザーはRunの通信隔離に対応していません。Chrome 152以降など、対応するブラウザーで開いてください。",
    secureContextRequired: "RunにはHTTPSまたはlocalhostへの接続が必要です。",
    dependencyUnavailable:
      "同期済みの依存ファイルを取得できません。オンラインで同期してから再実行してください。",
    dependencyLimit: "依存ファイルが上限の256件を超えています。",
    sizeLimit: "実行データが上限の50 MiBを超えています。",
    depthLimit: "依存の再帰が上限の8段を超えています。",
    cssCycle: "CSSの循環した読み込みには対応していません。",
    dynamicImport:
      "実行時に計算するmoduleの読み込み先を固定できません。文字列で指定してください。",
    hostUnavailable:
      "実行サービスの準備が完了しませんでした。接続を確認して再実行してください。",
    preparationFailed: "HTML Runを準備できませんでした。",
    errorTarget: (path: string) => ` 対象: ${path}`,
    snapshot:
      "この実行の依存ファイルを固定します。再実行は閉じてからRunを押してください。",
    iosUnverified: "iOS・iPadOSの実機動作は未確認です。",
    preparing: "実行を準備しています。",
    running: (dependencies: number | undefined) =>
      `実行中 · 依存ファイル ${dependencies ?? ""} / 最大256件`,
  },
  image: {
    title: "画像ビューアー",
    toolbar: "画像操作",
    stage: "画像表示領域",
    zoomIn: "拡大",
    zoomOut: "縮小",
    actualSize: "実寸",
    fit: "画面に合わせる",
    rotateLeft: "左回転",
    rotateRight: "右回転",
    fullscreen: "全画面",
    fullscreenFailed: "全画面表示を開始できませんでした。",
  },
  media: {
    audioTitle: "音声ビューアー",
    videoTitle: "動画ビューアー",
    audioFailed: "音声を再生できません。",
    videoFailed: "動画を再生できません。",
    infoTitle: "ファイル情報",
    symlinkInfo:
      "シンボリックリンクです。リンク先を開かず、リンク自体の情報だけを表示します。",
    path: "パス",
    type: "種類",
    symlink: "シンボリックリンク",
    linkTarget: "リンク先",
    size: "サイズ",
    updatedAt: "更新日時",
  },
  pdf: {
    title: "PDFビューアー",
    pageCanvas: (number: number) => `${number}ページ`,
    pageFailed: "このページを描画できませんでした。",
    passwordProtected:
      "パスワードで保護されたPDFは表示できません。ダウンロードして開いてください。",
    loadFailed: "PDFを読み込めませんでした。ダウンロードして確認できます。",
    searchFailed: "PDFの本文を検索できませんでした。",
    previousPage: "前のページ",
    page: "ページ",
    nextPage: "次のページ",
    scale: "拡大率",
    search: "PDF内検索",
    caseSensitive: "大文字と小文字を区別",
    previousMatch: "前の一致",
    nextMatch: "次の一致",
    searching: "本文を検索中です。",
    matchCount: (selected: number, count: number) => `${selected} / ${count}件`,
    loading: "PDFを読み込んでいます。",
    thumbnails: "PDFサムネイル",
    thumbnail: (number: number) => `${number}ページのサムネイル`,
  },
  search: {
    title: "全文検索",
    query: "検索語",
    regex: "正規表現（RE2）",
    currentFileOnly: "現在のファイルだけ",
    regexHelp:
      "ソース本文をRE2互換の正規表現で検索します。最大4KiB、最大100件のファイルを表示します。大文字と小文字を区別し、(?i)や(?m)も使えます。",
    textHelp:
      "ファイル名・title・パス・タグ・属性・見出し・本文を検索します。空白区切りは AND、引用符で囲むとフレーズを検索します。最大100件を表示します。",
    filtersHelp:
      "絞り込み: path:notes、ext:md、tag:work、property:status=done。空白を含む値は引用符で囲めます。",
    currentReplacement: "現在ファイルの置換",
    vaultReplacement: "Vault全体の置換",
    replacement: "置換後",
    replacementHelp:
      "$1などのキャプチャ、$&、$<name>、$$を使えます。候補は最大100,000件。適用はオンラインで、未同期編集と競合を解消してから行います。",
    preview: "置換をプレビュー",
    candidateSummary: (count: number, selected: number) =>
      `${count}件の候補、${selected}件を選択`,
    selectAll: "すべて選択",
    clearSelection: "選択を解除",
    candidate: (index: number) => `置換候補${index}`,
    emptyText: "空文字",
    deletion: "削除",
    previousCandidates: "前の候補",
    nextCandidates: "次の候補",
    comparisonFile: "差分を表示するファイル",
    comparison: "置換前と置換後の比較",
    comparisonCaption: "置換前 / 選択した候補の置換後",
    apply: "選択した候補を置換",
    loading: "検索中です。",
    localScope: "この端末に保持したファイルを検索しています。",
    unavailableFiles: (count: number) =>
      `本文を検索できないファイル: ${count}件`,
    noMatches: "一致するファイルがありません",
    localConflict: "競合中のローカル版",
    unsyncedContent: "未同期の内容",
    candidateLimit:
      "置換候補が100,000件を超えています。検索範囲か正規表現を絞ってください。",
    previewFailed:
      "置換をプレビューできませんでした。正規表現と接続状態を確認してください。",
    stalePreview: "対象の内容が変わりました。もう一度プレビューしてください。",
    replacementFailed:
      "置換できませんでした。接続状態を確認し、対象が変わった場合はファイルを開き直してください。",
    invalidPattern:
      "RE2で使える正規表現を入力してください。先読み・後読み・後方参照は使えません。",
    failed: "検索できませんでした。検索語と接続状態を確認してください。",
  },
} as const;
