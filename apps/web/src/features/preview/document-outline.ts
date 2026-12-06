import { markdownLanguage } from "@codemirror/lang-markdown";
import DOMPurify from "dompurify";
import { type ComponentProps, isValidElement, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { markdownHeadingId } from "./markdown-heading-id";
import { markdownSanitizeSchema } from "./markdown-preview-policy";
import { remarkObsidian } from "./obsidian-markdown";

export type DocumentHeading = {
  id: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  label: string;
};

export function currentPreviewHeading(
  container: Element,
  viewportTop: number,
  atEnd = false,
): string | null {
  const headings = [
    ...container.querySelectorAll<HTMLElement>(
      "h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]",
    ),
  ].filter((heading) => !heading.closest(".obsidian-embed"));
  let current = headings[0]?.id ?? null;
  if (atEnd) return headings.at(-1)?.id ?? null;
  for (const heading of headings) {
    if (heading.getBoundingClientRect().top > viewportTop + 1) break;
    current = heading.id;
  }
  return current;
}

export const htmlPreviewForbiddenTags = [
  "script",
  "style",
  "base",
  "link",
  "meta",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "form",
  "input",
  "button",
  "select",
  "option",
  "textarea",
  "template",
  "svg",
  "math",
] as const;

export const htmlPreviewForbiddenAttributes = [
  "style",
  "srcdoc",
  "action",
  "formaction",
  "poster",
  "background",
  "xlink:href",
  "onclick",
  "onerror",
  "onload",
] as const;

export const htmlPreviewRemovedUrlAttributes = [
  "action",
  "formaction",
  "poster",
  "background",
  "xlink:href",
] as const;

const asciiWhitespace = /[\t\n\f\r ]/;
const forbiddenAttributeSet = new Set<string>(htmlPreviewForbiddenAttributes);

function normalizedLabel(label: string): string {
  return label.replace(/\s+/gu, " ").trim();
}

function allocateId(
  label: string,
  usedIds: Set<string>,
  isAllowed: (id: string) => boolean = () => true,
): string {
  const base = markdownHeadingId(label);
  let suffix = 1;
  while (true) {
    const id = suffix === 1 ? base : `${base}-${suffix}`;
    if (!usedIds.has(id) && isAllowed(id)) {
      usedIds.add(id);
      return id;
    }
    suffix += 1;
  }
}

function markdownHeadingLevel(name: string): DocumentHeading["level"] | null {
  const match = /^(?:ATXHeading|SetextHeading)([1-6])$/.exec(name);
  return match ? (Number(match[1]) as DocumentHeading["level"]) : null;
}

type RenderedHastNode = {
  tagName?: string;
  position?: { start?: { offset?: number } };
};

type OutlineHeadingProps = ComponentProps<"h1"> & {
  node?: RenderedHastNode;
};

function OutlineHeading(_props: OutlineHeadingProps) {
  return null;
}

const outlineHeadingComponents: Components = {
  h1: OutlineHeading,
  h2: OutlineHeading,
  h3: OutlineHeading,
  h4: OutlineHeading,
  h5: OutlineHeading,
  h6: OutlineHeading,
};

function renderedText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) return node.map(renderedText).join("");
  if (!isValidElement(node)) return "";

  const properties = node.props as {
    alt?: unknown;
    children?: ReactNode;
  };
  if (node.type === "img" && typeof properties.alt === "string") {
    return properties.alt;
  }
  return renderedText(properties.children);
}

function codeMirrorHeadingLevels(source: string) {
  const levels = new Map<number, DocumentHeading["level"]>();
  const parserSource = source.startsWith("\uFEFF") ? source.slice(1) : source;
  markdownLanguage.parser.parse(parserSource).iterate({
    enter(node) {
      const level = markdownHeadingLevel(node.name);
      if (level === null) return;
      levels.set(node.from, level);
      return false;
    },
  });
  return levels;
}

function renderedMarkdownHeadings(
  source: string,
  sourceLevels: ReadonlyMap<number, DocumentHeading["level"]>,
): (Omit<DocumentHeading, "id"> & { offset: number })[] {
  const rendered = ReactMarkdown({
    children: source,
    components: outlineHeadingComponents,
    rehypePlugins: [rehypeRaw, [rehypeSanitize, markdownSanitizeSchema]],
    remarkPlugins: [
      remarkGfm,
      remarkFrontmatter,
      remarkMath,
      [remarkObsidian, { documentPath: "outline.md" }],
    ],
  });
  const headings: (Omit<DocumentHeading, "id"> & { offset: number })[] = [];

  const visit = (node: ReactNode): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!isValidElement(node)) return;

    const properties = node.props as OutlineHeadingProps;
    if (node.type === OutlineHeading) {
      const offset = properties.node?.position?.start?.offset;
      const level =
        typeof offset === "number" ? sourceLevels.get(offset) : null;
      if (typeof offset === "number" && level) {
        headings.push({
          label: normalizedLabel(renderedText(properties.children)),
          level,
          offset,
        });
      }
      return;
    }
    visit(properties.children);
  };
  visit(rendered);
  return headings;
}

