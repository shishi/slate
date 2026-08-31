import { dirname, relative, resolve, sep } from "node:path";
import type { AssetReferenceKind } from "../storage/ledger";

export type ReferenceSource = {
  kind: AssetReferenceKind;
  path: string;
  source: string;
};

export type VaultReferenceSyntax = "wiki" | "markdown" | "html" | "css";

export type VaultReferenceCandidate = {
  kind: VaultReferenceSyntax;
  rawTarget: string;
};

export type VaultReferenceOccurrence = VaultReferenceCandidate & {
  start: number;
  end: number;
};

function decodeHtml(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([\da-f]+)|amp|quot|apos|lt|gt);/gi,
    (entity, decimal: string | undefined, hexadecimal: string | undefined) => {
      if (decimal || hexadecimal) {
        const codePoint = Number.parseInt(
          decimal ?? hexadecimal ?? "",
          decimal ? 10 : 16,
        );
        return Number.isSafeInteger(codePoint) && codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : entity;
      }
      switch (entity.toLowerCase()) {
        case "&amp;":
          return "&";
        case "&quot;":
          return '"';
        case "&apos;":
          return "'";
        case "&lt;":
          return "<";
        case "&gt;":
          return ">";
        default:
          return entity;
      }
    },
  );
}

function unescapeMarkdown(value: string): string {
  return value.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

function decodeMarkdownDestination(value: string): string {
  return decodeHtml(unescapeMarkdown(value));
}

function markdownLabelClosers(source: string): ReadonlySet<number> {
  const openers: number[] = [];
  const closers = new Set<number>();
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === "\\") {
      index += 1;
    } else if (character === "[") {
      openers.push(index);
    } else if (character === "]" && openers.length > 0) {
      openers.pop();
      closers.add(index);
    }
  }
  return closers;
}

function inlineMarkdownReferences(source: string): string[] {
  const references: string[] = [];
  const labelClosers = markdownLabelClosers(source);
  let searchFrom = 0;
  while (searchFrom < source.length) {
    const marker = source.indexOf("](", searchFrom);
    if (marker < 0) break;
    if (!labelClosers.has(marker)) {
      searchFrom = marker + 2;
      continue;
    }
    let cursor = marker + 2;
    while (source[cursor] === " " || source[cursor] === "\t") cursor += 1;
    if (source[cursor] === "<") {
      const start = cursor + 1;
      cursor = start;
      let escaped = false;
      while (cursor < source.length) {
        const character = source[cursor];
        if (escaped) {
          escaped = false;
        } else if (character === "\\") {
          escaped = true;
        } else if (character === ">") {
          references.push(
            decodeMarkdownDestination(source.slice(start, cursor)),
          );
          break;
        } else if (character === "\r" || character === "\n") {
          break;
        }
        cursor += 1;
      }
    } else {
      const start = cursor;
      let depth = 0;
      while (cursor < source.length) {
        const character = source[cursor];
        if (character === "\\" && cursor + 1 < source.length) {
          cursor += 2;
          continue;
        }
        if (character === "(") {
          depth += 1;
        } else if (character === ")") {
          if (depth === 0) break;
          depth -= 1;
        } else if (/\s/.test(character) && depth === 0) {
          break;
        }
        cursor += 1;
      }
      if (cursor > start) {
        references.push(decodeMarkdownDestination(source.slice(start, cursor)));
      }
    }
    searchFrom = Math.max(marker + 2, cursor);
  }
  return references;
}

function markdownReferences(source: string): string[] {
  const inline = inlineMarkdownReferences(source);
  const definitions = [
    ...source.matchAll(
      /^[ \t]{0,3}\[[^\]]+\]:[ \t]*(?:<([^>\r\n]+)>|([^\s]+))/gm,
    ),
  ].map((match) => decodeMarkdownDestination(match[1] ?? match[2] ?? ""));
  return [...inline, ...definitions];
}

