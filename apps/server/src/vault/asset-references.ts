import { dirname, relative, resolve, sep } from "node:path";
import type { AssetReferenceKind } from "../storage/ledger";

export type ReferenceSource = {
  kind: AssetReferenceKind;
  path: string;
  source: string;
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
  const wiki = [
    ...source.matchAll(/!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g),
  ].map((match) => match[1]?.trim() ?? "");
  return [...inline, ...definitions, ...wiki];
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

function extractedReferences(input: ReferenceSource): string[] {
  if (input.kind === "css") return cssReferences(input.source);
  if (input.kind === "html") {
    return [...htmlReferences(input.source), ...cssReferences(input.source)];
  }
  return [
    ...markdownReferences(input.source),
    ...htmlReferences(input.source),
    ...cssReferences(input.source),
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
  for (const reference of extractedReferences(input)) {
    const clean = cleanReference(reference);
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
