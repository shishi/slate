import type { ScanStatusResponse } from "../../api/generated";

type Capability = {
  label: string;
  description: string;
};

const available: readonly Capability[] = [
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
  { label: "real-file Vault", description: "通常のファイルを直接扱う Vault" },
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
      "基本的なオフライン複製と同期。初期複製はメタデータ、テキストとHTML、画像とPDF、その他バイナリーの順。保持した共通旧版でテキストを自動統合。Markdown・HTMLの新規作成、編集、再読込、再接続同期に対応。同名テキストとの競合は両版を保持する",
  },
  {
    label: "conflict preservation",
    description:
      "競合した両版の保持と、削除された保存先への編集内容の保持・ダウンロード",
  },
  {
    label: "Markdown Safe Preview",
    description: "サニタイズした Markdown プレビュー",
  },
  {
    label: "Obsidian syntax rendering",
    description:
      "wikiリンク、alias、見出しリンク、画像埋め込み、リンクカード、タグ、callout、脚注、ハイライト、コメント",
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
      "主要な Markdown 構文の挿入支援、固定ショートカット、モバイル編集ツールバー",
  },
  {
    label: "Markdown table helpers",
    description:
      "GFM表の挿入、整形、行列操作、配置変更、固定ショートカット、モバイル編集ツールバー",
  },
  {
    label: "Markdown link helpers",
    description:
      "Vault候補補完、Wiki・標準Markdownリンク、選択alias、固定ショートカット、モバイル編集ツールバー",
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
];

const availableWithLimitations: readonly Capability[] = [
  {
    label: "symlink metadata",
    description:
      "リンク先を辿らず、リンク自体をツリー・情報タブで表示し、情報だけ端末へ複製。オフライン再読込にも対応。オンラインでリンク自体を改名・Trash・復元・Undo",
  },
  {
    label: "external link repair",
    description:
      "外部移動で切れたMarkdown・Wiki・HTML・CSSの参照を内容ハッシュと履歴から推定し、移動先選択・差分確認後に一括修復。オンラインで未同期編集がない場合だけ適用し、一括Undoに対応",
  },
  {
    label: "HTML site Safe Preview",
    description:
      "相対CSS・import・画像とHTMLリンクを中央ビューアーで解決。スクリプト・外部リソース・フォームは拒否。style属性は除去し、画像とフォントはオンライン取得",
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
    description: "10 MiB を超えると警告し、50 MiB を超えると読み取り専用になる",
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
    label: "online attachments",
    description:
      "設定した添付先へ、添付ボタン、ファイルドロップ、貼り付け、重複排除に対応。対応 PWA の OS 共有を受信し、選択文書へ添付。オフラインでの添付は未対応",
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
      "単一・一括移動前の標準Markdown・wikiリンク影響確認、確認後の一括更新、クラッシュ復旧、対象が変わっていない場合の操作単位Undo",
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
];

const planned: readonly Capability[] = [
  {
    label: "asset management and attachments",
    description: "オフライン添付",
  },
  {
    label: "full offline mutations",
    description:
      "オフラインでのディレクトリー作成、移動、改名、複製、Trash、添付",
  },
  {
    label: "multi-device merge",
    description: "バイナリー競合の両版保持",
  },
  { label: "Remote MCP", description: "リモート MCP 接続" },
  {
    label: "MCP audit activity",
    description: "Remote MCP の保持上限付き監査記録と表示",
  },
  {
    label: "settings and Japanese catalog",
    description: "端末・サーバー設定の分離と日本語文言カタログ",
  },
  {
    label: "cross-browser release tests",
    description: "Desktop、Android、WebKit、iPhone、iPad のリリース検査",
  },
];

const unsupported: readonly Capability[] = [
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
];

function CapabilitySection({
  id,
  title,
  capabilities,
  emptyMessage,
}: {
  id: string;
  title: string;
  capabilities: readonly Capability[];
  emptyMessage?: string;
}) {
  const headingId = `status-${id}`;
  return (
    <section aria-labelledby={headingId} className="status-category">
      <h3 id={headingId}>{title}</h3>
      {capabilities.length > 0 ? (
        <ul>
          {capabilities.map(({ label, description }) => (
            <li key={label}>
              <span lang="en">{label}</span>
              <span> — {description}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p>{emptyMessage}</p>
      )}
    </section>
  );
}

export function StatusPage({ scan }: { scan: ScanStatusResponse | null }) {
  const repairRequests =
    scan?.issues.filter(
      (issue) =>
        issue.code === "invalid_frontmatter" ||
        issue.code === "missing_timestamp",
    ) ?? [];
  return (
    <section aria-labelledby="status-heading" className="status-page">
      <h2 id="status-heading">状態</h2>
      {scan ? (
        <>
          <p>
            スキャン: {scan.progress.completed} / {scan.progress.total}
          </p>
          <p>問題: {scan.issues.length}件</p>
        </>
      ) : (
        <p>スキャン状態を確認中</p>
      )}
      {repairRequests.length > 0 && (
        <section aria-labelledby="status-repair-heading">
          <h3 id="status-repair-heading">修復が必要</h3>
          <ul>
            {repairRequests.map((issue) => (
              <li key={`${issue.path}:${issue.code}`}>
                {issue.path} —{" "}
                {issue.code === "invalid_frontmatter"
                  ? "YAML が不正です。内容を変更せず保持しています。修復してください。"
                  : "管理日時が不足しています。推定値の確認付き修復が必要です。"}
              </li>
            ))}
          </ul>
        </section>
      )}
      <CapabilitySection
        capabilities={available}
        id="available"
        title="利用可能 — Available"
      />
      <CapabilitySection
        capabilities={availableWithLimitations}
        id="available-with-limitations"
        title="制限付きで利用可能 — Available with limitations"
      />
      <CapabilitySection
        capabilities={planned}
        id="planned"
        title="計画中 — Planned"
      />
      <CapabilitySection
        capabilities={unsupported}
        id="unsupported"
        title="非対応 — Unsupported"
      />
      <CapabilitySection
        capabilities={[]}
        emptyMessage="現在報告されている項目はありません。"
        id="temporarily-unavailable"
        title="一時的に利用不可 — Temporarily unavailable"
      />
    </section>
  );
}
