export type StoredBatchSave = {
  version: 1;
  phase: "applying" | "rollback_pending";
  files: Array<{ path: string; beforeRevision: string; afterRevision: string }>;
};

export function parseStoredBatchSave(value: unknown): StoredBatchSave | null {
  if (!value || typeof value !== "object") return null;
  const batch = value as Record<string, unknown>;
  if (
    batch.version !== 1 ||
    (batch.phase !== "applying" && batch.phase !== "rollback_pending") ||
    !Array.isArray(batch.files) ||
    batch.files.length === 0
  )
    return null;
  const files: StoredBatchSave["files"] = [];
  const paths = new Set<string>();
  for (const value of batch.files) {
    if (!value || typeof value !== "object") return null;
    const file = value as Record<string, unknown>;
    if (
      typeof file.path !== "string" ||
      !file.path ||
      paths.has(file.path) ||
      typeof file.beforeRevision !== "string" ||
      !/^[a-f0-9]{64}$/.test(file.beforeRevision) ||
      typeof file.afterRevision !== "string" ||
      !/^[a-f0-9]{64}$/.test(file.afterRevision)
    )
      return null;
    paths.add(file.path);
    files.push({
      path: file.path,
      beforeRevision: file.beforeRevision,
      afterRevision: file.afterRevision,
    });
  }
  return { version: 1, phase: batch.phase, files };
}
