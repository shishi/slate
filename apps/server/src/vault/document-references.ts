import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";
import {
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseDocument as parseYamlDocument,
} from "yaml";
import {
  extractWikiReferenceCandidates,
  extractWikiReferenceOccurrences,
  type ReferenceSource,
  type VaultReferenceCandidate,
  type VaultReferenceSyntax,
} from "./asset-references";
import { hasMarkdownExtension, MARKDOWN_EXTENSIONS } from "./markdown-path";

export type MarkdownReferenceOccurrence = {
  kind: "markdown" | "wiki";
  rawTarget: string;
  start: number;
  end: number;
  occurrences: number;
  replacementStyle?: "yaml_single_quoted" | "yaml_double_quoted";
};

export type DocumentLink = {
  kind: VaultReferenceSyntax;
  sourcePath: string;
  rawTarget: string;
  targetPath?: string;
  occurrences: number;
};

export type DocumentReferences = {
  path: string;
  status: "idle" | "running" | "complete";
  analysisComplete: boolean;
  outgoing: DocumentLink[];
  backlinks: DocumentLink[];
  broken: DocumentLink[];
};

export type DocumentReferenceIndex = {
  status: DocumentReferences["status"];
  analysisComplete: boolean;
  documents: DocumentReferences[];
};

function comparePath(left: string, right: string): number {
  const leftFolded = left.toLocaleLowerCase("en-US");
  const rightFolded = right.toLocaleLowerCase("en-US");
  return leftFolded < rightFolded
    ? -1
    : leftFolded > rightFolded
      ? 1
      : left < right
        ? -1
        : left > right
          ? 1
          : 0;
}

const scheme = /^[a-z][a-z\d+.-]*:/i;
const maxMarkdownLinkDelimiters = 8_192;

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
}

function safeVaultSegments(path: string): string[] | undefined {
  const segments = path.split("/");
  return segments.length > 0 &&
    segments.every(
      (segment) =>
        segment &&
        segment !== "." &&
        segment !== ".." &&
        !segment.includes("\\") &&
        !hasControlCharacter(segment),
    )
    ? segments
    : undefined;
}

