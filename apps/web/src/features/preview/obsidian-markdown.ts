import { decodeNamedCharacterReference } from "decode-named-character-reference";
import { decodeNumericCharacterReference } from "micromark-util-decode-numeric-character-reference";
import { markdownHeadingId } from "./markdown-heading-id";

type Position = {
  start?: { line?: number; column?: number; offset?: number };
  end?: { line?: number; column?: number; offset?: number };
};

type RemarkNode = {
  type: string;
  value?: string;
  url?: string;
  alt?: string | null;
  children?: RemarkNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
  position?: Position;
};

type VFileLike = { value?: unknown };

export type WikiReference = {
  target: string;
  heading: string | null;
  alias: string | null;
};

export type ObsidianMarkdownOptions = {
  documentPath: string;
  availablePaths?: readonly string[];
};

const imageExtension = /\.(?:avif|gif|jpe?g|png|svg|webp)$/i;
const obsidianToken =
  /!?\[\[[^\]\n]+\]\]|==[^=\n]+==|#[\p{Letter}\p{Number}_-]+(?:\/[\p{Letter}\p{Number}_-]+)*/gu;

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
}

export function parseWikiReference(source: string): WikiReference | null {
  if (!source || hasControlCharacter(source) || source.includes("\\")) {
    return null;
  }
  const separator = source.indexOf("|");
  const rawTarget = (
    separator >= 0 ? source.slice(0, separator) : source
  ).trim();
  const alias = separator >= 0 ? source.slice(separator + 1).trim() : null;
  if (separator >= 0 && !alias) return null;

  const headingSeparator = rawTarget.indexOf("#");
  const target = (
    headingSeparator >= 0 ? rawTarget.slice(0, headingSeparator) : rawTarget
  ).trim();
  const heading =
    headingSeparator >= 0 ? rawTarget.slice(headingSeparator + 1).trim() : null;
  if ((!target && !heading) || (headingSeparator >= 0 && !heading)) return null;
  return { alias, heading, target };
}

