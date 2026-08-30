import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { VaultError } from "../domain/errors";
import { resolveWriteSafePath } from "../domain/path-policy";
import type { StoredOperation } from "../storage/ledger";
import {
  AtomicPathChangedError,
  CopyEntryError,
  commitAtomicTempNoReplace,
  copyEntryDurable,
  renameAndSync,
  syncDirectory,
} from "./atomic-file";
import type { ChangeCoordinator, ChangeResult } from "./change-coordinator";

export type RecoveryReport = {
  finalized: string[];
  retried: string[];
  rolledBack: string[];
  conflicts: string[];
};

type EntryState =
  | { kind: "missing" }
  | { kind: "file"; revision: string; updatedAt: string }
  | { kind: "directory" }
  | { kind: "unsupported" };

async function entryState(path: string): Promise<EntryState> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    throw error;
  }
  try {
    const status = await handle.stat();
    if (status.isFile()) {
      return {
        kind: "file",
        revision: createHash("sha256")
          .update(await handle.readFile())
          .digest("hex"),
        updatedAt: status.mtime.toISOString(),
      };
    }
    return status.isDirectory()
      ? { kind: "directory" }
      : { kind: "unsupported" };
  } finally {
    await handle.close();
  }
}

async function resolveVaultPath(root: string, path: string): Promise<string> {
  return resolveWriteSafePath(root, path);
}

async function statePath(root: string, path: string): Promise<string> {
  return resolveWriteSafePath(root, path);
}

async function atomicPaths(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
): Promise<{ destination: string; temp: string } | undefined> {
  if (!operation.destinationPath || !operation.tempPath) return undefined;
  const destination = await resolveVaultPath(
    coordinator.vaultRoot,
    operation.destinationPath,
  );
  const temp = await resolveVaultPath(
    coordinator.vaultRoot,
    operation.tempPath,
  );
  if (
    dirname(destination) !== dirname(temp) ||
    !basename(temp).startsWith(".slate-tmp-")
  ) {
    return undefined;
  }
  return { destination, temp };
}

function resultFor(operation: StoredOperation): ChangeResult {
  const stored = operation.payload?.result;
  if (stored && typeof stored === "object" && !Array.isArray(stored)) {
    return stored as ChangeResult;
  }
  return {
    operationId: operation.operationId,
    kind: operation.kind,
    path: operation.destinationPath ?? operation.sourcePath ?? "",
    revision: operation.intendedRevision,
    replayed: false,
    warnings: operation.warnings,
  };
}

function finalize(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  updatedAt?: string,
): void {
  const result = {
    ...resultFor(operation),
    ...(updatedAt ? { updatedAt } : {}),
  };
  coordinator.ledger.complete(
    operation.operationId,
    result,
    operation.destinationPath && operation.intendedRevision
      ? {
          path: operation.destinationPath,
          revision: operation.intendedRevision,
          actor: operation.actor,
          client: operation.client,
          observedAt: operation.observedAt,
        }
      : undefined,
  );
}

function matchesIntended(
  state: EntryState,
  intendedRevision: string | undefined,
): boolean {
  return intendedRevision
    ? state.kind === "file" && state.revision === intendedRevision
    : state.kind === "directory";
}

function matchesSource(state: EntryState, operation: StoredOperation): boolean {
  if (operation.intendedRevision) {
    return (
      state.kind === "file" &&
      (state.revision === operation.baseRevision ||
        state.revision === operation.intendedRevision)
    );
  }
  return state.kind === "directory";
}

async function recoverDirectory(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  if (!operation.destinationPath) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const destination = await resolveVaultPath(
    coordinator.vaultRoot,
    operation.destinationPath,
  );
  const state = await entryState(destination);
  if (state.kind === "directory") {
    finalize(coordinator, operation);
    report.finalized.push(operation.operationId);
  } else if (state.kind === "missing") {
    coordinator.ledger.markRolledBack(operation.operationId);
    report.rolledBack.push(operation.operationId);
  } else {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
  }
}

