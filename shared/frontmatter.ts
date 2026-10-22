import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  stringify,
} from "yaml";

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

export function timestampFrontmatterSource(source: string): string | undefined {
  const parts = splitFrontmatter(source);
  if (!parts) return undefined;
  const document = parseDocument(parts.yaml);
  if (document.errors.length > 0 || !isMap(document.contents)) return undefined;
  return source.slice(0, source.length - parts.body.length);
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
  options: {
    createdAtSource?: string;
    fallbackCreatedAt?: string;
    preserveIncompleteFrontmatter?: boolean;
  } = {},
): TimestampResult {
  const timestamp = typeof now === "string" ? now : now.toISOString();
  const line = newline === "crlf" ? "\r\n" : "\n";
  const existing = splitFrontmatter(source);
  const previous =
    options.createdAtSource === undefined
      ? undefined
      : splitFrontmatter(options.createdAtSource);
  const previousDocument = previous ? parseDocument(previous.yaml) : undefined;
  let preservedCreatedAt: string | undefined;
  if (
    previousDocument?.errors.length === 0 &&
    isMap(previousDocument.contents) &&
    previousDocument.has("created_at")
  ) {
    const node = previousDocument.contents.items.find(
      (item) => isScalar(item.key) && item.key.value === "created_at",
    )?.value;
    if (node === null) {
      preservedCreatedAt = "null";
    } else if (isNode(node) && node.range) {
      const raw = previous?.yaml.slice(node.range[0], node.range[1]) ?? "";
      if (raw.includes("\n") || isAlias(node)) {
        let resolved: unknown;
        try {
          resolved = node.toJS(previousDocument, { mapAsMap: true });
        } catch (error) {
          if (error instanceof ReferenceError)
            return { content: source, warning: "invalid_frontmatter" };
          throw error;
        }
        preservedCreatedAt = stringify(resolved, {
          collectionStyle: "flow",
          lineWidth: 0,
        }).trimEnd();
      } else preservedCreatedAt = raw;
    }
  }
  const createdAt =
    preservedCreatedAt ?? options.fallbackCreatedAt ?? timestamp;
  const preserveCreation =
    preservedCreatedAt !== undefined || options.fallbackCreatedAt !== undefined;
  if (!existing) {
    const bom = source.startsWith("\ufeff") ? "\ufeff" : "";
    const body = source.slice(bom.length);
    if (
      /^---[ \t]*(?:\r?\n|$)/.test(body) ||
      options.preserveIncompleteFrontmatter
    )
      return { content: source, warning: "invalid_frontmatter" };
    return {
      content: `${bom}---${line}${createMissingCreatedAt || preserveCreation ? `created_at: ${createdAt}${line}` : ""}updated_at: ${timestamp}${line}---${line}${body}`,
    };
  }

  const document = parseDocument(existing.yaml, { keepSourceTokens: true });
  if (document.errors.length > 0 || !isMap(document.contents))
    return { content: source, warning: "invalid_frontmatter" };
  const mapping = document.contents;
  const indent =
    mapping.srcToken?.type === "block-map"
      ? " ".repeat(mapping.srcToken.indent)
      : "";
  const edits: { from: number; to: number; insert: string }[] = [];
  const additions: string[] = [];
  const setManagedValue = (
    key: string,
    value: string,
    replaceExisting = true,
  ) => {
    const pair = mapping.items.find(
      (item) => isScalar(item.key) && item.key.value === key,
    );
    const node = pair?.value;
    const currentRaw =
      isNode(node) && node.range
        ? existing.yaml.slice(node.range[0], node.range[1])
        : undefined;
    if (mapping.flow && key === "created_at" && currentRaw !== value) {
      const flow = parseDocument(`[${value}]`);
      const item = isSeq(flow.contents) ? flow.contents.items[0] : undefined;
      if (
        flow.errors.length > 0 ||
        !isSeq(flow.contents) ||
        flow.contents.items.length !== 1 ||
        !isNode(item) ||
        item.range?.[0] !== 1 ||
        item.range?.[1] !== value.length + 1
      ) {
        value = stringify([parseDocument(value).toJS()], {
          collectionStyle: "flow",
          flowCollectionPadding: false,
          blockQuote: false,
          lineWidth: 0,
        })
          .trimEnd()
          .slice(1, -1);
      }
    }
    if (!pair) {
      additions.push(`${key}: ${value}`);
    } else if (replaceExisting && node === null) {
      if (value === "null") return;
      if (isNode(pair.key) && pair.key.range) {
        const from = pair.key.range[mapping.flow ? 1 : 2];
        const insert = mapping.flow
          ? `: ${value}`
          : `${existing.yaml[from - 1] === "\n" ? "" : line}${indent}: ${value}${line}`;
        edits.push({ from, to: from, insert });
      }
    } else if (replaceExisting && isNode(node) && node.range) {
      const [from, to] = node.range;
      const replaced = existing.yaml.slice(from, to);
      if (replaced === value) return;
      const before = existing.yaml[from - 1];
      const after = existing.yaml[to];
      const insert = `${from === to && before === ":" ? " " : ""}${value}${replaced.endsWith("\n") && !value.endsWith("\n") ? line : from === to && after === "#" ? " " : ""}`;
      if (replaced !== insert) edits.push({ from, to, insert });
    }
  };
  if (preserveCreation || createMissingCreatedAt)
    setManagedValue("created_at", createdAt, preserveCreation);
  setManagedValue("updated_at", timestamp);

  if (additions.length > 0) {
    if (mapping.flow && mapping.range) {
      const from = mapping.range[1] - 1;
      const token = mapping.srcToken;
      const last =
        token?.type === "flow-collection" ? token.items.at(-1) : undefined;
      const trailingComma =
        !last?.key && last?.start.some((item) => item.type === "comma");
      edits.unshift({
        from,
        to: from,
        insert: `${mapping.items.length > 0 && !trailingComma ? ", " : ""}${additions.join(", ")}`,
      });
    } else {
      const from = mapping.range?.[2] ?? existing.yaml.length;
      edits.unshift({
        from,
        to: from,
        insert: `${from > 0 && existing.yaml[from - 1] !== "\n" ? line : ""}${additions.map((field) => `${indent}${field}`).join(line)}${line}`,
      });
    }
  }
  let yaml = existing.yaml;
  for (const edit of edits.sort((a, b) => b.from - a.from))
    yaml = yaml.slice(0, edit.from) + edit.insert + yaml.slice(edit.to);
  const yamlStart =
    source.match(/^\ufeff?---[ \t]*(?:\r?\n|$)/)?.[0].length ?? 0;
  return {
    content:
      source.slice(0, yamlStart) +
      yaml +
      source.slice(yamlStart + existing.yaml.length),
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
