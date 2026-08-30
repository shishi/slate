import { constants } from "node:fs";
import { open, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { VaultError } from "../domain/errors";
import { resolveWriteSafePath } from "../domain/path-policy";
import type { StoredOperation } from "../storage/ledger";
import {
  AtomicPathChangedError,
  CopyEntryError,
  commitAtomicTempNoReplace,
  directoryTreeRevision,
  hashOpenFile,
  renameAndSync,
  renameNoReplaceAndSync,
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
  | {
      kind: "file";
      revision: string;
      updatedAt: string;
      dev: number;
      ino: number;
    }
  | { kind: "directory"; dev: number; ino: number }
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
        revision: await hashOpenFile(handle),
        updatedAt: status.mtime.toISOString(),
        dev: status.dev,
        ino: status.ino,
      };
    }
    return status.isDirectory()
      ? { kind: "directory", dev: status.dev, ino: status.ino }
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
  operation: StoredOperation,
): boolean {
  const identity = sourceIdentity(operation);
  const identityMatches =
    !identity ||
    ((state.kind === "file" || state.kind === "directory") &&
      state.dev === identity.dev &&
      state.ino === identity.ino);
  return (
    identityMatches &&
    (operation.intendedRevision
      ? state.kind === "file" && state.revision === operation.intendedRevision
      : state.kind === "directory")
  );
}

function matchesSource(state: EntryState, operation: StoredOperation): boolean {
  const identity = sourceIdentity(operation);
  if (
    identity &&
    (state.kind === "missing" ||
      state.kind === "unsupported" ||
      state.dev !== identity.dev ||
      state.ino !== identity.ino)
  ) {
    return false;
  }
  if (operation.intendedRevision) {
    return (
      state.kind === "file" &&
      (state.revision === operation.baseRevision ||
        state.revision === operation.intendedRevision)
    );
  }
  return state.kind === "directory";
}

