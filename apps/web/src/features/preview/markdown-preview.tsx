import {
  Children,
  createElement,
  type HTMLAttributes,
  isValidElement,
  type MouseEvent,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { markdownHeadingIdsByOffset } from "./document-outline";
import { markdownSanitizeSchema } from "./markdown-preview-policy";
import { MermaidDiagram } from "./mermaid-diagram";
import { remarkObsidian } from "./obsidian-markdown";
import { safeLink, vaultContentPath, vaultContentUrl } from "./safe-url";
import "katex/dist/katex.min.css";

export { markdownSanitizeSchema } from "./markdown-preview-policy";

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  position?: { start?: { offset?: number } };
  children?: HastNode[];
};

type PositionedProps = HTMLAttributes<HTMLElement> & { node?: HastNode };

type CodeChildProps = { children?: ReactNode; className?: string };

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

function labelRenderedMath() {
  return () => (tree: HastNode) => {
    const textContent = (node: HastNode): string =>
      node.type === "text"
        ? (node.value ?? "")
        : (node.children ?? []).map(textContent).join("");
    const annotation = (node: HastNode): HastNode | null => {
      if (
        node.tagName === "annotation" &&
        node.properties?.encoding === "application/x-tex"
      ) {
        return node;
      }
      for (const child of node.children ?? []) {
        const found = annotation(child);
        if (found) return found;
      }
      return null;
    };
    const visit = (node: HastNode): void => {
      const className = node.properties?.className;
      if (
        node.tagName === "span" &&
        Array.isArray(className) &&
        className.includes("katex")
      ) {
        const tex = annotation(node);
        if (tex) {
          node.properties = {
            ...node.properties,
            ariaLabel: textContent(tex),
            role: "math",
          };
        }
      }
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree);
  };
}

function isolateGeneratedFootnoteIds(source: string) {
  return () => (tree: HastNode) => {
    const beginsAtFootnoteSyntax = (node: HastNode): boolean => {
      const offset = node.position?.start?.offset;
      return (
        typeof offset === "number" && source.slice(offset, offset + 2) === "[^"
      );
    };
    const generatedReferences = new Set<HastNode>();
    const generatedDefinitions = new Set<HastNode>();
    const collectGeneratedSyntax = (node: HastNode): void => {
      const properties = node.properties;
      if (
        node.tagName === "a" &&
        properties !== undefined &&
        "dataFootnoteRef" in properties &&
        beginsAtFootnoteSyntax(node)
      ) {
        generatedReferences.add(node);
      }
      if (
        node.tagName === "li" &&
        typeof properties?.id === "string" &&
        /^user-content-fn-/u.test(properties.id) &&
        beginsAtFootnoteSyntax(node)
      ) {
        generatedDefinitions.add(node);
      }
      for (const child of node.children ?? []) collectGeneratedSyntax(child);
    };
    collectGeneratedSyntax(tree);

    const containsGeneratedDefinition = (node: HastNode): boolean => {
      if (generatedDefinitions.has(node)) return true;
      return (node.children ?? []).some(containsGeneratedDefinition);
    };
    const generatedIdNodes = new Set<HastNode>([
      ...generatedReferences,
      ...generatedDefinitions,
    ]);
    const collectGeneratedLabels = (node: HastNode): void => {
      if (node.tagName === "section" && containsGeneratedDefinition(node)) {
        for (const child of node.children ?? []) {
          if (
            /^h[1-6]$/u.test(child.tagName ?? "") &&
            typeof child.properties?.id === "string" &&
            child.position === undefined
          ) {
            generatedIdNodes.add(child);
          }
        }
        return;
      }
      for (const child of node.children ?? []) collectGeneratedLabels(child);
    };
    collectGeneratedLabels(tree);

    const authoredIds = new Set<string>();
    const collectAuthoredIds = (node: HastNode): void => {
      const id = node.properties?.id;
      if (typeof id === "string") {
        if (!generatedIdNodes.has(node)) authoredIds.add(id);
      }
      for (const child of node.children ?? []) {
        collectAuthoredIds(child);
      }
    };
    collectAuthoredIds(tree);

    const generatedIds = new Map<string, string>();
    const assignedIds = new Set<string>();
    for (const node of generatedIdNodes) {
      const id = node.properties?.id;
      if (typeof id !== "string") continue;
      let candidate = `slate-${id}`;
      let suffix = 2;
      while (authoredIds.has(candidate) || assignedIds.has(candidate)) {
        candidate = `slate-${suffix}-${id}`;
        suffix += 1;
      }
      generatedIds.set(id, candidate);
      assignedIds.add(candidate);
      node.properties = { ...node.properties, id: candidate };
    }

    const alignLinks = (
      node: HastNode,
      inGeneratedDefinition: boolean,
    ): void => {
      const properties = node.properties;
      const href = properties?.href;
      const generatedReference = generatedReferences.has(node);
      const generatedDefinition =
        inGeneratedDefinition || generatedDefinitions.has(node);
      if (
        node.type === "element" &&
        typeof href === "string" &&
        href.startsWith("#") &&
        properties &&
        (generatedReference ||
          (generatedDefinition && "dataFootnoteBackref" in properties))
      ) {
        const target = generatedIds.get(href.slice(1));
        if (target) {
          node.properties = {
            ...properties,
            href: `#user-content-${target}`,
          };
        }
      }
      if (generatedReference && properties) {
        const describedBy = properties.ariaDescribedBy;
        const identifiers = Array.isArray(describedBy)
          ? describedBy
          : typeof describedBy === "string"
            ? [describedBy]
            : [];
        if (identifiers.length > 0) {
          node.properties = {
            ...node.properties,
            ariaDescribedBy: identifiers.map((identifier) => {
              const generated =
                typeof identifier === "string"
                  ? generatedIds.get(identifier)
                  : undefined;
              return generated ?? identifier;
            }),
          };
        }
      }
      for (const child of node.children ?? []) {
        alignLinks(child, generatedDefinition);
      }
    };
    alignLinks(tree, false);
  };
}