async function recoverMove(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  if (!operation.sourcePath) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const destinationPath = operation.destinationPath
    ? await resolveVaultPath(coordinator.vaultRoot, operation.destinationPath)
    : undefined;
  if (!destinationPath) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const sourcePath = await resolveVaultPath(
    coordinator.vaultRoot,
    operation.sourcePath,
  );
  const [source, destination] = await Promise.all([
    entryState(sourcePath),
    entryState(destinationPath),
  ]);
  if (
    source.kind === "missing" &&
    matchesIntended(destination, operation.intendedRevision)
  ) {
    finalize(
      coordinator,
      operation,
      destination.kind === "file" ? destination.updatedAt : undefined,
    );
    report.finalized.push(operation.operationId);
    return;
  }
  if (destination.kind === "missing" && matchesSource(source, operation)) {
    await renameAndSync(sourcePath, destinationPath);
    finalize(
      coordinator,
      operation,
      source.kind === "file" ? source.updatedAt : undefined,
    );
    report.retried.push(operation.operationId);
    return;
  }
  coordinator.ledger.markConflict(operation.operationId);
  report.conflicts.push(operation.operationId);
}

type TrashMetadata = {
  phase: "copy_pending" | "final_owned";
  stagePath: string;
  stageOwned: boolean;
};

function trashMetadata(operation: StoredOperation): TrashMetadata | undefined {
  const phase = operation.payload.trashPhase;
  const stagePath = operation.payload.trashStagePath;
  if (
    (phase !== "copy_pending" && phase !== "final_owned") ||
    typeof stagePath !== "string"
  ) {
    return undefined;
  }
  return {
    phase,
    stagePath,
    stageOwned: operation.payload.stageOwned === true,
  };
}

async function recoverTrash(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  const metadata = trashMetadata(operation);
  if (!operation.sourcePath || !operation.trashPath || !metadata) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const sourcePath = await resolveVaultPath(
    coordinator.vaultRoot,
    operation.sourcePath,
  );
  const destinationPath = await statePath(
    coordinator.stateRoot,
    operation.trashPath,
  );
  const stagePath = await statePath(coordinator.stateRoot, metadata.stagePath);
  if (
    dirname(stagePath) !== dirname(destinationPath) ||
    !basename(stagePath).startsWith(".slate-trash-stage-")
  ) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const [source, destination, stage] = await Promise.all([
    entryState(sourcePath),
    entryState(destinationPath),
    entryState(stagePath),
  ]);

  if (stage.kind !== "missing" && !metadata.stageOwned) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }

  if (metadata.phase === "final_owned") {
    if (!matchesIntended(destination, operation.intendedRevision)) {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
      return;
    }
    if (source.kind !== "missing") {
      if (!matchesSource(source, operation)) {
        coordinator.ledger.markConflict(operation.operationId);
        report.conflicts.push(operation.operationId);
        return;
      }
      await rm(sourcePath, { recursive: source.kind === "directory" });
      await syncDirectory(dirname(sourcePath));
    }
    if (stage.kind !== "missing") {
      await rm(stagePath, { force: true, recursive: true });
      await syncDirectory(dirname(stagePath));
    }
    finalize(coordinator, operation);
    report.finalized.push(operation.operationId);
    return;
  }

  if (destination.kind !== "missing" || !matchesSource(source, operation)) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  let copyPendingPayload = operation.payload;
  if (metadata.stageOwned) {
    copyPendingPayload = {
      ...operation.payload,
      stageOwned: false,
    };
    coordinator.ledger.updatePendingPayload(
      operation.operationId,
      copyPendingPayload,
    );
  }
  if (stage.kind !== "missing") {
    await rm(stagePath, { force: true, recursive: true });
    await syncDirectory(dirname(stagePath));
  }
  await mkdir(dirname(destinationPath), { recursive: true });
  const verifiedDestination = await statePath(
    coordinator.stateRoot,
    operation.trashPath,
  );
  const verifiedStage = await statePath(
    coordinator.stateRoot,
    metadata.stagePath,
  );
  if (verifiedDestination !== destinationPath || verifiedStage !== stagePath) {
    throw new VaultError("symlink_unsupported");
  }
  let stageOwned = false;
  try {
    await copyEntryDurable(sourcePath, stagePath, () => {
      stageOwned = true;
      copyPendingPayload = {
        ...copyPendingPayload,
        stageOwned: true,
      };
      coordinator.ledger.updatePendingPayload(
        operation.operationId,
        copyPendingPayload,
      );
    });
    await renameAndSync(stagePath, destinationPath);
    const finalState = await entryState(destinationPath);
    if (!matchesIntended(finalState, operation.intendedRevision)) {
      throw new Error("trash_copy_mismatch");
    }
    coordinator.ledger.updatePendingPayload(operation.operationId, {
      ...copyPendingPayload,
      trashPhase: "final_owned",
      trashStagePath: metadata.stagePath,
      stageOwned: true,
    });
    await rm(sourcePath, { recursive: source.kind === "directory" });
    await syncDirectory(dirname(sourcePath));
  } catch (error) {
    if (stageOwned) {
      await rm(stagePath, { force: true, recursive: true }).catch(() => {});
    }
    throw error;
  }
  finalize(coordinator, operation);
  report.retried.push(operation.operationId);
}

