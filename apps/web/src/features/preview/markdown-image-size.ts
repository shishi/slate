export const MIN_MARKDOWN_IMAGE_WIDTH = 32;
export const MAX_MARKDOWN_IMAGE_WIDTH = 4_096;

type SourceRange = { from: number; to: number };

type ResizeMarkdownImageOptions = {
  range: SourceRange;
  width: number;
  documentPath?: string;
  resolvedVaultPath?: string;
};

const numericLabel = /^(\d+)(?:x\d+)?$/u;
const explicitSizedLabel = /^(.*)\|(\d+)(?:x\d+)?$/u;

function boundedWidth(value: unknown): number | null {
  const width = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(width) &&
    width >= 1 &&
    width <= MAX_MARKDOWN_IMAGE_WIDTH
    ? width
    : null;
}

export function markdownImageWidth(
  alt: string | undefined,
  widthProperty: string | number | undefined,
): number | null {
  const propertyWidth = boundedWidth(widthProperty);
  if (propertyWidth !== null) return propertyWidth;
  const numeric = alt?.match(numericLabel);
  if (numeric) return boundedWidth(numeric[1]);
  const explicit = alt?.match(explicitSizedLabel);
  return explicit ? boundedWidth(explicit[2]) : null;
}

export function markdownImageAlt(alt: string | undefined): string {
  if (!alt) return "";
  const explicit = alt.match(explicitSizedLabel);
  if (explicit) return explicit[1] ?? "";
  return /^\d+(?:x\d+)?$/u.test(alt) ? "" : alt;
}

function encodePathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function relativeVaultPath(
  documentPath: string,
  targetPath: string,
): string | null {
  const from = documentPath.split("/");
  const to = targetPath.split("/");
  if (
    from.length === 0 ||
    to.length === 0 ||
    [...from, ...to].some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes("\\"),
    )
  ) {
    return null;
  }
  from.pop();
  while (from[0] === to[0]) {
    from.shift();
    to.shift();
  }
  const relative = [...from.map(() => ".."), ...to.map(encodePathSegment)].join(
    "/",
  );
  return /^[a-z][a-z\d+.-]*:/iu.test(relative) ? `./${relative}` : relative;
}

function escapeMarkdownLabel(value: string): string {
  return value.replace(/[\\[\]]/gu, "\\$&");
}

function resizeWikiImage(
  token: string,
  width: number,
  context: Pick<
    ResizeMarkdownImageOptions,
    "documentPath" | "resolvedVaultPath"
  >,
): string | null {
  const match = /^!\[\[([^\]\r\n]+)\]\]$/u.exec(token);
  if (!match?.[1]) return null;
  const separator = match[1].indexOf("|");
  if (separator < 0) return `![[${match[1]}|${width}]]`;
  const target = match[1].slice(0, separator);
  const alias = match[1].slice(separator + 1);
  if (/^\d+(?:x\d+)?$/u.test(alias)) return `![[${target}|${width}]]`;
  if (!context.documentPath || !context.resolvedVaultPath) return null;
  const relative = relativeVaultPath(
    context.documentPath,
    context.resolvedVaultPath,
  );
  return relative
    ? `![${escapeMarkdownLabel(alias)}|${width}](${relative})`
    : null;
}

function closingUnescapedBracket(token: string): number {
  let depth = 1;
  for (let index = 2; index < token.length; index += 1) {
    if (token[index] !== "[" && token[index] !== "]") continue;
    let escapes = 0;
    for (let cursor = index - 1; token[cursor] === "\\"; cursor -= 1) {
      escapes += 1;
    }
    if (escapes % 2 !== 0) continue;
    if (token[index] === "[") {
      depth += 1;
      continue;
    }
    depth -= 1;
    if (depth === 0) return index;
  }
  return -1;
}

function resizeStandardImage(token: string, width: number): string | null {
  if (!token.startsWith("![")) return null;
  const close = closingUnescapedBracket(token);
  const target = token.slice(close + 1);
  if (close < 2) return null;
  if (
    target !== "" &&
    !(
      (target.startsWith("(") && target.endsWith(")")) ||
      (target.startsWith("[") && target.endsWith("]"))
    )
  )
    return null;
  const alt = token.slice(2, close);
  const explicit = alt.match(explicitSizedLabel);
  const nextAlt = /^\d+(?:x\d+)?$/u.test(alt)
    ? String(width)
    : explicit
      ? `${explicit[1]}|${width}`
      : `${alt}|${width}`;
  const reference = target === "" || target === "[]" ? `[${alt}]` : target;
  return `![${nextAlt}]${reference}`;
}

function resizeHtmlImage(token: string, width: number): string | null {
  if (!/^<img(?:\s|>)/iu.test(token) || !/\/?\s*>$/u.test(token)) return null;
  const widthAttribute = /\swidth\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/iu;
  if (widthAttribute.test(token)) {
    return token.replace(widthAttribute, ` width="${width}"`);
  }
  return token.replace(/(\s*\/?>)$/u, ` width="${width}"$1`);
}

export function resizeMarkdownImage(
  source: string,
  options: ResizeMarkdownImageOptions,
): string | null {
  const { from, to } = options.range;
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to <= from ||
    to > source.length ||
    !Number.isSafeInteger(options.width) ||
    options.width < MIN_MARKDOWN_IMAGE_WIDTH ||
    options.width > MAX_MARKDOWN_IMAGE_WIDTH
  ) {
    return null;
  }
  const token = source.slice(from, to);
  const resized = token.startsWith("![[")
    ? resizeWikiImage(token, options.width, options)
    : token.startsWith("![")
      ? resizeStandardImage(token, options.width)
      : resizeHtmlImage(token, options.width);
  return resized === null
    ? null
    : `${source.slice(0, from)}${resized}${source.slice(to)}`;
}
