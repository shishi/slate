import { messages } from "../../ui/messages";
import type { DocumentHeading } from "../preview/document-outline";

type DocumentTocKind = "markdown" | "html";

type TocNode = {
  heading: DocumentHeading;
  children: TocNode[];
};

function tocTree(headings: readonly DocumentHeading[]): TocNode[] {
  const roots: TocNode[] = [];
  const stack: TocNode[] = [];

  for (const heading of headings) {
    let parent = stack.at(-1);
    while (parent && parent.heading.level >= heading.level) {
      stack.pop();
      parent = stack.at(-1);
    }

    const node = { children: [], heading };
    if (parent) parent.children.push(node);
    else roots.push(node);
    stack.push(node);
  }

  return roots;
}

function TocEntries({
  activeId,
  kind,
  nodes,
  onNavigate,
}: {
  activeId: string | null;
  kind: DocumentTocKind;
  nodes: readonly TocNode[];
  onNavigate: (id: string) => void;
}) {
  return (
    <ol>
      {nodes.map(({ heading, children }) => {
        const current = heading.id === activeId ? "location" : undefined;
        return (
          <li key={heading.id}>
            {kind === "markdown" ? (
              <button
                aria-current={current}
                onClick={() => onNavigate(heading.id)}
                type="button"
              >
                {heading.label}
              </button>
            ) : (
              <a
                aria-current={current}
                href={`about:srcdoc#${encodeURIComponent(heading.id)}`}
                onClick={() => onNavigate(heading.id)}
                target="slate-html-safe-preview"
              >
                {heading.label}
              </a>
            )}
            {children.length > 0 ? (
              <TocEntries
                activeId={activeId}
                kind={kind}
                nodes={children}
                onNavigate={onNavigate}
              />
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

export function DocumentToc({
  activeId,
  headings,
  kind,
  onNavigate,
}: {
  activeId: string | null;
  headings: readonly DocumentHeading[];
  kind: DocumentTocKind;
  onNavigate: (id: string) => void;
}) {
  const tree = tocTree(headings);

  return (
    <nav aria-label={messages.workspace.tocTitle} className="document-toc">
      <h2>{messages.workspace.toc}</h2>
      {tree.length > 0 ? (
        <TocEntries
          activeId={activeId}
          kind={kind}
          nodes={tree}
          onNavigate={onNavigate}
        />
      ) : (
        <p>{messages.workspace.noHeadings}</p>
      )}
    </nav>
  );
}
