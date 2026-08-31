export type StagedLinkUpdate = {
  path: string;
  movedPath: string;
  beforeRevision: string;
  afterRevision: string;
  beforeStatePath: string;
  afterStatePath: string;
  warning?: "invalid_frontmatter";
};

export type StagedLinkMove = {
  phase:
    | "move_pending"
    | "links_pending"
    | "links_complete"
    | "rollback_pending";
  files: StagedLinkUpdate[];
  totalOccurrences?: number;
  sourceRevision?: string;
  completedSourceRevision?: string;
  entrySnapshot?: Array<readonly ["directory" | "file", string]>;
  markdownSnapshot?: Array<readonly [string, string]>;
};

export type StagedUndoMove = {
  phase:
    | "move_pending"
    | "links_pending"
    | "links_complete"
    | "rollback_pending";
  targetOperationId: string;
  completedSourceRevision: string;
  files: StagedLinkUpdate[];
  result: Record<string, unknown>;
  sourceIdentity: { dev: number; ino: number };
};

function parseStagedLinkUpdates(
  value: unknown,
): StagedLinkUpdate[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const files: StagedLinkUpdate[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return undefined;
    }
    const file = item as Record<string, unknown>;
    if (
      typeof file.path !== "string" ||
      typeof file.movedPath !== "string" ||
      typeof file.beforeRevision !== "string" ||
      typeof file.afterRevision !== "string" ||
      typeof file.beforeStatePath !== "string" ||
      typeof file.afterStatePath !== "string" ||
      (file.warning !== undefined && file.warning !== "invalid_frontmatter")
    ) {
      return undefined;
    }
    files.push({
      path: file.path,
      movedPath: file.movedPath,
      beforeRevision: file.beforeRevision,
      afterRevision: file.afterRevision,
      beforeStatePath: file.beforeStatePath,
      afterStatePath: file.afterStatePath,
      ...(file.warning === "invalid_frontmatter"
        ? { warning: "invalid_frontmatter" as const }
        : {}),
    });
  }
  return files;
}

function parsePhase(value: unknown): StagedLinkMove["phase"] | undefined {
  return value === "move_pending" ||
    value === "links_pending" ||
    value === "links_complete" ||
    value === "rollback_pending"
    ? value
    : undefined;
}

function parseEntrySnapshot(
  value: unknown,
): StagedLinkMove["entrySnapshot"] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const entries: Array<readonly ["directory" | "file", string]> = [];
  for (const item of value) {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      (item[0] !== "directory" && item[0] !== "file") ||
      typeof item[1] !== "string"
    ) {
      return undefined;
    }
    entries.push([item[0], item[1]]);
  }
  return entries;
}

function parseMarkdownSnapshot(
  value: unknown,
): StagedLinkMove["markdownSnapshot"] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const entries: Array<readonly [string, string]> = [];
  for (const item of value) {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      typeof item[0] !== "string" ||
      typeof item[1] !== "string"
    ) {
      return undefined;
    }
    entries.push([item[0], item[1]]);
  }
  return entries;
}

export function parseStagedLinkMove(
  value: unknown,
): StagedLinkMove | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return undefined;
  const phase = parsePhase(record.phase);
  if (!phase) return undefined;
  if (
    record.sourceRevision !== undefined &&
    typeof record.sourceRevision !== "string"
  ) {
    return undefined;
  }
  if (
    record.completedSourceRevision !== undefined &&
    typeof record.completedSourceRevision !== "string"
  ) {
    return undefined;
  }
  if (
    record.totalOccurrences !== undefined &&
    (typeof record.totalOccurrences !== "number" ||
      !Number.isSafeInteger(record.totalOccurrences) ||
      record.totalOccurrences < 0)
  ) {
    return undefined;
  }
  const files = parseStagedLinkUpdates(record.files);
  const entrySnapshot = parseEntrySnapshot(record.entrySnapshot);
  const markdownSnapshot = parseMarkdownSnapshot(record.markdownSnapshot);
  if (
    !files ||
    (record.entrySnapshot !== undefined && !entrySnapshot) ||
    (record.markdownSnapshot !== undefined && !markdownSnapshot)
  ) {
    return undefined;
  }
  return {
    phase,
    files,
    ...(typeof record.totalOccurrences === "number"
      ? { totalOccurrences: record.totalOccurrences }
      : {}),
    ...(typeof record.sourceRevision === "string"
      ? { sourceRevision: record.sourceRevision }
      : {}),
    ...(typeof record.completedSourceRevision === "string"
      ? { completedSourceRevision: record.completedSourceRevision }
      : {}),
    ...(entrySnapshot ? { entrySnapshot } : {}),
    ...(markdownSnapshot ? { markdownSnapshot } : {}),
  };
}

export function parseStagedUndoMove(
  value: unknown,
): StagedUndoMove | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const phase = parsePhase(record.phase);
  const identity = record.sourceIdentity;
  const result = record.result;
  const files = parseStagedLinkUpdates(record.files);
  if (
    record.version !== 1 ||
    !phase ||
    typeof record.targetOperationId !== "string" ||
    typeof record.completedSourceRevision !== "string" ||
    !files ||
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    !identity ||
    typeof identity !== "object" ||
    Array.isArray(identity)
  ) {
    return undefined;
  }
  const { dev, ino } = identity as Record<string, unknown>;
  if (typeof dev !== "number" || typeof ino !== "number") return undefined;
  return {
    phase,
    targetOperationId: record.targetOperationId,
    completedSourceRevision: record.completedSourceRevision,
    files,
    result: result as Record<string, unknown>,
    sourceIdentity: { dev, ino },
  };
}
