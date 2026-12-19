import { useState } from "react";
import type {
  DocumentLink,
  DocumentReferencesResponse,
} from "../../api/generated";
import { messages } from "../../ui/messages";

type ReferenceView = "outgoing" | "backlinks" | "broken";

const kindLabels: Record<DocumentLink["kind"], string> = {
  wiki: messages.editor.wikiStyle,
  markdown: messages.editor.markdownStyle,
  html: "HTML",
  css: "CSS",
};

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
                {kindLabels[link.kind]} ·{" "}
                {messages.references.occurrences(link.occurrences)}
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
      <section
        aria-label={messages.references.title}
        className="document-references-pane"
      >
        <div className="document-references-heading">
          <h2>{messages.references.title}</h2>
        </div>
        <p>{messages.references.openFile}</p>
      </section>
    );
  }
  const links = references?.[view] ?? [];
  const emptyLabel =
    view === "outgoing"
      ? messages.references.noOutgoing
      : view === "backlinks"
        ? messages.references.noBacklinks
        : messages.references.noBroken;

  return (
    <section
      aria-label={messages.references.title}
      className="document-references-pane"
    >
      <div className="document-references-heading">
        <h2>{messages.references.title}</h2>
        {onRepair ? (
          <button type="button" disabled={loading} onClick={onRepair}>
            {messages.references.findRepair}
          </button>
        ) : null}
        <button disabled={loading} onClick={onRefresh} type="button">
          {messages.references.rescan}
        </button>
      </div>
      <fieldset
        aria-label={messages.references.types}
        className="reference-view-tabs"
      >
        <button
          aria-label={messages.references.outgoingLabel(
            references?.outgoing.length ?? 0,
          )}
          aria-pressed={view === "outgoing"}
          onClick={() => setView("outgoing")}
          type="button"
        >
          {messages.references.outgoingCount(references?.outgoing.length ?? 0)}
        </button>
        <button
          aria-label={messages.references.backlinksLabel(
            references?.backlinks.length ?? 0,
          )}
          aria-pressed={view === "backlinks"}
          onClick={() => setView("backlinks")}
          type="button"
        >
          {messages.references.backlinksCount(
            references?.backlinks.length ?? 0,
          )}
        </button>
        <button
          aria-label={messages.references.brokenLabel(
            references?.broken.length ?? 0,
          )}
          aria-pressed={view === "broken"}
          onClick={() => setView("broken")}
          type="button"
        >
          {messages.references.brokenCount(references?.broken.length ?? 0)}
        </button>
      </fieldset>
      {loading ? (
        <p role="status">
          {references
            ? messages.references.rescanning
            : messages.references.loading}
        </p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
      {references && !references.analysisComplete ? (
        <p className="reference-analysis-warning">
          {references.status === "complete"
            ? messages.references.unreadable
            : references.status === "running"
              ? messages.references.scanning
              : messages.references.incomplete}
        </p>
      ) : null}
      {links.length > 0 && view !== "broken" ? (
        <ResolvedReferences
          links={links}
          onOpen={onOpen}
          pathFor={(link) =>
            view === "outgoing" ? link.targetPath : link.sourcePath
          }
        />
      ) : null}
      {links.length > 0 && view === "broken" ? (
        <ul className="document-reference-list document-reference-list-broken">
          {links.map((link) => (
            <li key={`${link.kind}\0${link.rawTarget}`}>
              <code>{link.rawTarget}</code>
              <small>
                {kindLabels[link.kind]} ·{" "}
                {messages.references.occurrences(link.occurrences)}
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