export function standardTarget(
  sourcePath: string,
  rawTarget: string,
  existingPaths: ReadonlySet<string>,
): string | undefined {
  if (
    !rawTarget ||
    rawTarget !== rawTarget.trim() ||
    rawTarget.includes("\\") ||
    hasControlCharacter(rawTarget)
  ) {
    return undefined;
  }
  const rawPath = rawTarget.split(/[?#]/, 1)[0] ?? "";
  const rawSegments = rawPath.split("/");
  let decodedSegments: string[];
  try {
    decodedSegments = rawSegments.map(decodeURIComponent);
  } catch {
    return undefined;
  }
  if (
    decodedSegments.length === 0 ||
    decodedSegments.some(
      (segment, index) =>
        !segment ||
        segment.includes("/") ||
        segment.includes("\\") ||
        hasControlCharacter(segment) ||
        (index === 0 && scheme.test(segment)) ||
        ((segment === "." || segment === "..") &&
          rawSegments[index] !== segment),
    )
  ) {
    return undefined;
  }
  const sourceSegments = safeVaultSegments(sourcePath);
  if (!sourceSegments) return undefined;
  const canonical = sourceSegments.slice(0, -1);
  for (const segment of decodedSegments) {
    if (segment === ".") continue;
    if (segment === "..") {
      if (canonical.length === 0) return undefined;
      canonical.pop();
      continue;
    }
    canonical.push(segment);
  }
  if (canonical.length === 0) return undefined;
  const target = canonical.join("/");
  return existingPaths.has(target) ? target : "";
}

function normalizedWikiTarget(
  sourcePath: string,
  rawTarget: string,
): string | undefined {
  if (
    rawTarget !== rawTarget.trim() ||
    rawTarget.includes("\\") ||
    [...rawTarget].some((character) => {
      return hasControlCharacter(character);
    })
  ) {
    return undefined;
  }
  if (!rawTarget) return sourcePath;
  const rootRelative =
    rawTarget.startsWith("/") ||
    (rawTarget.includes("/") &&
      !rawTarget.startsWith("./") &&
      !rawTarget.startsWith("../"));
  const segments = rootRelative
    ? []
    : sourcePath.split("/").slice(0, -1).filter(Boolean);
  for (const segment of rawTarget.replace(/^\//, "").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return undefined;
      segments.pop();
      continue;
    }
    if (segment.includes("#") || segment.includes("|")) return undefined;
    segments.push(segment);
  }
  if (segments.length === 0) return undefined;
  return segments.join("/");
}

export function wikiTarget(
  sourcePath: string,
  rawTarget: string,
  existingPaths: ReadonlySet<string>,
  basenameIndex: ReadonlyMap<string, string | null>,
): string | undefined {
  const normalized = normalizedWikiTarget(sourcePath, rawTarget);
  if (!normalized) return undefined;
  if (existingPaths.has(normalized)) return normalized;
  const markdownCandidates = hasMarkdownExtension(normalized)
    ? []
    : MARKDOWN_EXTENSIONS.map(
        (extension) => `${normalized}${extension}`,
      ).filter((candidate) => existingPaths.has(candidate));
  if (markdownCandidates.length === 1) return markdownCandidates[0];
  if (markdownCandidates.length > 1) return "";
  if (rawTarget.includes("/") || rawTarget.startsWith("/")) return "";
  const basename = normalized.split("/").at(-1);
  if (!basename) return undefined;
  const indexedCandidates = [
    basenameIndex.get(basename),
    ...(hasMarkdownExtension(basename)
      ? []
      : MARKDOWN_EXTENSIONS.map((extension) =>
          basenameIndex.get(`${basename}${extension}`),
        )),
  ];
  if (indexedCandidates.includes(null)) return "";
  const basenameCandidates = indexedCandidates.filter(
    (candidate): candidate is string => typeof candidate === "string",
  );
  return basenameCandidates.length === 1 ? basenameCandidates[0] : "";
}

export function wikiBasenameIndex(
  existingPaths: ReadonlySet<string>,
): ReadonlyMap<string, string | null> {
  const index = new Map<string, string | null>();
  for (const path of existingPaths) {
    const basename = path.split("/").at(-1);
    if (!basename) continue;
    const current = index.get(basename);
    if (current === undefined) {
      index.set(basename, path);
    } else if (current !== path) {
      index.set(basename, null);
    }
  }
  return index;
}

function cssKeywordAt(source: string, index: number, keyword: string): boolean {
  if (source.slice(index, index + keyword.length).toLowerCase() !== keyword) {
    return false;
  }
  const before = source[index - 1];
  const after = source[index + keyword.length];
  const identifier = /[a-z\d_-]/i;
  return (
    (!before || !identifier.test(before)) && (!after || !identifier.test(after))
  );
}

function skipCssComment(source: string, index: number): number {
  const end = source.indexOf("*/", index + 2);
  return end < 0 ? source.length : end + 2;
}

function readCssString(
  source: string,
  index: number,
): { value: string; end: number } | undefined {
  const quote = source[index];
  if (quote !== '"' && quote !== "'") return undefined;
  let value = "";
  for (let cursor = index + 1; cursor < source.length; cursor += 1) {
    const character = source[cursor];
    if (character === quote) return { value, end: cursor + 1 };
    if (character === "\\" && cursor + 1 < source.length) {
      cursor += 1;
      value += source[cursor] ?? "";
      continue;
    }
    if (character === "\r" || character === "\n") return undefined;
    value += character;
  }
  return undefined;
}

function readCssUrl(
  source: string,
  index: number,
): { value: string; end: number } | undefined {
  let cursor = index + 3;
  while (/\s/.test(source[cursor] ?? "")) cursor += 1;
  if (source[cursor] !== "(") return undefined;
  cursor += 1;
  while (/\s/.test(source[cursor] ?? "")) cursor += 1;
  const quoted = readCssString(source, cursor);
  if (quoted) {
    cursor = quoted.end;
    while (/\s/.test(source[cursor] ?? "")) cursor += 1;
    return source[cursor] === ")"
      ? { value: quoted.value, end: cursor + 1 }
      : undefined;
  }
  let value = "";
  for (; cursor < source.length; cursor += 1) {
    const character = source[cursor];
    if (character === ")") {
      const target = value.trimEnd();
      return target ? { value: target, end: cursor + 1 } : undefined;
    }
    if (
      character === '"' ||
      character === "'" ||
      character === "\r" ||
      character === "\n"
    ) {
      return undefined;
    }
    if (character === "\\" && cursor + 1 < source.length) {
      cursor += 1;
      value += source[cursor] ?? "";
      continue;
    }
    if (/\s/.test(character)) {
      while (/\s/.test(source[cursor] ?? "")) cursor += 1;
      return source[cursor] === ")" && value
        ? { value, end: cursor + 1 }
        : undefined;
    }
    value += character;
  }
  return undefined;
}

function cssReferenceCandidates(source: string): VaultReferenceCandidate[] {
  const references: VaultReferenceCandidate[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    if (source.startsWith("/*", cursor)) {
      cursor = skipCssComment(source, cursor);
      continue;
    }
    const string = readCssString(source, cursor);
    if (string) {
      cursor = string.end;
      continue;
    }
    if (cssKeywordAt(source, cursor, "@import")) {
      let valueStart = cursor + "@import".length;
      while (/\s/.test(source[valueStart] ?? "")) valueStart += 1;
      const imported = readCssString(source, valueStart);
      if (imported?.value) {
        references.push({ kind: "css", rawTarget: imported.value });
        cursor = imported.end;
        continue;
      }
    }
    if (cssKeywordAt(source, cursor, "url")) {
      const url = readCssUrl(source, cursor);
      if (url) {
        references.push({ kind: "css", rawTarget: url.value });
        cursor = url.end;
        continue;
      }
    }
    cursor += 1;
  }
  return references;
}

function srcsetReferences(source: string): string[] {
  const references: string[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    while (/[,\s]/.test(source[cursor] ?? "")) cursor += 1;
    if (cursor >= source.length) break;
    const start = cursor;
    while (cursor < source.length && !/\s/.test(source[cursor] ?? "")) {
      cursor += 1;
    }
    const rawCandidate = source.slice(start, cursor);
    const separatorIncluded = rawCandidate.endsWith(",");
    const rawTarget = separatorIncluded
      ? rawCandidate.replace(/,+$/, "")
      : rawCandidate;
    if (rawTarget) references.push(rawTarget);
    if (separatorIncluded) continue;
    while (cursor < source.length && source[cursor] !== ",") cursor += 1;
    if (source[cursor] === ",") cursor += 1;
  }
  return references;
}

function htmlReferenceCandidates(source: string): VaultReferenceCandidate[] {
  const references: VaultReferenceCandidate[] = [];
  const root = parseFragment(source);
  const visit = (node: DefaultTreeAdapterTypes.Node): void => {
    if ("attrs" in node) {
      const attributes = new Map(
        node.attrs.map((attribute) => [
          attribute.name.toLowerCase(),
          attribute.value,
        ]),
      );
      for (const name of ["src", "href", "poster"] as const) {
        const rawTarget = attributes.get(name);
        if (rawTarget) references.push({ kind: "html", rawTarget });
      }
      if (node.tagName === "object") {
        const rawTarget = attributes.get("data");
        if (rawTarget) references.push({ kind: "html", rawTarget });
      }
      const sourceSet = attributes.get("srcset");
      if (sourceSet) {
        for (const rawTarget of srcsetReferences(sourceSet)) {
          references.push({ kind: "html", rawTarget });
        }
      }
      const inlineStyle = attributes.get("style");
      if (inlineStyle) references.push(...cssReferenceCandidates(inlineStyle));
      if (node.tagName === "style") {
        for (const child of node.childNodes) {
          if (child.nodeName === "#text" && "value" in child) {
            references.push(...cssReferenceCandidates(child.value));
          }
        }
      }
    }
    if ("childNodes" in node) {
      for (const child of node.childNodes) visit(child);
    }
  };
  visit(root);
  return references;
}

type MarkdownNode = {
  type: string;
  url?: string;
  identifier?: string;
  value?: string;
  position?: {
    start: { offset?: number };
    end: { offset?: number };
  };
  children?: MarkdownNode[];
};

const markdownParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkFrontmatter)
  .use(remarkMath);

function isEscapedAt(source: string, index: number): boolean {
  let precedingBackslashes = 0;
  for (
    let cursor = index - 1;
    cursor >= 0 && source[cursor] === "\\";
    cursor -= 1
  ) {
    precedingBackslashes += 1;
  }
  return precedingBackslashes % 2 === 1;
}

function obsidianCommentMarkers(node: MarkdownNode, source: string): number[] {
  if (
    node.type === "code" ||
    node.type === "inlineCode" ||
    node.type === "math" ||
    node.type === "inlineMath" ||
    node.type === "yaml"
  ) {
    return [];
  }
  if (node.type === "text") {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return [];
    const markers: number[] = [];
    let cursor = start;
    while (cursor < end) {
      const marker = source.indexOf("%%", cursor);
      if (marker < 0 || marker >= end) break;
      if (!isEscapedAt(source, marker)) markers.push(marker);
      cursor = marker + 2;
    }
    return markers;
  }
  return (node.children ?? []).flatMap((child) =>
    obsidianCommentMarkers(child, source),
  );
}

function maskObsidianComments(root: MarkdownNode, source: string): string {
  const markers = obsidianCommentMarkers(root, source);
  const pairedLength = markers.length - (markers.length % 2);
  if (pairedLength === 0) return source;
  const output: string[] = [];
  let cursor = 0;
  for (let index = 0; index < pairedLength; index += 2) {
    const start = markers[index];
    const endMarker = markers[index + 1];
    if (start === undefined || endMarker === undefined) continue;
    const end = endMarker + 2;
    output.push(source.slice(cursor, start));
    output.push(source.slice(start, end).replace(/[^\r\n]/g, " "));
    cursor = end;
  }
  output.push(source.slice(cursor));
  return output.join("");
}

function withOffset(
  occurrences: ReturnType<typeof extractWikiReferenceOccurrences>,
  offset: number,
  replacementStyle?: MarkdownReferenceOccurrence["replacementStyle"],
): MarkdownReferenceOccurrence[] {
  return occurrences.map((occurrence) => ({
    ...occurrence,
    start: occurrence.start + offset,
    end: occurrence.end + offset,
    occurrences: 1,
    ...(replacementStyle ? { replacementStyle } : {}),
  }));
}

function yamlWikiReferenceOccurrences(
  source: string,
  offset: number,
): MarkdownReferenceOccurrence[] {
  const document = parseYamlDocument(source);
  if (document.errors.length > 0) return [];
  const references: MarkdownReferenceOccurrence[] = [];
  const visit = (value: unknown): void => {
    if (isScalar(value)) {
      if (typeof value.value !== "string" || !value.range) return;
      const [start, valueEnd] = value.range;
      const replacementStyle =
        value.type === "QUOTE_SINGLE"
          ? "yaml_single_quoted"
          : value.type === "QUOTE_DOUBLE"
            ? "yaml_double_quoted"
            : undefined;
      const rawValue = source.slice(start, valueEnd);
      if (replacementStyle === "yaml_single_quoted") {
        const boundaries: number[] = [1];
        let rawCursor = 1;
        let decodedCursor = 0;
        const rawEnd = rawValue.endsWith("'")
          ? rawValue.length - 1
          : rawValue.length;
        while (rawCursor < rawEnd && decodedCursor < value.value.length) {
          if (rawValue[rawCursor] === "'" && rawValue[rawCursor + 1] === "'") {
            rawCursor += 2;
            decodedCursor += 1;
            boundaries[decodedCursor] = rawCursor;
            continue;
          }
          const character = String.fromCodePoint(
            rawValue.codePointAt(rawCursor) ?? 0,
          );
          for (let unit = 1; unit <= character.length; unit += 1) {
            boundaries[decodedCursor + unit] = rawCursor + unit;
          }
          rawCursor += character.length;
          decodedCursor += character.length;
        }
        for (const occurrence of extractWikiReferenceOccurrences(value.value)) {
          const rawStart = boundaries[occurrence.start];
          const rawEnd = boundaries[occurrence.end];
          if (rawStart === undefined || rawEnd === undefined) continue;
          references.push({
            ...occurrence,
            start: offset + start + rawStart,
            end: offset + start + rawEnd,
            occurrences: 1,
            replacementStyle,
          });
        }
      } else {
        references.push(
          ...withOffset(
            extractWikiReferenceOccurrences(rawValue),
            offset + start,
            replacementStyle,
          ),
        );
      }
      return;
    }
    if (isMap(value) || isSeq(value)) {
      for (const item of value.items) {
        if (isPair(item)) {
          visit(item.value);
        } else {
          visit(item);
        }
      }
    }
  };
  visit(document.contents);
  return references;
}

function markdownDestinationRange(
  node: MarkdownNode,
  source: string,
): { start: number; end: number } | undefined {
  const nodeStart = node.position?.start.offset;
  const nodeEnd = node.position?.end.offset;
  if (nodeStart === undefined || nodeEnd === undefined) return undefined;
  const raw = source.slice(nodeStart, nodeEnd);
  if (raw.startsWith("<") && raw.endsWith(">") && !raw.includes("](")) {
    return { start: nodeStart + 1, end: nodeEnd - 1 };
  }
  const openingBracket = raw.startsWith("![") ? 1 : 0;
  if (raw[openingBracket] !== "[") return undefined;
  let closingBracket = -1;
  let bracketDepth = 0;
  for (let index = openingBracket + 1; index < raw.length; index += 1) {
    const character = raw[index];
    if (character === "\\") {
      index += 1;
      continue;
    }
    if (character === "[") bracketDepth += 1;
    else if (character === "]") {
      if (bracketDepth === 0) {
        closingBracket = index;
        break;
      }
      bracketDepth -= 1;
    }
  }
  if (closingBracket < 0) return undefined;
  const delimiter = node.type === "definition" ? ":" : "(";
  if (raw[closingBracket + 1] !== delimiter) return undefined;
  let cursor = closingBracket + 2;
  while (raw[cursor] === " " || raw[cursor] === "\t") cursor += 1;
  if (raw[cursor] === "<") {
    const start = cursor + 1;
    cursor = start;
    let escaped = false;
    while (cursor < raw.length) {
      const character = raw[cursor];
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === ">") {
        return { start: nodeStart + start, end: nodeStart + cursor };
      } else if (character === "\r" || character === "\n") return undefined;
      cursor += 1;
    }
    return undefined;
  }
  const start = cursor;
  let depth = 0;
  while (cursor < raw.length) {
    const character = raw[cursor];
    if (character === "\\" && cursor + 1 < raw.length) {
      cursor += 2;
      continue;
    }
    if (character === "(") depth += 1;
    else if (character === ")") {
      if (depth === 0) break;
      depth -= 1;
    } else if (/\s/.test(character ?? "") && depth === 0) break;
    cursor += 1;
  }
  return cursor > start
    ? { start: nodeStart + start, end: nodeStart + cursor }
    : undefined;
}