export function MarkdownPreview({
  source,
  path,
  onOpenVaultFile,
  onEditSource,
  availablePaths,
}: {
  source: string;
  path: string;
  availablePaths?: readonly string[];
  onOpenVaultFile?: (path: string, headingId?: string) => void;
  onEditSource?: (offset: number) => void;
}) {
  const components: Components = {
    ...sourcePositionedComponents,
    a: ({ node: _node, href, children, ...properties }) => {
      const link = href ? safeLink(href) : null;
      const vaultPath = href ? vaultContentPath(path, href) : null;
      const fragment = href?.includes("#")
        ? decodeURIComponent(href.slice(href.indexOf("#") + 1))
        : undefined;
      return (
        <a
          {...properties}
          href={href ? (markdownLinkHref(path, href) ?? undefined) : undefined}
          onClick={(event) => {
            if (!vaultPath || !onOpenVaultFile) return;
            event.preventDefault();
            if (fragment) onOpenVaultFile(vaultPath, fragment);
            else onOpenVaultFile(vaultPath);
          }}
          rel={link?.external ? "noreferrer noopener" : undefined}
        >
          {children}
        </a>
      );
    },
    pre: ({ node, children, ...properties }) => {
      const child =
        Children.count(children) === 1 ? Children.only(children) : null;
      const childProps = isValidElement<CodeChildProps>(child)
        ? child.props
        : null;
      const offset = node?.position?.start?.offset;
      const sourceAtNode =
        typeof offset === "number" ? source.slice(offset) : "";
      const mermaidFence =
        childProps?.className?.split(/\s+/u).includes("language-mermaid") &&
        /^ {0,3}(?:`{3,}|~{3,})[ \t]*mermaid(?:[ \t]+[^\r\n]*)?\r?\n/iu.test(
          sourceAtNode,
        );
      if (mermaidFence && childProps) {
        return (
          <MermaidDiagram
            source={String(childProps.children ?? "").replace(/\n$/u, "")}
          />
        );
      }
      return <pre {...properties}>{children}</pre>;
    },
  };
  const assignHeadingIds = assignMarkdownHeadingIds(
    markdownHeadingIdsByOffset(source),
  );
  const isolateFootnoteIds = isolateGeneratedFootnoteIds(source);
  const labelMath = labelRenderedMath();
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
          isolateFootnoteIds,
          [rehypeSanitize, markdownSanitizeSchema],
          [
            rehypeKatex,
            {
              maxExpand: 1_000,
              maxSize: 20,
              strict: "warn",
              throwOnError: false,
              trust: false,
            },
          ],
          labelMath,
          assignHeadingIds,
        ]}
        remarkPlugins={[
          remarkGfm,
          remarkFrontmatter,
          remarkMath,
          [remarkObsidian, { availablePaths, documentPath: path }],
        ]}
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
