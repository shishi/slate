import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { VaultError } from "../domain/errors";
import {
  resolveVaultEntryPath,
  resolveWriteSafePath,
} from "../domain/path-policy";
import { readSymlinkEntry } from "../domain/symlink-entry";
import type { StoredOperation } from "../storage/ledger";
import { VaultReader } from "../vault/vault-reader";
import {
  AtomicPathChangedError,
  AtomicWriteCommittedError,
  CopyEntryError,
  commitAtomicTempNoReplace,
  directoryTreeRevision,
  hashOpenFile,
  recoverRetiredFile,
  renameNoReplaceAndSync,
  syncDirectory,
  trashDirectoryRevision,
  writeAtomicFile,
} from "./atomic-file";
import { parseStoredBatchDuplicate } from "./batch-duplicate-operation";
import { parseStoredBatchSave } from "./batch-save-operation";
import { parseStoredBatchUpload } from "./batch-upload-operation";
import type { ChangeCoordinator, ChangeResult } from "./change-coordinator";
import {
  completedBatchMoveRevisions,
  parseStagedLinkMove,
  parseStagedUndoMove,
  parseStoredBatchMove,
  parseStoredBatchUndo,
  type StagedLinkMove,
  type StagedLinkUpdate,
  type StagedUndoMove,
} from "./move-operation";
import { parseStoredOperationUndo } from "./operation-undo";
import { parseStoredBatchTrash } from "./trash-operation";

export type RecoveryReport = {
  finalized: string[];
  retried: string[];
  rolledBack: string[];
  conflicts: string[];
};

const EMPTY_DIRECTORY_TREE_REVISION = createHash("sha256")
  .update("[]")
  .digest("hex");

type EntryState =
  | { kind: "missing" }
  | {
      kind: "file" | "symlink";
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
    if ((await lstat(path)).isSymbolicLink()) {
      const entry = await readSymlinkEntry(path);
      return {
        kind: "symlink",
        revision: entry.revision,
        updatedAt: entry.updatedAt,
        dev: entry.dev,
        ino: entry.ino,
      };
    }
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      return { kind: "unsupported" };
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

function operationToken(operationId: string): string {
  return createHash("sha256").update(operationId).digest("hex").slice(0, 24);
}

async function removeOrphanedLinkData(
  coordinator: ChangeCoordinator,
): Promise<void> {
  const dataRoot = await statePath(coordinator.stateRoot, "operation-data");
  let dataStatus: Stats;
  try {
    dataStatus = await lstat(dataRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!dataStatus.isDirectory() || dataStatus.isSymbolicLink()) {
    throw new AtomicPathChangedError();
  }
  const operations = coordinator.ledger.listOperations();
  const trackedTokens = new Set(
    operations.map(({ operationId }) => operationToken(operationId)),
  );
  for (const operation of operations) {
    const files =
      parseStagedLinkMove(operation.payload.linkMove)?.files ??
      parseStagedUndoMove(operation.payload.undoMove)?.files ??
      [];
    for (const file of files) {
      for (const path of [file.beforeStatePath, file.afterStatePath]) {
        const token = /^operation-data\/([0-9a-f]{24})\//.exec(path)?.[1];
        if (token) trackedTokens.add(token);
      }
    }
  }
  let removed = false;
  for (const entry of await readdir(dataRoot, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      !/^[0-9a-f]{24}$/.test(entry.name) ||
      trackedTokens.has(entry.name)
    ) {
      continue;
    }
    const orphan = await statePath(
      coordinator.stateRoot,
      `operation-data/${entry.name}`,
    );
    await rm(orphan, { recursive: true, force: true });
    removed = true;
  }
  if (removed) await syncDirectory(dataRoot);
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
  const stored =
    operation.payload?.result ??
    parseStagedUndoMove(operation.payload.undoMove)?.result;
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

function aggregateChildResults(
  base: Record<string, unknown>,
  children: Array<StoredOperation | undefined>,
): Record<string, unknown> {
  const warnings = new Set<string>();
  const updatedLinks = new Map<string, string>();
  const collect = (result: Record<string, unknown> | undefined) => {
    if (!result) return;
    if (Array.isArray(result.warnings)) {
      for (const warning of result.warnings) {
        if (typeof warning === "string") warnings.add(warning);
      }
    }
    if (Array.isArray(result.updatedLinks)) {
      for (const value of result.updatedLinks) {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          continue;
        }
        const { path, revision } = value as Record<string, unknown>;
        if (typeof path === "string" && typeof revision === "string") {
          updatedLinks.set(path, revision);
        }
      }
    }
  };
  collect(base);
  for (const child of children) collect(child?.result);
  return {
    ...base,
    warnings: [...warnings],
    updatedLinks: [...updatedLinks]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([path, revision]) => ({ path, revision })),
  };
}

function remapResultUpdatedLinks(
  result: Record<string, unknown>,
  moves: Array<{ sourcePath: string; destinationPath: string }>,
): Record<string, unknown> {
  if (!Array.isArray(result.updatedLinks)) return result;
  return {
    ...result,
    updatedLinks: result.updatedLinks.map((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return value;
      }
      const link = value as Record<string, unknown>;
      if (typeof link.path !== "string") return value;
      return {
        ...link,
        path: moves.reduce(
          (path, move) =>
            recoveryMovedPath(path, move.sourcePath, move.destinationPath),
          link.path,
        ),
      };
    }),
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
    ((state.kind === "file" ||
      state.kind === "symlink" ||
      state.kind === "directory") &&
      state.dev === identity.dev &&
      state.ino === identity.ino);
  return (
    identityMatches &&
    (operation.intendedRevision
      ? (state.kind === "file" || state.kind === "symlink") &&
        state.revision === operation.intendedRevision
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
      (state.kind === "file" || state.kind === "symlink") &&
      (state.revision === operation.baseRevision ||
        state.revision === operation.intendedRevision)
    );
  }
  return state.kind === "directory";
}

function sourceIdentity(
  operation: StoredOperation,
): { dev: number; ino: number } | undefined {
  const value =
    operation.payload.sourceIdentity ??
    parseStagedUndoMove(operation.payload.undoMove)?.sourceIdentity;
  return parseIdentity(value);
}

function payloadIdentity(
  operation: StoredOperation,
  key: string,
): { dev: number; ino: number } | undefined {
  return parseIdentity(operation.payload[key]);
}

function parseIdentity(
  value: unknown,
): { dev: number; ino: number } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const { dev, ino } = value as Record<string, unknown>;
  return typeof dev === "number" && typeof ino === "number"
    ? { dev, ino }
    : undefined;
}

function stagedLinkMove(
  operation: StoredOperation,
): StagedLinkMove | undefined {
  return parseStagedLinkMove(operation.payload.linkMove);
}

function stagedUndoMove(
  operation: StoredOperation,
): StagedUndoMove | undefined {
  return parseStagedUndoMove(operation.payload.undoMove);
}

async function stagedBytes(
  path: string,
  revision: string,
): Promise<Uint8Array> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if ((await hashOpenFile(handle)) !== revision) {
      throw new AtomicPathChangedError();
    }
    return new Uint8Array(await handle.readFile());
  } finally {
    await handle.close();
  }
}

async function removeExpectedAtomicTemp(
  destination: string,
  tempName: string,
  expectedRevision: string,
): Promise<void> {
  const temp = join(dirname(destination), tempName);
  const state = await entryState(temp);
  if (state.kind === "missing") return;
  if (state.kind !== "file" || state.revision !== expectedRevision) {
    throw new AtomicPathChangedError();
  }
  await rm(temp);
  await syncDirectory(dirname(temp));
}

async function removeAllowedAtomicTemp(
  destination: string,
  tempName: string,
  allowedRevisions: readonly string[],
): Promise<void> {
  const temp = join(dirname(destination), tempName);
  const state = await entryState(temp);
  if (state.kind === "missing") return;
  if (state.kind !== "file" || !allowedRevisions.includes(state.revision)) {
    throw new AtomicPathChangedError();
  }
  await rm(temp);
  await syncDirectory(dirname(temp));
}

function recoveryMovedPath(
  path: string,
  sourcePath: string,
  destinationPath: string,
): string {
  return path === sourcePath || path.startsWith(`${sourcePath}/`)
    ? `${destinationPath}${path.slice(sourcePath.length)}`
    : path;
}

