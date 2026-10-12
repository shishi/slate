import { isMap, parseDocument } from "yaml";

export type TimestampResult = {
  content: string;
  warning?: "invalid_frontmatter";
};

type FrontmatterParts = {
  bom: string;
  yaml: string;
  body: string;
};

export function splitFrontmatter(source: string): FrontmatterParts | undefined {
  const bom = source.startsWith("\ufeff") ? "\ufeff" : "";
  const withoutBom = source.slice(bom.length);
  const opening = withoutBom.match(/^---[ \t]*(?:\r?\n|$)/);
  if (!opening) return undefined;

  const yamlStart = opening[0].length;
  const remaining = withoutBom.slice(yamlStart);
  const closing = remaining.match(/^---[ \t]*(?:\r?\n|$)/m);
  if (!closing || closing.index === undefined) return undefined;
  const closeEnd = yamlStart + closing.index + closing[0].length;
  return {
    bom,
    yaml: remaining.slice(0, closing.index),
    body: withoutBom.slice(closeEnd),
  };
}

export function normalizeNewlines(
  text: string,
  newline: "lf" | "crlf",
): string {
  const lf = text.replace(/\r\n/g, "\n");
  return newline === "crlf" ? lf.replace(/\n/g, "\r\n") : lf;
}

export function applyManagedTimestamps(
  source: string,
  now: Date | string,
  newline: "lf" | "crlf",
  createMissingCreatedAt = true,
): TimestampResult {
  const timestamp = typeof now === "string" ? now : now.toISOString();
  const existing = splitFrontmatter(source);
  if (!existing) {
    const withoutBom = source.startsWith("\ufeff") ? source.slice(1) : source;
    if (/^---[ \t]*(?:\r?\n|$)/.test(withoutBom)) {
      return { content: source, warning: "invalid_frontmatter" };
    }
    const line = newline === "crlf" ? "\r\n" : "\n";
    const bom = source.startsWith("\ufeff") ? "\ufeff" : "";
    const body = source.slice(bom.length);
    return {
      content: `${bom}---${line}${createMissingCreatedAt ? `created_at: ${timestamp}${line}` : ""}updated_at: ${timestamp}${line}---${line}${body}`,
    };
  }

  const document = parseDocument(existing.yaml);
  if (document.errors.length > 0 || !isMap(document.contents)) {
    return { content: source, warning: "invalid_frontmatter" };
  }
  if (createMissingCreatedAt && !document.has("created_at"))
    document.set("created_at", timestamp);
  document.set("updated_at", timestamp);

  const line = newline === "crlf" ? "\r\n" : "\n";
  const yaml = normalizeNewlines(document.toString(), newline);
  return {
    content: `${existing.bom}---${line}${yaml}---${line}${existing.body}`,
  };
}

export function duplicateMarkdown(
  source: string,
  observedAt: Date | string,
  newline: "lf" | "crlf",
): TimestampResult {
  const existing = splitFrontmatter(source);
  if (!existing) return applyManagedTimestamps(source, observedAt, newline);
  const document = parseDocument(existing.yaml);
  if (document.errors.length > 0 || !isMap(document.contents)) {
    return { content: source, warning: "invalid_frontmatter" };
  }
  const timestamp =
    typeof observedAt === "string" ? observedAt : observedAt.toISOString();
  document.set("created_at", timestamp);
  document.set("updated_at", timestamp);
  const line = newline === "crlf" ? "\r\n" : "\n";
  const yaml = normalizeNewlines(document.toString(), newline);
  return {
    content: `${existing.bom}---${line}${yaml}---${line}${existing.body}`,
  };
}

export function localTimestamp(now = new Date()): string {
  const offset = -now.getTimezoneOffset();
  const local = new Date(now.getTime() + offset * 60_000)
    .toISOString()
    .slice(0, -1);
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
  const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
  return `${local}${offset >= 0 ? "+" : "-"}${hours}:${minutes}`;
}