export function extractWikiReferenceOccurrences(
  source: string,
): Array<VaultReferenceOccurrence & { kind: "wiki" }> {
  return [...source.matchAll(/!?\[\[([^\]\n]+)\]\]/g)].flatMap((match) => {
    const matchIndex = match.index ?? 0;
    let precedingBackslashes = 0;
    for (
      let index = matchIndex - 1;
      index >= 0 && source[index] === "\\";
      index -= 1
    ) {
      precedingBackslashes += 1;
    }
    if (precedingBackslashes % 2 === 1) return [];
    const body = match[1] ?? "";
    if (
      body.includes("\\") ||
      [...body].some((character) => {
        const codePoint = character.codePointAt(0) ?? 0;
        return codePoint <= 0x1f || codePoint === 0x7f;
      })
    ) {
      return [];
    }
    const aliasSeparator = body.indexOf("|");
    const targetAndHeading =
      aliasSeparator >= 0 ? body.slice(0, aliasSeparator) : body;
    const rawTarget = targetAndHeading.trim();
    if (aliasSeparator >= 0 && !body.slice(aliasSeparator + 1).trim())
      return [];
    const headingSeparator = rawTarget.indexOf("#");
    const targetPart =
      headingSeparator >= 0 ? rawTarget.slice(0, headingSeparator) : rawTarget;
    const target = targetPart.trim();
    const heading =
      headingSeparator >= 0 ? rawTarget.slice(headingSeparator + 1).trim() : "";
    if ((!target && !heading) || (headingSeparator >= 0 && !heading)) return [];
    const bodyOffset = match[0]?.startsWith("!") ? 3 : 2;
    const targetAndHeadingOffset = body.indexOf(targetAndHeading);
    const targetPartOffset = targetAndHeading.indexOf(targetPart);
    const leadingWhitespace = targetPart.length - targetPart.trimStart().length;
    const start =
      matchIndex +
      bodyOffset +
      targetAndHeadingOffset +
      targetPartOffset +
      leadingWhitespace;
    return [
      {
        kind: "wiki" as const,
        rawTarget: target,
        start,
        end: start + target.length,
      },
    ];
  });
}

export function extractWikiReferenceCandidates(
  source: string,
): VaultReferenceCandidate[] {
  return extractWikiReferenceOccurrences(source).map(({ kind, rawTarget }) => ({
    kind,
    rawTarget,
  }));
}

function htmlReferences(source: string): string[] {
  const attributes = [
    ...source.matchAll(
      /\b(?:src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    ),
  ].map((match) => decodeHtml(match[1] ?? match[2] ?? match[3] ?? ""));
  const sourceSets = [
    ...source.matchAll(
      /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    ),
  ].flatMap((match) =>
    (match[1] ?? match[2] ?? match[3] ?? "")
      .split(",")
      .map((candidate) =>
        decodeHtml(candidate.trim().split(/\s+/, 1)[0] ?? ""),
      ),
  );
  const objectData = [
    ...source.matchAll(
      /<object\b[^>]*?\bdata\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    ),
  ].map((match) => decodeHtml(match[1] ?? match[2] ?? match[3] ?? ""));
  return [...attributes, ...sourceSets, ...objectData];
}

function cssReferences(source: string): string[] {
  const urls = [
    ...source.matchAll(/\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^\s)'"]+))\s*\)/gi),
  ].map((match) => match[1] ?? match[2] ?? match[3] ?? "");
  const imports = [
    ...source.matchAll(/@import\s+(?:"([^"]+)"|'([^']+)')/gi),
  ].map((match) => match[1] ?? match[2] ?? "");
  return [...urls, ...imports];
}

export function extractVaultReferenceCandidates(
  input: ReferenceSource,
): VaultReferenceCandidate[] {
  const withKind = (
    kind: VaultReferenceSyntax,
    references: readonly string[],
  ): VaultReferenceCandidate[] =>
    references.map((rawTarget) => ({ kind, rawTarget }));
  if (input.kind === "css") {
    return withKind("css", cssReferences(input.source));
  }
  if (input.kind === "html") {
    return [
      ...withKind("html", htmlReferences(input.source)),
      ...withKind("css", cssReferences(input.source)),
    ];
  }
  return [
    ...withKind("markdown", markdownReferences(input.source)),
    ...extractWikiReferenceCandidates(input.source),
    ...withKind("html", htmlReferences(input.source)),
    ...withKind("css", cssReferences(input.source)),
  ];
}

function cleanReference(reference: string): string | undefined {
  const raw = reference.trim().replace(/^<|>$/g, "");
  if (
    !raw ||
    raw.startsWith("#") ||
    raw.startsWith("/") ||
    raw.startsWith("//") ||
    /^[a-z][a-z\d+.-]*:/i.test(raw)
  ) {
    return undefined;
  }
  const withoutFragment = raw.split(/[?#]/, 1)[0] ?? "";
  try {
    return decodeURIComponent(withoutFragment);
  } catch {
    return withoutFragment;
  }
}

export function resolveVaultReferences(
  input: ReferenceSource,
  existingPaths: ReadonlySet<string>,
): string[] {
  const resolved = new Set<string>();
  for (const reference of extractVaultReferenceCandidates(input)) {
    const clean = cleanReference(reference.rawTarget);
    if (!clean) continue;
    const combined = resolve("/", dirname(input.path), clean);
    const exact = relative("/", combined).split(sep).join("/");
    if (exact === ".." || exact.startsWith("../")) continue;
    if (existingPaths.has(exact)) {
      resolved.add(exact);
      continue;
    }
    if (clean.startsWith("./") || clean.startsWith("../")) continue;
    const suffix = clean.replace(/^\/+/, "");
    for (const path of existingPaths) {
      if (path === suffix || path.endsWith(`/${suffix}`)) resolved.add(path);
    }
  }
  return [...resolved];
}
