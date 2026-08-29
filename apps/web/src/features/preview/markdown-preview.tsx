import ReactMarkdown, { type Components } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { markdownHeadingIdsByOffset } from "./document-outline";
import { safeLink, vaultContentUrl } from "./safe-url";

const unsupportedResourceTags = new Set([
  "picture",
  "source",
  "video",
  "audio",
  "track",
  "iframe",
  "object",
  "embed",
  "link",
  "script",
]);

export const markdownSanitizeSchema = {
  ...defaultSchema,
  tagNames: defaultSchema.tagNames?.filter(
    (tagName) => !unsupportedResourceTags.has(tagName),
  ),
  attributes: {
    ...defaultSchema.attributes,
    code: [...(defaultSchema.attributes?.code ?? []), ["className", /^math-/]],
    input: [
      ...(defaultSchema.attributes?.input ?? []),
      ["type", "checkbox"],
      "checked",
      "disabled",
    ],
    source: [],
    video: [],
    audio: [],
    track: [],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https", "mailto"],
    src: ["http", "https"],
  },
};

const components: Components = {
  a: ({ href, children, ...properties }) => {
    const link = href ? safeLink(href) : null;
    return (
      <a
        {...properties}
        href={link?.href}
        rel={link?.external ? "noreferrer noopener" : undefined}
      >
        {children}
      </a>
    );
  },
};

type HastNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  position?: { start?: { offset?: number } };
  children?: HastNode[];
};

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
}: {
  source: string;
  path: string;
}) {
  const assignHeadingIds = assignMarkdownHeadingIds(
    markdownHeadingIdsByOffset(source),
  );
  return (
    <section aria-label="Markdown Safeプレビュー" className="safe-preview">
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
              ? safeLink(url)?.href
              : null
        }
      >
        {source}
      </ReactMarkdown>
    </section>
  );
}