export async function recoverPendingChanges(
  coordinator: ChangeCoordinator,
): Promise<RecoveryReport> {
  const report: RecoveryReport = {
    finalized: [],
    retried: [],
    rolledBack: [],
    conflicts: [],
  };
  for (const operation of coordinator.ledger.listPending()) {
    try {
      if (operation.kind === "create_directory") {
        await recoverDirectory(coordinator, operation, report);
        continue;
      }
      if (operation.kind === "move") {
        await recoverMove(coordinator, operation, report);
        continue;
      }
      if (operation.kind === "trash") {
        await recoverTrash(coordinator, operation, report);
        continue;
      }
      if (operation.kind === "upload" && operation.payload.uploadReused) {
        if (!operation.destinationPath || !operation.intendedRevision) {
          coordinator.ledger.markConflict(operation.operationId);
          report.conflicts.push(operation.operationId);
          continue;
        }
        const destination = await entryState(
          await resolveVaultPath(
            coordinator.vaultRoot,
            operation.destinationPath,
          ),
        );
        if (
          destination.kind === "file" &&
          destination.revision === operation.intendedRevision
        ) {
          finalize(coordinator, operation, destination.updatedAt);
          report.finalized.push(operation.operationId);
        } else {
          coordinator.ledger.markConflict(operation.operationId);
          report.conflicts.push(operation.operationId);
        }
        continue;
      }
      const paths = await atomicPaths(coordinator, operation);
      if (
        !paths ||
        !operation.intendedRevision ||
        (operation.kind === "save" && !operation.baseRevision)
      ) {
        coordinator.ledger.markConflict(operation.operationId);
        report.conflicts.push(operation.operationId);
        continue;
      }
      const destination = await entryState(paths.destination);
      const temp = await entryState(paths.temp);
      const destinationRevision =
        destination.kind === "file"
          ? destination.revision
          : destination.kind === "missing"
            ? undefined
            : "non_regular_entry";
      const tempRevision =
        temp.kind === "file"
          ? temp.revision
          : temp.kind === "missing"
            ? undefined
            : "non_regular_entry";
      if (destinationRevision === operation.intendedRevision) {
        finalize(
          coordinator,
          operation,
          destination.kind === "file" ? destination.updatedAt : undefined,
        );
        if (tempRevision === operation.intendedRevision) {
          await rm(paths.temp, { force: true });
        }
        report.finalized.push(operation.operationId);
        continue;
      }
      const destinationIsBase =
        destinationRevision === operation.baseRevision ||
        (destinationRevision === undefined && operation.kind !== "save");
      if (destinationIsBase && tempRevision === operation.intendedRevision) {
        try {
          if (operation.kind === "upload") {
            await commitAtomicTempNoReplace(paths.temp, paths.destination);
          } else {
            await renameAndSync(paths.temp, paths.destination);
          }
        } catch (error) {
          if (
            operation.kind === "upload" &&
            (["EEXIST", "ENOENT"].includes(
              (error as NodeJS.ErrnoException).code ?? "",
            ) ||
              error instanceof AtomicPathChangedError)
          ) {
            coordinator.ledger.markConflict(operation.operationId);
            report.conflicts.push(operation.operationId);
            continue;
          }
          throw error;
        }
        finalize(
          coordinator,
          operation,
          temp.kind === "file" ? temp.updatedAt : undefined,
        );
        report.retried.push(operation.operationId);
        continue;
      }
      if (destinationIsBase && tempRevision === undefined) {
        coordinator.ledger.markRolledBack(operation.operationId);
        report.rolledBack.push(operation.operationId);
        continue;
      }
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
    } catch (error) {
      if (
        !(error instanceof VaultError) &&
        !(error instanceof CopyEntryError)
      ) {
        throw error;
      }
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
    }
  }
  return report;
}