export function markdownReferenceOccurrences(
  source: string,
): MarkdownReferenceOccurrence[] {
  const initialRoot = markdownParser.parse(source) as MarkdownNode;
  const parsedSource = maskObsidianComments(initialRoot, source);
  const root =
    parsedSource === source
      ? initialRoot
      : (markdownParser.parse(parsedSource) as MarkdownNode);
  const definitions = new Map<string, MarkdownNode>();
  const definitionUses = new Map<string, number>();
  const references: MarkdownReferenceOccurrence[] = [];

  const collectDefinitions = (node: MarkdownNode): void => {
    if (node.type === "definition" && node.identifier && node.url) {
      if (!definitions.has(node.identifier))
        definitions.set(node.identifier, node);
    }
    for (const child of node.children ?? []) collectDefinitions(child);
  };
  collectDefinitions(root);

  const visit = (node: MarkdownNode): void => {
    if ((node.type === "link" || node.type === "image") && node.url) {
      const range = markdownDestinationRange(node, parsedSource);
      if (range) {
        references.push({
          kind: "markdown",
          rawTarget: node.url,
          ...range,
          occurrences: 1,
        });
      }
      return;
    }
    if (
      (node.type === "linkReference" || node.type === "imageReference") &&
      node.identifier
    ) {
      definitionUses.set(
        node.identifier,
        (definitionUses.get(node.identifier) ?? 0) + 1,
      );
      return;
    }
    if (node.type === "text") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) {
        references.push(
          ...withOffset(
            extractWikiReferenceOccurrences(parsedSource.slice(start, end)),
            start,
          ),
        );
      }
    } else if (node.type === "yaml" && node.value) {
      const nodeStart = node.position?.start.offset;
      const nodeEnd = node.position?.end.offset;
      if (nodeStart !== undefined && nodeEnd !== undefined) {
        const raw = parsedSource.slice(nodeStart, nodeEnd);
        const valueOffset = raw.indexOf(node.value);
        if (valueOffset >= 0) {
          references.push(
            ...yamlWikiReferenceOccurrences(
              node.value,
              nodeStart + valueOffset,
            ),
          );
        }
      }
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  for (const [identifier, occurrences] of definitionUses) {
    const definition = definitions.get(identifier);
    if (!definition?.url) continue;
    const range = markdownDestinationRange(definition, parsedSource);
    if (range) {
      references.push({
        kind: "markdown",
        rawTarget: definition.url,
        ...range,
        occurrences,
      });
    }
  }
  return references.sort((left, right) => left.start - right.start);
}

