export type StoredOperationUndo = {
  phase: "inverse_pending" | "inverse_complete";
  targetOperationId: string;
  inverseOperationId: string;
  inverseKind: "trash" | "restore";
  result: Record<string, unknown>;
};

export function parseStoredOperationUndo(
  value: unknown,
): StoredOperationUndo | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    (record.phase !== "inverse_pending" &&
      record.phase !== "inverse_complete") ||
    typeof record.targetOperationId !== "string" ||
    typeof record.inverseOperationId !== "string" ||
    (record.inverseKind !== "trash" && record.inverseKind !== "restore") ||
    !record.result ||
    typeof record.result !== "object" ||
    Array.isArray(record.result)
  ) {
    return undefined;
  }
  return {
    phase: record.phase,
    targetOperationId: record.targetOperationId,
    inverseOperationId: record.inverseOperationId,
    inverseKind: record.inverseKind,
    result: record.result as Record<string, unknown>,
  };
}
