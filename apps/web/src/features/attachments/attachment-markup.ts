export type AttachmentLanguage = "markdown" | "html" | "plain";

export type UploadedAttachment = {
  name: string;
  type: string;
  path: string;
};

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

function isImage(attachment: UploadedAttachment): boolean {
  if (attachment.type.toLowerCase().startsWith("image/")) return true;
  return /\.(?:avif|gif|jpe?g|png|svg|webp)$/i.test(attachment.name);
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
      if (language === "html") {
        const label = htmlText(attachment.name);
        return isImage(attachment)
          ? `<img alt="${label}" src="${url}">`
          : `<a href="${url}">${label}</a>`;
      }
      const label = markdownLabel(attachment.name);
      return isImage(attachment) ? `![${label}](${url})` : `[${label}](${url})`;
    })
    .join("\n");
}
