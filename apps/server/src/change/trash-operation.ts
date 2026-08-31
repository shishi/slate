export type StoredBatchTrash = {
  phase: "trash_pending" | "trash_complete" | "rollback_pending";
  items: Array<{ path: string; baseRevision?: string }>;
  childOperationIds: string[];
  restoreOperationIds: string[];
};

export function parseStoredBatchTrash(
  value: unknown,
): StoredBatchTrash | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    (record.phase !== "trash_pending" &&
      record.phase !== "trash_complete" &&
      record.phase !== "rollback_pending") ||
    !Array.isArray(record.items) ||
    record.items.length === 0 ||
    !Array.isArray(record.childOperationIds) ||
    !record.childOperationIds.every((id) => typeof id === "string") ||
    !Array.isArray(record.restoreOperationIds) ||
    !record.restoreOperationIds.every((id) => typeof id === "string") ||
    record.childOperationIds.length !== record.items.length ||
    record.restoreOperationIds.length !== record.items.length
  ) {
    return undefined;
  }
  const items: StoredBatchTrash["items"] = [];
  for (const value of record.items) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return undefined;
    }
    const item = value as Record<string, unknown>;
    if (
      typeof item.path !== "string" ||
      (item.baseRevision !== undefined && typeof item.baseRevision !== "string")
    ) {
      return undefined;
    }
    items.push({
      path: item.path,
      ...(typeof item.baseRevision === "string"
        ? { baseRevision: item.baseRevision }
        : {}),
    });
  }
  return {
    phase: record.phase,
    items,
    childOperationIds: [...record.childOperationIds],
    restoreOperationIds: [...record.restoreOperationIds],
  };
}
