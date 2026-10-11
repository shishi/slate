import type { LinkMetadata } from "../../api/generated";

export function pastedWebUrl(text: string): string | null {
  const value = text.trim();
  if (!/^https?:\/\/\S+$/iu.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password
      ? null
      : url.href.replaceAll("|", "%7C");
  } catch {
    return null;
  }
}

export function pastedLinkMarkup(
  url: string,
  metadata: LinkMetadata,
  kind: "title" | "card",
): string {
  if (kind === "title") {
    const title = (metadata.title || url)
      .replace(/\s+/gu, " ")
      .replaceAll("&", "&amp;")
      .replace(/[\\`*_[\]<>|]/gu, "\\$&");
    const target = url.replace(
      /[()<>|]/gu,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return `[${title}](${target})`;
  }
  const escapeHtml = (text: string) =>
    text
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replace(/[\r\n]+/gu, " ");
  const image = metadata.image ? pastedWebUrl(metadata.image) : null;
  return `<a class="slate-link-card" href="${escapeHtml(url)}">${image ? `<img class="slate-link-card-image" src="${escapeHtml(image)}" alt="" />` : ""}<span><strong>${escapeHtml(metadata.cardTitle || metadata.title || url)}</strong>${metadata.description ? `<span>${escapeHtml(metadata.description)}</span>` : ""}<em>${escapeHtml(metadata.siteName || new URL(url).hostname)}</em></span></a>`;
}