function yamlWikiReferenceCandidates(
  source: string,
): VaultReferenceCandidate[] {
  return yamlWikiReferenceOccurrences(source, 0).map(({ kind, rawTarget }) => ({
    kind,
    rawTarget,
  }));
}

function markdownReferenceCandidates(
  source: string,
): VaultReferenceCandidate[] {
  const initialRoot = markdownParser.parse(source) as MarkdownNode;
  const parsedSource = maskObsidianComments(initialRoot, source);
  const root =
    parsedSource === source
      ? initialRoot
      : (markdownParser.parse(parsedSource) as MarkdownNode);
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: MarkdownNode): void => {
    if (node.type === "definition" && node.identifier && node.url) {
      if (!definitions.has(node.identifier)) {
        definitions.set(node.identifier, node.url);
      }
    }
    for (const child of node.children ?? []) collectDefinitions(child);
  };
  collectDefinitions(root);

  const references: VaultReferenceCandidate[] = [];
  const visit = (node: MarkdownNode): void => {
    if ((node.type === "link" || node.type === "image") && node.url) {
      references.push({ kind: "markdown", rawTarget: node.url });
      return;
    }
    if (
      (node.type === "linkReference" || node.type === "imageReference") &&
      node.identifier
    ) {
      const rawTarget = definitions.get(node.identifier);
      if (rawTarget) references.push({ kind: "markdown", rawTarget });
      return;
    }
    if (node.type === "text") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const raw =
        start === undefined || end === undefined
          ? (node.value ?? "")
          : parsedSource.slice(start, end);
      references.push(...extractWikiReferenceCandidates(raw));
    } else if (node.type === "yaml" && node.value) {
      references.push(...yamlWikiReferenceCandidates(node.value));
    } else if (node.type === "html" && node.value) {
      references.push(...htmlReferenceCandidates(node.value));
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return references;
}

