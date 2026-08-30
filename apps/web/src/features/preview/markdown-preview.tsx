import { createElement, type HTMLAttributes, type MouseEvent } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { markdownHeadingIdsByOffset } from "./document-outline";
import { markdownSanitizeSchema } from "./markdown-preview-policy";
import { safeLink, vaultContentPath, vaultContentUrl } from "./safe-url";

export { markdownSanitizeSchema } from "./markdown-preview-policy";

type HastNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  position?: { start?: { offset?: number } };
  children?: HastNode[];
};

type PositionedProps = HTMLAttributes<HTMLElement> & { node?: HastNode };

function sourcePositionedComponent(tagName: string) {
  return ({ node, ...properties }: PositionedProps) => {
    const offset = node?.position?.start?.offset;
    return createElement(tagName, {
      ...properties,
      ...(typeof offset === "number"
        ? { "data-slate-source-offset": offset }
        : {}),
    });
  };
}

const sourcePositionedComponents = {
  p: sourcePositionedComponent("p"),
  h1: sourcePositionedComponent("h1"),
  h2: sourcePositionedComponent("h2"),
  h3: sourcePositionedComponent("h3"),
  h4: sourcePositionedComponent("h4"),
  h5: sourcePositionedComponent("h5"),
  h6: sourcePositionedComponent("h6"),
} as Components;

function markdownLinkHref(documentPath: string, rawUrl: string): string | null {
  const link = safeLink(rawUrl);
  if (!link) return null;
  if (vaultContentPath(documentPath, rawUrl)) return link.href;
  if (
    rawUrl.startsWith("#") ||
    (rawUrl.startsWith("/") && !rawUrl.startsWith("//")) ||
    link.external ||
    /^(?:https?:|mailto:)/i.test(rawUrl)
  ) {
    return link.href;
  }
  return null;
}

function assignMarkdownHeadingIds(idsByOffset: ReadonlyMap<number, string>) {
  return () => (tree: HastNode) => {
    const visit = (node: HastNode): void => {
      const offset = node.position?.start?.offset;
      if (
        node.type === "element" &&
        /^h[1-6]$/.test(node.tagName ?? "") &&
        typeof offset === "number"
      ) {
        const id = idsByOffset.get(offset);
        if (id) node.properties = { ...node.properties, id };
      }
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree);
  };
}

export function MarkdownPreview({
  source,
  path,
  onOpenVaultFile,
  onEditSource,
}: {
  source: string;
  path: string;
  onOpenVaultFile?: (path: string) => void;
  onEditSource?: (offset: number) => void;
}) {
  const components: Components = {
    ...sourcePositionedComponents,
    a: ({ href, children, ...properties }) => {
      const link = href ? safeLink(href) : null;
      const vaultPath = href ? vaultContentPath(path, href) : null;
      return (
        <a
          {...properties}
          href={href ? (markdownLinkHref(path, href) ?? undefined) : undefined}
          onClick={(event) => {
            if (!vaultPath || !onOpenVaultFile) return;
            event.preventDefault();
            onOpenVaultFile(vaultPath);
          }}
          rel={link?.external ? "noreferrer noopener" : undefined}
        >
          {children}
        </a>
      );
    },
  };
  const assignHeadingIds = assignMarkdownHeadingIds(
    markdownHeadingIdsByOffset(source),
  );
  const editSource = (event: MouseEvent<HTMLElement>) => {
    if (!onEditSource || !(event.target instanceof Element)) return;
    if (
      event.target.closest(
        "a,button,input,select,textarea,summary,[contenteditable=true]",
      )
    ) {
      return;
    }
    const positioned = event.target.closest<HTMLElement>(
      "[data-slate-source-offset]",
    );
    if (!positioned || !event.currentTarget.contains(positioned)) return;
    const offset = Number(positioned.dataset.slateSourceOffset);
    if (Number.isSafeInteger(offset) && offset >= 0) onEditSource(offset);
  };
  return (
    <section
      aria-label="Markdown Safeプレビュー"
      className="safe-preview"
      onDoubleClick={editSource}
    >
      <ReactMarkdown
        components={components}
        rehypePlugins={[
          rehypeRaw,
          [rehypeSanitize, markdownSanitizeSchema],
          assignHeadingIds,
        ]}
        remarkPlugins={[remarkGfm, remarkFrontmatter, remarkMath]}
        urlTransform={(url, key) =>
          key === "src"
            ? vaultContentUrl(path, url)
            : key === "href"
              ? markdownLinkHref(path, url)
              : null
        }
      >
        {source}
      </ReactMarkdown>
    </section>
  );
}