async function recoveryMoveSnapshotMatches(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  metadata: StagedLinkMove,
  moved: boolean,
): Promise<boolean> {
  if (!metadata.entrySnapshot || !metadata.markdownSnapshot) return true;
  if (!operation.sourcePath || !operation.destinationPath) return false;
  const sourcePath = operation.sourcePath;
  const destinationPath = operation.destinationPath;
  const compare = (
    left: readonly [string, string],
    right: readonly [string, string],
  ) => left[1].localeCompare(right[1]) || left[0].localeCompare(right[0]);
  const currentEntries = (
    await new VaultReader(coordinator.vaultRoot).listTree()
  )
    .map((entry) => [entry.type, entry.path] as const)
    .sort(compare);
  const expectedEntries = metadata.entrySnapshot
    .map(
      ([type, path]) =>
        [
          type,
          moved ? recoveryMovedPath(path, sourcePath, destinationPath) : path,
        ] as const,
    )
    .sort(compare);
  if (JSON.stringify(currentEntries) !== JSON.stringify(expectedEntries)) {
    return false;
  }
  for (const [path, revision] of metadata.markdownSnapshot) {
    const currentPath = moved
      ? recoveryMovedPath(path, sourcePath, destinationPath)
      : path;
    const current = await entryState(
      await resolveVaultPath(coordinator.vaultRoot, currentPath),
    );
    if (current.kind !== "file") return false;
    const staged = metadata.files.find((file) => file.path === path);
    const allowed =
      moved && staged
        ? [staged.beforeRevision, staged.afterRevision]
        : [revision];
    if (!allowed.includes(current.revision)) return false;
  }
  return true;
}

async function recoverPendingMoveRollback(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  metadata: StagedLinkMove,
  sourcePath: string,
  destinationPath: string,
  report: RecoveryReport,
): Promise<void> {
  const identity = sourceIdentity(operation);
  if (!identity) throw new AtomicPathChangedError();
  const [source, destination] = await Promise.all([
    entryState(sourcePath),
    entryState(destinationPath),
  ]);
  const movedSourceLink = metadata.files.find(
    (file) => file.movedPath === operation.destinationPath,
  );
  const restoredSourceLink = metadata.files.find(
    (file) => file.path === operation.sourcePath,
  );
  const moveStillCommitted =
    source.kind === "missing" &&
    (matchesIdentity(destination, identity) ||
      (destination.kind === "file" &&
        movedSourceLink !== undefined &&
        [
          movedSourceLink.beforeRevision,
          movedSourceLink.afterRevision,
        ].includes(destination.revision)));
  const moveAlreadyReversed =
    destination.kind === "missing" &&
    (matchesIdentity(source, identity) ||
      (source.kind === "file" &&
        restoredSourceLink !== undefined &&
        [
          restoredSourceLink.beforeRevision,
          restoredSourceLink.afterRevision,
        ].includes(source.revision)));
  if (!moveStillCommitted && !moveAlreadyReversed) {
    throw new AtomicPathChangedError();
  }

  const token = createHash("sha256")
    .update(operation.operationId)
    .digest("hex")
    .slice(0, 24);
  for (const [index, file] of metadata.files.entries()) {
    const path = moveStillCommitted ? file.movedPath : file.path;
    const absolute = await resolveVaultPath(coordinator.vaultRoot, path);
    const current = await entryState(absolute);
    if (current.kind !== "file") throw new AtomicPathChangedError();
    if (current.revision === file.afterRevision) {
      const beforePath = await statePath(
        coordinator.stateRoot,
        file.beforeStatePath,
      );
      const beforeBytes = await stagedBytes(beforePath, file.beforeRevision);
      try {
        await writeAtomicFile(
          absolute,
          join(
            dirname(absolute),
            `.slate-tmp-recover-rollback-${token}-${index}`,
          ),
          beforeBytes,
          {
            expectedRevision: file.afterRevision,
            onDestinationReplaced: () =>
              coordinator.passLinkDestinationReplacedBarrier(
                "move",
                index,
                true,
              ),
          },
        );
      } catch (error) {
        if (!(error instanceof AtomicWriteCommittedError)) throw error;
        await syncDirectory(dirname(absolute));
      }
    } else if (current.revision !== file.beforeRevision) {
      throw new AtomicPathChangedError();
    }
  }

  if (moveStillCommitted) {
    const movedStatus = await lstat(destinationPath);
    await renameNoReplaceAndSync(destinationPath, sourcePath, {
      expectedSource: { dev: movedStatus.dev, ino: movedStatus.ino },
    });
  }

  for (const [index, file] of metadata.files.entries()) {
    const absolute = await resolveVaultPath(coordinator.vaultRoot, file.path);
    const allowed = [file.beforeRevision, file.afterRevision];
    for (const name of [
      `.slate-tmp-${token}-link-${index}`,
      `.slate-tmp-recover-${token}-${index}`,
      `.slate-tmp-${token}-link-rollback-${index}`,
      `.slate-tmp-recover-rollback-${token}-${index}`,
    ]) {
      await removeAllowedAtomicTemp(absolute, name, allowed);
    }
  }
  coordinator.ledger.markRolledBack(operation.operationId);
  report.rolledBack.push(operation.operationId);
}

async function continueRecoveredMoveAsRollback(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  metadata: StagedLinkMove,
  sourcePath: string,
  destinationPath: string,
  report: RecoveryReport,
): Promise<void> {
  const rollbackMetadata: StagedLinkMove = {
    ...metadata,
    phase: "rollback_pending",
  };
  coordinator.ledger.updatePendingPayload(operation.operationId, {
    ...operation.payload,
    linkMove: {
      ...(operation.payload.linkMove as Record<string, unknown>),
      phase: "rollback_pending",
    },
  });
  try {
    await recoverPendingMoveRollback(
      coordinator,
      operation,
      rollbackMetadata,
      sourcePath,
      destinationPath,
      report,
    );
  } catch {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
  }
}

async function recoverPendingUndoRollback(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  metadata: StagedUndoMove,
  sourcePath: string,
  destinationPath: string,
  report: RecoveryReport,
): Promise<void> {
  const [source, destination] = await Promise.all([
    entryState(sourcePath),
    entryState(destinationPath),
  ]);
  const undoneSourceLink = metadata.files.find(
    (file) => file.path === operation.destinationPath,
  );
  const restoredMovedSourceLink = metadata.files.find(
    (file) => file.movedPath === operation.sourcePath,
  );
  const undoStillCommitted =
    source.kind === "missing" &&
    (matchesIdentity(destination, metadata.sourceIdentity) ||
      (destination.kind === "file" &&
        undoneSourceLink !== undefined &&
        [
          undoneSourceLink.beforeRevision,
          undoneSourceLink.afterRevision,
        ].includes(destination.revision)));
  const undoAlreadyReversed =
    destination.kind === "missing" &&
    (matchesIdentity(source, metadata.sourceIdentity) ||
      (source.kind === "file" &&
        restoredMovedSourceLink !== undefined &&
        [
          restoredMovedSourceLink.beforeRevision,
          restoredMovedSourceLink.afterRevision,
        ].includes(source.revision)));
  if (!undoStillCommitted && !undoAlreadyReversed) {
    throw new AtomicPathChangedError();
  }

  const token = createHash("sha256")
    .update(operation.operationId)
    .digest("hex")
    .slice(0, 24);
  for (const [index, file] of metadata.files.entries()) {
    const path = undoStillCommitted ? file.path : file.movedPath;
    const absolute = await resolveVaultPath(coordinator.vaultRoot, path);
    const current = await entryState(absolute);
    if (current.kind !== "file") throw new AtomicPathChangedError();
    if (current.revision === file.beforeRevision) {
      const afterPath = await statePath(
        coordinator.stateRoot,
        file.afterStatePath,
      );
      const afterBytes = await stagedBytes(afterPath, file.afterRevision);
      try {
        await writeAtomicFile(
          absolute,
          join(
            dirname(absolute),
            `.slate-tmp-recover-rollback-${token}-${index}`,
          ),
          afterBytes,
          {
            expectedRevision: file.beforeRevision,
            onDestinationReplaced: () =>
              coordinator.passLinkDestinationReplacedBarrier(
                "undo",
                index,
                true,
              ),
          },
        );
      } catch (error) {
        if (!(error instanceof AtomicWriteCommittedError)) throw error;
        await syncDirectory(dirname(absolute));
      }
    } else if (current.revision !== file.afterRevision) {
      throw new AtomicPathChangedError();
    }
  }

  if (undoStillCommitted) {
    const movedStatus = await lstat(destinationPath);
    await renameNoReplaceAndSync(destinationPath, sourcePath, {
      expectedSource: { dev: movedStatus.dev, ino: movedStatus.ino },
    });
  }

  for (const [index, file] of metadata.files.entries()) {
    const absolute = await resolveVaultPath(
      coordinator.vaultRoot,
      file.movedPath,
    );
    const allowed = [file.beforeRevision, file.afterRevision];
    for (const name of [
      `.slate-tmp-${token}-undo-${index}`,
      `.slate-tmp-recover-${token}-${index}`,
      `.slate-tmp-${token}-undo-rollback-${index}`,
      `.slate-tmp-recover-rollback-${token}-${index}`,
    ]) {
      await removeAllowedAtomicTemp(absolute, name, allowed);
    }
  }
  coordinator.ledger.markRolledBack(operation.operationId);
  report.rolledBack.push(operation.operationId);
}

