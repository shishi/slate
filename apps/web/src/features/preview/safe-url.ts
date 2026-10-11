const scheme = /^[a-z][a-z\d+.-]*:/i;
const absoluteHttpUrl = /^https?:\/\//i;
const linkBaseFallback = "https://slate.invalid/";

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
}

function safeVaultSegments(path: string): string[] | null {
  const segments = path.split("/");
  if (
    segments.length === 0 ||
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes("\\") ||
        hasControlCharacter(segment),
    )
  ) {
    return null;
  }
  return segments;
}

export function vaultContentPath(
  documentPath: string,
  rawUrl: string,
): string | null {
  if (
    !rawUrl ||
    rawUrl !== rawUrl.trim() ||
    rawUrl.includes("\\") ||
    hasControlCharacter(rawUrl)
  ) {
    return null;
  }

  const rootRelative = rawUrl.startsWith("/") && !rawUrl.startsWith("//");
  const rawPath = rawUrl.split(/[?#]/, 1)[0].slice(rootRelative ? 1 : 0);
  let decodedSegments: string[];
  try {
    decodedSegments = rawPath.split("/").map(decodeURIComponent);
  } catch {
    return null;
  }
  if (
    decodedSegments.length === 0 ||
    decodedSegments.some(
      (segment, index) =>
        !segment ||
        segment.includes("/") ||
        segment.includes("\\") ||
        hasControlCharacter(segment) ||
        (!rootRelative && index === 0 && scheme.test(segment)) ||
        ((segment === "." || segment === "..") &&
          rawPath.split("/")[index] !== segment),
    )
  ) {
    return null;
  }

  const documentSegments = safeVaultSegments(documentPath);
  if (!documentSegments) return null;
  const canonical = rootRelative ? [] : documentSegments.slice(0, -1);
  for (const segment of decodedSegments) {
    if (segment === ".") continue;
    if (segment === "..") {
      if (canonical.length === 0) return null;
      canonical.pop();
      continue;
    }
    canonical.push(segment);
  }
  if (canonical.length === 0) return null;
  return canonical.join("/");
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
