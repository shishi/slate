import {
  hasControlCharacter,
  vaultContentPath,
} from "../../../../../shared/vault-path";

export { vaultContentPath };

const scheme = /^[a-z][a-z\d+.-]*:/i;
const absoluteHttpUrl = /^https?:\/\//i;
const linkBaseFallback = "https://slate.invalid/";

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
