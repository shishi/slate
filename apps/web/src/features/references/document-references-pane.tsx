import { useState } from "react";
import type {
  DocumentLink,
  DocumentReferencesResponse,
} from "../../api/generated";

type ReferenceView = "outgoing" | "backlinks" | "broken";

const kindLabels: Record<DocumentLink["kind"], string> = {
  wiki: "Wiki",
  markdown: "Markdown",
  html: "HTML",
  css: "CSS",
};

function occurrenceLabel(count: number): string {
  return count === 1 ? "1 箇所" : `${count} 箇所`;
}

function ResolvedReferences({
  links,
  pathFor,
  onOpen,
}: {
  links: DocumentLink[];
  pathFor: (link: DocumentLink) => string | undefined;
  onOpen: (path: string) => void;
}) {
  const pathCounts = new Map<string, number>();
  for (const link of links) {
    const path = pathFor(link);
    if (path) pathCounts.set(path, (pathCounts.get(path) ?? 0) + 1);
  }
  return (
    <ul className="document-reference-list">
      {links.map((link) => {
        const path = pathFor(link);
        if (!path) return null;
        const duplicated = (pathCounts.get(path) ?? 0) > 1;
        return (
          <li key={`${link.sourcePath}\0${link.kind}\0${link.rawTarget}`}>
            <button
              aria-label={
                duplicated
                  ? `${path} (${link.rawTarget}, ${kindLabels[link.kind]})`
                  : path
              }
              onClick={() => onOpen(path)}
              type="button"
            >
              <span>{path}</span>
              <small>
                {duplicated ? `${link.rawTarget} · ` : ""}
                {kindLabels[link.kind]} · {occurrenceLabel(link.occurrences)}
              </small>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function DocumentReferencesPane({
  references,
  loading,
  error,
  onOpen,
  onRefresh,
  onRepair,
}: {
  references: DocumentReferencesResponse | null;
  loading: boolean;
  error: string | null;
  onOpen: (path: string) => void;
  onRefresh: () => void;
  onRepair?: () => void;
}) {
  const [view, setView] = useState<ReferenceView>("outgoing");
  if (!references && !loading && !error) {
    return (
      <section aria-label="リンク関係" className="document-references-pane">
        <div className="document-references-heading">
          <h2>リンク</h2>
        </div>
        <p>リンク関係を確認するファイルを開いてください。</p>
      </section>
    );
  }
  const links = references?.[view] ?? [];
  const emptyLabel =
    view === "outgoing"
      ? "外向きリンクはありません"
      : view === "backlinks"
        ? "バックリンクはありません"
        : "壊れたリンクはありません";

  return (
    <section aria-label="リンク関係" className="document-references-pane">
      <div className="document-references-heading">
        <h2>リンク</h2>
        {onRepair ? (
          <button type="button" disabled={loading} onClick={onRepair}>
            修復候補を探す
          </button>
        ) : null}
        <button disabled={loading} onClick={onRefresh} type="button">
          再スキャン
        </button>
      </div>
      <fieldset aria-label="リンク種別" className="reference-view-tabs">
        <button
          aria-label={`外向きリンク ${references?.outgoing.length ?? 0}`}
          aria-pressed={view === "outgoing"}
          onClick={() => setView("outgoing")}
          type="button"
        >
          外向き {references?.outgoing.length ?? 0}
        </button>
        <button
          aria-label={`バックリンク ${references?.backlinks.length ?? 0}`}
          aria-pressed={view === "backlinks"}
          onClick={() => setView("backlinks")}
          type="button"
        >
          被リンク {references?.backlinks.length ?? 0}
        </button>
        <button
          aria-label={`壊れたリンク ${references?.broken.length ?? 0}`}
          aria-pressed={view === "broken"}
          onClick={() => setView("broken")}
          type="button"
        >
          壊れ {references?.broken.length ?? 0}
        </button>
      </fieldset>
      {loading ? (
        <p role="status">
          {references
            ? "再スキャン中です。表示中のリンク関係は前回の結果です。"
            : "リンクを読み込み中です。"}
        </p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
      {references && !references.analysisComplete ? (
        <p className="reference-analysis-warning">
          {references.status === "complete"
            ? "読み取れない参照元があるため、リンク関係は不完全です。"
            : references.status === "running"
              ? "Vaultスキャン中のため、リンク関係はまだ確定していません。"
              : "Vaultスキャンが完了していないため、リンク関係はまだ確定していません。"}
        </p>
      ) : null}
      {references && links.length > 0 && view === "outgoing" ? (
        <ResolvedReferences
          links={links}
          onOpen={onOpen}
          pathFor={(link) => link.targetPath}
        />
      ) : null}
      {references && links.length > 0 && view === "backlinks" ? (
        <ResolvedReferences
          links={links}
          onOpen={onOpen}
          pathFor={(link) => link.sourcePath}
        />
      ) : null}
      {references && links.length > 0 && view === "broken" ? (
        <ul className="document-reference-list document-reference-list-broken">
          {links.map((link) => (
            <li key={`${link.kind}\0${link.rawTarget}`}>
              <code>{link.rawTarget}</code>
              <small>
                {kindLabels[link.kind]} · {occurrenceLabel(link.occurrences)}
              </small>
            </li>
          ))}
        </ul>
      ) : null}
      {references?.analysisComplete && links.length === 0 ? (
        <p>{emptyLabel}</p>
      ) : null}
    </section>
  );
}
