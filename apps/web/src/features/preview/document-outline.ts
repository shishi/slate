import { markdownLanguage } from "@codemirror/lang-markdown";

export type DocumentHeading = {
  id: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  label: string;
};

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

const excludedMarkdownSyntax = new Set([
  "CodeMark",
  "EmphasisMark",
  "HeaderMark",
  "LinkMark",
  "LinkTitle",
  "URL",
]);

const asciiWhitespace = /[\t\n\f\r ]/;

function normalizedLabel(label: string): string {
  return label.replace(/\s+/gu, " ").trim();
}

function slugBase(label: string): string {
  const slug = label
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, "-")
    .replace(/[^\p{Letter}\p{Number}-]+/gu, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return slug || "section";
}

function allocateId(label: string, usedIds: Set<string>): string {
  const base = slugBase(label);
  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }

  let suffix = 2;
  while (usedIds.has(`${base}-${suffix}`)) suffix += 1;
  const id = `${base}-${suffix}`;
  usedIds.add(id);
  return id;
}

function markdownHeadingLevel(name: string): DocumentHeading["level"] | null {
  const match = /^(?:ATXHeading|SetextHeading)([1-6])$/.exec(name);
  return match ? (Number(match[1]) as DocumentHeading["level"]) : null;
}

function markdownHeadingLabel(
  source: string,
  heading: ReturnType<typeof markdownLanguage.parser.parse>["topNode"],
): string {
  const excludedRanges: { from: number; to: number }[] = [];
  const collectExcluded = (node: typeof heading): void => {
    if (excludedMarkdownSyntax.has(node.name)) {
      excludedRanges.push({ from: node.from, to: node.to });
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      collectExcluded(child);
    }
  };
  collectExcluded(heading);
  excludedRanges.sort((left, right) => left.from - right.from);

  const visibleParts: string[] = [];
  let offset = heading.from;
  for (const range of excludedRanges) {
    visibleParts.push(source.slice(offset, range.from));
    offset = range.to;
  }
  visibleParts.push(source.slice(offset, heading.to));
  return normalizedLabel(visibleParts.join(""));
}

function markdownOutlineEntries(
  source: string,
): (DocumentHeading & { offset: number })[] {
  const headings: (Omit<DocumentHeading, "id"> & { offset: number })[] = [];
  markdownLanguage.parser.parse(source).iterate({
    enter(node) {
      const level = markdownHeadingLevel(node.name);
      if (level === null) return;
      headings.push({
        label: markdownHeadingLabel(source, node.node),
        level,
        offset: node.from,
      });
      return false;
    },
  });

  const usedIds = new Set<string>();
  return headings.map((heading) => ({
    ...heading,
    id: allocateId(heading.label, usedIds),
  }));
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

function validSourceId(id: string): boolean {
  return id.length > 0 && !asciiWhitespace.test(id);
}

export function htmlOutline(source: string): DocumentHeading[] {
  const document = new DOMParser().parseFromString(source, "text/html");
  removeForbiddenElements(document);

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
        : allocateId(label, usedIds);
    return {
      id,
      label,
      level: Number(heading.tagName.slice(1)) as DocumentHeading["level"],
    };
  });
}
