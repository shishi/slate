import { createHash } from "node:crypto";
import type { StoredOperation } from "../storage/ledger";

type StoredDirectoryTreeEntry = readonly [
  string,
  "directory" | "file" | "symlink",
  string?,
];

export type StagedLinkUpdate = {
  frontmatterSource?: string;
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
  entrySnapshot?: Array<readonly ["directory" | "file" | "symlink", string]>;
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

export type StoredBatchMove = {
  phase: "moves_pending" | "moves_complete" | "rollback_pending";
  moves: Array<{
    sourcePath: string;
    destinationPath: string;
    baseRevision?: string;
  }>;
  childOperationIds: string[];
  completedSourceRevisions?: string[];
  sourceTreeEntries?: Array<StoredDirectoryTreeEntry[] | null>;
};

export type StoredBatchUndo = {
  phase: "undos_pending" | "undos_complete" | "rollback_pending";
  targetOperationId: string;
  childTargetOperationIds: string[];
  childUndoOperationIds: string[];
  result: Record<string, unknown>;
};

export function completedBatchMoveRevisions(
  batch: StoredBatchMove,
  children: Array<StoredOperation | undefined>,
): string[] | undefined {
  if (
    children.length !== batch.moves.length ||
    children.some((child) => child?.state !== "completed")
  ) {
    return undefined;
  }
  const revisions: string[] = [];
  for (const [index, move] of batch.moves.entries()) {
    const child = children[index];
    if (!child) return undefined;
    const childMove = parseStagedLinkMove(child.payload.linkMove);
    if (
      childMove?.phase !== "links_complete" ||
      !childMove.completedSourceRevision
    ) {
      return undefined;
    }
    let revision = childMove.completedSourceRevision;
    const treeEntries = batch.sourceTreeEntries?.[index]?.map(
      (entry) => [...entry] as StoredDirectoryTreeEntry,
    );
    let treeChangedByLaterChild = false;
    for (const laterChild of children.slice(index + 1)) {
      if (!laterChild) return undefined;
      const laterMove = parseStagedLinkMove(laterChild.payload.linkMove);
      if (laterMove?.phase !== "links_complete") return undefined;
      for (const file of laterMove.files) {
        if (file.movedPath === move.destinationPath) {
          revision = file.afterRevision;
        } else if (file.movedPath.startsWith(`${move.destinationPath}/`)) {
          if (!treeEntries) return undefined;
          const relativePath = file.movedPath.slice(
            move.destinationPath.length + 1,
          );
          const entryIndex = treeEntries.findIndex(
            ([path, kind]) => path === relativePath && kind === "file",
          );
          if (entryIndex === -1) return undefined;
          treeEntries[entryIndex] = [relativePath, "file", file.afterRevision];
          treeChangedByLaterChild = true;
        }
      }
    }
    if (treeEntries && treeChangedByLaterChild) {
      revision = createHash("sha256")
        .update(JSON.stringify(treeEntries))
        .digest("hex");
    }
    revisions.push(revision);
  }
  return revisions;
}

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
      (file.frontmatterSource !== undefined &&
        typeof file.frontmatterSource !== "string") ||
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
      ...(typeof file.frontmatterSource === "string"
        ? { frontmatterSource: file.frontmatterSource }
        : {}),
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
  const entries: Array<readonly ["directory" | "file" | "symlink", string]> =
    [];
  for (const item of value) {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      (item[0] !== "directory" &&
        item[0] !== "file" &&
        item[0] !== "symlink") ||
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

export function parseStoredBatchMove(
  value: unknown,
): StoredBatchMove | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    (record.phase !== "moves_pending" &&
      record.phase !== "moves_complete" &&
      record.phase !== "rollback_pending") ||
    !Array.isArray(record.moves) ||
    record.moves.length < 1 ||
    !Array.isArray(record.childOperationIds) ||
    record.childOperationIds.length !== record.moves.length ||
    !record.childOperationIds.every((id) => typeof id === "string") ||
    (record.completedSourceRevisions !== undefined &&
      (!Array.isArray(record.completedSourceRevisions) ||
        record.completedSourceRevisions.length !== record.moves.length ||
        !record.completedSourceRevisions.every(
          (revision) => typeof revision === "string",
        ))) ||
    (record.sourceTreeEntries !== undefined &&
      (!Array.isArray(record.sourceTreeEntries) ||
        record.sourceTreeEntries.length !== record.moves.length))
  ) {
    return undefined;
  }
  const moves: StoredBatchMove["moves"] = [];
  for (const item of record.moves) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return undefined;
    }
    const move = item as Record<string, unknown>;
    if (
      typeof move.sourcePath !== "string" ||
      typeof move.destinationPath !== "string" ||
      (move.baseRevision !== undefined && typeof move.baseRevision !== "string")
    ) {
      return undefined;
    }
    moves.push({
      sourcePath: move.sourcePath,
      destinationPath: move.destinationPath,
      ...(typeof move.baseRevision === "string"
        ? { baseRevision: move.baseRevision }
        : {}),
    });
  }
  let sourceTreeEntries: StoredBatchMove["sourceTreeEntries"];
  if (Array.isArray(record.sourceTreeEntries)) {
    sourceTreeEntries = [];
    for (const snapshot of record.sourceTreeEntries) {
      if (snapshot === null) {
        sourceTreeEntries.push(null);
        continue;
      }
      if (!Array.isArray(snapshot)) return undefined;
      const entries: StoredDirectoryTreeEntry[] = [];
      for (const value of snapshot) {
        if (
          !Array.isArray(value) ||
          (value.length !== 2 && value.length !== 3) ||
          typeof value[0] !== "string" ||
          (value[1] !== "directory" &&
            value[1] !== "file" &&
            value[1] !== "symlink") ||
          (value[2] !== undefined && typeof value[2] !== "string") ||
          (value[1] !== "directory" && typeof value[2] !== "string")
        ) {
          return undefined;
        }
        entries.push(
          value[1] !== "directory"
            ? [value[0], value[1], value[2] as string]
            : [value[0], "directory"],
        );
      }
      sourceTreeEntries.push(entries);
    }
  }
  return {
    phase: record.phase,
    moves,
    childOperationIds: record.childOperationIds as string[],
    ...(Array.isArray(record.completedSourceRevisions)
      ? {
          completedSourceRevisions: record.completedSourceRevisions as string[],
        }
      : {}),
    ...(sourceTreeEntries ? { sourceTreeEntries } : {}),
  };
}

export function parseStoredBatchUndo(
  value: unknown,
): StoredBatchUndo | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    (record.phase !== "undos_pending" &&
      record.phase !== "undos_complete" &&
      record.phase !== "rollback_pending") ||
    typeof record.targetOperationId !== "string" ||
    !Array.isArray(record.childTargetOperationIds) ||
    !record.childTargetOperationIds.every((id) => typeof id === "string") ||
    !Array.isArray(record.childUndoOperationIds) ||
    record.childUndoOperationIds.length !==
      record.childTargetOperationIds.length ||
    !record.childUndoOperationIds.every((id) => typeof id === "string") ||
    !record.result ||
    typeof record.result !== "object" ||
    Array.isArray(record.result)
  ) {
    return undefined;
  }
  return {
    phase: record.phase,
    targetOperationId: record.targetOperationId,
    childTargetOperationIds: record.childTargetOperationIds as string[],
    childUndoOperationIds: record.childUndoOperationIds as string[],
    result: record.result as Record<string, unknown>,
  };
}