let cachedMarkdownEntries:
  | {
      source: string;
      entries: (DocumentHeading & { offset: number })[];
    }
  | undefined;

function markdownOutlineEntries(
  source: string,
): (DocumentHeading & { offset: number })[] {
  if (cachedMarkdownEntries?.source === source) {
    return cachedMarkdownEntries.entries;
  }
  const headings = renderedMarkdownHeadings(
    source,
    codeMirrorHeadingLevels(source),
  );
  const usedIds = new Set<string>();
  const entries = headings.map((heading) => ({
    ...heading,
    id: allocateId(heading.label, usedIds),
  }));
  cachedMarkdownEntries = { entries, source };
  return entries;
}

export function markdownOutline(source: string): DocumentHeading[] {
  return markdownOutlineEntries(source).map(
    ({ offset: _offset, ...heading }) => heading,
  );
}

export function markdownHeadingIdsByOffset(
  source: string,
): ReadonlyMap<number, string> {
  return new Map(
    markdownOutlineEntries(source).map((heading) => [
      heading.offset,
      heading.id,
    ]),
  );
}

function removeForbiddenElements(document: Document): void {
  for (const element of document.querySelectorAll(
    htmlPreviewForbiddenTags.join(","),
  )) {
    element.remove();
  }
}

export function prepareHtmlPreviewDocument(source: string): Document {
  const document = new DOMParser().parseFromString(source, "text/html");
  removeForbiddenElements(document);
  for (const element of document.querySelectorAll("*")) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on") || forbiddenAttributeSet.has(name)) {
        element.removeAttribute(attribute.name);
      }
    }
    for (const attribute of htmlPreviewRemovedUrlAttributes) {
      element.removeAttribute(attribute);
    }
  }
  return document;
}

export function sanitizeHtmlPreviewDocument(document: Document): Document {
  const sanitized = DOMPurify.sanitize(document.documentElement.outerHTML, {
    WHOLE_DOCUMENT: true,
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    // DOMPurify rejects every srcset that starts with a data URL. The preview has already reduced each
    // srcset to embedded images and Vault paths on image elements, so it is kept as written.
    ADD_URI_SAFE_ATTR: ["srcset"],
    FORBID_ATTR: [...htmlPreviewForbiddenAttributes],
    FORBID_TAGS: [...htmlPreviewForbiddenTags],
  });
  return new DOMParser().parseFromString(sanitized, "text/html");
}

function validSourceId(id: string): boolean {
  return id.length > 0 && !asciiWhitespace.test(id);
}

let htmlClobberProbe: { document: Document; form: HTMLFormElement } | undefined;

function safeGeneratedHtmlId(id: string): boolean {
  if (!htmlClobberProbe) {
    const document = new DOMParser().parseFromString("", "text/html");
    htmlClobberProbe = {
      document,
      form: document.createElement("form"),
    };
  }
  return !(id in htmlClobberProbe.document || id in htmlClobberProbe.form);
}

export function assignHtmlHeadingIds(document: Document): DocumentHeading[] {
  const idCounts = new Map<string, number>();
  for (const element of document.querySelectorAll("[id]")) {
    const id = element.getAttribute("id") ?? "";
    idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  }

  const headingElements = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")];
  const headingSet = new Set(headingElements);
  const usedIds = new Set<string>();
  for (const element of document.querySelectorAll("[id]")) {
    const id = element.getAttribute("id") ?? "";
    if (!headingSet.has(element) && id.length > 0) usedIds.add(id);
  }
  for (const heading of headingElements) {
    const id = heading.getAttribute("id") ?? "";
    if (validSourceId(id) && idCounts.get(id) === 1) usedIds.add(id);
  }

  return headingElements.map((heading) => {
    const label = normalizedLabel(heading.textContent ?? "");
    const sourceId = heading.getAttribute("id") ?? "";
    const id =
      validSourceId(sourceId) && idCounts.get(sourceId) === 1
        ? sourceId
        : allocateId(label, usedIds, safeGeneratedHtmlId);
    heading.id = id;
    return {
      id,
      label,
      level: Number(heading.tagName.slice(1)) as DocumentHeading["level"],
    };
  });
}

export function htmlOutline(source: string): DocumentHeading[] {
  const document = sanitizeHtmlPreviewDocument(
    prepareHtmlPreviewDocument(source),
  );
  return assignHtmlHeadingIds(document);
}
