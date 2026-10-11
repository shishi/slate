import type { MarkdownEdit, MarkdownSelection } from "./markdown-editing";

export type MarkdownLinkStyle = "wiki" | "markdown";

export type MarkdownLinkOptions = {
  style: MarkdownLinkStyle;
  target: string;
  label?: string;
  documentPath?: string;
  vaultTarget?: boolean;
  heading?: string;
};

function hasUriScheme(value: string): boolean {
  return /^[a-z][a-z\d+.-]*:/i.test(value);
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
}

function withoutMarkdownExtension(target: string): string {
  const headingAt = target.indexOf("#");
  const path = headingAt === -1 ? target : target.slice(0, headingAt);
  const heading = headingAt === -1 ? "" : target.slice(headingAt);
  const withoutExtension = path.replace(/\.md$/, "");
  const basename = withoutExtension.split("/").at(-1) ?? "";
  return `${!basename || basename.includes(".") || /\s$/.test(basename) ? path : withoutExtension}${heading}`;
}

function basenameLabel(target: string, vaultTarget: boolean): string {
  const withoutFragment = vaultTarget
    ? target
    : (target.split("#", 1)[0] ?? target);
  if (!withoutFragment) return target.slice(1);
  const basename = withoutFragment.split("/").at(-1) || withoutFragment;
  return basename.replace(/\.(?:md|markdown)$/i, "");
}

function wikiSafe(value: string): boolean {
  return !hasControlCharacter(value) && !/[\\\]]/.test(value);
}

function markdownLabel(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/\\/g, "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]");
}

function encodePathSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.codePointAt(0)?.toString(16).toUpperCase()}`,
  );
}

function markdownDestination(target: string, vaultTarget: boolean): string {
  if (hasUriScheme(target) && !vaultTarget) {
    let encoded = encodeURI(target);
    for (const character of ["(", ")", "<", ">", "[", "]"]) {
      encoded = encoded.replaceAll(character, encodeURIComponent(character));
    }
    return encoded;
  }
  const headingAt = vaultTarget ? -1 : target.indexOf("#");
  const path = headingAt === -1 ? target : target.slice(0, headingAt);
  const heading = headingAt === -1 ? null : target.slice(headingAt + 1);
  const encodedPath = path.split("/").map(encodePathSegment).join("/");
  const destination =
    heading === null
      ? encodedPath
      : `${encodedPath}#${encodePathSegment(heading)}`;
  return vaultTarget && hasUriScheme(target) ? `./${destination}` : destination;
}

function relativeVaultTarget(
  documentPath: string,
  target: string,
  vaultTarget: boolean,
): string {
  if (hasUriScheme(target) && !vaultTarget) return target;
  if (
    target.startsWith("/") ||
    target.startsWith("./") ||
    target.startsWith("../") ||
    target.startsWith("#")
  ) {
    return target;
  }
  const sourceDirectory = documentPath.split("/").slice(0, -1);
  const targetSegments = target.split("/");
  let common = 0;
  while (
    common < sourceDirectory.length &&
    common < targetSegments.length &&
    sourceDirectory[common] === targetSegments[common]
  ) {
    common += 1;
  }
  const relative = [
    ...sourceDirectory.slice(common).map(() => ".."),
    ...targetSegments.slice(common),
  ].join("/");
  return hasUriScheme(relative) ? `./${relative}` : relative;
}

function wikiTargetIsSafe(target: string, vaultTarget: boolean): boolean {
  if (
    hasUriScheme(target) ||
    target.startsWith("//") ||
    target !== target.trim() ||
    target.includes("|") ||
    !wikiSafe(target)
  ) {
    return false;
  }
  const headingAt = target.indexOf("#");
  if (headingAt === -1) return true;
  if (vaultTarget) return false;
  return (
    target.indexOf("#", headingAt + 1) === -1 &&
    target.slice(headingAt + 1).trim().length > 0
  );
}

export function applyMarkdownLinkEdit(
  source: string,
  selection: MarkdownSelection,
  options: MarkdownLinkOptions,
): MarkdownEdit | null {
  const target = options.target;
  if (!target.trim() || hasControlCharacter(target)) return null;

  const selected = source.slice(selection.from, selection.to);
  const label = options.label ?? selected;
  const canUseWiki =
    options.style === "wiki" &&
    (!options.vaultTarget || (target.split("/").at(-1) ?? "").includes(".")) &&
    wikiTargetIsSafe(target, options.vaultTarget ?? false) &&
    wikiSafe(label) &&
    (options.heading === undefined ||
      (wikiSafe(options.heading) && !/[#|]/.test(options.heading)));
  const wikiTarget = options.vaultTarget
    ? target.startsWith("/")
      ? target
      : `/${target}`
    : withoutMarkdownExtension(target);
  const insert = canUseWiki
    ? `[[${wikiTarget}${options.heading ? `#${options.heading}` : ""}${label ? `|${label}` : ""}]]`
    : `[${markdownLabel(
        label || basenameLabel(target, options.vaultTarget ?? false),
      )}](${markdownDestination(
        options.documentPath
          ? relativeVaultTarget(
              options.documentPath,
              target,
              options.vaultTarget ?? false,
            )
          : target,
        options.vaultTarget ?? false,
      )}${options.heading ? `#${encodePathSegment(options.heading)}` : ""})`;
  const cursor = selection.from + insert.length;

  return {
    changes: [{ from: selection.from, to: selection.to, insert }],
    selection: { anchor: cursor, head: cursor },
  };
}
