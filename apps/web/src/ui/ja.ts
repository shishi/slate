export const ja = {
  commands: {
    editor: (label: string) => `エディター: ${label}`,
    files: (label: string) => `ファイル一覧: ${label}`,
    viewer: (label: string) => `ビューアー: ${label}`,
    openSettings: "設定を開く",
    openLanguage: "表示言語の設定を開く",
    openActivity: "アクティビティを開く",
    syncStatus: "同期状況を表示",
    diagnostics: "診断情報を表示",
    showToc: "目次を表示",
    showOrphans: "未参照ファイルを表示",
    showHistory: "変更履歴を開く",
    showProperties: "文書の属性を開く",
    showLinks: "リンク関係を表示",
    runHtml: "現在のHTMLを実行",
    scrollSync: "スクロール連動を切り替える",
    lineWrapping: "エディターの折り返しを切り替える",
    lineNumbers: "エディターの行番号を切り替える",
    downloadDocument: "現在のファイルをダウンロード",
    repairLinks: "リンクの修復候補を探す",
    conflict: "現在のファイルの競合解決を表示",
    recovery: "未同期編集の復旧候補を表示",
    persistence: "保存の保護設定を開く",
    eraseLocal: "端末内データの消去画面を開く",
  },
  common: {
    close: "閉じる",
    cancel: "キャンセル",
    save: "保存",
    saving: "保存中…",
    source: "編集",
    safePreview: "プレビュー",
    splitPreview: "分割表示",
    unavailable: "取得不可",
    bytes: "バイト",
    download: "ダウンロード",
    downloadFailed:
      "ファイルをダウンロードできませんでした。接続と保存状態を確認してください。",
    unknown: "不明",
    closeLabel: (label: string) => `${label}を閉じる`,
    list: (values: string[]) => values.join("、"),
    parenthesized: (text: string) => `（${text}）`,
  },
  shortcuts: {
    title: "ショートカット一覧",
    basic: "基本の編集操作",
    app: "Slate 固有の操作",
    table: "Markdown の表内",
    undo: "入力を元に戻す",
    indent: "字下げ／字下げを戻す（表内はセル移動）",
    leaveEditor: "本文エディターから次の操作へ移動",
    nextCell: "次のセルへ移動",
    previousCell: "前のセルへ移動",
    modifiers:
      "Ctrl/Cmd は Windows・Linux では Ctrl、macOS では Command（⌘）です。Alt は macOS では Option です。",
    help: "入力欄以外で ? を押すと開きます。Esc または閉じるボタンで戻れます。",
  },
  settings: {
    textWarningMiB: "大容量テキストの警告閾値 (MiB)",
    textMaxMiB: "テキスト編集の上限 (MiB)",
    title: "設定",
    eraseTitle: "端末内データの消去",
    eraseLocal:
      "このブラウザーのこのサイトにある Vault の複製、下書き、保留操作、競合、復旧記録と Vault に関する端末設定と未添付の共有ファイルを消去します。未同期の内容は失われ、元に戻せません。",
    eraseServer:
      "サーバーの Vault・履歴・ごみ箱・設定、別のブラウザー・プロファイル・端末のデータは消去しません。オフライン端末の複製は遠隔消去できません。",
    eraseRequests:
      "消去のために新たなサーバー変更は送信しません。すでに送信済みの処理は取り消せません。オフライン起動用のアプリは残ります。",
    erase: "消去する",
    languageTitle: "表示言語 (Language)",
    languageBrowser: "ブラウザーに合わせる",
    languageHelp:
      "選ぶとページを読み直して切り替えます。未同期の編集は端末に残ります。「ブラウザーに合わせる」では、ブラウザーの言語設定で日本語と英語のうち先にある方を使い、どちらもなければ英語で表示します。",
    languageBusy:
      "添付ファイルの準備か更新の適用が進行中のため、言語を切り替えませんでした。終わってから、もう一度選んでください。",
    languageFailed:
      "編集を端末に保存したことを確認できないため、言語を切り替えませんでした。編集は保持しています。もう一度選んでください。",
    languageOffline:
      "ページを読み直せないため、言語を切り替えませんでした。サーバーに接続してから、もう一度選んでください。",
    languageUnsaved:
      "「ファイルとリンク」に未保存の変更があるため、言語を切り替えませんでした。保存するか元の値に戻してから、もう一度選んでください。",
    languageStorageFailed:
      "ブラウザーに設定を保存できないため、言語を切り替えませんでした。このサイトのデータ保存を許可してから、もう一度選んでください。",
    deviceScope: "変更はすぐに反映し、このブラウザーに保存します。",
    sharedScope: "すべての端末に適用します。変更後に「保存」を押してください。",
    deviceTitle: "この端末の表示とエディター",
    fontsTitle: "フォント",
    uiFont: "画面のフォント",
    textFont: "本文のフォント",
    codeFont: "コードのフォント",
    uiFontName: "画面のフォント名",
    textFontName: "本文のフォント名",
    codeFontName: "コードのフォント名",
    bundledFonts: "同梱フォント",
    localFonts: "ローカルフォント",
    loadLocalFonts: "ローカルフォントを読み込む",
    loadingLocalFonts: "フォントを読み込み中…",
    localFontsHelp:
      "端末のフォント一覧を使うには、ブラウザーに確認が出たら許可してください。一覧はサーバーへ送信しません。",
    localFontsUnavailable:
      "この環境では端末のフォント一覧を取得できません。同梱フォントを選ぶか、フォント名を入力してください。",
    localFontsFailed:
      "端末のフォント一覧を取得できませんでした。このサイトのフォントへのアクセス許可を確認するか、フォント名を入力してください。",
    localFontsLoaded: (count: number) =>
      `${count} 書体のローカルフォントを読み込みました。`,
    customFont: "フォント名を入力…",
    fontHelp:
      "本文は Markdown プレビュー、コードはエディターとコード表示に適用します。ブラウザーが利用できないフォントや収録されていない文字には、代わりのフォントを使います。",
    defaultFont: (family: string) => `標準（${family}）`,
    resetFonts: "フォントを標準に戻す",
    lineWrapping: "長い行を折り返す",
    lineNumbers: "行番号を表示",
    scrollSync: "編集とプレビューのスクロールを連動",
    collapseExplorer: "ファイル一覧を折りたたむ",
    collapseRightPane: "右ペインを折りたたむ",
    markdownMode: "Markdownの表示モード",
    htmlMode: "HTMLの表示モード",
    storageTitle: "この端末のストレージ",
    storageScope:
      "使用量と容量は、このサイト全体のブラウザー保存領域の概算です。サーバーの Vault 使用量ではありません。",
    persistenceTitle: "オフライン用データの保護",
    persistenceDescription:
      "端末の空き容量が減ったとき、ブラウザーによるデータの自動削除を防ぎます。",
    persistenceRequest: "保存の保護をリクエスト",
    persistenceRequesting: "リクエスト中…",
    persistenceHelp:
      "ボタンを押し、ブラウザーに確認が出たら許可してください。確認を表示せず自動で判断するブラウザーもあります。",
    persistenceNeedsHttps:
      "この HTTP 接続では保存の保護をリクエストできません。サーバー側で HTTPS を設定し、HTTPS の URL で開き直してください。URL ごとに保存領域が異なるため、切り替える前に未同期の編集を同期してください。",
    persistenceUnsupported:
      "このブラウザーでは保存の保護をリクエストできません。対応するブラウザーの通常ウィンドウで開いてください。",
    persistenceSuccess: "保存の保護が許可されました。",
    persistenceRejected:
      "ブラウザーが今回は許可しませんでした。確認画面で拒否した場合は、このサイトの権限を見直してください。自動判断の場合、Slate から許可を強制することはできません。未同期の編集は接続できるうちに同期してください。",
    persistenceFailed:
      "保存の保護をリクエストできませんでした。ブラウザーでこのサイトのデータ保存を許可してから、もう一度お試しください。",
    persistenceWarning:
      "許可されても、ブラウザーの「サイトデータを削除」で消したデータは残りません。バックアップの代わりにはなりません。",
    usage: "使用量:",
    capacity: "容量:",
    persistence: "保存の保護:",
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
    sharedTitle: "ファイルとリンク",
    textLimitsTitle: "大きなテキストファイル",
    excludedEntriesTitle: "同期対象外のファイル名",
    excludedEntries:
      ".DS_Store、Thumbs.db、末尾が .swp または ~ のファイル、先頭が .slate-tmp- のファイル、SMB の削除待ちファイル（例：.__smb0006）は同期しません。その他の隠しファイル（.obsidian、.git など）は同期します。",
    autoUpdateLinks: "名前変更・移動時にリンクを自動更新",
    linkUpdateDescription:
      "名前変更・移動の確認時に、Markdown・Wiki リンクの更新も含めます。オフの場合は参照元を変更しません。外部移動後の手動修復はいつでも使えます。",
    assetDirectory: "添付先フォルダー",
    assetDescription:
      "Vault 相対のパスを指定します（例: media/images）。既存の添付ファイルは移動しません。",
    assetFoldersTitle: "アセットとして扱うフォルダー",
    assetFoldersButton: (count: number) =>
      `アセットとして扱うフォルダー（${count}）`,
    currentAssetDirectory: "現在の保存先",
    assetFoldersDescription:
      "既定の _assets と、これまで設定した添付先を保持します。一覧のフォルダー配下は未参照ファイルの判定対象です。クイックオープンでは「添付ファイルを含める」がオフのときに除外します。",
    loading: "設定を読み込んでいます。",
    loadFailed:
      "設定を読み込めませんでした。接続を確認して開き直してください。",
    saved: "設定を保存しました。",
    saveFailed: "設定を保存できませんでした。接続と添付先を確認してください。",
    saveUnconfirmed:
      "設定の保存結果を確認できませんでした。入力内容を保持しています。接続が戻ったら同じ内容で再試行してください。",
  },
  app: {
    activity: "アクティビティ",
    activityRecords: "操作記録",
    workspaceWelcome: "ワークスペース",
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
    moveRecoveryPath: "復旧先のフォルダー名（Vault直下）",
    recoverMove: "復旧コピーを保存して競合を解消",
    recoveringMove: "復旧コピーを保存中",
    moveRecoveryFailed:
      "復旧コピーを完了できませんでした。端末の内容と移動の保留は保持しています。接続と復旧先を確認して、同じ操作を再実行してください。",
    moveRecoveryRefreshFailed:
      "復旧コピーは保存しましたが、サーバーの現在の状態を読み込めませんでした。接続後に一覧を更新してください。",
    moveRecovered: (path: string) =>
      `端末の内容を${path}へ保存し、移動の保留を解消しました。`,
    moveUnavailable:
      "オフライン移動には、配下の全内容、移動先の親フォルダーとサーバー設定を端末に保持する必要があります。リンク修復が有効な場合は、Vault内の全Markdownの内容も必要です。",
    copiedItems: (count: number) => `${count}項目を複製しました。`,
    copyRejected:
      "複製先に同名の項目があるため、複製を保留しています。保存したローカル版を保持しています。",
    copyRejectedUndo: "複製後に編集していなければ保留を取り消せます。",
    copyUnavailable:
      "オフライン複製には、配下の全ファイルの内容と形式、リンクの情報、複製先の親フォルダーをこの端末に保持する必要があります。",
    copyConflictHelp:
      "複製先との衝突で同期を停止しました。両版を保持しています。ローカル版をダウンロードし、別の名前でアップロードできます。",
    moveItems: (count: number) => `${count}項目を移動`,
    confirmTrashItems: (count: number) => `${count}項目のごみ箱への移動を確認`,
    downloadItems: (count: number) => `${count}項目をダウンロード`,
    rejectedTrash: (paths: string[], conflict: boolean) =>
      `${paths.join("、")} の確認した版とサーバーの状態が一致しないため、ごみ箱への移動を停止しました。${
        conflict
          ? "競合しているファイルを開いて版を選んでから、もう一度ごみ箱へ移動してください。"
          : "最新の一覧を確認してから、もう一度ごみ箱へ移動してください。"
      }`,
    trashedItems: (count: number) => `${count}項目をごみ箱へ移動しました。`,
    uploadTarget: (parent: string, count: number) =>
      `${parent || "Vaultルート"} の${count}件`,
    uploadedFiles: (parent: string, count: number) =>
      `${parent ? `${parent} に` : "Vaultルートへ"}${count}件のファイルをアップロードしました。`,
    batchExplorerFailed: (action: string) =>
      `${action}は完了しましたが、ファイル一覧を更新できませんでした。接続を確認して再読み込みしてください。`,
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
      `選択した${count}項目をZIPにまとめてダウンロードを開始しました。`,
    undoBusy: (action: string) =>
      `ファイル操作中のため、${action}を元に戻せませんでした。`,
    undoPending: (action: string) =>
      `未解決の編集があるため、${action}を元に戻せませんでした。`,
    undoSaveFailed: (action: string) =>
      `保存できなかったため、${action}を元に戻せませんでした。`,
    undoAttachmentsBusy: (action: string) =>
      `添付処理中のため、${action}を元に戻せませんでした。`,
    undoPartialRefreshed: (action: string) =>
      `${action}を元に戻す操作が一部だけ完了しました。ファイル一覧を更新したので対象を確認してください。`,
    undoPartialRefreshFailed: (action: string) =>
      `${action}を元に戻す操作が一部だけ完了しました。ファイル一覧を更新できなかったため、再読み込みして対象を確認してください。`,
    undoFailed: (action: string) =>
      `${action}を元に戻せませんでした。操作後に対象が変更されていないか確認してください。`,
    pasted: (paths: string[], parent: string, action: string) =>
      `${paths.join("、")} を ${parent || "Vaultルート"} へ${action}しました。`,
    partialRefreshed: (description: string) =>
      `${description}ファイル一覧を更新したので対象を確認してください。`,
    partialRefreshFailed: (description: string) =>
      `${description}ファイル一覧の更新にも失敗しました。`,
    moved: (source: string, destination: string) =>
      `${source} を ${destination} へ移動しました。`,
    destinationOccupied: (path: string) => `${path} は既に存在します。`,
    movedItems: (count: number, parent: string) =>
      `${count}項目を ${parent || "Vaultルート"} へ移動しました。`,
    trashItemsQueued: (count: number) =>
      `${count}項目のごみ箱への移動を端末に保持しました。送信前なら元に戻せます。再接続後に同期します。`,
    recovered: (path: string) => `${path} に復旧内容を適用しました。`,
    uploadsQueued: (count: number) =>
      `${count}件のファイルを端末に保持しました。再接続後にアップロードします。`,
    attachmentsPending:
      "添付ファイルを端末に保持しています。この編集画面で待つと、送信先の確定後にリンクを挿入します。画面を切り替えた場合は、同期の詳細から添付できます。",
    attachmentsReady:
      "送信が完了しました。同期の詳細から、現在の文書の末尾へ添付できます。",
    attachmentsFailed: (count: number) =>
      `${count}件のファイルを添付できませんでした。`,
    attached: (count: number) => `${count}件のファイルを添付しました。`,
    restored: (path: string) => `${path} を復元しました。`,
    undoTarget: (action: string) => `取り消し対象: ${action} — `,
    operationNotice: "操作通知",
    operationProcessing: "処理中…",
    closeOperationNotice: "操作通知を閉じる",
    undoHelp:
      "対象の変更や復元先の同名項目により、元に戻せない場合があります。",
    recoveryLabel: (path: string) => `移動前の編集 ${path}`,
    originalPath: "元のパス: ",
    tabActions: (path: string) => `${path} のタブ操作`,
    tabMenu: "タブの操作",
    closeFile: (label: string) => `${label} を閉じる`,
    orphanLabel: (count: number) => `未参照ファイル ${count}`,
    orphanCount: (count: number) => `未参照ファイル ${count}`,
    updateLinks: (count: number) => `${count}件のリンクを更新します`,
    linkOccurrences: (count: number) => `（${count}件）`,
    executeTrashItems: (count: number) => `${count}項目をごみ箱へ移動する`,
    create: "作成",
    copyBatch: "一括コピー",
    upload: "アップロード",
    trashAction: "ごみ箱への移動",
    trashBatch: "一括ごみ箱",
    replaceBatch: "一括置換",
    convertBatch: "属性の一括変換",
    repairBatch: "一括リンク修復",
    restore: "復元",
    confirmTrash: "ごみ箱への移動を確認",
    largeFile: "大きなファイルです。編集時の負荷に注意してください。",
    readOnlyLarge: "ファイルが大きすぎるため読み取り専用です。",
    unsupportedEditing: "このファイル形式は本文を編集できません。",
    loadReferencesFailed: "リンク関係を読み込めませんでした。",
    loadVaultFailed: "Vaultを読み込めませんでした。",
    scanStatusFailed: "スキャン状態を確認できませんでした。",
    refreshScanFailed: "スキャン状態を更新できませんでした。",
    scanRecoveryHelp:
      "ファイルやリンクの最新の検査結果を取得できていません。接続を確認して「状態を再確認」を押してください。解消しない場合はサーバーの稼働状態を確認してください。",
    retryScanStatus: "状態を再確認",
    checkingScanStatus: "状態を確認中…",
    trashConflictRefreshFailed: "ごみ箱の競合後に一覧を更新できませんでした。",
    trashed: "ごみ箱へ移動しました。",
    unconfirmedOperationCompleted:
      "結果を確認できていなかった操作が完了しました。",
    trashAlreadyRemoved: "対象はサーバーに既にないため、一覧から外しました。",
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
    conflictSelectionChanged:
      "解決する内容が変わりました。最新の内容を確認して、もう一度選択してください。",
    saveLocalFailed: "ローカル版を保存できませんでした。",
    resolveFailed: "競合を解消できませんでした。もう一度選択してください。",
    orphanPending:
      "未解決の編集があるため、未参照ファイルの再確認を中止しました。",
    orphanSaveFailed:
      "編集中のファイルを保存できないため、未参照ファイルの再確認を中止しました。",
    orphanUnreadable:
      "読み取れない参照元があるため、未参照かどうかを確認できませんでした。",
    orphanReferenced:
      "最新のスキャンで参照が見つかったため、ごみ箱への移動を中止しました。",
    orphanScanFailed:
      "最新の参照状態を確認できないため、ごみ箱への移動を中止しました。",
    cutDone: "切り取りました",
    copyDone: "コピーしました",
    clipboardFailed: "クリップボードへコピーできませんでした。",
    moveAttachmentsBusy: "添付処理中のため、移動を中止しました。",
    movePending: "未解決の編集があるため、移動を中止しました。",
    moveSaveFailed: "保存できなかったため、移動を中止しました。",
    moveRefreshFailed:
      "移動は完了しましたが、更新したファイルを再読み込みできませんでした。",
    fileOperation: "ファイル操作",
    move: "移動",
    moving: "移動しています…",
    copying: "コピーしています…",
    uploading: "アップロードしています…",
    undoneFile: "ファイル操作を元に戻しました。",
    undoFileRefreshFailed:
      "ファイル操作は元に戻りましたが、ファイル一覧を更新できませんでした。",
    undoBatchMoveRefreshFailed:
      "一括移動は元に戻りましたが、復元したファイルを再読み込みできませんでした。",
    undoMoveRefreshFailed:
      "移動は元に戻りましたが、復元したファイルを再読み込みできませんでした。",
    undoneMove: "移動を元に戻しました。",
    refreshExplorerFailed: "ファイル一覧を更新できませんでした。",
    moveBatch: "一括移動",
    batchMoveAttachmentsBusy: "添付処理中のため、一括移動を中止しました。",
    batchMovePending: "未解決の編集があるため、一括移動を中止しました。",
    batchMoveSaveFailed: "保存できなかったため、一括移動を中止しました。",
    batchMoveRefreshFailed:
      "一括移動は完了しましたが、編集中のファイルを再読み込みできませんでした。",
    copyAttachmentsBusy: "添付処理中のため、コピーを中止しました。",
    copyPending: "未解決の編集があるため、コピーを中止しました。",
    copySaveFailed: "保存できなかったため、コピーを中止しました。",
    batchCopyAttachmentsBusy: "添付処理中のため、一括コピーを中止しました。",
    batchCopyPending: "未解決の編集があるため、一括コピーを中止しました。",
    batchCopySaveFailed: "保存できなかったため、一括コピーを中止しました。",
    copySourceMissing: "コピー元が見つかりません。",
    pasteIntoSelf: "フォルダーを自分自身の配下へ貼り付けることはできません。",
    pasteSamePath: "切り取り元と貼り付け先が同じため、移動しませんでした。",
    pasteOccupied: "貼り付け先に同じ名前の項目が存在します。",
    batchMovePartial: "一括移動の一部だけが完了し、元に戻せませんでした。",
    batchCopyPartial: "一括コピーの一部だけが完了し、元に戻せませんでした。",
    pasteFailed: "貼り付けを完了できませんでした。",
    moveExpired: "移動の確認期限が切れました。もう一度確認してください。",
    moveChanged: "移動内容が変わりました。もう一度確認してください。",
    moveLocalPending: "未解決のローカル編集があるため、移動を中止しました。",
    batchMovePartialRefreshed:
      "一括移動の一部だけが完了し、元に戻せませんでした。ファイル一覧を更新したので対象を確認してください。",
    batchTrashPartialRefreshed:
      "一括ごみ箱の一部だけが完了し、元の場所へ戻せませんでした。ファイル一覧とごみ箱を確認してください。",
    recoveryUnconfirmed:
      "復元の結果を確認できていません。元の内容は端末に保持しています。同じ復元先で再試行して結果を確認できます。",
    operationPartiallyCompleted:
      "一部の変更が完了しています。同期の詳細と一覧を確認してください。",
    operationRefreshPending:
      "操作はサーバーで完了しています。最新の表示を取得中です。ほかの作業を続けられます。",
    operationUnconfirmed:
      "操作の結果を確認できていません。要求は端末に保持しています。同期の詳細から送信を再試行して確認できます。",
    scanUnconfirmed:
      "スキャンの開始結果を取得できていません。取得済みの一覧はそのまま使えます。通信が戻った後に、必要に応じて再実行できます。",
    operationFailed: "操作を完了できませんでした。",
    fileCreatedLocally: (path: string) =>
      `「${path}」をこの端末に作成しました。サーバーへの同期を待っています。`,
    directoryCreatedOffline:
      "フォルダーをこの端末に作成しました。再接続後に同期します。",
    batchMoveNamesCollide:
      "同じ名前の項目が含まれるため、この移動先へ一括移動できません。",
    alreadyMoved: "選択項目は既に移動先にあります。",
    trashAttachmentsBusy: "添付処理中のため、ごみ箱への移動を中止しました。",
    trashPending: "未解決の編集があるため、ごみ箱への移動を中止しました。",
    trashSaveFailed: "保存できなかったため、ごみ箱への移動を中止しました。",
    trashQueued:
      "ごみ箱への移動を端末に保持しました。送信前なら元に戻せます。再接続後に同期します。",
    batchTrashAttachmentsBusy:
      "添付処理中のため、ごみ箱への一括移動を中止しました。",
    batchTrashPending:
      "未解決の編集があるため、ごみ箱への一括移動を中止しました。",
    batchTrashSaveFailed:
      "保存できなかったため、ごみ箱への一括移動を中止しました。",
    batchTrashPartial:
      "一括ごみ箱の一部だけが完了し、元の場所へ戻せませんでした。",
    trashUnsynced:
      "保留内容が確定できないか、競合や別のごみ箱操作があるため、ごみ箱への移動を中止しました。",
    trashRequiresCache:
      "オフラインのごみ箱には、対象の内容を端末に保持する必要があります。未同期の作成や編集は先に確定します。リンク先の内容は移動しません。",
    recoveryOpen:
      "復旧先のファイルを開き、このタブで編集権を取得してください。",
    recoveryOwnership: "このタブで編集権を取得してから復旧してください。",
    recoveryFailed:
      "復旧内容を適用できませんでした。対象パスと接続状態を確認してください。",
    recoveryDiscardConfirm:
      "この端末に保持した復旧用のデータを破棄します。この操作は取り消せません。",
    recoveryDiscarded: "復旧用の編集内容を破棄しました。",
    recoveryDiscardFailed: "復旧用の編集内容を破棄できませんでした。",
    uploadUnavailable: "ファイルをアップロードできません。",
    uploadBusy: "ファイル操作中のため、アップロードを中止しました。",
    uploadPartialRefreshed:
      "アップロードの一部だけが完了しました。ファイル一覧を更新したので対象を確認してください。",
    uploadPartialRefreshFailed:
      "アップロードの一部だけが完了し、ファイル一覧の更新にも失敗しました。再読み込みして対象を確認してください。",
    uploadFailed: "ファイルをアップロードできませんでした。",
    closePending: "未解決の編集があるため、タブを閉じませんでした。",
    closeSaveFailed: "保存できなかったため、タブを閉じませんでした。",
    quickOpen: "クイックオープン",
    includeAssets: "添付ファイルを含める",
    newNote: "新しいノートを作成",
    saveFile: "現在のファイルを保存",
    deleteFile: "現在のファイルを削除",
    togglePreview: "編集とプレビューを切り替える",
    splitView: "分割表示にする",
    closeTab: "現在のタブを閉じる",
    closeOtherTabs: "他のタブを閉じる",
    closeRightTabs: "右側のタブを閉じる",
    closeLeftTabs: "左側のタブを閉じる",
    closeAllTabs: "すべてのタブを閉じる",
    unpinTab: "現在のタブの固定を解除",
    pinTab: "現在のタブを固定",
    expandExplorer: "ファイル一覧を展開",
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
    openTrash: "ごみ箱を開く",
    showFiles: "ファイルを表示",
    explorerUpload: "ファイル一覧へファイルをアップロード",
    resizeExplorer: "ファイル一覧幅を変更",
    openFiles: "開いているファイル",
    unpin: "固定を解除",
    pin: "固定",
    pinned: "固定中",
    unpinBeforeClose: "タブを閉じるには固定を解除してください。",
    recentClosedFiles: "最近閉じたファイル",
    selectFile: "ファイルを選択してください",
    displayMode: "表示モード",
    scrollSync: "スクロール連動",
    scrollSyncHelp: "分割表示の編集とプレビューのスクロールを連動",
    mobileEditing: "モバイル編集",
    ownershipHandingOver: "保存して編集権を引き渡しています。",
    ownershipRefreshing: "最新の編集内容を取得しています。",
    ownershipOtherTab: "別のタブで編集中です。このタブは読み取り専用です。",
    trashConflictHelp:
      "ごみ箱への移動を停止しました。元のローカル版と取得できたサーバー版を保持しています。内容を確認してから改めてごみ箱へ移動できます。",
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
      "ローカル編集を保持しています。サーバー版を確認して解消方法を選んでください。",
    resizePreview: "編集・プレビュー幅を変更",
    resizeRightPane: "右ペイン幅を変更",
    rightPane: "右ペイン",
    documentInfo: "文書の情報",
    scanFailed: "スキャンを実行できませんでした。",
    newFilePath: "新しいファイルのパス",
    newDirectoryPath: "新しいフォルダーのパス",
    movePath: "移動先のパス",
    moveDirectory: "移動先フォルダー",
    duplicatePath: "複製先のパス",
    linkImpact: "リンク更新の影響",
    executeTrash: "ごみ箱へ移動する",
    moveWithLinks: "リンクを更新して移動",
    openExplorer: "ファイル一覧を開く",
    recoveryTitle: "移動前の編集を復旧",
    recoveryHelp:
      "自動保存できなかった内容です。現在のファイルへ再適用するか、別のパスへコピーしてください。",
    recoveryUploadHelp:
      "アップロードするファイルを端末に保持しています。コピー先のパスを入力すると、元の内容をその場所に保存できます。",
    recoveryRetainedHelp:
      "この操作は端末に保持しています。復旧先を指定できないため、必要なファイルを確認するまでこの項目を残してください。",
    recoveryContent: "復旧内容",
    recoveryApply: "現在のファイルへ再適用",
    recoveryCopyPath: "コピー先のパス",
    recoveryCopy: "指定先へコピー",
    recoveryDiscardHelp:
      "破棄すると、この端末に保持した復旧用のデータが消えます。",
    discard: "破棄",
    loadingTree: "ファイル一覧を読み込み中",
    capacityError: "容量エラー",
    staleRecovery:
      "移動前の編集を復旧用に保持しました。ファイルを開き直してください。",
    draftError: "下書き保存エラー",
    draftSaving: "下書き保存中",
    saveStatus: "現在の文書の保存状態",
    unsynced: "未同期",
    serverSaveErrorHelp:
      "端末の下書きは保持していますが、サーバーへの保存に失敗しました。接続やサーバーの状態を確認し、保存・同期を再試行してください。",
    savingUnsynced: "保存中・未同期",
    savedUnsynced: "保存済み・未同期",
    savedOnDevice: "この端末に保存済み・未同期",
    unsyncedHelp:
      "サーバーへの保存は未確認です。接続を確認して保存・同期を再試行してください。",
    serverSavedHelp: "サーバーへの保存を確認済みです。",
    saveFailureHelp:
      "本文をコピーして控え、接続と端末の空き容量を確認して保存を再試行してください。",
    staleRecoveryHelp:
      "ファイルを開き直して、保持した編集内容の復旧先を選んでください。",
    saveConflictHelp:
      "競合解決を開き、保持した内容を確認して採用する版を選んでください。",
    retrySave: "保存・同期を再試行",
    localPending: "ローカル保留",
    offline: "オフライン",
    command: "コマンド",
    loadingFile: "ファイルを読み込み中",
    editHere: "このタブで編集",
    ownershipUnsupported:
      "この環境では複数タブの編集保護を利用できません。同じファイルは一つのタブで編集してください。",
    resolveTitle: "保存競合の解消",
    loadingServer: "サーバーの最新版を取得中",
    refreshServer: "サーバー版を再取得",
    selectExplorerFile: "ファイル一覧からファイルを選択してください。",
    propertiesHelp: "編集可能なMarkdownファイルを開くと表示されます。",
    diagnostics: "診断情報",
  },
  status: {
    title: "診断情報",
    scan: (completed: number, total: number) =>
      `スキャン: ${completed} / ${total}`,
    issues: (count: number) => `確認が必要な項目: ${count} 件`,
    checking: "スキャン状態を確認中",
    offline:
      "診断の更新にはサーバーへの接続が必要です。接続が戻ると状態を再確認します。",
    running: "スキャン中です。項目は順次更新されます。",
    idle: "まだスキャンしていません。「再確認」で開始してください。",
    unavailable:
      "最新の診断を取得できませんでした。接続を確認して「再確認」を押してください。",
    previousResults: "前回取得した結果を表示しています。",
    noIssues: "問題は見つかりませんでした。",
    refresh: "再確認",
    refreshing: "確認中…",
    vault: "Vault 全体",
    openFile: "ファイルを開く",
    openSource: "編集画面を開く",
    openProperties: "属性を開く",
    openLinks: "リンク関係を開く",
    issueDetails: {
      invalid_frontmatter: {
        title: "文書先頭の属性が不正です",
        help: "編集画面で先頭の --- で囲まれた属性を確認し、YAML の構文を修正してください。元の内容は保持しています。",
      },
      missing_timestamp: {
        title: "作成日時・更新日時が不足しています",
        help: "属性の「管理日時の修復プレビュー」で推定値と変更内容を確認してから修復してください。",
      },
      broken_wikilink: {
        title: "Wiki リンクのリンク先が見つかりません",
        help: "リンク関係でリンク切れの対象を確認し、本文のリンク先を修正するか、対象ファイルを作成してください。",
      },
      broken_markdown_link: {
        title: "Markdown リンクのリンク先が見つかりません",
        help: "リンク関係でリンク切れの対象を確認し、本文のリンク先を修正するか、対象ファイルを作成してください。",
      },
      reference_history_unavailable: {
        title: "添付ファイルの参照履歴を読み書きできません",
        help: "サーバーの状態保存先の空き容量と読み書き権限を確認してから再確認してください。過去の参照履歴が欠ける可能性があるため、添付を削除する前に利用状況を確認してください。",
      },
      reference_source_too_complex: {
        title: "リンクが多いため解析を完了できません",
        help: "リンクの区切り記号が解析上限を超えています。文書を分割してから再確認してください。この文書のリンク関係は不完全です。",
      },
      reference_source_unreadable: {
        title: "添付の参照元をテキストとして読めません",
        help: "ファイルの文字コードとサイズを確認してください。対応する文字コードで保存するか、大きな文書を分割してから再確認してください。未参照ファイルの判定は保留しています。",
      },
      symlink_unsupported: {
        title: "シンボリックリンクを解析できません",
        help: "リンク先の内容は解析しません。解析が必要なファイルは実体を Vault 内へコピーしてから再確認してください。",
      },
      unsupported_encoding: {
        title: "文字コードに対応していません",
        help: "元のファイルは保持しています。外部のエディターで文字コードを確認し、UTF-8 で保存してから再確認してください。",
      },
      unsupported_path: {
        title: "ファイル名に使用できない文字があります",
        help: "サーバー側で対象の名前からバックスラッシュ（\\）を除いてから再確認してください。Slate からはこのパスを開けません。",
      },
      vault_unavailable: {
        title: "ファイルまたはフォルダーを読み取れません",
        help: "サーバー側で対象の存在、読み取り権限、Vault の接続状態を確認してから再確認してください。",
      },
    },
    unknownIssue: {
      title: "未対応の診断項目です",
      help: "再確認しても残る場合は、対象と下記の診断コードを添えて管理者に確認してください。",
    },
  },
  sync: {
    synchronize: "Vault 全体を同期",
    syncing: "Vault 全体を同期中",
    vaultStatus: "Vault 全体の同期",
    pendingOperation: "操作結果の確認待ち",
    confirmedOperation: "操作を確認しました",
    rejectedOperation:
      "操作は受け付けられませんでした。対象の画面で内容を確認し、操作し直してください。",
    downloadRetainedUpload: "元のファイルをダウンロード",
    retrySending: "送信を再試行",
    pendingUpload: "送信結果の確認待ちです。保存先はまだ確定していません。",
    confirmedUpload: "送信済み",
    insertUpload: "現在の文書の末尾に添付",
    partial:
      "一部のファイルを取得できませんでした。同期ボタンで再試行できます。",
    unavailableFiles: "取得できなかったファイル",
    failed: "同期できませんでした。接続を確認して再試行してください。",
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
    updatePending: "保留中の編集や操作は、この端末に保存してから更新します。",
    updateApplying: "編集を端末に保存して、更新を適用しています。",
    updateAttachmentBusy:
      "添付ファイルの準備中です。準備が終わってから更新してください。",
    updateSaveFailed:
      "端末への保存を確認できないため、更新していません。編集を保持したまま、もう一度試してください。",
    updateUnavailable:
      "適用する更新を確認できませんでした。編集は保持しています。もう一度試してください。",
    updateFailed:
      "更新の適用を確認できませんでした。編集は保持しています。もう一度試してください。",
    applyUpdate: "更新を適用",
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
    contentReaderUpdate:
      "端末のファイルを読み取るにはアプリの更新が必要です。「再試行」を選んで更新を適用してください。",
    initializationBlocked: "別の Slate タブを閉じてから再試行してください。",
    initializationFailed:
      "ローカルデータを準備できませんでした。再試行してください。",
    initializationStorageFull:
      "端末の空き容量が足りないため、データの移行が止まりました。データは端末に残っています。空き容量を増やしてから再試行してください。",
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
      `${line}行${column}列のYAMLが不正です。本文を修正してください。`,
    managedError:
      "created_at と updated_at は自動管理されるため変更できません。",
    duplicateError: "同じ名前の属性がすでにあります。",
    unsupportedError: "入力値の種類を維持できないため変更しませんでした。",
    staleError:
      "属性が更新されています。現在の値を確認してやり直してください。",
    missingError: "対象の属性が見つかりません。",
    serializationError:
      "YAMLを安全に書き戻せませんでした。本文は変更していません。",
    invalidName: "空でなく、改行を含まない属性名を入力してください。",
    selectKind: "種類を選択",
    item: (index: number) => `項目 ${index}`,
    deleteItem: (index: number) => `項目 ${index}を削除`,
    addItemKind: "追加する項目の種類",
    addItemValue: "追加する項目の値",
    addItem: "項目を追加",
    property: (key: string) => `属性 ${key}`,
    name: "属性名",
    rename: "属性名を変更",
    remove: "属性を削除",
    managed: "自動管理・読み取り専用",
    timestamps: "管理日時",
    timestampLabels: { created_at: "作成日時", updated_at: "更新日時" },
    timestampMissing: "未設定",
    timestampInvalid: "日時が不正です",
    timestampInvalidYaml: "YAMLが不正です",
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
    saveTypeUnconfirmed:
      "共通型の保存結果を確認できませんでした。接続が戻ったら現在の型を確認し、必要なら設定し直してください。",
    repairPreviewFailed: (error: string) =>
      `修復プレビューを取得できませんでした: ${error}`,
    repaired: "管理日時を修復しました。履歴から元に戻せます。",
    repairFailed: (error: string) =>
      `管理日時を修復できませんでした。プレビューからやり直してください: ${error}`,
    finiteNumber: "有限の数値を入力してください。",
    missingManaged: (keys: string[]) =>
      `${keys.join(" と ")} が未設定です。更新日時は編集時に記録し、不足している作成日時はオンライン保存時に推定します。`,
    previewRepair: "管理日時の修復プレビュー",
    repairTitle: "管理日時の修復",
    estimates: "管理日時の推定値",
    estimateHelp:
      "実際の作成日時を保証する値ではありません。推定元と修復後の内容を確認してください。",
    estimate: (field: string) => `${field}（推定値）`,
    birthtime: "ファイル作成日時",
    observation: "保持された最古の観測日時",
    mtime: "ファイル更新日時",
    repairedDocument: "修復後の文書",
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
    hideHidden: "隠しファイルを非表示",
    noSelection: "ファイル一覧で対象を選択",
    vaultRoot: "Vault のルート",
    destination: (path: string) => `操作先: ${path}`,
    actions: (label: string) => `${label} の操作`,
    selectedItems: (count: number) => `${count}項目`,
    cutSelection: "選択項目を切り取り",
    copySelection: "選択項目をコピー",
    moveSelection: "選択項目を移動",
    downloadSelection: "選択項目をダウンロード",
    trashSelection: "選択項目をごみ箱へ移動",
    createFile: "ファイルを作成",
    createDirectory: "フォルダーを作成",
    upload: "ファイルをアップロード",
    paste: "貼り付け",
    renameMove: "名前変更・移動",
    duplicate: "複製",
    cut: "切り取り",
    copy: "コピー",
    copyPath: "パスをコピー",
    copyLink: "内部リンクをコピー",
    trash: "ごみ箱へ移動",
    endSelection: "複数選択を終了",
    startSelection: "複数選択を開始",
    expandAll: "すべてのフォルダーを開く",
    collapseAll: "すべてのフォルダーを閉じる",
    showHidden: "隠しファイルを表示",
    sort: "並べ替え",
    name: "名前",
    files: "ファイル一覧",
  },
  trash: {
    loadFailed: "ごみ箱の一覧を取得できませんでした。",
    title: "ごみ箱",
    previewTitle: "ごみ箱の内容",
    previewHelp: "復元せずに内容を確認できます。編集するには復元してください。",
    previewFailed:
      "内容を読み込めませんでした。接続とごみ箱の一覧を確認してください。",
    emptyDirectory: "このフォルダーは空です。",
    occupied: "元の場所は使用中です。別の復元先を指定してください。",
    missing: "ごみ箱の対象が見つかりません。一覧を更新してください。",
    changed: "ごみ箱の内容が一覧表示後に変わりました。一覧を更新してください。",
    failed: (code: string) => `操作に失敗しました: ${code}`,
    count: (count: number) => `${count}件`,
    deletedAt: "削除日時",
    refresh: "表示を更新",
    loading: "ごみ箱を読み込み中",
    empty: "ごみ箱は空です",
    items: "ごみ箱の項目",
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
    heading: "変更履歴",
    openFile: "履歴を確認するファイルを開いてください。",
    unavailable: "履歴を利用できません。",
    refresh: "表示を更新",
    loading: "履歴を読み込み中",
    undo: "直前の保存・復元を取り消す",
    empty: "保持された履歴はありません。",
    contentUnavailable: "内容未保持（復元不可）",
    binary: "バイナリ",
    binaryInfo: (type: string, size: string) =>
      `この版: ${type} / ${size} バイト（テキスト比較不可）`,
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
    outgoingCount: (count: number) => `外向きリンク ${count}`,
    backlinksCount: (count: number) => `バックリンク ${count}`,
    brokenCount: (count: number) => `壊れたリンク ${count}`,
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
      "サーバーの修復は完了しましたが、端末の内容を更新できませんでした。再読み込みして内容を確認してください。",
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
    title: "未参照ファイル",
    scanning: "スキャン中",
    help: "既定の _assets と、設定した添付先（変更前のものも含む）の候補です。 最後のスキャン時点で Markdown・HTML・CSS から参照がないファイルを表示します。ごみ箱 の直前にも再確認します。",
    analyzing: "未参照ファイルを判定中です。",
    incomplete:
      "読み取れない参照元があるため、未参照かどうかの判定を保留しています。",
    empty: "候補はありません",
    open: (path: string) => `${path} を開く`,
    currentInfo: (size: string) => `現在の参照なし・${size}`,
    pastReferences: (count: number) => `過去の参照 ${count}`,
    pastReference: (kind: string, seenAt: string) => `${kind}・${seenAt}`,
    unknownHistory: "既知の参照履歴なし",
    trash: (path: string) => `${path} をごみ箱へ移動`,
    rechecking: "再確認中",
  },
  editor: {
    undo: "元に戻す",
    redo: "やり直す",
    title: "本文エディター",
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
    boldShortcut: "太字 (Ctrl/Cmd+B)",
    italic: "斜体",
    italicShortcut: "斜体 (Ctrl/Cmd+I)",
    markdownInsert: "Markdown挿入",
    insertMenu: "挿入…",
    tableEdit: "表編集",
    tableMenu: "表…",
    insertLink: "リンクを挿入",
    pasteTitleLink: "タイトル付きリンクを貼り付け",
    pasteLinkCard: "リンクカードを貼り付け",
    linkMetadataLoading: "リンク情報を取得中…",
    linkMetadataFailed:
      "リンク情報を取得できなかったため、URL をそのまま残しました。",
    linkClipboardFailed:
      "クリップボードを読めませんでした。ブラウザーで読み取りを許可して、もう一度貼り付けてください。",
    linkShortcut: "リンクを挿入 (Alt+Shift+K)",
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
    sharesMissing:
      "共有元からファイルを受け取れませんでした。元のファイルを端末へ保存し、添付ボタンから選択してください。",
    sharesLoadFailed: "共有ファイルを読み込めませんでした。",
    sharesPartialFailure:
      "添付できなかったファイルは保持しています。再試行してください。",
    sharesAttachFailed:
      "共有ファイルを添付できませんでした。ファイルは保持しています。",
    sharesTitle: "共有されたファイル",
    sharesOpenDocument: "添付先の文書を開いてください。",
    sharesOffline: "オフラインで添付し、再接続後に同期できます。",
    sharesAppend: "この文書の末尾に添付",
    sharesPending:
      "添付の結果を確認中です。元のファイルは保持しています。ほかの文書で作業できます。このボタンで同じ要求を再試行できます。",
  },
  preview: {
    embedLoading: "埋め込みを読み込み中…",
    embedFailed:
      "埋め込みを読み込めませんでした。リンクからファイルを確認してください。",
    markdownTitle: "Markdown プレビュー",
    htmlTitle: "HTML プレビュー",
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
    title: "HTML実行",
    hostTitle: "HTML実行 ホスト",
    frameTitle: "HTML実行フレーム",
    unconfigured: "実行サービスが設定されていません。",
    browserUnsupported:
      "このブラウザーはHTML実行の通信隔離に対応していません。Chrome 152以降など、対応するブラウザーで開いてください。",
    secureContextRequired:
      "HTML実行にはHTTPSまたはlocalhostへの接続が必要です。",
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
    preparationFailed: "HTML実行を準備できませんでした。",
    errorTarget: (path: string) => ` 対象: ${path}`,
    snapshot:
      "この実行の依存ファイルを固定します。再実行は閉じてからHTML実行を押してください。",
    iosUnverified: "iOS・iPadOSの実機動作は未確認です。",
    preparing: "実行を準備しています。",
    running: (dependencies: number | undefined) =>
      `実行中 · 依存ファイル ${dependencies ?? ""} / 最大256件`,
  },
  image: {
    loadFailed:
      "画像を表示できません。このブラウザーが形式に対応していないか、ファイルを読み込めません。",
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
    audioFailed:
      "音声を再生できません。このブラウザーが形式に対応していないか、ファイルを読み込めません。",
    videoFailed:
      "動画を再生できません。このブラウザーが形式に対応していないか、ファイルを読み込めません。",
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
    fullscreen: "全画面",
    exitFullscreen: "全画面を解除",
    fullscreenFailed:
      "全画面表示を切り替えられませんでした。ブラウザーの全画面表示の対応状況と許可を確認してください。",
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
    help: "検索のヒント",
    title: "全文検索",
    query: "検索語",
    path: "検索対象パス",
    pathPlaceholder: "空欄で Vault 全体。例: context または context/ruby.md",
    regex: "正規表現（RE2）",
    currentFileOnly: "現在のファイルだけ",
    regexHelp:
      "本文をRE2互換の正規表現で検索します。最大4KiB、最大100件のファイルを表示します。大文字と小文字を区別し、(?i)や(?m)も使えます。",
    textHelp:
      "ファイル名・title・パス・タグ・属性・見出し・本文を検索します。空白区切りは AND、引用符で囲むとフレーズを検索します。最大100件を表示します。",
    filtersHelp:
      "絞り込み: ext:md、tags:work、property:status=done。空白を含む値は引用符で囲めます。場所は検索対象パスに指定します。フォルダーは配下全体を対象とし、末尾の / は無視します。",
    currentReplacement: "現在ファイルの置換",
    vaultReplacement: "検索範囲の置換",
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
