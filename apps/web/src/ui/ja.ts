export const ja = {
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
  },
  settings: {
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
      "添付先はサーバー共通で、すべての端末に適用されます。表示とエディターの設定はこのブラウザーに保存され、オフラインでもすぐ反映されます。",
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
    sharedTitle: "サーバー共通の添付先",
    assetDirectory: "添付先ディレクトリー",
    assetDescription:
      "Vault 相対のパスを指定します（例: media/images）。既存の添付ファイルは移動しません。",
    loading: "設定を読み込んでいます。",
    loadFailed:
      "設定を読み込めませんでした。接続を確認して開き直してください。",
    saved: "設定を保存しました。",
    saveFailed: "設定を保存できませんでした。接続と添付先を確認してください。",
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
