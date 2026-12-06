import {
  hasControlCharacter,
  vaultContentPath,
} from "../../../../../shared/vault-path";

export { vaultContentPath };

const scheme = /^[a-z][a-z\d+.-]*:/i;
const absoluteHttpUrl = /^https?:\/\//i;
const linkBaseFallback = "https://slate.invalid/";

// Saved pages (SingleFile and similar) embed their images and fonts as data URLs. They load nothing from
// the network, so the preview may show them; other data URL types (HTML, scripts) stay blocked.
const embeddedImage = /^data:image\/[\w.+-]+[;,]/i;
const embeddedFont = /^data:(?:font\/|application\/(?:x-)?font-)[\w.+-]+[;,]/i;

export function isEmbeddedImageUrl(rawUrl: string): boolean {
  return embeddedImage.test(rawUrl);
}

export function isEmbeddedImageOrFontUrl(rawUrl: string): boolean {
  return embeddedImage.test(rawUrl) || embeddedFont.test(rawUrl);
}

export type SrcsetCandidate = { url: string; descriptor: string };

const srcsetDescriptor =
  /^(?:\d+[wh]|(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?x)$/i;

// srcset separates its parts with ASCII whitespace only; a no-break space belongs to the URL.
const asciiWhitespace = /[\t\n\f\r ]/;

// HTML's srcset parsing: a URL runs to the next whitespace, so a data URL keeps its commas, and its
// descriptors run to the next comma outside parentheses. Parentheses do not nest: the first `)` ends
// them, as in browsers. Any other split would let a browser load a URL that this parser read as a
// descriptor, so candidates with malformed descriptors are dropped as browsers drop them.
export function parseSrcset(value: string): SrcsetCandidate[] {
  const candidates: SrcsetCandidate[] = [];
  let position = 0;
  while (position < value.length) {
    while (
      position < value.length &&
      (asciiWhitespace.test(value[position]) || value[position] === ",")
    )
      position++;
    if (position >= value.length) break;
    let end = position;
    while (end < value.length && !asciiWhitespace.test(value[end])) end++;
    let url = value.slice(position, end);
    position = end;
    let descriptors: string[] = [];
    if (url.endsWith(",")) url = url.replace(/,+$/, "");
    else {
      const start = position;
      let inParentheses = false;
      while (position < value.length) {
        const character = value[position];
        if (inParentheses) inParentheses = character !== ")";
        else if (character === "(") inParentheses = true;
        else if (character === ",") break;
        position++;
      }
      descriptors = value
        .slice(start, position)
        .split(/[\t\n\f\r ]+/)
        .filter(Boolean);
    }
    if (url && descriptors.every((token) => srcsetDescriptor.test(token)))
      candidates.push({ url, descriptor: descriptors.join(" ") });
  }
  return candidates;
}

export function serializeSrcset(candidates: SrcsetCandidate[]): string {
  return candidates
    .map(({ url, descriptor }) => (descriptor ? `${url} ${descriptor}` : url))
    .join(", ");
}

// The srcset to keep, given the src of every img it applies to: the img itself, or each img after a
// source in its picture. Only embedded images are kept, and only when none of those imgs has a src:
// lazy-loading pages put a transparent placeholder in srcset over the real image in src (a Vault file
// or, in saved pages, a data URL), and a Vault candidate may be missing or count toward run limits.
// Returns null when the srcset should be removed.
export function embeddedSrcset(
  srcset: string,
  imageSources: readonly (string | null | undefined)[],
): string | null {
  if (!imageSources.length || imageSources.some((source) => source))
    return null;
  const candidates = parseSrcset(srcset).filter(({ url }) =>
    isEmbeddedImageUrl(url),
  );
  return candidates.length ? serializeSrcset(candidates) : null;
}

export function vaultContentUrl(
  documentPath: string,
  rawUrl: string,
): string | null {
  const path = vaultContentPath(documentPath, rawUrl);
  return path === null
    ? null
    : `/api/v1/content?path=${encodeURIComponent(path)}`;
}

export type SafeLink = {
  href: string;
  external: boolean;
};

function linkBase(): URL {
  try {
    const origin = globalThis.location?.origin;
    if (origin) {
      const parsed = new URL(origin);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return new URL("/", parsed);
      }
    }
  } catch {
    // Fall through to the inert parsing origin.
  }
  return new URL(linkBaseFallback);
}

export function safeLink(rawUrl: string): SafeLink | null {
  if (
    !rawUrl ||
    rawUrl !== rawUrl.trim() ||
    rawUrl.includes("\\") ||
    hasControlCharacter(rawUrl)
  ) {
    return null;
  }

  let decodedUrl: string;
  try {
    decodedUrl = decodeURIComponent(rawUrl);
  } catch {
    return null;
  }
  if (
    decodedUrl !== decodedUrl.trim() ||
    decodedUrl.includes("\\") ||
    hasControlCharacter(decodedUrl) ||
    (scheme.test(decodedUrl) && !scheme.test(rawUrl)) ||
    (decodedUrl.startsWith("//") && !rawUrl.startsWith("//"))
  ) {
    return null;
  }

  const base = linkBase();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, base);
  } catch {
    return null;
  }

  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (scheme.test(rawUrl) && !absoluteHttpUrl.test(rawUrl)) return null;
    return { href: rawUrl, external: parsed.origin !== base.origin };
  }
  if (parsed.protocol === "mailto:" && /^mailto:/i.test(rawUrl)) {
    return { href: rawUrl, external: true };
  }
  return null;
}