function normalizedTargetPath(
  documentPath: string,
  rawTarget: string,
): string | null {
  if (
    !rawTarget ||
    rawTarget !== rawTarget.trim() ||
    rawTarget.includes("\\") ||
    hasControlCharacter(rawTarget)
  ) {
    return null;
  }
  const rootRelative =
    rawTarget.startsWith("/") ||
    (rawTarget.includes("/") &&
      !rawTarget.startsWith("./") &&
      !rawTarget.startsWith("../"));
  const segments = rootRelative
    ? []
    : documentPath.split("/").slice(0, -1).filter(Boolean);
  for (const segment of rawTarget.replace(/^\//, "").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    if (segment.includes("#") || segment.includes("|")) return null;
    segments.push(segment);
  }
  if (segments.length === 0) return null;
  const basename = segments.at(-1) ?? "";
  if (!basename.includes(".")) segments[segments.length - 1] = `${basename}.md`;
  return segments.join("/");
}

export function resolveWikiTarget(
  documentPath: string,
  rawTarget: string,
  availablePaths?: readonly string[],
): string | null {
  if (!rawTarget) return documentPath;
  const normalized = normalizedTargetPath(documentPath, rawTarget);
  if (!normalized) return null;
  if (!availablePaths) return normalized;

  const available = new Set(availablePaths);
  if (available.has(normalized)) return normalized;
  if (rawTarget.includes("/") || rawTarget.startsWith("/")) return null;

  const basename = normalized.split("/").at(-1);
  if (!basename) return null;
  const matches = availablePaths.filter(
    (path) => path.split("/").at(-1) === basename,
  );
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function relativeVaultUrl(documentPath: string, targetPath: string): string {
  const documentDirectory = documentPath.split("/").slice(0, -1);
  const target = targetPath.split("/");
  let common = 0;
  while (
    common < documentDirectory.length &&
    common < target.length &&
    documentDirectory[common] === target[common]
  ) {
    common += 1;
  }
  return [
    ...documentDirectory.slice(common).map(() => ".."),
    ...target.slice(common).map(encodeURIComponent),
  ].join("/");
}

function textNode(value: string, position?: Position): RemarkNode {
  return { type: "text", value, position };
}

function wrappedTextNode(
  value: string,
  tagName: string,
  properties: Record<string, unknown>,
  position?: Position,
): RemarkNode {
  return {
    type: "emphasis",
    children: [textNode(value, position)],
    data: { hName: tagName, hProperties: properties },
    position,
  };
}

function wikiLabel(reference: WikiReference): string {
  if (reference.alias) return reference.alias;
  if (!reference.target && reference.heading) return reference.heading;
  return reference.target.split("/").at(-1) || reference.target;
}

function wikiNode(
  rawToken: string,
  options: ObsidianMarkdownOptions,
  position?: Position,
): RemarkNode | null {
  const embed = rawToken.startsWith("![[");
  const reference = parseWikiReference(rawToken.slice(embed ? 3 : 2, -2));
  if (!reference) return null;
  const target = resolveWikiTarget(
    options.documentPath,
    reference.target,
    options.availablePaths,
  );
  const imageSize = embed && reference.alias?.match(/^(\d+)(?:x\d+)?$/u)?.[1];
  const label = imageSize
    ? reference.target.split("/").at(-1) || reference.target
    : wikiLabel(reference);
  if (!target) {
    return wrappedTextNode(
      label,
      "span",
      {
        className: [
          embed ? "obsidian-embed" : "obsidian-wiki-link",
          "is-unresolved",
        ],
      },
      position,
    );
  }

  const headingId = reference.heading
    ? markdownHeadingId(reference.heading)
    : null;
  const sameDocument = target === options.documentPath;
  const url = `${sameDocument ? "" : relativeVaultUrl(options.documentPath, target)}${headingId ? `#${encodeURIComponent(headingId)}` : ""}`;
  if (embed && imageExtension.test(target)) {
    return {
      type: "image",
      url,
      alt: label,
      data: {
        hProperties: {
          className: ["obsidian-embed-image"],
          ...(imageSize ? { width: Number(imageSize) } : {}),
        },
      },
      position,
    };
  }
  return {
    type: "link",
    url,
    children: [textNode(label, position)],
    data: {
      hProperties: {
        className: [embed ? "obsidian-embed" : "obsidian-wiki-link"],
      },
    },
    position,
  };
}

function tagTokenIsValid(value: string, index: number, token: string): boolean {
  const preceding = index > 0 ? value[index - 1] : "";
  return (
    !/[\p{Letter}\p{Number}_/-]/u.test(preceding) &&
    /[\p{Letter}_]/u.test(token)
  );
}

function rawNodeValue(node: RemarkNode, source: string): string {
  const from = node.position?.start?.offset;
  const to = node.position?.end?.offset;
  return typeof from === "number" && typeof to === "number"
    ? source.slice(from, to)
    : (node.value ?? "");
}

function isEscapedAt(source: string, index: number): boolean {
  let backslashes = 0;
  for (
    let cursor = index - 1;
    cursor >= 0 && source[cursor] === "\\";
    cursor -= 1
  ) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function characterReferenceAt(
  source: string,
  index: number,
): { rawLength: number; valueLength: number } | null {
  const raw = source.slice(index);
  const numeric = /^&#(?:(?:x([\da-f]{1,6}))|(\d{1,7}));/iu.exec(raw);
  if (numeric) {
    const value = decodeNumericCharacterReference(
      numeric[1] ?? numeric[2] ?? "0",
      numeric[1] ? 16 : 10,
    );
    return {
      rawLength: numeric[0].length,
      valueLength: value.length,
    };
  }
  const named = /^&([a-z][a-z\d]+);/iu.exec(raw);
  const value = named?.[1] ? decodeNamedCharacterReference(named[1]) : false;
  return value && named
    ? { rawLength: named[0].length, valueLength: value.length }
    : null;
}

function rawIndexAtVisibleIndex(
  rawValue: string,
  visibleIndex: number,
): number | null {
  let rawCursor = 0;
  let visibleCursor = 0;
  while (visibleCursor < visibleIndex && rawCursor < rawValue.length) {
    if (
      rawValue[rawCursor] === "\\" &&
      rawCursor + 1 < rawValue.length &&
      /^[!-/:-@[-`{-~]$/u.test(rawValue[rawCursor + 1] ?? "")
    ) {
      rawCursor += 1;
    }
    const reference = characterReferenceAt(rawValue, rawCursor);
    if (reference) {
      rawCursor += reference.rawLength;
      visibleCursor += reference.valueLength;
      continue;
    }
    rawCursor += 1;
    visibleCursor += 1;
  }
  return visibleCursor === visibleIndex ? rawCursor : null;
}

function sliceTextNode(
  node: RemarkNode,
  source: string,
  visibleStart: number,
  visibleEnd = (node.value ?? "").length,
): RemarkNode {
  const value = node.value ?? "";
  const rawValue = rawNodeValue(node, source);
  const rawStart = rawIndexAtVisibleIndex(rawValue, visibleStart);
  const rawEnd = rawIndexAtVisibleIndex(rawValue, visibleEnd);
  const sourceStart = node.position?.start?.offset;
  if (rawStart === null || rawEnd === null || typeof sourceStart !== "number") {
    return { ...node, value: value.slice(visibleStart, visibleEnd) };
  }
  return {
    ...node,
    value: value.slice(visibleStart, visibleEnd),
    position: {
      start: { ...node.position?.start, offset: sourceStart + rawStart },
      end: { ...node.position?.end, offset: sourceStart + rawEnd },
    },
  };
}

function literalTokenSourceIndex(
  node: RemarkNode,
  source: string,
  visibleIndex: number,
  token: string,
): number | null {
  const rawValue = rawNodeValue(node, source);
  const rawIndex = rawIndexAtVisibleIndex(rawValue, visibleIndex);
  if (
    rawIndex === null ||
    rawValue.slice(rawIndex, rawIndex + token.length) !== token ||
    isEscapedAt(rawValue, rawIndex)
  ) {
    return null;
  }
  return rawIndex;
}

function sourcePoint(
  source: string,
  start: NonNullable<Position["start"]>,
  offset: number,
) {
  const startOffset = start.offset ?? 0;
  const before = source.slice(startOffset, offset);
  const lines = before.split("\n");
  return {
    line: (start.line ?? 1) + lines.length - 1,
    column:
      lines.length === 1
        ? (start.column ?? 1) + before.length
        : (lines.at(-1)?.length ?? 0) + 1,
    offset,
  };
}

function transformTextValue(
  node: RemarkNode,
  options: ObsidianMarkdownOptions,
  source: string,
): RemarkNode[] {
  const value = node.value ?? "";
  const output: RemarkNode[] = [];
  let cursor = 0;
  for (const match of value.matchAll(obsidianToken)) {
    const index = match.index;
    const token = match[0];
    const rawIndex = literalTokenSourceIndex(node, source, index, token);
    if (rawIndex === null) continue;
    if (token.startsWith("#") && !tagTokenIsValid(value, index, token)) {
      continue;
    }
    if (index > cursor)
      output.push(textNode(value.slice(cursor, index), node.position));
    let transformed: RemarkNode | null;
    const sourceStart = node.position?.start?.offset;
    const positionStart = node.position?.start;
    const tokenPosition =
      typeof sourceStart === "number" && positionStart
        ? {
            start: sourcePoint(source, positionStart, sourceStart + rawIndex),
            end: sourcePoint(
              source,
              positionStart,
              sourceStart + rawIndex + token.length,
            ),
          }
        : node.position;
    if (token.startsWith("[[") || token.startsWith("![[")) {
      transformed = wikiNode(token, options, tokenPosition);
    } else if (token.startsWith("==")) {
      transformed = wrappedTextNode(
        token.slice(2, -2),
        "mark",
        { className: ["obsidian-highlight"] },
        tokenPosition,
      );
    } else {
      transformed = wrappedTextNode(
        token,
        "span",
        { className: ["obsidian-tag"], dataTag: token.slice(1) },
        tokenPosition,
      );
    }
    output.push(transformed ?? textNode(token, tokenPosition));
    cursor = index + token.length;
  }
  if (cursor === 0) return [node];
  if (cursor < value.length)
    output.push(textNode(value.slice(cursor), node.position));
  return output;
}

function stripComments(root: RemarkNode, source: string): void {
  let hidden = false;
  let markerNumber = 0;
  const countMarkers = (node: RemarkNode): number => {
    if (node.type === "inlineCode" || node.type === "code") return 0;
    if (node.type === "text") {
      const value = node.value ?? "";
      let count = 0;
      let cursor = 0;
      while (cursor < value.length) {
        const marker = value.indexOf("%%", cursor);
        if (marker < 0) break;
        if (literalTokenSourceIndex(node, source, marker, "%%") !== null) {
          count += 1;
        }
        cursor = marker + 2;
      }
      return count;
    }
    return (node.children ?? []).reduce(
      (count, child) => count + countMarkers(child),
      0,
    );
  };
  const markerCount = countMarkers(root);
  const stripText = (node: RemarkNode): RemarkNode[] => {
    const value = node.value ?? "";
    const output: RemarkNode[] = [];
    let cursor = 0;
    let segmentStart = 0;
    while (cursor < value.length) {
      const marker = value.indexOf("%%", cursor);
      if (marker < 0) {
        break;
      }
      const literal =
        literalTokenSourceIndex(node, source, marker, "%%") !== null;
      if (
        !literal ||
        (markerCount % 2 === 1 && markerNumber === markerCount - 1)
      ) {
        cursor = marker + 2;
        continue;
      }
      markerNumber += 1;
      if (!hidden && marker > segmentStart) {
        output.push(sliceTextNode(node, source, segmentStart, marker));
      }
      hidden = !hidden;
      cursor = marker + 2;
      segmentStart = cursor;
    }
    if (!hidden && segmentStart < value.length) {
      output.push(sliceTextNode(node, source, segmentStart));
    }
    return output;
  };
  const visitChildren = (node: RemarkNode): void => {
    if (!node.children) return;
    const next: RemarkNode[] = [];
    for (const child of node.children) {
      if (child.type === "text") {
        next.push(...stripText(child));
        continue;
      }
      if (child.type === "inlineCode" || child.type === "code") {
        if (!hidden) next.push(child);
        continue;
      }
      if (child.value !== undefined && hidden) continue;
      visitChildren(child);
      if (child.children ? child.children.length > 0 : !hidden) {
        next.push(child);
      }
    }
    node.children = next;
  };
  visitChildren(root);
}

function nonemptyNodes(nodes: RemarkNode[]): RemarkNode[] {
  return nodes.filter((node) => node.type !== "text" || Boolean(node.value));
}

function splitAtFirstSoftBreak(
  children: RemarkNode[],
  source: string,
): {
  firstLine: RemarkNode[];
  remainder: RemarkNode[];
} {
  const firstLine: RemarkNode[] = [];
  const remainder: RemarkNode[] = [];
  let foundBreak = false;
  for (const child of children) {
    if (foundBreak) {
      remainder.push(child);
      continue;
    }
    if (child.type === "break") {
      foundBreak = true;
      continue;
    }
    if (child.type !== "text" || !child.value?.includes("\n")) {
      firstLine.push(child);
      continue;
    }
    const breakIndex = child.value.indexOf("\n");
    firstLine.push(sliceTextNode(child, source, 0, breakIndex));
    remainder.push(sliceTextNode(child, source, breakIndex + 1));
    foundBreak = true;
  }
  return {
    firstLine: nonemptyNodes(firstLine),
    remainder: nonemptyNodes(remainder),
  };
}

function transformCallouts(node: RemarkNode, source: string): void {
  for (const child of node.children ?? []) transformCallouts(child, source);
  if (node.type !== "blockquote") return;
  const firstParagraph = node.children?.[0];
  if (firstParagraph?.type !== "paragraph") return;
  const markerText = firstParagraph.children?.[0];
  if (markerText?.type !== "text") return;
  const match = /^\[!([a-z\d_-]+)\]([+-])?[ \t]*/i.exec(markerText.value ?? "");
  if (!match || !markerText) return;
  if (literalTokenSourceIndex(markerText, source, 0, "[!") === null) return;

  const type = (match[1] ?? "note").toLowerCase();
  const fold = match[2] ?? null;
  firstParagraph.children = [
    sliceTextNode(markerText, source, match[0].length),
    ...(firstParagraph.children?.slice(1) ?? []),
  ];
  const { firstLine: titleChildren, remainder } = splitAtFirstSoftBreak(
    firstParagraph.children ?? [],
    source,
  );
  firstParagraph.children = remainder;
  if (remainder.length === 0) node.children?.shift();
  const defaultTitle = `${type[0]?.toUpperCase() ?? ""}${type.slice(1)}`;

  const titleNode: RemarkNode = {
    type: "paragraph",
    children:
      titleChildren.length > 0
        ? titleChildren
        : [textNode(defaultTitle, markerText.position)],
    data: {
      hName: fold ? "summary" : "div",
      hProperties: { className: ["obsidian-callout-title"] },
    },
    position: markerText.position,
  };
  node.children = [titleNode, ...(node.children ?? [])];
  node.data = {
    hName: fold ? "details" : "aside",
    hProperties: {
      className: ["obsidian-callout", `obsidian-callout-${type}`],
      dataCallout: type,
      ...(fold === "+" ? { open: true } : {}),
    },
  };
}

type DelimiterLocation = { childIndex: number; valueIndex: number };

function literalDelimiterIndices(
  node: RemarkNode,
  source: string,
  delimiter: string,
): number[] {
  const value = node.value ?? "";
  const indices: number[] = [];
  let cursor = 0;
  while (cursor < value.length) {
    const index = value.indexOf(delimiter, cursor);
    if (index < 0) break;
    if (literalTokenSourceIndex(node, source, index, delimiter) !== null) {
      indices.push(index);
    }
    cursor = index + delimiter.length;
  }
  return indices;
}

function findCrossNodeHighlight(
  children: RemarkNode[],
  source: string,
): { opening: DelimiterLocation; closing: DelimiterLocation } | null {
  let opening: DelimiterLocation | null = null;
  for (const [childIndex, child] of children.entries()) {
    if (child.type !== "text") {
      if (
        child.type === "break" ||
        (child.children ?? []).some(
          (descendant) =>
            descendant.type === "text" && descendant.value?.includes("\n"),
        )
      ) {
        opening = null;
      }
      continue;
    }
    const value = child.value ?? "";
    let cursor = 0;
    for (const valueIndex of literalDelimiterIndices(child, source, "==")) {
      if (value.slice(cursor, valueIndex).includes("\n")) opening = null;
      const current = { childIndex, valueIndex };
      if (!opening) opening = current;
      else {
        if (opening.childIndex !== childIndex) {
          return { closing: current, opening };
        }
        opening = null;
      }
      cursor = valueIndex + 2;
    }
    if (value.slice(cursor).includes("\n")) opening = null;
  }
  return null;
}

function transformCrossNodeHighlights(
  children: RemarkNode[],
  source: string,
): RemarkNode[] {
  let output = children;
  while (true) {
    const pair = findCrossNodeHighlight(output, source);
    if (!pair) return output;
    const openingNode = output[pair.opening.childIndex];
    const closingNode = output[pair.closing.childIndex];
    if (!openingNode || !closingNode) return output;
    const highlightedChildren = nonemptyNodes([
      sliceTextNode(openingNode, source, pair.opening.valueIndex + 2),
      ...output.slice(pair.opening.childIndex + 1, pair.closing.childIndex),
      sliceTextNode(closingNode, source, 0, pair.closing.valueIndex),
    ]);
    const highlight: RemarkNode = {
      type: "emphasis",
      children: highlightedChildren,
      data: {
        hName: "mark",
        hProperties: { className: ["obsidian-highlight"] },
      },
      position: {
        start: openingNode.position?.start,
        end: closingNode.position?.end,
      },
    };
    output = [
      ...output.slice(0, pair.opening.childIndex),
      ...nonemptyNodes([
        sliceTextNode(openingNode, source, 0, pair.opening.valueIndex),
      ]),
      highlight,
      ...nonemptyNodes([
        sliceTextNode(closingNode, source, pair.closing.valueIndex + 2),
      ]),
      ...output.slice(pair.closing.childIndex + 1),
    ];
  }
}

function transformInlineSyntax(
  node: RemarkNode,
  options: ObsidianMarkdownOptions,
  source: string,
): void {
  if (
    !node.children ||
    ["code", "inlineCode", "html", "link", "image"].includes(node.type)
  ) {
    return;
  }
  node.children = transformCrossNodeHighlights(node.children, source);
  const children: RemarkNode[] = [];
  for (const child of node.children) {
    if (child.type === "text") {
      children.push(...transformTextValue(child, options, source));
    } else {
      transformInlineSyntax(child, options, source);
      children.push(child);
    }
  }
  node.children = children;
  if (
    node.type === "paragraph" &&
    children.some((child) =>
      (child.data?.hProperties?.className as string[] | undefined)?.includes(
        "obsidian-embed",
      ),
    )
  ) {
    node.data = { hName: "div" };
  }
}

export function remarkObsidian(options: ObsidianMarkdownOptions) {
  return (tree: RemarkNode, file?: VFileLike) => {
    const source = typeof file?.value === "string" ? file.value : "";
    stripComments(tree, source);
    transformCallouts(tree, source);
    transformInlineSyntax(tree, options, source);
  };
}
