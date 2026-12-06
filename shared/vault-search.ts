import { type DefaultTreeAdapterTypes, parse, parseFragment } from "parse5";
import { RE2JS } from "re2js";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { parseDocument } from "yaml";
import { remarkObsidian } from "../apps/web/src/features/preview/obsidian-markdown";

export const MAX_SEARCH_RESULTS = 100;
export const MAX_SEARCH_QUERY_BYTES = 4_096;

export type SearchOptions = { mode?: "text" | "regex"; path?: string };

export function matchesSearchPath(path: string, scope?: string): boolean {
  const selectedPath = scope?.replace(/\/+$/, "");
  return (
    !selectedPath ||
    path === selectedPath ||
    path.startsWith(`${selectedPath}/`)
  );
}

export const MAX_REPLACEMENT_MATCHES = 100_000;
export type RegexReplacementCandidate = {
  start: number;
  end: number;
  before: string;
  after: string;
};

function compileRegex(query: string): RE2JS {
  if (new TextEncoder().encode(query).length > MAX_SEARCH_QUERY_BYTES)
    throw new Error("search_query_too_long");
  try {
    return RE2JS.compile(query);
  } catch {
    throw new Error("search_pattern_invalid");
  }
}

export function regexReplacementCandidates(
  source: string,
  query: string,
  replacement: string,
): RegexReplacementCandidate[] {
  const pattern = compileRegex(query);
  const matcher = pattern.matcher(source);
  const groups = pattern.namedGroups();
  const candidates: RegexReplacementCandidate[] = [];
  while (matcher.find()) {
    if (candidates.length === MAX_REPLACEMENT_MATCHES)
      throw new Error("replacement_match_limit");
    const before = matcher.group() ?? "";
    const after = replacement.replace(
      /\$(\$|&|\d{1,2}|<[^>]+>)/g,
      (token, reference: string) => {
        if (reference === "$") return "$";
        if (reference === "&") return before;
        if (reference.startsWith("<")) {
          const name = reference.slice(1, -1);
          return Object.hasOwn(groups, name)
            ? (matcher.group(groups[name]) ?? "")
            : token;
        }
        const index = Number(reference);
        if (index > 0 && index <= matcher.groupCount())
          return matcher.group(index) ?? "";
        const first = Number(reference[0]);
        return reference.length === 2 &&
          first > 0 &&
          first <= matcher.groupCount()
          ? (matcher.group(first) ?? "") + reference[1]
          : token;
      },
    );
    candidates.push({
      start: matcher.start(),
      end: matcher.end(),
      before,
      after,
    });
  }
  return candidates;
}

export type SearchDocument = {
  path: string;
  content?: string;
  updatedAt?: string;
  local?: "draft" | "pending" | "conflict";
};

export type SearchResult = {
  path: string;
  score: number;
  snippet: string;
  highlightStart: number;
  highlightEnd: number;
  updatedAt?: string;
  local?: SearchDocument["local"];
};

export type SearchResponse = {
  results: SearchResult[];
  scope: "vault" | "local";
  unavailablePaths: string[];
};

const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
const normalized = (value: string) => value.normalize("NFKC").toLowerCase();
const markdownParser = unified().use(remarkParse).use(remarkGfm);
const MAX_STRUCTURED_SEARCH_BYTES = 10 * 1024 * 1024;
const MAX_CACHED_SEARCH_BYTES = 16 * 1024 * 1024;

type FieldKind =
  | "filename"
  | "title"
  | "path"
  | "tags"
  | "property"
  | "heading"
  | "body"
  | "source"
  | "ext";
type SearchField = ReturnType<typeof field>;
type SearchTerm =
  | { kind: "text" | "ext" | "tags"; value: string }
  | { kind: "property"; value: string; key: string; propertyValue?: true };
type MarkdownNode = {
  type: string;
  value?: string;
  alt?: string | null;
  children?: MarkdownNode[];
  data?: { hProperties?: Record<string, unknown> };
};

function field(
  value: string,
  weight: number,
  kind: FieldKind,
  propertyKey?: string,
) {
  return { value, text: normalized(value), weight, kind, propertyKey };
}