function documentReferenceCandidates(
  source: ReferenceSource,
): VaultReferenceCandidate[] {
  if (source.kind === "css") return cssReferenceCandidates(source.source);
  if (source.kind === "html") return htmlReferenceCandidates(source.source);
  return markdownReferenceCandidates(source.source);
}

function exceedsMarkdownLinkDelimiterLimit(source: string): boolean {
  let delimiters = 0;
  for (const character of source) {
    if (
      character === "[" ||
      character === "]" ||
      character === "(" ||
      character === ")"
    ) {
      delimiters += 1;
      if (delimiters > maxMarkdownLinkDelimiters) return true;
    }
  }
  return false;
}

export function indexDocumentLinks(
  sources: readonly ReferenceSource[],
  existingPaths: ReadonlySet<string>,
  onLimitExceeded: (path: string) => void = () => undefined,
): DocumentLink[] {
  const links = new Map<string, DocumentLink>();
  const basenameIndex = wikiBasenameIndex(existingPaths);
  for (const source of sources) {
    if (
      source.kind === "markdown" &&
      exceedsMarkdownLinkDelimiterLimit(source.source)
    ) {
      onLimitExceeded(source.path);
      continue;
    }
    for (const candidate of documentReferenceCandidates(source)) {
      const targetPath =
        candidate.kind === "wiki"
          ? wikiTarget(
              source.path,
              candidate.rawTarget,
              existingPaths,
              basenameIndex,
            )
          : standardTarget(source.path, candidate.rawTarget, existingPaths);
      if (targetPath === undefined) continue;
      const key = `${source.path}\0${candidate.kind}\0${candidate.rawTarget}\0${targetPath}`;
      const previous = links.get(key);
      if (previous) {
        previous.occurrences += 1;
      } else {
        links.set(key, {
          kind: candidate.kind,
          sourcePath: source.path,
          rawTarget: candidate.rawTarget,
          ...(targetPath ? { targetPath } : {}),
          occurrences: 1,
        });
      }
    }
  }
  return [...links.values()];
}

