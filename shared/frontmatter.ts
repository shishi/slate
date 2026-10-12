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

function timestampInJst(value: unknown): string {
  if (typeof value !== "string") throw new Error("invalid_timestamp");
  const match =
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(
      value,
    );
  if (!match) throw new Error("invalid_timestamp");
  const [
    ,
    date,
    time = "00:00",
    seconds = "00",
    fraction = ".000",
    zone = "+09:00",
  ] = match;
  const midnight = Date.parse(`${date}T00:00:00Z`);
  const instant = Date.parse(`${date}T${time}:${seconds}${fraction}${zone}`);
  if (
    !Number.isFinite(midnight) ||
    new Date(midnight).toISOString().slice(0, 10) !== date ||
    !Number.isFinite(instant) ||
    Number(time.slice(0, 2)) > 23 ||
    Number(time.slice(3)) > 59 ||
    Number(seconds) > 59
  )
    throw new Error("invalid_timestamp");
  return `${new Date(instant + 9 * 60 * 60_000).toISOString().slice(0, -1)}+09:00`;
}

export function migrateManagedTimestampsToJst(
  source: string,
  newline: "lf" | "crlf",
): string {
  const parts = splitFrontmatter(source);
  if (!parts) throw new Error("missing_managed_timestamps");
  const document = parseDocument(parts.yaml);
  if (document.errors.length > 0 || !isMap(document.contents))
    throw new Error("invalid_frontmatter");
  const created = ["created", "created_at"]
    .filter((key) => document.has(key))
    .map((key) => timestampInJst(document.get(key)));
  const updated = ["updated", "updated_at"]
    .filter((key) => document.has(key))
    .map((key) => timestampInJst(document.get(key)));
  if (created.length === 0 || updated.length === 0)
    throw new Error("missing_managed_timestamps");
  const createdAt = created.sort()[0];
  const updatedAt = updated.sort().at(-1);
  if (
    !document.has("created") &&
    !document.has("updated") &&
    document.get("created_at") === createdAt &&
    document.get("updated_at") === updatedAt
  )
    return source;
  document.delete("created");
  document.delete("updated");
  document.set("created_at", createdAt);
  document.set("updated_at", updatedAt);
  const line = newline === "crlf" ? "\r\n" : "\n";
  return `${parts.bom}---${line}${normalizeNewlines(document.toString(), newline)}---${line}${parts.body}`;
}