function htmlText(node: DefaultTreeAdapterTypes.Node): string {
  if (node.nodeName === "#text" && "value" in node) return node.value;
  if (
    ["head", "script", "style", "template", "#comment"].includes(node.nodeName)
  )
    return "";
  if (node.nodeName === "br") return "\n";
  const text =
    "childNodes" in node ? node.childNodes.map(htmlText).join("") : "";
  return /^(?:p|div|h[1-6]|li|section|article|header|footer|tr)$/.test(
    node.nodeName,
  )
    ? `${text}\n`
    : text;
}

function markdownText(node: MarkdownNode): string {
  if (node.type === "html") return htmlText(parseFragment(node.value ?? ""));
  if (node.value !== undefined) return node.value;
  if (node.alt != null) return node.alt;
  const block = ["root", "list", "blockquote", "table", "tableRow"].includes(
    node.type,
  );
  return node.children?.map(markdownText).join(block ? "\n" : "") ?? "";
}

function documentFields(
  document: SearchDocument,
  maxStructuredBytes = MAX_STRUCTURED_SEARCH_BYTES,
) {
  const path = document.path;
  const content = document.content ?? "";
  const extension = path.split("/").at(-1)?.split(".").slice(1).at(-1) ?? "";
  const fields: SearchField[] = [
    field(path.split("/").at(-1) ?? path, 1_000, "filename"),
    field(path, 600, "path"),
    field(extension, 0, "ext"),
  ];
  let updatedAt = document.updatedAt;
  const markdown = /\.(?:md|markdown)$/i.test(path);
  const html = /\.html?$/i.test(path);
  // Large-file mode already begins at 10 MiB; retain source search without constructing a syntax tree.
  if (
    (!markdown && !html) ||
    new TextEncoder().encode(content).length > maxStructuredBytes
  ) {
    fields.push(
      field(
        content,
        markdown || html ? 10 : 100,
        markdown || html ? "source" : "body",
      ),
    );
    return { fields, updatedAt };
  }
  fields.push(field(content, 10, "source"));
  if (html) {
    const tree = parse(content);
    const visit = (node: DefaultTreeAdapterTypes.Node) => {
      if (["script", "style", "template", "#comment"].includes(node.nodeName))
        return;
      if (node.nodeName === "title")
        fields.push(field(htmlText(node).trim(), 800, "title"));
      if (/^h[1-6]$/.test(node.nodeName))
        fields.push(field(htmlText(node).trim(), 200, "heading"));
      if ("childNodes" in node) node.childNodes.forEach(visit);
    };
    visit(tree);
    fields.push(field(htmlText(tree).trim(), 100, "body"));
  } else {
    let body = content;
    const frontmatter = content.match(
      /^\ufeff?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/,
    );
    if (frontmatter) {
      body = content.slice(frontmatter[0].length);
      try {
        const parsed = parseDocument(frontmatter[1]);
        const properties: unknown =
          parsed.errors.length === 0 ? parsed.toJS() : undefined;
        if (
          properties &&
          typeof properties === "object" &&
          !Array.isArray(properties)
        ) {
          for (const [key, value] of Object.entries(properties)) {
            const rendered =
              typeof value === "string" ? value : JSON.stringify(value);
            if (rendered === undefined) continue;
            fields.push(
              field(`${key}: ${rendered}`, 400, "property", normalized(key)),
            );
            if (key === "title" && typeof value === "string")
              fields.push(field(value, 800, "title"));
            if (
              key === "updated_at" &&
              typeof value === "string" &&
              Number.isFinite(Date.parse(value))
            )
              updatedAt = value;
            if (key === "tags") {
              const tags = Array.isArray(value)
                ? value
                : typeof value === "string"
                  ? value.split(/[\s,]+/u)
                  : [];
              for (const tag of tags)
                if (typeof tag === "string")
                  fields.push(field(tag.replace(/^#/, ""), 400, "tags"));
            }
          }
        }
      } catch {
        /* Invalid frontmatter remains searchable in the source field. */
      }
    }
    const tree = markdownParser.parse(body);
    remarkObsidian({ documentPath: path })(tree, { value: body });
    const visit = (node: MarkdownNode) => {
      if (node.type === "heading")
        fields.push(field(markdownText(node), 200, "heading"));
      const tag = node.data?.hProperties?.dataTag;
      if (typeof tag === "string") fields.push(field(tag, 400, "tags"));
      node.children?.forEach(visit);
    };
    visit(tree);
    fields.push(field(markdownText(tree), 100, "body"));
  }
  return {
    fields: fields.sort((left, right) => right.weight - left.weight),
    updatedAt,
  };
}

function searchTerms(query: string): SearchTerm[] {
  return [...query.matchAll(/(?:[^\s"]+|"[^"]*")+/gu)].map((match) => {
    const value = normalized(match[0].replace(/"([^"]*)"/g, "$1"));
    const selected = value.match(/^(ext|tags|property):(.*)$/s);
    if (!selected) return { kind: "text", value };
    const kind = selected[1] as Exclude<SearchTerm["kind"], "text">;
    let needle = selected[2];
    if (kind === "property") {
      const separator = needle.indexOf("=");
      return separator < 0
        ? { kind, key: needle, value: needle }
        : {
            kind,
            key: needle.slice(0, separator),
            value: needle.slice(separator + 1),
            propertyValue: true,
          };
    }
    if (kind === "tags") needle = needle.replace(/^#/, "");
    if (kind === "ext") needle = needle.replace(/^\./, "");
    return { kind, value: needle };
  });
}

export function extractMarkdownTags(path: string, content: string): string[] {
  if (!/\.(?:md|markdown)$/i.test(path)) return [];
  return documentFields({ path, content })
    .fields.filter((item) => item.kind === "tags")
    .map((item) => item.value)
    .filter(
      (tag) =>
        /^[\p{Letter}\p{Number}_-]+(?:\/[\p{Letter}\p{Number}_-]+)*$/u.test(
          tag,
        ) && /[\p{Letter}_]/u.test(tag),
    );
}

export function extractDisplayText(path: string, content: string): string {
  const body = documentFields(
    { path, content },
    Number.POSITIVE_INFINITY,
  ).fields.find((field) => field.kind === "body");
  if (!body) throw new Error("display_text_unavailable");
  return body.value.trim();
}

function fieldMatch(candidate: SearchField, term: SearchTerm): number {
  if (!term.value) return -1;
  if (term.kind !== "text" && candidate.kind !== term.kind) return -1;
  if (term.kind === "ext") return candidate.text === term.value ? 0 : -1;
  if (term.kind === "tags")
    return candidate.text === term.value ||
      candidate.text.startsWith(`${term.value}/`)
      ? 0
      : -1;
  if (term.kind === "property") {
    if (candidate.propertyKey !== term.key) return -1;
    const offset = term.propertyValue ? candidate.propertyKey.length + 2 : 0;
    return candidate.text.indexOf(term.value, offset);
  }
  return candidate.text.indexOf(term.value);
}

function originalRange(value: string, start: number, end: number) {
  let offset = 0;
  let originalStart = 0;
  for (const { segment, index } of segmenter.segment(value)) {
    const length = normalized(segment).length;
    if (start >= offset && start < offset + length) originalStart = index;
    offset += length;
    if (offset >= end)
      return { start: originalStart, end: index + segment.length };
  }
  return { start: originalStart, end: value.length };
}

export function compareSearchResults(
  left: SearchResult,
  right: SearchResult,
): number {
  const leftDate = Date.parse(left.updatedAt ?? "") || 0;
  const rightDate = Date.parse(right.updatedAt ?? "") || 0;
  return (
    right.score - left.score ||
    rightDate - leftDate ||
    (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  );
}

export function searchVault(
  documents: readonly SearchDocument[],
  query: string,
  options: SearchOptions = {},
): SearchResult[] {
  return searchDocuments(documents, query, options, documentFields);
}

export class VaultSearchIndex {
  private readonly cache = new Map<
    string,
    {
      content: string | undefined;
      updatedAt: string | undefined;
      parsed: ReturnType<typeof documentFields>;
      bytes: number;
    }
  >();
  private bytes = 0;

  constructor(private readonly maxCachedBytes = MAX_CACHED_SEARCH_BYTES) {}

  /** Parses documents ahead of the first search so it can reuse their fields. */
  prepare(documents: readonly SearchDocument[]) {
    const inactivePaths = this.inactivePaths(documents);
    for (const document of documents) this.fields(document, inactivePaths);
  }

  forget(path: string) {
    this.bytes -= this.cache.get(path)?.bytes ?? 0;
    this.cache.delete(path);
  }

  search(
    documents: readonly SearchDocument[],
    query: string,
    options: SearchOptions = {},
  ) {
    const inactivePaths = this.inactivePaths(
      documents.filter((document) =>
        matchesSearchPath(document.path, options.path),
      ),
    );
    return searchDocuments(documents, query, options, (document) =>
      this.fields(document, inactivePaths),
    );
  }

  // Evicting files in this scan would discard fields before they can be reused.
  private inactivePaths(documents: readonly SearchDocument[]) {
    const activePaths = new Set(documents.map((document) => document.path));
    return [...this.cache.keys()]
      .filter((path) => !activePaths.has(path))
      .values();
  }

  private fields(
    document: SearchDocument,
    inactivePaths: Iterator<string, undefined>,
  ) {
    const cached = this.cache.get(document.path);
    if (cached) {
      this.cache.delete(document.path);
      if (
        cached.content === document.content &&
        cached.updatedAt === document.updatedAt
      ) {
        this.cache.set(document.path, cached);
        return cached.parsed;
      }
      this.bytes -= cached.bytes;
    }
    const parsed = documentFields(document);
    const bytes =
      2 *
      (document.path.length +
        (document.content?.length ?? 0) +
        parsed.fields.reduce(
          (size, field) => size + field.value.length + field.text.length,
          0,
        ));
    if (bytes > this.maxCachedBytes) return parsed;
    while (this.bytes + bytes > this.maxCachedBytes) {
      const path = inactivePaths.next().value;
      if (path === undefined) return parsed;
      this.bytes -= this.cache.get(path)?.bytes ?? 0;
      this.cache.delete(path);
    }
    this.cache.set(document.path, {
      content: document.content,
      updatedAt: document.updatedAt,
      parsed,
      bytes,
    });
    this.bytes += bytes;
    return parsed;
  }
}

function searchDocuments(
  documents: readonly SearchDocument[],
  query: string,
  options: SearchOptions,
  fieldsForDocument: typeof documentFields,
): SearchResult[] {
  if (new TextEncoder().encode(query).length > MAX_SEARCH_QUERY_BYTES)
    throw new Error("search_query_too_long");
  documents = documents.filter((document) =>
    matchesSearchPath(document.path, options.path),
  );
  if (options.mode === "regex") {
    const pattern = compileRegex(query);
    const results: SearchResult[] = [];
    for (const document of documents) {
      if (document.content === undefined) continue;
      const match = pattern.matcher(document.content);
      if (!match.find()) continue;
      const start = Math.max(0, match.start() - 40);
      const end = Math.min(
        document.content.length,
        Math.max(match.end(), match.start() + 120),
      );
      results.push({
        path: document.path,
        score: 1,
        snippet: document.content.slice(start, end),
        highlightStart: match.start() - start,
        highlightEnd: match.end() - start,
        ...(document.updatedAt ? { updatedAt: document.updatedAt } : {}),
        ...(document.local ? { local: document.local } : {}),
      });
    }
    return results.sort(compareSearchResults).slice(0, MAX_SEARCH_RESULTS);
  }
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const results: SearchResult[] = [];
  for (const document of documents) {
    const { fields, updatedAt } = fieldsForDocument(document);
    let score = 0;
    let matchedAll = true;
    let excerpt:
      | { value: string; start: number; end: number; weight: number }
      | undefined;
    for (const term of terms) {
      const match = fields
        .map((candidate) => ({ candidate, at: fieldMatch(candidate, term) }))
        .find(({ at }) => at >= 0);
      if (!match) {
        matchedAll = false;
        break;
      }
      if (term.kind === "text") score += match.candidate.weight;
      if (!excerpt || match.candidate.weight > excerpt.weight) {
        excerpt = {
          value: match.candidate.value,
          ...originalRange(
            match.candidate.value,
            match.at,
            match.at + term.value.length,
          ),
          weight: match.candidate.weight,
        };
      }
    }
    if (!matchedAll || !excerpt) continue;
    const start = Math.max(0, excerpt.start - 40);
    const end = Math.min(
      excerpt.value.length,
      Math.max(excerpt.end, excerpt.start + 120),
    );
    results.push({
      path: document.path,
      score: score || 1,
      snippet: excerpt.value.slice(start, end),
      highlightStart: excerpt.start - start,
      highlightEnd: excerpt.end - start,
      ...(updatedAt ? { updatedAt } : {}),
      ...(document.local ? { local: document.local } : {}),
    });
  }
  return results.sort(compareSearchResults).slice(0, MAX_SEARCH_RESULTS);
}
