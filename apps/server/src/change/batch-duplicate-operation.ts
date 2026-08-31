export type StoredBatchDuplicate = {
  phase: "duplicates_pending" | "duplicates_complete" | "rollback_pending";
  items: Array<{ sourcePath: string; destinationPath: string }>;
  childOperationIds: string[];
  rollbackOperationIds: string[];
};

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

export function parseStoredBatchDuplicate(
  value: unknown,
): StoredBatchDuplicate | undefined {
  if (!value || typeof value !== "object") return undefined;
  const batch = value as Record<string, unknown>;
  if (
    batch.version !== 1 ||
    !["duplicates_pending", "duplicates_complete", "rollback_pending"].includes(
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
    return typeof candidate.sourcePath === "string" &&
      typeof candidate.destinationPath === "string"
      ? [
          {
            sourcePath: candidate.sourcePath,
            destinationPath: candidate.destinationPath,
          },
        ]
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
    phase: batch.phase as StoredBatchDuplicate["phase"],
    items,
    childOperationIds: batch.childOperationIds,
    rollbackOperationIds: batch.rollbackOperationIds,
  };
}
