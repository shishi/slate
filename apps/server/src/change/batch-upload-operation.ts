export type StoredBatchUpload = {
  phase: "uploads_pending" | "uploads_complete" | "rollback_pending";
  items: Array<{ path: string; revision: string }>;
  childOperationIds: string[];
  rollbackOperationIds: string[];
};

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

export function parseStoredBatchUpload(
  value: unknown,
): StoredBatchUpload | undefined {
  if (!value || typeof value !== "object") return undefined;
  const batch = value as Record<string, unknown>;
  if (
    batch.version !== 1 ||
    !["uploads_pending", "uploads_complete", "rollback_pending"].includes(
      String(batch.phase),
    ) ||
    !Array.isArray(batch.items) ||
    !isStringArray(batch.childOperationIds) ||
    !isStringArray(batch.rollbackOperationIds)
  ) {
    return undefined;
  }
  const items = batch.items.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const candidate = item as Record<string, unknown>;
    return typeof candidate.path === "string" &&
      typeof candidate.revision === "string"
      ? [{ path: candidate.path, revision: candidate.revision }]
      : [];
  });
  if (
    items.length === 0 ||
    items.length !== batch.items.length ||
    items.length !== batch.childOperationIds.length ||
    items.length !== batch.rollbackOperationIds.length
  ) {
    return undefined;
  }
  return {
    phase: batch.phase as StoredBatchUpload["phase"],
    items,
    childOperationIds: batch.childOperationIds,
    rollbackOperationIds: batch.rollbackOperationIds,
  };
}
