const scheme = /^[a-z][a-z\d+.-]*:/i;

export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function safeVaultSegments(path: string): string[] | null {
  const segments = path.split("/");
  if (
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
  const rawSegments = rawPath.split("/");
  let decodedSegments: string[];
  try {
    decodedSegments = rawSegments.map(decodeURIComponent);
  } catch {
    return null;
  }
  if (
    decodedSegments.some(
      (segment, index) =>
        !segment ||
        segment.includes("/") ||
        segment.includes("\\") ||
        hasControlCharacter(segment) ||
        (!rootRelative && index === 0 && scheme.test(segment)) ||
        ((segment === "." || segment === "..") &&
          rawSegments[index] !== segment),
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
