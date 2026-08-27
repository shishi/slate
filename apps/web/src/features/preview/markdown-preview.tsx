import ReactMarkdown, { type Components } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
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

export function MarkdownPreview({
  source,
  path,
}: {
  source: string;
  path: string;
}) {
  return (
    <section aria-label="Markdown Safeプレビュー" className="safe-preview">
      <ReactMarkdown
        components={components}
        rehypePlugins={[rehypeRaw, [rehypeSanitize, markdownSanitizeSchema]]}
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
