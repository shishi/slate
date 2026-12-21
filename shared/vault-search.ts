import { type DefaultTreeAdapterTypes, parse, parseFragment } from "parse5";
import { RE2JS } from "re2js";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { parseDocument } from "yaml";
import { remarkObsidian } from "../apps/web/src/features/preview/obsidian-markdown";
import { hasUpperCase, literalPattern } from "./smart-case";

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

const re2Escape = /\\(?:[pP](?:\{[^}]*\}|.)|x(?:\{[\da-fA-F]+\}|..)|.)/gsu;
const classCharacter = /(?:\\(?:x(?:\{[\da-fA-F]+\}|..)|[0-7]{1,3}|.)|.)/su;
const classMember = new RegExp(
  [
    /\[:\^?\w+:\]/.source,
    /\\(?:[pP](?:\{[^}]*\}|.)|[dDsSwW])/.source,
    `${classCharacter.source}(?:-(?!\\])${classCharacter.source})?`,
  ].join("|"),
  "gsu",
);
const caseClass =
  /\[:\^?(?:upper|lower):\]|\\[pP]\{\^?(?:L[ult]|Uppercase|Lowercase)\}/u;
const re2Tokens = new RegExp(
  [
    /\\Q(.*?)(?:\\E|$)/.source,
    re2Escape.source,
    /\[\^?/.source,
    /\(\?(?:P?<\w+>|([imsU-]*)[:)])/.source,
    /[^\\[()]+|./.source,
  ].join("|"),
  "gsu",
);

let casedLetters: string | undefined;

function caseAlphabet() {
  if (casedLetters !== undefined) return casedLetters;
  const letters: string[] = [];
  for (let code = 0; code <= 0x10ffff; code++) {
    const char = String.fromCodePoint(code);
    if (/\p{Changes_When_Casemapped}/u.test(char)) letters.push(char);
  }
  casedLetters = letters.join("");
  return casedLetters;
}

const emptyClass = "\\P{Any}";

function readClass(query: string, start: number, explicitCase: boolean) {
  const bodyStart = start + (query.startsWith("[^", start) ? 2 : 1);
  let end = bodyStart;
  let boundary = -1;
  let ordinary = "";
  classMember.lastIndex = bodyStart;
  do {
    const match = classMember.exec(query);
    if (!match) throw new Error("search_pattern_invalid");
    const member = match[0];
    end = classMember.lastIndex;
    if (caseClass.test(member)) {
      boundary = end - start;
      ordinary += emptyClass;
    } else {
      ordinary += member;
    }
  } while (query[end] !== "]");
  const token = query.slice(start, end + 1);
  if (hasUpperCase(token.replace(re2Escape, ""))) return null;
  if (explicitCase || boundary < 0) return { token, end };
  return {
    token: preserveCaseClass(token, ordinary, boundary),
    end,
  };
}

function preserveCaseClass(token: string, ordinary: string, boundary: number) {
  if (ordinary === emptyClass) return `(?-i:${token})`;
  const folded = RE2JS.compile(
    `[${ordinary.replace(/^\^/, "\\^")}]`,
    RE2JS.CASE_INSENSITIVE,
  );
  const matches = folded.matcher(caseAlphabet());
  let letters = "";
  while (matches.find()) letters += matches.group();
  return `(?-i:${token.slice(0, boundary)}${letters}${emptyClass}${token.slice(boundary)})`;
}

function smartCasePattern(query: string) {
  const groups: boolean[] = [];
  let explicitCase = false;
  let pattern = "";
  re2Tokens.lastIndex = 0;
  while (re2Tokens.lastIndex < query.length) {
    const match = re2Tokens.exec(query);
    if (!match) throw new Error("search_pattern_invalid");
    const [token, quoted, flags] = match;
    if (token.startsWith("[")) {
      const group = readClass(query, match.index, explicitCase);
      if (!group) return query;
      pattern += group.token;
      re2Tokens.lastIndex = group.end + 1;
      continue;
    }
    if (token.startsWith("(")) {
      if (!token.endsWith(")")) groups.push(explicitCase);
      if (flags?.includes("i")) explicitCase = true;
    } else if (token === ")") {
      explicitCase = groups.pop() ?? false;
    } else {
      const literals = quoted ?? token.replace(re2Escape, "");
      if (hasUpperCase(literals)) return query;
      if (!explicitCase && quoted === undefined && caseClass.test(token)) {
        pattern += `(?-i:${token})`;
        continue;
      }
    }
    pattern += token;
  }
  return `(?i)${pattern}`;
}

export function compileSearchRegex(query: string): RE2JS {
  if (new TextEncoder().encode(query).length > MAX_SEARCH_QUERY_BYTES)
    throw new Error("search_query_too_long");
  try {
    return RE2JS.compile(smartCasePattern(query));
  } catch {
    throw new Error("search_pattern_invalid");
  }
}

export function regexReplacementCandidates(
  source: string,
  pattern: RE2JS,
  replacement: string,
): RegexReplacementCandidate[] {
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
const normalized = (value: string) => value.normalize("NFKC");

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
type SearchTerm = { pattern: RegExp; length: number } & (
  | { kind: "text" | "ext" | "tags" }
  | { kind: "property"; key: RegExp; propertyValue?: true }
);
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
  return {
    value,
    text: normalized(value),
    weight,
    kind,
    propertyKey:
      propertyKey === undefined ? undefined : normalized(propertyKey),
  };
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
            fields.push(field(`${key}: ${rendered}`, 400, "property", key));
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
  const matchCase = hasUpperCase(query);
  const literal = (value: string) => ({
    pattern: literalPattern(value, { matchCase }),
    length: value.length,
  });
  return [...query.matchAll(/(?:[^\s"]+|"[^"]*")+/gu)].map((match) => {
    const value = normalized(match[0].replace(/"([^"]*)"/g, "$1"));
    const selected = value.match(/^(ext|tags|property):(.*)$/is);
    if (!selected) return { kind: "text", ...literal(value) };
    const kind = selected[1].toLowerCase() as Exclude<
      SearchTerm["kind"],
      "text"
    >;
    let needle = selected[2];
    if (kind === "property") {
      const separator = needle.indexOf("=");
      if (separator < 0) {
        const key = literal(needle);
        return { kind, key: key.pattern, ...key };
      }
      return {
        kind,
        key: literalPattern(needle.slice(0, separator), { matchCase }),
        ...literal(needle.slice(separator + 1)),
        propertyValue: true,
      };
    }
    if (kind === "tags") needle = needle.replace(/^#/, "");
    if (kind === "ext") needle = needle.replace(/^\./, "");
    return { kind, ...literal(needle) };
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
  if (!term.length) return -1;
  if (term.kind !== "text" && candidate.kind !== term.kind) return -1;
  const { text, propertyKey } = candidate;
  if (term.kind === "ext" && text.length !== term.length) return -1;
  if (term.kind === "tags") {
    if (text.length !== term.length && text[term.length] !== "/") return -1;
    return text.search(term.pattern) === 0 ? 0 : -1;
  }
  if (term.kind === "property") {
    if (
      propertyKey === undefined ||
      term.key.exec(propertyKey)?.[0] !== propertyKey
    )
      return -1;
    if (!term.propertyValue) return 0;
    const offset = propertyKey.length + 2;
    const index = text.slice(offset).search(term.pattern);
    return index < 0 ? -1 : offset + index;
  }
  return text.search(term.pattern);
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
    const pattern = compileSearchRegex(query);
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
        .map((candidate) => ({
          candidate,
          at: fieldMatch(candidate, term),
        }))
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
            match.at + term.length,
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
