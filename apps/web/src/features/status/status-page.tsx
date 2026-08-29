import type { ScanStatusResponse } from "../../api/generated";

type Capability = {
  label: string;
  description: string;
};

const available: readonly Capability[] = [
  { label: "real-file Vault", description: "通常のファイルを直接扱う Vault" },
  { label: "Explorer operations", description: "Explorer の基本操作" },
  {
    label: "Source editing",
    description: "Markdown、HTML、テキストのソース編集",
  },
  {
    label: "automatic timestamps",
    description: "Markdown の日時プロパティー更新",
  },
  { label: "recovery drafts", description: "IndexedDB の復旧用下書き" },
  {
    label: "basic offline replica/sync",
    description: "基本的なオフライン複製と同期",
  },
  {
    label: "conflict preservation",
    description: "競合したローカル版とサーバー版の保持",
  },
  {
    label: "Markdown Safe Preview",
    description: "サニタイズした Markdown プレビュー",
  },
  {
    label: "HTML Safe Preview",
    description: "sandbox 内の HTML プレビュー",
  },
  {
    label: "image/PDF standalone viewing",
    description: "画像と PDF の単独表示",
  },
  { label: "document TOC", description: "Markdown と HTML の文書内目次" },
];

const availableWithLimitations: readonly Capability[] = [
  {
    label: "frontmatter properties",
    description:
      "ファイル単位のloss-aware編集。未対応のYAML値と自動管理日時は読み取り専用",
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
];

const planned: readonly Capability[] = [
  { label: "Live Preview", description: "ライブプレビュー" },
  { label: "Reading View extensions", description: "閲覧ビューの拡張" },
  {
    label: "table/link helpers and shortcuts",
    description: "表・リンク支援とショートカット",
  },
  { label: "full-text bigram search", description: "bigram による全文検索" },
  { label: "reference graph", description: "参照関係のモデル" },
  { label: "backlinks pane", description: "バックリンクのペイン" },
  {
    label: "vault-wide property type registry",
    description: "Vault全体で共有する属性表示型の登録",
  },
  {
    label: "bulk property conversion",
    description: "属性値の型を確認付きで一括変換",
  },
  { label: "HTML Run isolation", description: "HTML Run の隔離実行" },
  { label: "revision UI", description: "リビジョン履歴の UI" },
  { label: "Trash restore UI", description: "Trash から復元する UI" },
  { label: "Remote MCP", description: "リモート MCP 接続" },
  { label: "backup command", description: "バックアップコマンド" },
  {
    label: "advanced multi-device merge",
    description: "複数端末の高度なマージ",
  },
];

const unsupported: readonly Capability[] = [
  {
    label: "Obsidian community plugins",
    description: "Obsidian コミュニティープラグイン",
  },
  { label: "Canvas", description: "Obsidian Canvas" },
  { label: "Bases", description: "Obsidian Bases" },
  { label: "graph visualization", description: "グラフの可視化" },
  {
    label: "arbitrary app plugins",
    description: "任意のアプリプラグイン",
  },
  { label: "symlink traversal", description: "シンボリックリンクの走査" },
  { label: "physical delete", description: "Vault ファイルの物理削除" },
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
