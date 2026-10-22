export type LinkRepairReferences = {
  missingPaths: string[];
  targets: Array<{ path: string; revision: string }>;
};

export type StoredBatchSave = {
  version: 1;
  phase: "applying" | "rollback_pending";
  files: Array<{
    path: string;
    beforeRevision: string;
    afterRevision: string;
    frontmatterSource?: string;
  }>;
  references?: LinkRepairReferences;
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
      !/^[a-f0-9]{64}$/.test(file.afterRevision) ||
      (file.frontmatterSource !== undefined &&
        typeof file.frontmatterSource !== "string")
    )
      return null;
    paths.add(file.path);
    files.push({
      path: file.path,
      beforeRevision: file.beforeRevision,
      afterRevision: file.afterRevision,
      ...(typeof file.frontmatterSource === "string"
        ? { frontmatterSource: file.frontmatterSource }
        : {}),
    });
  }
  let references: LinkRepairReferences | undefined;
  if (batch.references !== undefined) {
    if (!batch.references || typeof batch.references !== "object") return null;
    const value = batch.references as Record<string, unknown>;
    if (
      !Array.isArray(value.missingPaths) ||
      value.missingPaths.some((path) => typeof path !== "string" || !path) ||
      !Array.isArray(value.targets)
    )
      return null;
    const targets: LinkRepairReferences["targets"] = [];
    for (const target of value.targets) {
      if (
        !target ||
        typeof target !== "object" ||
        typeof target.path !== "string" ||
        !target.path ||
        typeof target.revision !== "string" ||
        !/^[a-f0-9]{64}$/.test(target.revision)
      )
        return null;
      targets.push({ path: target.path, revision: target.revision });
    }
    references = { missingPaths: value.missingPaths as string[], targets };
  }
  return {
    version: 1,
    phase: batch.phase,
    files,
    ...(references ? { references } : {}),
  };
}
