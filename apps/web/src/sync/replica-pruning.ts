import {
  type LocalPendingOperationRecord,
  type MutationClaim,
  moveIntentMoves,
  type ReplicaRecord,
  type SettingRecord,
  type SlateDatabase,
} from "../storage/database";
import type { LocalVault } from "../storage/local-vault";

/** Paths whose device copy local work still needs, so a server listing must not remove them. */
export async function protectedReplicaPaths(
  database: SlateDatabase,
  except: {
    completedMoveOperationId?: string;
    draft?: { path: string; draftId: string };
  } = {},
): Promise<Set<string>> {
  const conflicts = (await database.getAll("conflicts")).filter(
    (conflict) => !conflict.upload?.request && !conflict.serverRequest,
  );
  const roots = conflicts.flatMap(
    (conflict) => conflict.trash?.roots?.map((root) => root.path) ?? [],
  );
  const protectedPaths = new Set([
    ...(await database.getAll("drafts"))
      .filter(
        (draft) =>
          !except.draft ||
          draft.path !== except.draft.path ||
          draft.draftId !== except.draft.draftId,
      )
      .map((draft) => draft.path),
    ...(await database.getAll("pendingOperations")).flatMap((operation) =>
      operation.serverRequest ? operation.serverRequest.paths : [],
    ),
    ...(await database.getAll("pendingOperations"))
      .filter(
        (operation): operation is LocalPendingOperationRecord =>
          !operation.upload?.request && !operation.serverRequest,
      )
      .flatMap(
        (operation) =>
          operation.trash?.items.map((item) => item.path) ??
          operation.upload?.files?.map((file) => file.path) ?? [operation.path],
      ),
    ...conflicts.map((conflict) => conflict.path),
    ...(roots.length
      ? (await database.getAll("replica"))
          .filter((entry) =>
            roots.some((root) => isPathAtOrBelow(entry.path, root)),
          )
          .map((entry) => entry.path)
      : []),
  ]);
  for (const record of await database.getAll("settings")) {
    const claim = mutationClaim(record);
    if (!claim) continue;
    protectedPaths.add(claim.requestedPath);
    protectedPaths.add(claim.effectivePath);
  }
  for (const intent of await database.getAll("moveIntents")) {
    if (
      intent.status === "conflict" ||
      intent.operationId === except.completedMoveOperationId
    )
      continue;
    for (const move of moveIntentMoves(intent)) {
      protectedPaths.add(move.sourcePath);
      protectedPaths.add(move.destinationPath);
    }
    for (const mapping of intent.mappings) {
      protectedPaths.add(mapping.sourcePath);
      protectedPaths.add(mapping.destinationPath);
    }
  }
  return withAncestors(protectedPaths);
}

/** Adds every parent folder, so a protected entry keeps its place in the tree. */
export function withAncestors(paths: Set<string>): Set<string> {
  for (const path of [...paths]) {
    const segments = path.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      paths.add(segments.slice(0, index).join("/"));
    }
  }
  return paths;
}

/** Removes device copies of entries the server no longer lists, keeping paths that local work still needs; true when it removed any. */
export async function pruneReplica(
  database: SlateDatabase,
  vault: LocalVault,
  remotePaths: Iterable<string>,
  protectedPaths: Set<string>,
  removable: (cached: ReplicaRecord) => boolean = () => true,
): Promise<boolean> {
  const listed = new Set(remotePaths);
  let deletionRecorded = false;
  for (const cached of await database.getAll("replica")) {
    if (!removable(cached)) continue;
    const neededLegacyAncestor =
      cached.entryType === undefined &&
      [...listed, ...protectedPaths].some((path) =>
        isPathAtOrBelow(path, cached.path),
      );
    if (
      listed.has(cached.path) ||
      protectedPaths.has(cached.path) ||
      neededLegacyAncestor
    ) {
      continue;
    }
    if (!deletionRecorded) {
      await advanceMutationEpoch(database);
      deletionRecorded = true;
    }
    if (cached.entryType === "file") {
      await vault.remove(cached.path);
    } else if (cached.entryType === undefined) {
      for (const path of await vault.list()) {
        if (isPathAtOrBelow(path, cached.path)) await vault.remove(path);
      }
    }
    await database.delete("replica", cached.path);
  }
  return deletionRecorded;
}

export function mutationClaim(
  record: SettingRecord,
): MutationClaim | undefined {
  return record.key.startsWith("mutationClaim:") &&
    typeof record.value === "object" &&
    "kind" in record.value
    ? record.value
    : undefined;
}

export async function advanceMutationEpoch(
  database: SlateDatabase,
): Promise<void> {
  const transaction = database.transaction("settings", "readwrite");
  const current = await transaction.store.get("mutationEpoch");
  await transaction.store.put({
    key: "mutationEpoch",
    value: typeof current?.value === "number" ? current.value + 1 : 1,
  });
  await transaction.done;
}

function isPathAtOrBelow(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}