export function referencesForDocument(
  path: string,
  status: DocumentReferences["status"],
  analysisComplete: boolean,
  links: readonly DocumentLink[],
): DocumentReferences {
  return referencesForDocuments(
    [path],
    status,
    analysisComplete,
    links,
  )[0] as DocumentReferences;
}

export function referencesForDocuments(
  paths: readonly string[],
  status: DocumentReferences["status"],
  analysisComplete: boolean,
  links: readonly DocumentLink[],
): DocumentReferences[] {
  const documents = new Map<string, DocumentReferences>();
  for (const path of paths) {
    documents.set(path, {
      path,
      status,
      analysisComplete: status === "complete" && analysisComplete,
      outgoing: [],
      backlinks: [],
      broken: [],
    });
  }
  for (const link of links) {
    const source = documents.get(link.sourcePath);
    if (source) {
      if (link.targetPath) source.outgoing.push(link);
      else source.broken.push(link);
    }
    if (link.targetPath && link.targetPath !== link.sourcePath) {
      documents.get(link.targetPath)?.backlinks.push(link);
    }
  }
  for (const document of documents.values()) {
    document.outgoing.sort(
      (left, right) =>
        comparePath(left.targetPath ?? "", right.targetPath ?? "") ||
        comparePath(left.kind, right.kind) ||
        comparePath(left.rawTarget, right.rawTarget),
    );
    document.backlinks.sort(
      (left, right) =>
        comparePath(left.sourcePath, right.sourcePath) ||
        comparePath(left.kind, right.kind) ||
        comparePath(left.rawTarget, right.rawTarget),
    );
    document.broken.sort(
      (left, right) =>
        comparePath(left.rawTarget, right.rawTarget) ||
        comparePath(left.kind, right.kind),
    );
  }
  return [...documents.values()];
}
