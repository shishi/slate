import type { ScanStatusResponse } from "../../api/generated";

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
      <h3>利用可能</h3>
      <p>Vault Explorer、ソース編集、オンライン自動保存</p>
      <h3>未対応</h3>
      <p>オフライン編集、プレビュー、検索、MCP</p>
      <h3>目次</h3>
      <p>目次はまだ利用できません。</p>
    </section>
  );
}