function sourceIdentity(
  operation: StoredOperation,
): { dev: number; ino: number } | undefined {
  const value = operation.payload.sourceIdentity;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const { dev, ino } = value as Record<string, unknown>;
  return typeof dev === "number" && typeof ino === "number"
    ? { dev, ino }
    : undefined;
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
  if (source.kind === "missing" && matchesIntended(destination, operation)) {
    finalize(
      coordinator,
      operation,
      destination.kind === "file" ? destination.updatedAt : undefined,
    );
    report.finalized.push(operation.operationId);
    return;
  }
  if (destination.kind === "missing" && matchesSource(source, operation)) {
    const identity = sourceIdentity(operation);
    if (!identity) {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
      return;
    }
    try {
      await renameNoReplaceAndSync(sourcePath, destinationPath, {
        expectedRevision: operation.intendedRevision,
        expectedSource: identity,
      });
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "EEXIST" ||
        error instanceof AtomicPathChangedError
      ) {
        coordinator.ledger.markConflict(operation.operationId);
        report.conflicts.push(operation.operationId);
        return;
      }
      throw error;
    }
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

type DuplicateDirectoryMetadata = {
  phase: "copy_pending" | "final_copy" | "final_ready";
  destinationOwned: boolean;
  treeRevision?: string;
};

function duplicateDirectoryMetadata(
  operation: StoredOperation,
): DuplicateDirectoryMetadata | undefined {
  if (operation.payload.duplicateDirectory !== true) return undefined;
  const phase = operation.payload.duplicatePhase;
  if (
    phase !== "copy_pending" &&
    phase !== "final_copy" &&
    phase !== "final_ready"
  ) {
    return undefined;
  }
  const treeRevision = operation.payload.duplicateTreeRevision;
  if (treeRevision !== undefined && typeof treeRevision !== "string") {
    return undefined;
  }
  return {
    phase,
    destinationOwned: operation.payload.destinationOwned === true,
    treeRevision,
  };
}

async function recoverDirectoryDuplicate(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  const metadata = duplicateDirectoryMetadata(operation);
  if (!metadata || !operation.destinationPath) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const destinationPath = await resolveVaultPath(
    coordinator.vaultRoot,
    operation.destinationPath,
  );
  const destination = await entryState(destinationPath);
  if (metadata.phase === "copy_pending") {
    if (destination.kind === "missing") {
      coordinator.ledger.markRolledBack(operation.operationId);
      report.rolledBack.push(operation.operationId);
    } else {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
    }
    return;
  }
  if (
    metadata.phase === "final_copy" ||
    !metadata.destinationOwned ||
    !metadata.treeRevision
  ) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const destinationMatches =
    destination.kind === "directory" &&
    (await directoryTreeRevision(destinationPath)) === metadata.treeRevision;
  if (destinationMatches) {
    finalize(coordinator, operation);
    report.finalized.push(operation.operationId);
    return;
  }
  coordinator.ledger.markConflict(operation.operationId);
  report.conflicts.push(operation.operationId);
}

async function entryMatchesRevision(
  state: EntryState,
  path: string,
  revision: string,
): Promise<boolean> {
  if (state.kind === "file") return state.revision === revision;
  return (
    state.kind === "directory" &&
    (await directoryTreeRevision(path)) === revision
  );
}

function entryMatchesIdentity(
  state: EntryState,
  identity: { dev: number; ino: number },
): boolean {
  return (
    (state.kind === "file" || state.kind === "directory") &&
    state.dev === identity.dev &&
    state.ino === identity.ino
  );
}

function markRecoveryConflict(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): void {
  coordinator.ledger.markConflict(operation.operationId);
  report.conflicts.push(operation.operationId);
}

async function recoverTrash(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  if (!operation.sourcePath || !operation.trashPath) {
    markRecoveryConflict(coordinator, operation, report);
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
  let [source, destination] = await Promise.all([
    entryState(sourcePath),
    entryState(destinationPath),
  ]);
  let phase = operation.payload.trashPhase;
  if (
    phase === "copy_ready" ||
    phase === "source_staged" ||
    phase === "purge_in_progress" ||
    phase === "source_removed"
  ) {
    const copiedRevision = operation.payload.copiedRevision;
    const destinationOwned = operation.payload.destinationOwned === true;
    const destinationMatches =
      typeof copiedRevision === "string" &&
      (await entryMatchesRevision(
        destination,
        destinationPath,
        copiedRevision,
      ));
    if (!destinationOwned || !destinationMatches) {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    const identity = sourceIdentity(operation);
    if (!identity) {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    if (phase === "source_removed") {
      if (entryMatchesIdentity(source, identity)) {
        markRecoveryConflict(coordinator, operation, report);
        return;
      }
      finalize(coordinator, operation);
      report.finalized.push(operation.operationId);
      return;
    }

    const tombstonePath = operation.payload.tombstonePath;
    if (typeof tombstonePath !== "string") {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    const tombstone = await resolveVaultPath(
      coordinator.vaultRoot,
      tombstonePath,
    );
    if (
      dirname(tombstone) !== dirname(sourcePath) ||
      !basename(tombstone).startsWith(".slate-tmp-trash-")
    ) {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    let tombstoneState = await entryState(tombstone);

    if (phase === "copy_ready") {
      if (source.kind === "missing") {
        if (!entryMatchesIdentity(tombstoneState, identity)) {
          markRecoveryConflict(coordinator, operation, report);
          return;
        }
        if (
          !(await entryMatchesRevision(
            tombstoneState,
            tombstone,
            copiedRevision,
          ))
        ) {
          try {
            await renameNoReplaceAndSync(tombstone, sourcePath, {
              expectedSource: identity,
            });
          } catch (error) {
            if (
              (error as NodeJS.ErrnoException).code !== "EEXIST" &&
              !(error instanceof AtomicPathChangedError)
            ) {
              throw error;
            }
          }
          markRecoveryConflict(coordinator, operation, report);
          return;
        }
      } else if (entryMatchesIdentity(source, identity)) {
        if (
          tombstoneState.kind !== "missing" ||
          !(await entryMatchesRevision(source, sourcePath, copiedRevision))
        ) {
          markRecoveryConflict(coordinator, operation, report);
          return;
        }
        await renameNoReplaceAndSync(sourcePath, tombstone, {
          expectedRevision: operation.intendedRevision,
          expectedSource: identity,
        });
        source = { kind: "missing" };
        tombstoneState = await entryState(tombstone);
      } else if (
        !entryMatchesIdentity(tombstoneState, identity) ||
        !(await entryMatchesRevision(tombstoneState, tombstone, copiedRevision))
      ) {
        markRecoveryConflict(coordinator, operation, report);
        return;
      }
      coordinator.ledger.updatePendingPayload(operation.operationId, {
        ...operation.payload,
        trashPhase: "source_staged",
      });
      phase = "source_staged";
    }

    if (entryMatchesIdentity(source, identity)) {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    if (phase === "source_staged") {
      if (tombstoneState.kind === "missing") {
        coordinator.ledger.updatePendingPayload(operation.operationId, {
          ...operation.payload,
          trashPhase: "source_removed",
        });
        finalize(coordinator, operation);
        report.finalized.push(operation.operationId);
        return;
      }
      if (!entryMatchesIdentity(tombstoneState, identity)) {
        markRecoveryConflict(coordinator, operation, report);
        return;
      }
      if (
        !(await entryMatchesRevision(tombstoneState, tombstone, copiedRevision))
      ) {
        if (source.kind === "missing") {
          try {
            await renameNoReplaceAndSync(tombstone, sourcePath, {
              expectedSource: identity,
            });
          } catch (error) {
            if (
              (error as NodeJS.ErrnoException).code !== "EEXIST" &&
              !(error instanceof AtomicPathChangedError)
            ) {
              throw error;
            }
          }
        }
        markRecoveryConflict(coordinator, operation, report);
        return;
      }
      coordinator.ledger.updatePendingPayload(operation.operationId, {
        ...operation.payload,
        trashPhase: "purge_in_progress",
      });
      phase = "purge_in_progress";
    }

    if (phase !== "purge_in_progress") {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    tombstoneState = await entryState(tombstone);
    if (
      tombstoneState.kind !== "missing" &&
      !entryMatchesIdentity(tombstoneState, identity)
    ) {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    if (tombstoneState.kind !== "missing") {
      await rm(tombstone, {
        recursive: tombstoneState.kind === "directory",
      });
      await syncDirectory(dirname(tombstone));
    }
    coordinator.ledger.updatePendingPayload(operation.operationId, {
      ...operation.payload,
      trashPhase: "source_removed",
    });
    finalize(coordinator, operation);
    report.finalized.push(operation.operationId);
    return;
  }
  if (phase !== "move_pending") {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  if (source.kind === "missing" && matchesIntended(destination, operation)) {
    finalize(coordinator, operation);
    report.finalized.push(operation.operationId);
    return;
  }
  const identity = sourceIdentity(operation);
  if (
    destination.kind !== "missing" ||
    !matchesSource(source, operation) ||
    !identity
  ) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  try {
    await renameNoReplaceAndSync(sourcePath, destinationPath, {
      expectedRevision: operation.intendedRevision,
      expectedSource: identity,
    });
  } catch (error) {
    if (
      ["EEXIST", "EXDEV"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      ) ||
      error instanceof AtomicPathChangedError
    ) {
      markRecoveryConflict(coordinator, operation, report);
      return;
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
      if (
        operation.kind === "duplicate" &&
        operation.payload.duplicateDirectory === true
      ) {
        await recoverDirectoryDuplicate(coordinator, operation, report);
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
        !(error instanceof CopyEntryError) &&
        !(error instanceof AtomicPathChangedError)
      ) {
        throw error;
      }
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
    }
  }
  return report;
}