async function continueRecoveredUndoAsRollback(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  metadata: StagedUndoMove,
  sourcePath: string,
  destinationPath: string,
  report: RecoveryReport,
): Promise<void> {
  const rollbackMetadata: StagedUndoMove = {
    ...metadata,
    phase: "rollback_pending",
  };
  coordinator.ledger.updatePendingPayload(operation.operationId, {
    ...operation.payload,
    undoMove: {
      ...(operation.payload.undoMove as Record<string, unknown>),
      phase: "rollback_pending",
    },
  });
  try {
    await recoverPendingUndoRollback(
      coordinator,
      operation,
      rollbackMetadata,
      sourcePath,
      destinationPath,
      report,
    );
  } catch {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
  }
}

async function recoverStagedLinkMove(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  metadata: StagedLinkMove,
  report: RecoveryReport,
): Promise<void> {
  if (!operation.sourcePath || !operation.destinationPath) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const sourcePath = await resolveVaultEntryPath(
    coordinator.vaultRoot,
    operation.sourcePath,
  );
  const destinationPath = await resolveVaultEntryPath(
    coordinator.vaultRoot,
    operation.destinationPath,
  );
  let [source, destination] = await Promise.all([
    entryState(sourcePath),
    entryState(destinationPath),
  ]);
  if (metadata.phase === "rollback_pending") {
    try {
      await recoverPendingMoveRollback(
        coordinator,
        operation,
        metadata,
        sourcePath,
        destinationPath,
        report,
      );
    } catch {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
    }
    return;
  }
  const destinationLink = metadata.files.find(
    (file) => file.movedPath === operation.destinationPath,
  );
  const destinationIsMovedSource =
    source.kind === "missing" &&
    (matchesIntended(destination, operation) ||
      Boolean(
        destinationLink &&
          destination.kind === "file" &&
          destination.revision === destinationLink.afterRevision,
      ));
  let retried = false;
  if (!destinationIsMovedSource) {
    if (destination.kind !== "missing" || !matchesSource(source, operation)) {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
      return;
    }
  }
  if (
    !(await recoveryMoveSnapshotMatches(
      coordinator,
      operation,
      metadata,
      destinationIsMovedSource,
    ))
  ) {
    await continueRecoveredMoveAsRollback(
      coordinator,
      operation,
      metadata,
      sourcePath,
      destinationPath,
      report,
    );
    return;
  }
  if (!destinationIsMovedSource) {
    if (
      source.kind === "directory" &&
      (!metadata.sourceRevision ||
        (await directoryTreeRevision(sourcePath, true)) !==
          metadata.sourceRevision)
    ) {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
      return;
    }
  }

  const validated: Array<{
    index: number;
    file: StagedLinkUpdate;
    absolute: string;
    beforeBytes: Uint8Array;
    afterBytes: Uint8Array;
    needsWrite: boolean;
  }> = [];
  try {
    for (const [index, file] of metadata.files.entries()) {
      const currentAbsolute = await resolveVaultPath(
        coordinator.vaultRoot,
        destinationIsMovedSource ? file.movedPath : file.path,
      );
      const absolute = await resolveVaultPath(
        coordinator.vaultRoot,
        file.movedPath,
      );
      const beforePath = await statePath(
        coordinator.stateRoot,
        file.beforeStatePath,
      );
      const afterPath = await statePath(
        coordinator.stateRoot,
        file.afterStatePath,
      );
      const [current, beforeBytes, afterBytes] = await Promise.all([
        entryState(currentAbsolute),
        stagedBytes(beforePath, file.beforeRevision),
        stagedBytes(afterPath, file.afterRevision),
      ]);
      if (
        current.kind !== "file" ||
        (destinationIsMovedSource
          ? current.revision !== file.beforeRevision &&
            current.revision !== file.afterRevision
          : current.revision !== file.beforeRevision)
      ) {
        throw new AtomicPathChangedError();
      }
      validated.push({
        index,
        file,
        absolute,
        beforeBytes,
        afterBytes,
        needsWrite: current.revision === file.beforeRevision,
      });
    }
  } catch {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }

  if (!destinationIsMovedSource) {
    const identity = sourceIdentity(operation);
    if (!identity) {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
      return;
    }
    try {
      await renameNoReplaceAndSync(sourcePath, destinationPath, {
        expectedRevision: operation.intendedRevision,
        treeRevision: (path) => directoryTreeRevision(path, true),
        expectedTreeRevision:
          source.kind === "directory" ? metadata.sourceRevision : undefined,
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
    retried = true;
    [source, destination] = await Promise.all([
      entryState(sourcePath),
      entryState(destinationPath),
    ]);
  }

  const token = createHash("sha256")
    .update(operation.operationId)
    .digest("hex")
    .slice(0, 24);
  const written: typeof validated = [];
  try {
    for (const [index, item] of validated.entries()) {
      if (!item.needsWrite) continue;
      await coordinator.passRecoveryLinkWriteBarrier("move", index);
      const current = await entryState(item.absolute);
      if (
        current.kind !== "file" ||
        current.revision !== item.file.beforeRevision
      ) {
        throw new AtomicPathChangedError();
      }
      try {
        await writeAtomicFile(
          item.absolute,
          join(dirname(item.absolute), `.slate-tmp-recover-${token}-${index}`),
          item.afterBytes,
          {
            expectedRevision: item.file.beforeRevision,
            onDestinationReplaced: () =>
              coordinator.passLinkDestinationReplacedBarrier(
                "move",
                index,
                true,
              ),
          },
        );
      } catch (error) {
        if (error instanceof AtomicWriteCommittedError) written.push(item);
        throw error;
      }
      written.push(item);
      retried = true;
    }
  } catch {
    await continueRecoveredMoveAsRollback(
      coordinator,
      operation,
      metadata,
      sourcePath,
      destinationPath,
      report,
    );
    return;
  }

  if (
    !(await recoveryMoveSnapshotMatches(coordinator, operation, metadata, true))
  ) {
    await continueRecoveredMoveAsRollback(
      coordinator,
      operation,
      metadata,
      sourcePath,
      destinationPath,
      report,
    );
    return;
  }

  const result = resultFor(operation);
  const warnings = new Set(result.warnings);
  const revisions = new Map<
    string,
    {
      path: string;
      revision: string;
      actor: string;
      client: string;
      observedAt: string;
    }
  >();
  if (operation.intendedRevision) {
    revisions.set(operation.destinationPath, {
      path: operation.destinationPath,
      revision: destinationLink?.afterRevision ?? operation.intendedRevision,
      actor: operation.actor,
      client: operation.client,
      observedAt: operation.observedAt,
    });
  }
  for (const file of metadata.files) {
    if (file.warning) warnings.add(file.warning);
    revisions.set(file.movedPath, {
      path: file.movedPath,
      revision: file.afterRevision,
      actor: operation.actor,
      client: operation.client,
      observedAt: operation.observedAt,
    });
  }
  result.warnings = [...warnings];
  result.updatedLinks = metadata.files.map((file) => ({
    path: file.movedPath,
    revision: file.afterRevision,
  }));
  if (destinationLink) result.revision = destinationLink.afterRevision;
  const completedDestination = await entryState(destinationPath);
  const completedSourceRevision =
    completedDestination.kind === "file" ||
    completedDestination.kind === "symlink"
      ? completedDestination.revision
      : completedDestination.kind === "directory"
        ? await directoryTreeRevision(destinationPath, true)
        : undefined;
  if (!completedSourceRevision) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  for (const item of validated) {
    const { index } = item;
    await removeExpectedAtomicTemp(
      item.absolute,
      `.slate-tmp-${token}-link-${index}`,
      item.file.beforeRevision,
    );
    await removeExpectedAtomicTemp(
      item.absolute,
      `.slate-tmp-recover-${token}-${index}`,
      item.file.beforeRevision,
    );
    await removeExpectedAtomicTemp(
      item.absolute,
      `.slate-tmp-${token}-link-rollback-${index}`,
      item.file.afterRevision,
    );
    await removeExpectedAtomicTemp(
      item.absolute,
      `.slate-tmp-recover-rollback-${token}-${index}`,
      item.file.afterRevision,
    );
  }
  const rawLinkMove = operation.payload.linkMove as Record<string, unknown>;
  coordinator.ledger.updatePendingPayload(operation.operationId, {
    ...operation.payload,
    result,
    linkMove: {
      ...rawLinkMove,
      phase: "links_complete",
      completedSourceRevision,
    },
  });
  await coordinator.completePublishedEntry(
    operation,
    result,
    operation.observedAt,
    [...revisions.values()],
    completedSourceRevision,
  );
  (retried ? report.retried : report.finalized).push(operation.operationId);
}

function matchesIdentity(
  state: EntryState,
  identity: { dev: number; ino: number },
): boolean {
  return (
    (state.kind === "file" ||
      state.kind === "symlink" ||
      state.kind === "directory") &&
    state.dev === identity.dev &&
    state.ino === identity.ino
  );
}

async function recoverUndo(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  const metadata = stagedUndoMove(operation);
  if (!metadata || !operation.sourcePath || !operation.destinationPath) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const sourcePath = await resolveVaultEntryPath(
    coordinator.vaultRoot,
    operation.sourcePath,
  );
  const destinationPath = await resolveVaultEntryPath(
    coordinator.vaultRoot,
    operation.destinationPath,
  );
  if (metadata.phase === "rollback_pending") {
    try {
      await recoverPendingUndoRollback(
        coordinator,
        operation,
        metadata,
        sourcePath,
        destinationPath,
        report,
      );
    } catch {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
    }
    return;
  }
  let [source, destination] = await Promise.all([
    entryState(sourcePath),
    entryState(destinationPath),
  ]);
  let retried = false;
  const destinationRevision =
    destination.kind === "file" ? destination.revision : undefined;
  const reverseMoveCommitted =
    source.kind === "missing" &&
    (matchesIdentity(destination, metadata.sourceIdentity) ||
      (destination.kind === "file" &&
        metadata.files.some(
          (file) =>
            file.path === operation.destinationPath &&
            destinationRevision === file.beforeRevision,
        )));
  if (!reverseMoveCommitted) {
    const sourceRevisionMatches =
      source.kind === "file" || source.kind === "symlink"
        ? source.revision === metadata.completedSourceRevision
        : source.kind === "directory"
          ? (await directoryTreeRevision(sourcePath, true)) ===
            metadata.completedSourceRevision
          : false;
    if (
      destination.kind !== "missing" ||
      !matchesIdentity(source, metadata.sourceIdentity) ||
      !sourceRevisionMatches
    ) {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
      return;
    }
  }

  const validated: Array<{
    index: number;
    file: StagedLinkUpdate;
    absolute: string;
    beforeBytes: Uint8Array;
    afterBytes: Uint8Array;
    needsWrite: boolean;
  }> = [];
  try {
    for (const [index, file] of metadata.files.entries()) {
      const currentAbsolute = await resolveVaultPath(
        coordinator.vaultRoot,
        reverseMoveCommitted ? file.path : file.movedPath,
      );
      const absolute = await resolveVaultPath(coordinator.vaultRoot, file.path);
      const beforePath = await statePath(
        coordinator.stateRoot,
        file.beforeStatePath,
      );
      const afterPath = await statePath(
        coordinator.stateRoot,
        file.afterStatePath,
      );
      const [current, beforeBytes, afterBytes] = await Promise.all([
        entryState(currentAbsolute),
        stagedBytes(beforePath, file.beforeRevision),
        stagedBytes(afterPath, file.afterRevision),
      ]);
      if (
        current.kind !== "file" ||
        (reverseMoveCommitted
          ? current.revision !== file.afterRevision &&
            current.revision !== file.beforeRevision
          : current.revision !== file.afterRevision)
      ) {
        throw new AtomicPathChangedError();
      }
      validated.push({
        index,
        file,
        absolute,
        beforeBytes,
        afterBytes,
        needsWrite: current.revision === file.afterRevision,
      });
    }
  } catch {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }

  if (!reverseMoveCommitted) {
    try {
      await renameNoReplaceAndSync(sourcePath, destinationPath, {
        expectedRevision:
          source.kind === "file" || source.kind === "symlink"
            ? metadata.completedSourceRevision
            : undefined,
        treeRevision: (path) => directoryTreeRevision(path, true),
        expectedTreeRevision:
          source.kind === "directory"
            ? metadata.completedSourceRevision
            : undefined,
        expectedSource: metadata.sourceIdentity,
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
    retried = true;
    [source, destination] = await Promise.all([
      entryState(sourcePath),
      entryState(destinationPath),
    ]);
  }
  const restoredSource = metadata.files.find(
    (file) => file.path === operation.destinationPath,
  );
  if (
    source.kind !== "missing" ||
    (!matchesIdentity(destination, metadata.sourceIdentity) &&
      !(
        restoredSource &&
        destination.kind === "file" &&
        destination.revision === restoredSource.beforeRevision
      ))
  ) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }

  const token = createHash("sha256")
    .update(operation.operationId)
    .digest("hex")
    .slice(0, 24);
  const written: typeof validated = [];
  try {
    for (const [index, item] of validated.entries()) {
      if (!item.needsWrite) continue;
      await coordinator.passRecoveryLinkWriteBarrier("undo", index);
      const current = await entryState(item.absolute);
      if (
        current.kind !== "file" ||
        current.revision !== item.file.afterRevision
      ) {
        throw new AtomicPathChangedError();
      }
      try {
        await writeAtomicFile(
          item.absolute,
          join(dirname(item.absolute), `.slate-tmp-recover-${token}-${index}`),
          item.beforeBytes,
          {
            expectedRevision: item.file.afterRevision,
            onDestinationReplaced: () =>
              coordinator.passLinkDestinationReplacedBarrier(
                "undo",
                index,
                true,
              ),
          },
        );
      } catch (error) {
        if (error instanceof AtomicWriteCommittedError) written.push(item);
        throw error;
      }
      written.push(item);
      retried = true;
    }
  } catch {
    await continueRecoveredUndoAsRollback(
      coordinator,
      operation,
      metadata,
      sourcePath,
      destinationPath,
      report,
    );
    return;
  }

  for (const item of validated) {
    const { index } = item;
    await removeExpectedAtomicTemp(
      item.absolute,
      `.slate-tmp-${token}-undo-${index}`,
      item.file.afterRevision,
    );
    await removeExpectedAtomicTemp(
      item.absolute,
      `.slate-tmp-recover-${token}-${index}`,
      item.file.afterRevision,
    );
    await removeExpectedAtomicTemp(
      item.absolute,
      `.slate-tmp-${token}-undo-rollback-${index}`,
      item.file.beforeRevision,
    );
    await removeExpectedAtomicTemp(
      item.absolute,
      `.slate-tmp-recover-rollback-${token}-${index}`,
      item.file.beforeRevision,
    );
  }

  const result = resultFor(operation);
  result.updatedLinks = metadata.files.map((file) => ({
    path: file.path,
    revision: file.beforeRevision,
  }));
  const revisions = new Map<
    string,
    {
      path: string;
      revision: string;
      actor: string;
      client: string;
      observedAt: string;
    }
  >();
  if (operation.intendedRevision) {
    revisions.set(operation.destinationPath, {
      path: operation.destinationPath,
      revision: operation.intendedRevision,
      actor: operation.actor,
      client: operation.client,
      observedAt: operation.observedAt,
    });
  }
  for (const file of metadata.files) {
    revisions.set(file.path, {
      path: file.path,
      revision: file.beforeRevision,
      actor: operation.actor,
      client: operation.client,
      observedAt: operation.observedAt,
    });
  }
  const rawUndoMove = operation.payload.undoMove as Record<string, unknown>;
  coordinator.ledger.updatePendingPayload(operation.operationId, {
    ...operation.payload,
    undoMove: { ...rawUndoMove, phase: "links_complete" },
  });
  await coordinator.completePublishedEntry(
    operation,
    result,
    operation.observedAt,
    [...revisions.values()],
  );
  (retried ? report.retried : report.finalized).push(operation.operationId);
}

async function recoverOperationUndo(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  const metadata = parseStoredOperationUndo(operation.payload.operationUndo);
  if (!metadata) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  let inverse = coordinator.ledger.getOperation(metadata.inverseOperationId);
  if (!inverse) {
    try {
      if (
        metadata.inverseKind === "trash" &&
        operation.sourcePath &&
        operation.baseRevision
      ) {
        await coordinator.trashOwnedEntry(
          {
            operationId: metadata.inverseOperationId,
            actor: operation.actor,
            client: operation.client,
            path: operation.sourcePath,
            baseRevision: operation.baseRevision,
          },
          operation.operationId,
        );
      } else if (
        metadata.inverseKind === "restore" &&
        operation.destinationPath &&
        operation.baseRevision
      ) {
        const target = coordinator.ledger.getOperation(
          metadata.targetOperationId,
        );
        const trashId = target?.result?.trashId;
        if (typeof trashId !== "string") throw new Error("missing_trash_id");
        await coordinator.restoreOwnedTrash(
          {
            operationId: metadata.inverseOperationId,
            actor: operation.actor,
            client: operation.client,
            trashId,
            baseRevision: operation.baseRevision,
            destinationPath: operation.destinationPath,
          },
          operation.operationId,
        );
      } else {
        throw new Error("invalid_operation_undo");
      }
      inverse = coordinator.ledger.getOperation(metadata.inverseOperationId);
    } catch {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
      return;
    }
  }
  if (inverse?.state === "rolled_back") {
    coordinator.ledger.markRolledBack(operation.operationId);
    report.rolledBack.push(operation.operationId);
    return;
  }
  if (inverse?.state !== "completed" || !inverse.result) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const result = {
    ...metadata.result,
    operationId: operation.operationId,
    kind: "undo",
    undoneOperationId: metadata.targetOperationId,
    replayed: false,
    warnings: Array.isArray(inverse.result.warnings)
      ? inverse.result.warnings
      : [],
    ...(metadata.inverseKind === "trash"
      ? {
          trashId: inverse.result.trashId,
          originalPath: inverse.result.originalPath,
          revision: inverse.result.revision,
          updatedAt: inverse.result.updatedAt,
        }
      : {
          destinationPath: inverse.result.destinationPath,
          revision: inverse.result.revision,
          updatedAt: inverse.result.updatedAt,
        }),
  };
  coordinator.ledger.updatePendingPayload(operation.operationId, {
    ...operation.payload,
    operationUndo: {
      ...metadata,
      version: 1,
      phase: "inverse_complete",
      result,
    },
  });
  coordinator.ledger.complete(operation.operationId, result);
  report.finalized.push(operation.operationId);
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
    const revision = await directoryTreeRevision(destination);
    if (revision !== EMPTY_DIRECTORY_TREE_REVISION) {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
      return;
    }
    const result = {
      ...resultFor(operation),
      revision,
    };
    coordinator.ledger.updatePendingPayload(operation.operationId, {
      ...operation.payload,
      result,
    });
    coordinator.ledger.complete(operation.operationId, result);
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
  const linkMove = stagedLinkMove(operation);
  if (linkMove) {
    await recoverStagedLinkMove(coordinator, operation, linkMove, report);
    return;
  }
  if (!operation.sourcePath) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const destinationPath = operation.destinationPath
    ? await resolveVaultEntryPath(
        coordinator.vaultRoot,
        operation.destinationPath,
      )
    : undefined;
  if (!destinationPath) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const sourcePath = await resolveVaultEntryPath(
    coordinator.vaultRoot,
    operation.sourcePath,
  );
  const [source, destination] = await Promise.all([
    entryState(sourcePath),
    entryState(destinationPath),
  ]);
  if (source.kind === "missing" && matchesIntended(destination, operation)) {
    await coordinator.completePublishedEntry(
      operation,
      {
        ...resultFor(operation),
        ...(destination.kind === "file"
          ? { updatedAt: destination.updatedAt }
          : {}),
      },
      operation.observedAt,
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
    await coordinator.completePublishedEntry(
      operation,
      {
        ...resultFor(operation),
        ...(source.kind === "file" || source.kind === "symlink"
          ? { updatedAt: source.updatedAt }
          : {}),
      },
      operation.observedAt,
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
  if (
    operation.payload.duplicateDirectory !== true &&
    operation.payload.duplicateByCopy !== true
  )
    return undefined;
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
  const destinationPath = await resolveVaultEntryPath(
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
  const destinationMatches = await entryMatchesRevision(
    destination,
    destinationPath,
    metadata.treeRevision,
  );
  if (destinationMatches) {
    await coordinator.completePublishedEntry(
      operation,
      resultFor(operation),
      operation.observedAt,
      [],
      metadata.treeRevision,
    );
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
  if (state.kind === "file" || state.kind === "symlink")
    return state.revision === revision;
  return (
    state.kind === "directory" &&
    (await directoryTreeRevision(path, true)) === revision
  );
}

async function entryMatchesPurgeRevision(
  operation: StoredOperation,
  state: EntryState,
  path: string,
): Promise<boolean> {
  if (!operation.intendedRevision) return false;
  if (
    operation.payload.purgeRevisionScheme === "trash-tree-v1" &&
    state.kind === "directory"
  ) {
    return (
      (await trashDirectoryRevision(path)).revision ===
      operation.intendedRevision
    );
  }
  return entryMatchesRevision(state, path, operation.intendedRevision);
}

async function trashEntryMatches(
  operation: StoredOperation,
  state: EntryState,
  path: string,
): Promise<boolean> {
  const identity = sourceIdentity(operation);
  if (identity && !entryMatchesIdentity(state, identity)) return false;
  if (operation.intendedRevision) {
    return entryMatchesRevision(state, path, operation.intendedRevision);
  }
  return state.kind === "directory";
}

function entryMatchesIdentity(
  state: EntryState,
  identity: { dev: number; ino: number },
): boolean {
  return (
    (state.kind === "file" ||
      state.kind === "symlink" ||
      state.kind === "directory") &&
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
  const sourcePath = await resolveVaultEntryPath(
    coordinator.vaultRoot,
    operation.sourcePath,
  );
  const destinationPath = await resolveVaultEntryPath(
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
    const tombstone = await resolveVaultEntryPath(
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
          expectedRevision:
            source.kind === "file" || source.kind === "symlink"
              ? copiedRevision
              : undefined,
          expectedTreeRevision:
            source.kind === "directory" ? copiedRevision : undefined,
          expectedSource: identity,
          treeRevision: (path) => directoryTreeRevision(path, true),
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
  if (
    source.kind === "missing" &&
    (await trashEntryMatches(operation, destination, destinationPath))
  ) {
    finalize(coordinator, operation);
    report.finalized.push(operation.operationId);
    return;
  }
  const identity = sourceIdentity(operation);
  if (
    destination.kind !== "missing" ||
    !(await trashEntryMatches(operation, source, sourcePath)) ||
    !identity
  ) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  try {
    await renameNoReplaceAndSync(sourcePath, destinationPath, {
      expectedRevision:
        source.kind === "file" || source.kind === "symlink"
          ? operation.intendedRevision
          : undefined,
      expectedTreeRevision:
        source.kind === "directory" ? operation.intendedRevision : undefined,
      expectedSource: identity,
      treeRevision: (path) => directoryTreeRevision(path, true),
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

async function recoverRestore(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  if (
    !operation.destinationPath ||
    !operation.trashPath ||
    !operation.intendedRevision
  ) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  const sourcePath = await resolveVaultEntryPath(
    coordinator.stateRoot,
    operation.trashPath,
  );
  const destinationPath = await resolveVaultEntryPath(
    coordinator.vaultRoot,
    operation.destinationPath,
  );
  const identity = sourceIdentity(operation);
  if (!identity) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  let [source, destination] = await Promise.all([
    entryState(sourcePath),
    entryState(destinationPath),
  ]);
  const sourceMatches =
    entryMatchesIdentity(source, identity) &&
    (await entryMatchesRevision(
      source,
      sourcePath,
      operation.intendedRevision,
    ));
  const destinationMatches =
    entryMatchesIdentity(destination, identity) &&
    (await entryMatchesRevision(
      destination,
      destinationPath,
      operation.intendedRevision,
    ));
  let phase = operation.payload.restorePhase;
  if (phase === "move_pending") {
    if (source.kind === "missing" && destinationMatches) {
      await coordinator.completePublishedEntry(
        operation,
        resultFor(operation),
        operation.observedAt,
      );
      report.finalized.push(operation.operationId);
      return;
    }
    if (!sourceMatches || destination.kind !== "missing") {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    try {
      await renameNoReplaceAndSync(sourcePath, destinationPath, {
        expectedRevision:
          source.kind === "file" || source.kind === "symlink"
            ? operation.intendedRevision
            : undefined,
        expectedTreeRevision:
          source.kind === "directory" ? operation.intendedRevision : undefined,
        expectedSource: identity,
        treeRevision: (path) => directoryTreeRevision(path, true),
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
    await coordinator.completePublishedEntry(
      operation,
      resultFor(operation),
      operation.observedAt,
    );
    report.retried.push(operation.operationId);
    return;
  }

  if (phase === "copy_pending" || phase === "copy_in_progress") {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  if (
    phase !== "copy_ready" &&
    phase !== "source_staged" &&
    phase !== "purge_in_progress" &&
    phase !== "source_removed"
  ) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  const copiedRevision = operation.payload.copiedRevision;
  const destinationIdentity = payloadIdentity(operation, "destinationIdentity");
  const destinationMatchesCopy =
    operation.payload.destinationOwned === true &&
    typeof copiedRevision === "string" &&
    copiedRevision === operation.intendedRevision &&
    !!destinationIdentity &&
    entryMatchesIdentity(destination, destinationIdentity) &&
    (await entryMatchesRevision(destination, destinationPath, copiedRevision));
  if (!destinationMatchesCopy || !operation.tempPath) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  const tombstonePath = await resolveVaultEntryPath(
    coordinator.stateRoot,
    operation.tempPath,
  );
  if (
    dirname(tombstonePath) !== dirname(sourcePath) ||
    !basename(tombstonePath).startsWith(".slate-tmp-restore-")
  ) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  let tombstone = await entryState(tombstonePath);
  if (phase === "copy_ready") {
    if (sourceMatches && tombstone.kind === "missing") {
      await renameNoReplaceAndSync(sourcePath, tombstonePath, {
        expectedRevision:
          source.kind === "file" || source.kind === "symlink"
            ? operation.intendedRevision
            : undefined,
        expectedTreeRevision:
          source.kind === "directory" ? operation.intendedRevision : undefined,
        expectedSource: identity,
        treeRevision: (path) => directoryTreeRevision(path, true),
      });
      source = { kind: "missing" };
      tombstone = await entryState(tombstonePath);
    } else if (
      !entryMatchesIdentity(tombstone, identity) ||
      !(await entryMatchesRevision(
        tombstone,
        tombstonePath,
        operation.intendedRevision,
      ))
    ) {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    coordinator.ledger.updatePendingPayload(operation.operationId, {
      ...operation.payload,
      restorePhase: "source_staged",
    });
    phase = "source_staged";
  }
  if (phase === "source_staged") {
    if (
      !entryMatchesIdentity(tombstone, identity) ||
      !(await entryMatchesRevision(
        tombstone,
        tombstonePath,
        operation.intendedRevision,
      ))
    ) {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    coordinator.ledger.updatePendingPayload(operation.operationId, {
      ...operation.payload,
      restorePhase: "purge_in_progress",
    });
    phase = "purge_in_progress";
  }
  if (phase === "purge_in_progress") {
    tombstone = await entryState(tombstonePath);
    if (
      tombstone.kind !== "missing" &&
      !entryMatchesIdentity(tombstone, identity)
    ) {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    if (tombstone.kind !== "missing") {
      await rm(tombstonePath, { recursive: tombstone.kind === "directory" });
      await syncDirectory(dirname(tombstonePath));
    }
    coordinator.ledger.updatePendingPayload(operation.operationId, {
      ...operation.payload,
      restorePhase: "source_removed",
    });
    phase = "source_removed";
  }
  if (phase !== "source_removed") {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  tombstone = await entryState(tombstonePath);
  destination = await entryState(destinationPath);
  if (
    tombstone.kind !== "missing" ||
    !entryMatchesIdentity(destination, destinationIdentity) ||
    !(await entryMatchesRevision(
      destination,
      destinationPath,
      operation.intendedRevision,
    ))
  ) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  await coordinator.completePublishedEntry(
    operation,
    resultFor(operation),
    operation.observedAt,
  );
  report.finalized.push(operation.operationId);
}

async function recoverPurge(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  if (
    !operation.trashPath ||
    !operation.tempPath ||
    !operation.intendedRevision
  ) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  const sourcePath = await resolveVaultEntryPath(
    coordinator.stateRoot,
    operation.trashPath,
  );
  const tombstonePath = await resolveVaultEntryPath(
    coordinator.stateRoot,
    operation.tempPath,
  );
  if (
    dirname(sourcePath) !== dirname(tombstonePath) ||
    !basename(tombstonePath).startsWith(".slate-tmp-purge-")
  ) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  const identity = sourceIdentity(operation);
  if (!identity) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  let [source, tombstone] = await Promise.all([
    entryState(sourcePath),
    entryState(tombstonePath),
  ]);
  let phase = operation.payload.purgePhase;
  if (phase === "source_removed") {
    if (
      tombstone.kind !== "missing" ||
      entryMatchesIdentity(source, identity)
    ) {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    finalize(coordinator, operation);
    report.finalized.push(operation.operationId);
    return;
  }
  if (phase === "stage_pending") {
    const sourceMatches =
      entryMatchesIdentity(source, identity) &&
      (await entryMatchesPurgeRevision(operation, source, sourcePath));
    const tombstoneMatches =
      entryMatchesIdentity(tombstone, identity) &&
      (await entryMatchesPurgeRevision(operation, tombstone, tombstonePath));
    if (sourceMatches && tombstone.kind === "missing") {
      await renameNoReplaceAndSync(sourcePath, tombstonePath, {
        expectedRevision:
          source.kind === "file" || source.kind === "symlink"
            ? operation.intendedRevision
            : undefined,
        expectedTreeRevision:
          source.kind === "directory" ? operation.intendedRevision : undefined,
        expectedSource: identity,
        treeRevision:
          source.kind === "directory" &&
          operation.payload.purgeRevisionScheme === "trash-tree-v1"
            ? async (path) => (await trashDirectoryRevision(path)).revision
            : (path) => directoryTreeRevision(path, true),
      });
      source = { kind: "missing" };
      tombstone = await entryState(tombstonePath);
    } else if (!tombstoneMatches || entryMatchesIdentity(source, identity)) {
      markRecoveryConflict(coordinator, operation, report);
      return;
    }
    coordinator.ledger.updatePendingPayload(operation.operationId, {
      ...operation.payload,
      purgePhase: "purge_in_progress",
    });
    phase = "purge_in_progress";
  }
  if (phase !== "purge_in_progress") {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  tombstone = await entryState(tombstonePath);
  if (
    tombstone.kind !== "missing" &&
    !entryMatchesIdentity(tombstone, identity)
  ) {
    markRecoveryConflict(coordinator, operation, report);
    return;
  }
  if (tombstone.kind !== "missing") {
    await rm(tombstonePath, { recursive: tombstone.kind === "directory" });
    await syncDirectory(dirname(tombstonePath));
  }
  coordinator.ledger.updatePendingPayload(operation.operationId, {
    ...operation.payload,
    purgePhase: "source_removed",
  });
  finalize(coordinator, operation);
  report.finalized.push(operation.operationId);
}

async function recoverBatchMove(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  const batch = parseStoredBatchMove(operation.payload.batchMove);
  if (!batch) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const children = batch.childOperationIds.map((id) =>
    coordinator.ledger.getOperation(id),
  );
  if (
    batch.phase !== "rollback_pending" &&
    children.every((child) => child?.state === "completed")
  ) {
    const completedSourceRevisions = completedBatchMoveRevisions(
      batch,
      children,
    );
    const payload = {
      ...operation.payload,
      result: aggregateChildResults(resultFor(operation), children),
      batchMove: {
        ...batch,
        phase: "moves_complete",
        ...(completedSourceRevisions ? { completedSourceRevisions } : {}),
        version: 1,
      },
    };
    coordinator.ledger.updatePendingPayload(operation.operationId, payload);
    finalize(coordinator, { ...operation, payload });
    report.finalized.push(operation.operationId);
    return;
  }
  let rollbackFailed = false;
  const childConflict = children.some((child) => child?.state === "conflict");
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child?.state !== "completed") continue;
    const rollbackOperationId = `${operation.operationId}:rollback:${index}`;
    const rollback = coordinator.ledger.getOperation(rollbackOperationId);
    if (rollback?.state === "completed") continue;
    if (rollback) {
      rollbackFailed = true;
      continue;
    }
    try {
      await coordinator.undoBatchChild(
        {
          operationId: rollbackOperationId,
          actor: operation.actor,
          client: operation.client,
          targetOperationId: child.operationId,
        },
        operation.operationId,
      );
    } catch {
      rollbackFailed = true;
    }
  }
  if (childConflict || rollbackFailed) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
  } else {
    coordinator.ledger.markRolledBack(operation.operationId);
    report.rolledBack.push(operation.operationId);
  }
}

async function recoverBatchTrash(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  const batch = parseStoredBatchTrash(operation.payload.batchTrash);
  if (!batch) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const children = batch.childOperationIds.map((id) =>
    coordinator.ledger.getOperation(id),
  );
  if (
    batch.phase !== "rollback_pending" &&
    children.every((child) => child?.state === "completed")
  ) {
    const trashedEntries = children.map((child) => {
      const result = child?.result;
      if (
        !result ||
        typeof result.trashId !== "string" ||
        typeof result.originalPath !== "string" ||
        typeof result.revision !== "string"
      ) {
        return undefined;
      }
      return {
        trashId: result.trashId,
        originalPath: result.originalPath,
        revision: result.revision,
      };
    });
    if (trashedEntries.some((entry) => !entry)) {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
      return;
    }
    const payload = {
      ...operation.payload,
      result: {
        ...resultFor(operation),
        trashedEntries,
      },
      batchTrash: { ...batch, version: 1, phase: "trash_complete" },
    };
    coordinator.ledger.updatePendingPayload(operation.operationId, payload);
    finalize(coordinator, { ...operation, payload });
    report.finalized.push(operation.operationId);
    return;
  }
  if (batch.phase !== "rollback_pending") {
    coordinator.ledger.updatePendingPayload(operation.operationId, {
      ...operation.payload,
      batchTrash: { ...batch, version: 1, phase: "rollback_pending" },
    });
  }
  let rollbackFailed = false;
  for (const child of children) {
    if (child?.state !== "conflict") continue;
    if (child.kind !== "trash" || !child.sourcePath || !child.trashPath) {
      rollbackFailed = true;
      continue;
    }
    const [source, destination] = await Promise.all([
      entryState(
        await resolveVaultEntryPath(coordinator.vaultRoot, child.sourcePath),
      ),
      entryState(
        await resolveVaultEntryPath(coordinator.stateRoot, child.trashPath),
      ),
    ]);
    let tombstone: EntryState = { kind: "missing" };
    if (typeof child.payload.tombstonePath === "string") {
      tombstone = await entryState(
        await resolveVaultEntryPath(
          coordinator.vaultRoot,
          child.payload.tombstonePath,
        ),
      );
    }
    if (
      source.kind === "missing" ||
      destination.kind !== "missing" ||
      tombstone.kind !== "missing"
    ) {
      rollbackFailed = true;
    }
  }
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (!child || child.state === "rolled_back" || child.state === "conflict") {
      continue;
    }
    if (child.state !== "completed") {
      rollbackFailed = true;
      continue;
    }
    const rollbackOperationId = batch.restoreOperationIds[index] ?? "";
    const rollback = coordinator.ledger.getOperation(rollbackOperationId);
    if (rollback?.state === "completed") continue;
    if (rollback) {
      rollbackFailed = true;
      continue;
    }
    const result = child.result;
    if (
      !result ||
      typeof result.trashId !== "string" ||
      typeof result.originalPath !== "string" ||
      typeof result.revision !== "string"
    ) {
      rollbackFailed = true;
      continue;
    }
    try {
      await coordinator.restoreTrash({
        operationId: rollbackOperationId,
        actor: operation.actor,
        client: operation.client,
        trashId: result.trashId,
        baseRevision: result.revision,
        destinationPath: result.originalPath,
      });
    } catch {
      rollbackFailed = true;
    }
  }
  if (rollbackFailed) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
  } else {
    coordinator.ledger.markRolledBack(operation.operationId);
    report.rolledBack.push(operation.operationId);
  }
}

async function recoverBatchUpload(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  const batch = parseStoredBatchUpload(operation.payload.batchUpload);
  if (!batch) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const children = batch.childOperationIds.map((id) =>
    coordinator.ledger.getOperation(id),
  );
  if (
    new Set(batch.childOperationIds).size !== batch.childOperationIds.length ||
    children.some(
      (child, index) =>
        child !== undefined &&
        (child.kind !== "upload" ||
          child.payload.batchParentOperationId !== operation.operationId ||
          child.sourcePath !== batch.items[index]?.path ||
          child.intendedRevision !== batch.items[index]?.revision),
    )
  ) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  if (
    batch.phase !== "rollback_pending" &&
    children.every((child) => child?.state === "completed")
  ) {
    const uploadedEntries = children.map((child, index) => {
      const path = child?.result?.path;
      const revision = child?.result?.revision;
      return typeof path === "string" &&
        typeof revision === "string" &&
        revision === batch.items[index]?.revision
        ? { path, revision }
        : undefined;
    });
    if (uploadedEntries.some((entry) => !entry)) {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
      return;
    }
    const payload = {
      ...operation.payload,
      result: {
        ...resultFor(operation),
        uploadedEntries,
      },
      batchUpload: { ...batch, version: 1, phase: "uploads_complete" },
    };
    coordinator.ledger.updatePendingPayload(operation.operationId, payload);
    finalize(coordinator, { ...operation, payload });
    report.finalized.push(operation.operationId);
    return;
  }
  if (batch.phase !== "rollback_pending") {
    coordinator.ledger.updatePendingPayload(operation.operationId, {
      ...operation.payload,
      batchUpload: { ...batch, version: 1, phase: "rollback_pending" },
    });
  }
  let rollbackFailed = children.some(
    (child) => child?.state === "pending" || child?.state === "conflict",
  );
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (!child || child.state === "rolled_back") continue;
    if (child.state !== "completed") continue;
    const rollbackOperationId = batch.rollbackOperationIds[index] ?? "";
    const rollback = coordinator.ledger.getOperation(rollbackOperationId);
    if (rollback?.state === "completed") continue;
    if (rollback) {
      rollbackFailed = true;
      continue;
    }
    try {
      await coordinator.undoBatchChild(
        {
          operationId: rollbackOperationId,
          actor: operation.actor,
          client: operation.client,
          targetOperationId: child.operationId,
        },
        operation.operationId,
      );
    } catch {
      rollbackFailed = true;
    }
  }
  if (rollbackFailed) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
  } else {
    coordinator.ledger.markRolledBack(operation.operationId);
    report.rolledBack.push(operation.operationId);
  }
}

async function recoverBatchDuplicate(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  const batch = parseStoredBatchDuplicate(operation.payload.batchDuplicate);
  if (!batch) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const children = batch.childOperationIds.map((id) =>
    coordinator.ledger.getOperation(id),
  );
  if (
    new Set(batch.childOperationIds).size !== batch.childOperationIds.length ||
    children.some(
      (child, index) =>
        child !== undefined &&
        (child.kind !== "duplicate" ||
          child.payload.batchParentOperationId !== operation.operationId ||
          child.sourcePath !== batch.items[index]?.sourcePath ||
          child.destinationPath !== batch.items[index]?.destinationPath),
    )
  ) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  if (
    batch.phase !== "rollback_pending" &&
    children.every((child) => child?.state === "completed")
  ) {
    const payload = {
      ...operation.payload,
      result: {
        ...resultFor(operation),
        duplicatedEntries: batch.items,
      },
      batchDuplicate: {
        ...batch,
        version: 1,
        phase: "duplicates_complete",
      },
    };
    coordinator.ledger.updatePendingPayload(operation.operationId, payload);
    finalize(coordinator, { ...operation, payload });
    report.finalized.push(operation.operationId);
    return;
  }
  if (batch.phase !== "rollback_pending") {
    coordinator.ledger.updatePendingPayload(operation.operationId, {
      ...operation.payload,
      batchDuplicate: { ...batch, version: 1, phase: "rollback_pending" },
    });
  }
  let rollbackFailed = children.some(
    (child) => child?.state === "pending" || child?.state === "conflict",
  );
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (!child || child.state === "rolled_back") continue;
    if (child.state !== "completed") continue;
    const rollbackOperationId = batch.rollbackOperationIds[index] ?? "";
    const rollback = coordinator.ledger.getOperation(rollbackOperationId);
    if (rollback?.state === "completed") continue;
    if (rollback) {
      rollbackFailed = true;
      continue;
    }
    try {
      await coordinator.undoBatchChild(
        {
          operationId: rollbackOperationId,
          actor: operation.actor,
          client: operation.client,
          targetOperationId: child.operationId,
        },
        operation.operationId,
      );
    } catch {
      rollbackFailed = true;
    }
  }
  if (rollbackFailed) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
  } else {
    coordinator.ledger.markRolledBack(operation.operationId);
    report.rolledBack.push(operation.operationId);
  }
}

async function recoverBatchUndo(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
  report: RecoveryReport,
): Promise<void> {
  const batchUndo = parseStoredBatchUndo(operation.payload.batchUndo);
  if (!batchUndo) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const childTargets = batchUndo.childTargetOperationIds.map((id) =>
    coordinator.ledger.getOperation(id),
  );
  if (
    childTargets.some(
      (child) =>
        child?.payload.batchParentOperationId !== batchUndo.targetOperationId,
    )
  ) {
    coordinator.ledger.markConflict(operation.operationId);
    report.conflicts.push(operation.operationId);
    return;
  }
  const rollbackCompletedChildren = async (): Promise<void> => {
    let rolledBack = true;
    for (const [
      index,
      childUndoOperationId,
    ] of batchUndo.childUndoOperationIds.entries()) {
      const childUndo = coordinator.ledger.getOperation(childUndoOperationId);
      if (!childUndo) continue;
      if (childUndo.state === "rolled_back") continue;
      if (childUndo.state !== "completed") {
        rolledBack = false;
        continue;
      }
      const rollbackOperationId = `${operation.operationId}:rollback:${index}`;
      const rollback = coordinator.ledger.getOperation(rollbackOperationId);
      if (rollback?.state === "completed") continue;
      if (rollback) {
        rolledBack = false;
        continue;
      }
      try {
        await coordinator.redoBatchUndoChild(
          {
            operationId: rollbackOperationId,
            actor: operation.actor,
            client: operation.client,
            targetOperationId: childUndoOperationId,
          },
          operation.operationId,
        );
      } catch {
        rolledBack = false;
      }
    }
    if (rolledBack) {
      coordinator.ledger.markRolledBack(operation.operationId);
      report.rolledBack.push(operation.operationId);
    } else {
      coordinator.ledger.markConflict(operation.operationId);
      report.conflicts.push(operation.operationId);
    }
  };
  if (batchUndo.phase === "rollback_pending") {
    await rollbackCompletedChildren();
    return;
  }
  for (
    let index = batchUndo.childTargetOperationIds.length - 1;
    index >= 0;
    index -= 1
  ) {
    const operationId = batchUndo.childUndoOperationIds[index] ?? "";
    const targetOperationId = batchUndo.childTargetOperationIds[index] ?? "";
    const child = coordinator.ledger.getOperation(operationId);
    if (child?.state === "completed") continue;
    if (child) {
      coordinator.ledger.updatePendingPayload(operation.operationId, {
        ...operation.payload,
        batchUndo: { ...batchUndo, version: 1, phase: "rollback_pending" },
      });
      await rollbackCompletedChildren();
      return;
    }
    try {
      const target = coordinator.ledger.getOperation(targetOperationId);
      const batchParentOperationId = target?.payload.batchParentOperationId;
      if (batchParentOperationId !== batchUndo.targetOperationId) {
        throw new Error("batch_child_owner_missing");
      }
      await coordinator.undoBatchChild(
        {
          operationId,
          actor: operation.actor,
          client: operation.client,
          targetOperationId,
        },
        batchParentOperationId,
      );
    } catch {
      coordinator.ledger.updatePendingPayload(operation.operationId, {
        ...operation.payload,
        batchUndo: { ...batchUndo, version: 1, phase: "rollback_pending" },
      });
      await rollbackCompletedChildren();
      return;
    }
  }
  const childUndos = batchUndo.childUndoOperationIds.map((id) =>
    coordinator.ledger.getOperation(id),
  );
  const target = coordinator.ledger.getOperation(batchUndo.targetOperationId);
  const targetBatch = target
    ? parseStoredBatchMove(target.payload.batchMove)
    : undefined;
  const recoveredResult = aggregateChildResults(batchUndo.result, childUndos);
  coordinator.ledger.complete(
    operation.operationId,
    targetBatch
      ? remapResultUpdatedLinks(
          recoveredResult,
          targetBatch.moves.map((move) => ({
            sourcePath: move.destinationPath,
            destinationPath: move.sourcePath,
          })),
        )
      : recoveredResult,
  );
  report.finalized.push(operation.operationId);
}

async function recoverOperationRetiredFiles(
  coordinator: ChangeCoordinator,
  operation: StoredOperation,
): Promise<void> {
  const recover = async (
    path: string,
    name: string,
    before: string,
    after: string,
  ) => {
    const destination = await resolveVaultPath(coordinator.vaultRoot, path);
    await recoverRetiredFile(
      destination,
      join(dirname(destination), name),
      before,
      after,
    );
  };
  const replacesContent =
    operation.kind === "save" ||
    operation.kind === "restore_revision" ||
    (operation.kind === "undo" && operation.payload.revisionUndo === true);
  if (
    replacesContent &&
    operation.destinationPath &&
    operation.tempPath &&
    operation.baseRevision &&
    operation.intendedRevision
  ) {
    const paths = await atomicPaths(coordinator, operation);
    if (paths)
      await recoverRetiredFile(
        paths.destination,
        paths.temp,
        operation.baseRevision,
        operation.intendedRevision,
      );
  }
  const token = operationToken(operation.operationId);
  const batch = parseStoredBatchSave(operation.payload.batchSave);
  for (const [index, file] of (batch?.files ?? []).entries()) {
    await recover(
      file.path,
      `.slate-tmp-${token}-save-${index}`,
      file.beforeRevision,
      file.afterRevision,
    );
    await recover(
      file.path,
      `.slate-tmp-${token}-save-${index}-rollback`,
      file.afterRevision,
      file.beforeRevision,
    );
  }
  const move = parseStagedLinkMove(operation.payload.linkMove);
  const undo = parseStagedUndoMove(operation.payload.undoMove);
  const metadata = move ?? undo;
  let reversed = false;
  if (
    metadata?.phase === "rollback_pending" &&
    operation.sourcePath &&
    operation.destinationPath
  ) {
    const source = await entryState(
      await resolveVaultEntryPath(coordinator.vaultRoot, operation.sourcePath),
    );
    const destination = await entryState(
      await resolveVaultEntryPath(
        coordinator.vaultRoot,
        operation.destinationPath,
      ),
    );
    const identity = sourceIdentity(operation);
    const restoredRevision = move
      ? metadata.files.find((file) => file.path === operation.sourcePath)
          ?.beforeRevision
      : metadata.files.find((file) => file.movedPath === operation.sourcePath)
          ?.afterRevision;
    reversed =
      destination.kind === "missing" &&
      ((identity !== undefined && matchesIdentity(source, identity)) ||
        (source.kind === "file" && source.revision === restoredRevision));
  }
  for (const [index, file] of (metadata?.files ?? []).entries()) {
    const before = move ? file.beforeRevision : file.afterRevision;
    const after = move ? file.afterRevision : file.beforeRevision;
    // A same-directory rename shares the temp name at both paths. Only the
    // path belonging to the current move phase can own that retired file.
    const path = Boolean(move) !== reversed ? file.movedPath : file.path;
    for (const name of [
      `.slate-tmp-${token}-${move ? "link" : "undo"}-${index}`,
      `.slate-tmp-recover-${token}-${index}`,
    ]) {
      await recover(path, name, before, after);
    }
    for (const name of [
      `.slate-tmp-${token}-${move ? "link" : "undo"}-rollback-${index}`,
      `.slate-tmp-recover-rollback-${token}-${index}`,
    ]) {
      await recover(path, name, after, before);
    }
  }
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
  await removeOrphanedLinkData(coordinator);
  const recoveryDepth = (operation: StoredOperation): number => {
    if (parseStoredBatchUndo(operation.payload.batchUndo)) return 2;
    if (
      operation.kind === "batch_move" ||
      operation.kind === "batch_duplicate" ||
      operation.kind === "batch_upload" ||
      operation.kind === "batch_trash"
    ) {
      return 2;
    }
    if (parseStoredOperationUndo(operation.payload.operationUndo)) return 1;
    return 0;
  };
  const pending = coordinator.ledger
    .listPending()
    .sort((left, right) => recoveryDepth(left) - recoveryDepth(right));
  for (const operation of pending) {
    try {
      await recoverOperationRetiredFiles(coordinator, operation);
      if (
        operation.kind === "batch_save" ||
        (operation.kind === "undo" && operation.payload.batchSave)
      ) {
        const state = await coordinator.recoverBatchSave(operation);
        if (state === "completed") report.finalized.push(operation.operationId);
        else if (state === "rolled_back")
          report.rolledBack.push(operation.operationId);
        else report.conflicts.push(operation.operationId);
        continue;
      }
      if (operation.kind === "batch_move") {
        await recoverBatchMove(coordinator, operation, report);
        continue;
      }
      if (operation.kind === "batch_duplicate") {
        await recoverBatchDuplicate(coordinator, operation, report);
        continue;
      }
      if (operation.kind === "batch_upload") {
        await recoverBatchUpload(coordinator, operation, report);
        continue;
      }
      if (operation.kind === "batch_trash") {
        await recoverBatchTrash(coordinator, operation, report);
        continue;
      }
      if (operation.kind === "create_directory") {
        await recoverDirectory(coordinator, operation, report);
        continue;
      }
      if (operation.kind === "move") {
        await recoverMove(coordinator, operation, report);
        continue;
      }
      if (
        operation.kind === "undo" &&
        parseStoredBatchUndo(operation.payload.batchUndo)
      ) {
        await recoverBatchUndo(coordinator, operation, report);
        continue;
      }
      if (
        operation.kind === "undo" &&
        parseStoredOperationUndo(operation.payload.operationUndo)
      ) {
        await recoverOperationUndo(coordinator, operation, report);
        continue;
      }
      if (
        operation.kind === "undo" &&
        operation.payload.revisionUndo !== true
      ) {
        await recoverUndo(coordinator, operation, report);
        continue;
      }
      if (
        operation.kind === "duplicate" &&
        (operation.payload.duplicateDirectory === true ||
          operation.payload.duplicateByCopy === true)
      ) {
        await recoverDirectoryDuplicate(coordinator, operation, report);
        continue;
      }
      if (operation.kind === "trash") {
        await recoverTrash(coordinator, operation, report);
        continue;
      }
      if (operation.kind === "restore") {
        await recoverRestore(coordinator, operation, report);
        continue;
      }
      if (operation.kind === "purge") {
        await recoverPurge(coordinator, operation, report);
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
      const replacesContent =
        operation.kind === "save" ||
        operation.kind === "restore_revision" ||
        (operation.kind === "undo" && operation.payload.revisionUndo === true);
      const paths = await atomicPaths(coordinator, operation);
      if (
        !paths ||
        !operation.intendedRevision ||
        (replacesContent && !operation.baseRevision)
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
        const expectedCommittedTemp =
          tempRevision === undefined ||
          tempRevision === operation.intendedRevision ||
          (replacesContent && tempRevision === operation.baseRevision);
        if (!expectedCommittedTemp) {
          coordinator.ledger.markConflict(operation.operationId);
          report.conflicts.push(operation.operationId);
          continue;
        }
        if (tempRevision !== undefined) {
          await rm(paths.temp);
          await syncDirectory(dirname(paths.temp));
        }
        finalize(
          coordinator,
          operation,
          destination.kind === "file" ? destination.updatedAt : undefined,
        );
        report.finalized.push(operation.operationId);
        continue;
      }
      const destinationIsBase =
        destinationRevision === operation.baseRevision ||
        (destinationRevision === undefined && !replacesContent);
      if (destinationIsBase && tempRevision === operation.intendedRevision) {
        try {
          if (replacesContent) {
            const bytes = await stagedBytes(
              paths.temp,
              operation.intendedRevision,
            );
            await removeExpectedAtomicTemp(
              paths.destination,
              basename(paths.temp),
              operation.intendedRevision,
            );
            await writeAtomicFile(paths.destination, paths.temp, bytes, {
              expectedRevision: operation.baseRevision,
            });
          } else {
            await commitAtomicTempNoReplace(paths.temp, paths.destination);
          }
        } catch (error) {
          if (
            !replacesContent &&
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
