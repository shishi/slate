import { mediaKind, mediaTypeForPath } from "../../../../../shared/media-kind";

export type AttachmentLanguage = "markdown" | "html" | "plain";

export type UploadedAttachment = {
  name: string;
  type: string;
  path: string;
};

export function availableFilePath(
  requested: string,
  occupied: Set<string>,
): string {
  const extension = /\.[^./]+$/.exec(requested)?.[0] ?? "";
  const stem = extension ? requested.slice(0, -extension.length) : requested;
  let path = requested;
  for (
    let suffix = 2;
    occupied.has(path.normalize("NFC").toLocaleLowerCase("en-US"));
    suffix += 1
  )
    path = `${stem}-${suffix}${extension}`;
  occupied.add(path.normalize("NFC").toLocaleLowerCase("en-US"));
  return path;
}

const unsafePortableCharacter = /[<>:"/\\|?*]/;
const reservedDeviceName = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function isExplorerExcludedName(name: string): boolean {
  return (
    name === ".git" ||
    name === ".DS_Store" ||
    name === "Thumbs.db" ||
    name.endsWith(".swp") ||
    name.endsWith("~") ||
    name.startsWith(".slate-tmp-")
  );
}

export function safeAttachmentName(name: string): string {
  const normalized = [...name.normalize("NFC")]
    .map((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 0x1f ||
        codePoint === 0x7f ||
        unsafePortableCharacter.test(character)
        ? "-"
        : character;
    })
    .join("")
    .replace(/[. ]+$/u, "");
  if (!normalized || normalized === "." || normalized === "..") {
    return "attachment";
  }
  if (normalized.endsWith(".swp") || normalized.endsWith("~")) {
    return `${normalized}_`;
  }
  return reservedDeviceName.test(normalized) ||
    isExplorerExcludedName(normalized)
    ? `_${normalized}`
    : normalized;
}

function encodePathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function vaultRelativeUrl(
  documentPath: string,
  attachmentPath: string,
): string {
  const documentDirectory = documentPath.split("/").slice(0, -1);
  const attachment = attachmentPath.split("/");
  let common = 0;
  while (
    common < documentDirectory.length &&
    common < attachment.length &&
    documentDirectory[common] === attachment[common]
  ) {
    common += 1;
  }
  const upward = documentDirectory.slice(common).map(() => "..");
  const downward = attachment.slice(common).map(encodePathSegment);
  return [...upward, ...downward].join("/");
}

function markdownLabel(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]");
}

function htmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function attachmentMarkup(
  documentPath: string,
  language: AttachmentLanguage,
  attachments: readonly UploadedAttachment[],
): string {
  return attachments
    .map((attachment) => {
      const url = vaultRelativeUrl(documentPath, attachment.path);
      if (language === "plain") return url;
      const image =
        mediaKind(attachment.type) === "image" ||
        mediaKind(mediaTypeForPath(attachment.path)) === "image";
      if (language === "html") {
        const label = htmlText(attachment.name);
        return image
          ? `<img alt="${label}" src="${url}">`
          : `<a href="${url}">${label}</a>`;
      }
      const label = markdownLabel(attachment.name);
      return image ? `![${label}](${url})` : `[${label}](${url})`;
    })
    .join("\n");
}
