import type {
  ConflictRecord,
  MoveIntentRecord,
  PendingOperationRecord,
} from "./database";
import { indexDeviceWrites } from "./device-write-order";
import type { DraftSnapshot } from "./draft-queue";

export function localFileView(
  operations: readonly PendingOperationRecord[],
  moves: readonly MoveIntentRecord[],
  conflicts: readonly ConflictRecord[],
) {
  const writes = indexDeviceWrites(operations, moves);
  const originals = new Map<
    string,
    NonNullable<MoveIntentRecord["offline"]>["entries"][number]
  >();
  for (const move of moves)
    if (move.offline && !move.offline.applied)
      for (const entry of move.offline.entries)
        if (!originals.has(entry.replica.path))
          originals.set(entry.replica.path, entry);
  const localConflicts = new Map<string, ConflictRecord>();
  for (const conflict of conflicts) {
    if (conflict.serverRequest || conflict.upload?.request) continue;
    const prior = localConflicts.get(conflict.path);
    if (!prior || prior.createdAt < conflict.createdAt)
      localConflicts.set(conflict.path, conflict);
  }
  return {
    paths: new Set([
      ...writes.paths,
      ...localConflicts.keys(),
      ...originals.keys(),
    ]),
    at(path: string, draft?: DraftSnapshot) {
      const write = writes.lastAt(path);
      const pending =
        write && write !== "unknown" && "path" in write ? write : undefined;
      const conflict = write ? undefined : localConflicts.get(path);
      const uploadFile = pending?.upload?.files?.find(
        (file) => file.path === path,
      );
      const upload = uploadFile ?? pending?.upload;
      const currentDraft =
        draft &&
        (!pending ||
          draft.precedingOperationId === pending.operationId ||
          draft.updatedAt >= pending.createdAt)
          ? draft
          : undefined;
      const text =
        currentDraft?.content ??
        (pending && !upload
          ? (pending.resolvedContent ?? pending.content)
          : undefined) ??
        (!conflict?.upload && !(conflict?.trash && conflict.localBytes)
          ? conflict?.localValue
          : undefined);
      return {
        write,
        pending,
        draft: currentDraft,
        conflict,
        hasConflict: localConflicts.has(path),
        upload,
        uploadFile,
        text,
        frontmatterSource: currentDraft
          ? currentDraft.frontmatterSource
          : pending
            ? (uploadFile?.frontmatterSource ?? pending.frontmatterSource)
            : conflict?.frontmatterSource,
        original: originals.get(path),
      };
    },
  };
}
