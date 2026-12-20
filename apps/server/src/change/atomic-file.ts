import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { CopySnapshotEntry } from "../../../../shared/directory-content";
import { VaultError } from "../domain/errors";
import { readSymlinkEntry } from "../domain/symlink-entry";

export class CopyEntryError extends Error {
  readonly code = "unsupported_entry_type";

  constructor() {
    super("unsupported_entry_type");
    this.name = "CopyEntryError";
  }
}

export class AtomicPathChangedError extends Error {
  readonly code = "ESTALE";

  constructor() {
    super("atomic_parent_path_changed");
    this.name = "AtomicPathChangedError";
  }
}

export class AtomicWriteCommittedError extends Error {
  readonly code = "EIO";

  constructor(
    readonly original: unknown,
    readonly updatedAt: string,
  ) {
    super("atomic_write_committed", { cause: original });
    this.name = "AtomicWriteCommittedError";
  }
}

type DirectoryIdentity = { dev: number; ino: number };

async function openStableDirectory(path: string): Promise<{
  handle?: Awaited<ReturnType<typeof open>>;
  identity?: DirectoryIdentity;
  path: string;
}> {
  if (process.platform !== "linux") {
    const status = await lstat(path);
    if (status.isSymbolicLink() || !status.isDirectory()) {
      throw new AtomicPathChangedError();
    }
    return { path };
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    if (
      ["ELOOP", "ENOENT", "ENOTDIR"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    ) {
      throw new AtomicPathChangedError();
    }
    throw error;
  }
  const status = await handle.stat().catch(async (error) => {
    await handle.close().catch(() => {});
    throw error;
  });
  return {
    handle,
    identity: { dev: status.dev, ino: status.ino },
    path: `/proc/self/fd/${handle.fd}`,
  };
}

async function directoryStillMatches(
  path: string,
  expected: DirectoryIdentity | undefined,
): Promise<boolean> {
  if (!expected) return true;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    const status = await handle.stat();
    return status.dev === expected.dev && status.ino === expected.ino;
  } catch (error) {
    if (
      ["ELOOP", "ENOENT", "ENOTDIR"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    ) {
      return false;
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function removeMatchingHardLink(
  source: string,
  destination: string,
): Promise<void> {
  const [sourceStatus, destinationStatus] = await Promise.all([
    lstat(source),
    lstat(destination),
  ]);
  if (
    sourceStatus.dev === destinationStatus.dev &&
    sourceStatus.ino === destinationStatus.ino
  ) {
    await rm(destination);
  }
}

function errno(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

async function optionalEntryStatus(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function fileRevision(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const status = await handle.stat();
    if (!status.isFile()) throw new AtomicPathChangedError();
    return await hashOpenFile(handle);
  } finally {
    await handle.close();
  }
}

const refusedMove =
  /(?:Permission denied|Operation not permitted|Read-only file system|No space left on device|Disk quota exceeded|File too large)\s*$/;

async function exchangePaths(left: string, right: string): Promise<void> {
  const childPath = (path: string) =>
    path.replace("/proc/self/", `/proc/${process.pid}/`);
  const child = Bun.spawn(
    [
      "mv",
      "--exchange",
      "-T",
      "--no-copy",
      "--",
      childPath(left),
      childPath(right),
    ],
    { stdout: "ignore", stderr: "pipe", env: { ...process.env, LC_ALL: "C" } },
  );
  const exitCode = await child.exited;
  const stderr = await new Response(child.stderr).text();
  if (exitCode !== 0) {
    if (
      /(?:Operation not supported|Invalid argument|Function not implemented)\s*$/.test(
        stderr,
      )
    ) {
      throw errno("ENOTSUP", "atomic_exchange_unsupported");
    }
    if (
      !(await optionalEntryStatus(right)) ||
      !(await optionalEntryStatus(left))
    )
      throw new AtomicPathChangedError();
    if (refusedMove.test(stderr)) throw new RenameRefusedError(stderr.trim());
    throw errno("EIO", stderr.trim() || "atomic_exchange_failed");
  }
}

export function isWriteRefused(error: unknown): boolean {
  return ["EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT", "EFBIG"].includes(
    (error as NodeJS.ErrnoException)?.code ?? "",
  );
}

export class RenameRefusedError extends Error {}

async function moveNoReplace(
  source: string,
  destination: string,
): Promise<void> {
  const childPath = (path: string) =>
    path.replace("/proc/self/", `/proc/${process.pid}/`);
  const child = Bun.spawn(
    ["mv", "-nT", "--no-copy", "--", childPath(source), childPath(destination)],
    { stdout: "ignore", stderr: "pipe", env: { ...process.env, LC_ALL: "C" } },
  );
  const exitCode = await child.exited;
  const stderr = await new Response(child.stderr).text();
  const [remaining, moved] = await Promise.all([
    optionalEntryStatus(source),
    optionalEntryStatus(destination),
  ]);
  if (remaining && moved) throw errno("EEXIST", "destination_exists");
  if (!remaining && !moved) throw new AtomicPathChangedError();
  if (remaining && !moved && exitCode !== 0 && refusedMove.test(stderr)) {
    throw new RenameRefusedError(stderr.trim());
  }
  if (remaining || !moved || exitCode !== 0) {
    throw errno("EIO", stderr.trim() || "no_replace_move_failed");
  }
}

// Normalize an interrupted NAS replacement before the operation's existing
// recovery reads the destination or removes its prepared temp file.
export async function recoverRetiredFile(
  destination: string,
  tempPath: string,
  expectedRevision: string,
  intendedRevision: string,
): Promise<void> {
  if (dirname(destination) !== dirname(tempPath))
    throw new Error("atomic_temp_not_sibling");
  const previous = `${tempPath}.previous`;
  if (!(await optionalEntryStatus(previous))) return;
  const directory = await openStableDirectory(dirname(destination));
  try {
    const stablePrevious = join(directory.path, basename(previous));
    const stableDestination = join(directory.path, basename(destination));
    const current = await optionalEntryStatus(stableDestination);
    if (!current) {
      // Restore even an unexpected external version: never discard its bytes.
      await moveNoReplace(stablePrevious, stableDestination);
    } else {
      const old = await optionalEntryStatus(stablePrevious);
      if (
        !current.isFile() ||
        !old?.isFile() ||
        (await fileRevision(stableDestination)) !== intendedRevision ||
        (await fileRevision(stablePrevious)) !== expectedRevision
      ) {
        throw new AtomicPathChangedError();
      }
      const stableTemp = join(directory.path, basename(tempPath));
      const temp = await optionalEntryStatus(stableTemp);
      if (temp) {
        if (
          !temp.isFile() ||
          (await fileRevision(stableTemp)) !== intendedRevision
        ) {
          throw new AtomicPathChangedError();
        }
        await rm(stableTemp);
        if (directory.handle) await directory.handle.sync();
        else await syncDirectory(dirname(destination));
      }
      await rm(stablePrevious);
    }
    if (directory.handle) await directory.handle.sync();
    else await syncDirectory(dirname(destination));
  } finally {
    await directory.handle?.close();
  }
}

async function replaceWithoutExchange(
  stableDestination: string,
  stableTempPath: string,
  expectedRevision: string,
  intendedRevision: string,
  updatedAt: string,
  syncParent: () => Promise<void>,
  parentMatches: () => Promise<boolean>,
  onDestinationReplaced?: () => Promise<void>,
  onDestinationStaged?: () => Promise<void>,
): Promise<void> {
  const previous = `${stableTempPath}.previous`;
  let retired = false;
  let published = false;
  let previousRemoved = false;
  try {
    await moveNoReplace(stableDestination, previous);
    retired = true;
    await syncParent();
    const old = await optionalEntryStatus(previous);
    if (!old?.isFile() || (await fileRevision(previous)) !== expectedRevision) {
      throw new AtomicPathChangedError();
    }
    await onDestinationStaged?.();
    if (!(await parentMatches())) throw new AtomicPathChangedError();
    await link(stableTempPath, stableDestination);
    published = true;
    await syncParent();
    await onDestinationReplaced?.();
    if (
      !(await parentMatches()) ||
      (await fileRevision(stableDestination)) !== intendedRevision ||
      (await fileRevision(previous)) !== expectedRevision
    ) {
      throw new AtomicPathChangedError();
    }
    await rm(stableTempPath);
    await syncParent();
    await rm(previous);
    previousRemoved = true;
    await syncParent();
  } catch (error) {
    if (published) {
      // Match native exchange: a failure after publication is not a rollback.
      if (
        !(error instanceof AtomicPathChangedError) &&
        (await fileRevision(stableDestination).catch(() => undefined)) ===
          intendedRevision &&
        (previousRemoved ||
          (await fileRevision(previous).catch(() => undefined)) ===
            expectedRevision)
      ) {
        try {
          await syncParent();
          await rm(stableTempPath, { force: true });
          await syncParent();
          if (!previousRemoved) {
            await rm(previous);
            previousRemoved = true;
            await syncParent();
          }
        } catch {
          // An outage retains the remaining temps for operation recovery.
        }
        throw new AtomicWriteCommittedError(error, updatedAt);
      }
    } else if (retired) {
      let restored = false;
      try {
        await moveNoReplace(previous, stableDestination);
        await syncParent();
        await rm(stableTempPath, { force: true });
        await syncParent();
        restored = true;
      } catch {
        // A concurrently created destination or an outage must retain both versions.
      }
      if (restored && (error as NodeJS.ErrnoException)?.code === "ENOENT")
        throw new AtomicPathChangedError();
    } else if (!(await optionalEntryStatus(previous))) {
      await rm(stableTempPath, { force: true });
    }
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new AtomicPathChangedError();
    throw error;
  }
}

export async function hashOpenFile(
  handle: Awaited<ReturnType<typeof open>>,
): Promise<string> {
  const hash = createHash("sha256");
  const buffer = new Uint8Array(64 * 1024);
  let position = 0;
  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) return hash.digest("hex");
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform !== "linux") return;
  const handle = await open(path, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function renameAndSync(
  source: string,
  destination: string,
): Promise<void> {
  await rename(source, destination);
  const sourceParent = dirname(source);
  const destinationParent = dirname(destination);
  await syncDirectory(destinationParent);
  if (sourceParent !== destinationParent) await syncDirectory(sourceParent);
}

export async function renameNoReplaceAndSync(
  source: string,
  destination: string,
  options: {
    afterMove?: () => Promise<void>;
    afterSourceCheck?: () => Promise<void>;
    beforeCommit?: () => Promise<void>;
    expectedRevision?: string;
    expectedTreeRevision?: string;
    expectedSource?: DirectoryIdentity;
    treeRevision?: (path: string) => Promise<string>;
  } = {},
): Promise<void> {
  if (process.platform !== "linux") {
    if (await optionalEntryStatus(destination)) throw errno("EEXIST", "EEXIST");
    await renameAndSync(source, destination);
    if (options.expectedTreeRevision) {
      let matches = false;
      try {
        matches =
          (await (options.treeRevision ?? directoryTreeRevision)(
            destination,
          )) === options.expectedTreeRevision;
      } catch {
        await renameAndSync(destination, source);
        throw new AtomicPathChangedError();
      }
      if (!matches) {
        await renameAndSync(destination, source);
        throw new AtomicPathChangedError();
      }
    }
    return;
  }
  const sourceParent = await openStableDirectory(dirname(source));
  const destinationParent = await openStableDirectory(
    dirname(destination),
  ).catch(async (error) => {
    await sourceParent.handle?.close().catch(() => {});
    throw error;
  });
  try {
    if (!sourceParent.handle || !destinationParent.handle) {
      throw new AtomicPathChangedError();
    }
    const stableSource = `/proc/${process.pid}/fd/${sourceParent.handle.fd}/${basename(source)}`;
    const stableDestination = `/proc/${process.pid}/fd/${destinationParent.handle.fd}/${basename(destination)}`;
    const parentsDiffer =
      sourceParent.identity?.dev !== destinationParent.identity?.dev ||
      sourceParent.identity?.ino !== destinationParent.identity?.ino;
    const syncParents = async () => {
      await destinationParent.handle?.sync();
      if (parentsDiffer) await sourceParent.handle?.sync();
    };
    const rollbackMove = async () => {
      const rollback = Bun.spawn(
        ["mv", "-nT", "--no-copy", "--", stableDestination, stableSource],
        { stdout: "ignore", stderr: "ignore" },
      );
      await rollback.exited;
      await syncParents();
    };
    const sourceStatus = await lstat(stableSource);
    if (
      options.expectedSource &&
      (sourceStatus.dev !== options.expectedSource.dev ||
        sourceStatus.ino !== options.expectedSource.ino)
    ) {
      throw new AtomicPathChangedError();
    }
    if (sourceStatus.dev !== destinationParent.identity?.dev) {
      throw errno("EXDEV", "cross_device_move");
    }
    await options.beforeCommit?.();
    if (
      !(await directoryStillMatches(dirname(source), sourceParent.identity)) ||
      !(await directoryStillMatches(
        dirname(destination),
        destinationParent.identity,
      ))
    ) {
      throw new AtomicPathChangedError();
    }
    if (options.expectedSource) {
      const currentSource = await lstat(stableSource);
      if (
        currentSource.dev !== options.expectedSource.dev ||
        currentSource.ino !== options.expectedSource.ino
      ) {
        throw new AtomicPathChangedError();
      }
    }
    await options.afterSourceCheck?.();
    await moveNoReplace(stableSource, stableDestination);
    const movedDestination = await lstat(stableDestination);
    if (
      options.expectedSource &&
      (movedDestination.dev !== options.expectedSource.dev ||
        movedDestination.ino !== options.expectedSource.ino)
    ) {
      await rollbackMove();
      throw new AtomicPathChangedError();
    }
    if (options.expectedRevision) {
      let movedHandle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        let movedRevision: string;
        if (movedDestination.isSymbolicLink())
          movedRevision = (await readSymlinkEntry(stableDestination)).revision;
        else {
          movedHandle = await open(
            stableDestination,
            constants.O_RDONLY | constants.O_NOFOLLOW,
          );
          movedRevision = await hashOpenFile(movedHandle);
        }
        if (movedRevision !== options.expectedRevision) {
          await rollbackMove();
          throw new AtomicPathChangedError();
        }
      } catch (error) {
        if (error instanceof AtomicPathChangedError) throw error;
        await rollbackMove();
        throw new AtomicPathChangedError();
      } finally {
        await movedHandle?.close().catch(() => {});
      }
    }
    if (options.expectedTreeRevision) {
      let matches = false;
      try {
        matches =
          movedDestination.isDirectory() &&
          (await (options.treeRevision ?? directoryTreeRevision)(
            stableDestination,
          )) === options.expectedTreeRevision;
      } catch {
        await rollbackMove();
        throw new AtomicPathChangedError();
      }
      if (!matches) {
        await rollbackMove();
        throw new AtomicPathChangedError();
      }
    }
    await options.afterMove?.();
    const sourceParentMatches = await directoryStillMatches(
      dirname(source),
      sourceParent.identity,
    );
    const destinationParentMatches = await directoryStillMatches(
      dirname(destination),
      destinationParent.identity,
    );
    if (!sourceParentMatches || !destinationParentMatches) {
      await rollbackMove();
      throw new AtomicPathChangedError();
    }
    await syncParents();
  } finally {
    await sourceParent.handle?.close().catch(() => {});
    await destinationParent.handle?.close().catch(() => {});
  }
}

export async function removeStagedEntry(
  tombstone: string,
  source: string,
  identity: DirectoryIdentity,
  directory: boolean,
  expectedRevision: string,
): Promise<void> {
  try {
    await rm(tombstone, { recursive: directory });
  } catch (error) {
    if (!isWriteRefused(error)) throw error;
    // Recursive removal may have deleted siblings before hitting a read-only folder.
    const treeRevision = async (path: string) =>
      (await trashDirectoryRevision(path, true)).revision;
    try {
      const status = await lstat(tombstone);
      if (status.dev !== identity.dev || status.ino !== identity.ino)
        throw error;
      const remaining = status.isDirectory()
        ? await treeRevision(tombstone)
        : status.isSymbolicLink()
          ? (await readSymlinkEntry(tombstone)).revision
          : status.isFile()
            ? await fileRevision(tombstone)
            : undefined;
      if (remaining !== expectedRevision) throw error;
      await renameNoReplaceAndSync(tombstone, source, {
        expectedSource: identity,
        expectedRevision: directory ? undefined : expectedRevision,
        expectedTreeRevision: directory ? expectedRevision : undefined,
        treeRevision,
      });
    } catch {
      throw error;
    }
    throw new AtomicPathChangedError();
  }
  await syncDirectory(dirname(tombstone));
}

export async function writeAtomicFile(
  destination: string,
  tempPath: string,
  bytes: Uint8Array,
  options: {
    expectedRevision?: string;
    replaceExisting?: boolean;
    onDestinationReplaced?: () => Promise<void>;
    onDestinationStaged?: () => Promise<void>;
    onTempSynced?: () => Promise<void>;
  } = {},
): Promise<{ updatedAt: string }> {
  if (dirname(destination) !== dirname(tempPath)) {
    throw new Error("atomic_temp_not_sibling");
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let parentHandle: Awaited<ReturnType<typeof open>> | undefined;
  let parentIdentity: DirectoryIdentity | undefined;
  let owned = false;
  let stableTempPath = tempPath;
  let stableDestination = destination;
  let replacementMayBeCommitted = false;
  let replacementValidated = false;
  let stagedReplacementRevision: string | undefined;
  let updatedAt: string | undefined;
  try {
    const stableDirectory = await openStableDirectory(dirname(destination));
    parentHandle = stableDirectory.handle;
    parentIdentity = stableDirectory.identity;
    if (parentHandle) {
      const stableParent = stableDirectory.path;
      stableTempPath = join(stableParent, basename(tempPath));
      stableDestination = join(stableParent, basename(destination));
    }
    handle = await open(
      stableTempPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    owned = true;
    await handle.writeFile(bytes);
    await handle.sync();
    updatedAt = (await handle.stat()).mtime.toISOString();
    await handle.close();
    handle = undefined;
    await options.onTempSynced?.();
    if (!(await directoryStillMatches(dirname(destination), parentIdentity))) {
      throw new AtomicPathChangedError();
    }
    if (options.replaceExisting === false) {
      await link(stableTempPath, stableDestination);
      if (parentHandle) await parentHandle.sync();
      else await syncDirectory(dirname(destination));
      if (
        !(await directoryStillMatches(dirname(destination), parentIdentity))
      ) {
        await removeMatchingHardLink(stableTempPath, stableDestination).catch(
          () => {},
        );
        throw new AtomicPathChangedError();
      }
      await rm(stableTempPath);
      if (parentHandle) await parentHandle.sync();
      else await syncDirectory(dirname(destination));
    } else {
      if (options.expectedRevision && process.platform === "linux") {
        const stagedStatus = await lstat(stableTempPath);
        const stagedRevision = await fileRevision(stableTempPath);
        stagedReplacementRevision = stagedRevision;
        try {
          await exchangePaths(stableTempPath, stableDestination);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOTSUP") throw error;
          // The fallback owns cleanup: on interrupted publication the new and
          // retired files must survive for the existing operation ledger.
          owned = false;
          await replaceWithoutExchange(
            stableDestination,
            stableTempPath,
            options.expectedRevision,
            stagedRevision,
            updatedAt,
            () =>
              parentHandle
                ? parentHandle.sync()
                : syncDirectory(dirname(destination)),
            () => directoryStillMatches(dirname(destination), parentIdentity),
            options.onDestinationReplaced,
            options.onDestinationStaged,
          );
          return { updatedAt };
        }
        replacementMayBeCommitted = true;
        owned = false;
        await options.onDestinationReplaced?.();
        if (parentHandle) await parentHandle.sync();
        else await syncDirectory(dirname(destination));
        let destinationStillOwned = false;
        try {
          const destinationStatus = await lstat(stableDestination);
          destinationStillOwned =
            destinationStatus.dev === stagedStatus.dev &&
            destinationStatus.ino === stagedStatus.ino &&
            (await fileRevision(stableDestination)) === stagedRevision;
        } catch {
          destinationStillOwned = false;
        }
        let previousRevision: string | undefined;
        try {
          previousRevision = await fileRevision(stableTempPath);
        } catch {
          previousRevision = undefined;
        }
        if (
          previousRevision !== options.expectedRevision ||
          !destinationStillOwned
        ) {
          if (destinationStillOwned) {
            try {
              await exchangePaths(stableTempPath, stableDestination);
              replacementMayBeCommitted = false;
              owned = true;
              if (parentHandle) await parentHandle.sync();
              else await syncDirectory(dirname(destination));
            } catch {
              owned = false;
              throw new AtomicPathChangedError();
            }
          }
          replacementMayBeCommitted = false;
          throw new AtomicPathChangedError();
        }
        replacementValidated = true;
        await rm(stableTempPath);
        if (parentHandle) await parentHandle.sync();
        else await syncDirectory(dirname(destination));
      } else {
        if (
          options.expectedRevision &&
          (await fileRevision(stableDestination)) !== options.expectedRevision
        ) {
          throw new AtomicPathChangedError();
        }
        await rename(stableTempPath, stableDestination);
      }
      owned = false;
      if (parentHandle) await parentHandle.sync();
      else await syncDirectory(dirname(destination));
      if (
        !(await directoryStillMatches(dirname(destination), parentIdentity))
      ) {
        throw new AtomicPathChangedError();
      }
    }
    return { updatedAt };
  } catch (error) {
    await handle?.close().catch(() => {});
    if (replacementMayBeCommitted && stagedReplacementRevision && updatedAt) {
      const destinationRevision = await fileRevision(stableDestination).catch(
        () => undefined,
      );
      const previousRevision = replacementValidated
        ? options.expectedRevision
        : await fileRevision(stableTempPath).catch(() => undefined);
      if (
        destinationRevision === stagedReplacementRevision &&
        previousRevision === options.expectedRevision
      ) {
        owned = false;
        await rm(stableTempPath, { force: true }).catch(() => {});
        if (parentHandle) await parentHandle.sync().catch(() => {});
        else await syncDirectory(dirname(destination)).catch(() => {});
        throw new AtomicWriteCommittedError(error, updatedAt);
      }
    }
    if (owned) {
      await rm(stableTempPath, { force: true }).catch(() => {});
      if (
        options.replaceExisting !== false &&
        (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ) {
        throw new AtomicPathChangedError();
      }
    }
    throw error;
  } finally {
    await parentHandle?.close().catch(() => {});
  }
}

export async function commitAtomicTempNoReplace(
  source: string,
  destination: string,
): Promise<void> {
  if (dirname(source) !== dirname(destination)) {
    throw new Error("atomic_temp_not_sibling");
  }
  const stableDirectory = await openStableDirectory(dirname(destination));
  const stableSource = join(stableDirectory.path, basename(source));
  const stableDestination = join(stableDirectory.path, basename(destination));
  try {
    if (
      !(await directoryStillMatches(
        dirname(destination),
        stableDirectory.identity,
      ))
    ) {
      throw new AtomicPathChangedError();
    }
    await link(stableSource, stableDestination);
    if (stableDirectory.handle) await stableDirectory.handle.sync();
    else await syncDirectory(dirname(destination));
    if (
      !(await directoryStillMatches(
        dirname(destination),
        stableDirectory.identity,
      ))
    ) {
      await removeMatchingHardLink(stableSource, stableDestination).catch(
        () => {},
      );
      throw new AtomicPathChangedError();
    }
    await rm(stableSource);
    if (stableDirectory.handle) await stableDirectory.handle.sync();
    else await syncDirectory(dirname(destination));
  } finally {
    await stableDirectory.handle?.close().catch(() => {});
  }
}

export async function copyEntryDurable(
  source: string,
  destination: string,
  onRootOwned: () => Promise<void> | void = () => {},
  options: {
    snapshot?: readonly CopySnapshotEntry[];
    captureSourceRevision?: boolean;
    transformFile?: (input: {
      read: () => Promise<Uint8Array>;
      relativePath: string;
    }) => Promise<Uint8Array | undefined>;
  } = {},
): Promise<{
  treeRevision?: string;
  revision?: string;
  sourceRevision?: string;
}> {
  const copiedEntries: DirectoryTreeSnapshotEntry[] = [];
  const sourceEntries: DirectoryTreeSnapshotEntry[] = [];
  const snapshot = options.snapshot
    ? new Map(options.snapshot.map((entry) => [entry.path, entry]))
    : undefined;
  const snapshotChildren = new Map<string, string[]>();
  for (const entry of options.snapshot ?? []) {
    if (!entry.path) continue;
    const parent = dirname(entry.path) === "." ? "" : dirname(entry.path);
    const children = snapshotChildren.get(parent) ?? [];
    children.push(basename(entry.path));
    snapshotChildren.set(parent, children);
  }
  const rootIsDirectory = snapshot
    ? snapshot.get("")?.kind === "directory"
    : (await lstat(source)).isDirectory();
  let rootRevision: string | undefined;
  let rootSourceRevision: string | undefined;
  const copy = async (
    currentSource: string,
    currentDestination: string,
    root: boolean,
    relativePath: string,
  ): Promise<void> => {
    const frozen = snapshot?.get(relativePath);
    const status = snapshot ? undefined : await lstat(currentSource);
    const kind =
      frozen?.kind ??
      (status?.isSymbolicLink()
        ? "symlink"
        : status?.isFile()
          ? "file"
          : status?.isDirectory()
            ? "directory"
            : undefined);
    if (kind === "symlink") {
      const targetBytes =
        frozen?.kind === "symlink"
          ? frozen.targetBase64 !== undefined
            ? Buffer.from(frozen.targetBase64, "base64")
            : Buffer.from(frozen.target)
          : (await readSymlinkEntry(currentSource)).targetBytes;
      const revision = createHash("sha256")
        .update(Buffer.concat([Buffer.from("symlink\0"), targetBytes]))
        .digest("hex");
      await symlink(targetBytes, currentDestination);
      if (root) await onRootOwned();
      if (relativePath) copiedEntries.push([relativePath, "symlink", revision]);
      else rootRevision = revision;
      if (options.captureSourceRevision) {
        if (relativePath)
          sourceEntries.push([relativePath, "symlink", revision]);
        else rootSourceRevision = revision;
      }
      await syncDirectory(dirname(currentDestination));
      return;
    }
    if (kind === "file") {
      const contentHash = createHash("sha256");
      const sourceHandle = snapshot
        ? undefined
        : await open(currentSource, constants.O_RDONLY | constants.O_NOFOLLOW);
      let destinationHandle: Awaited<ReturnType<typeof open>> | undefined;
      let sourceRevision: string | undefined;
      try {
        const transformed =
          frozen?.kind === "file"
            ? Buffer.from(frozen.contentBase64, "base64")
            : sourceHandle
              ? await options.transformFile?.({
                  read: async () => {
                    const raw = new Uint8Array(await sourceHandle.readFile());
                    if (options.captureSourceRevision)
                      sourceRevision = createHash("sha256")
                        .update(raw)
                        .digest("hex");
                    return raw;
                  },
                  relativePath,
                })
              : undefined;
        destinationHandle = await open(
          currentDestination,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          (status?.mode ?? 0o600) & 0o777,
        );
        if (root) await onRootOwned();
        if (transformed) {
          await destinationHandle.writeFile(transformed);
          contentHash.update(transformed);
        } else if (sourceHandle) {
          const buffer = new Uint8Array(64 * 1024);
          let position = 0;
          while (true) {
            const { bytesRead } = await sourceHandle.read(
              buffer,
              0,
              buffer.length,
              position,
            );
            if (bytesRead === 0) break;
            contentHash.update(buffer.subarray(0, bytesRead));
            let written = 0;
            while (written < bytesRead) {
              const { bytesWritten } = await destinationHandle.write(
                buffer,
                written,
                bytesRead - written,
              );
              if (bytesWritten === 0) throw new Error("trash_copy_stalled");
              written += bytesWritten;
            }
            position += bytesRead;
          }
        }
        await destinationHandle.sync();
        const revision = contentHash.digest("hex");
        if (relativePath) copiedEntries.push([relativePath, "file", revision]);
        else rootRevision = revision;
        if (options.captureSourceRevision) {
          if (relativePath)
            sourceEntries.push([
              relativePath,
              "file",
              sourceRevision ?? revision,
            ]);
          else rootSourceRevision = sourceRevision ?? revision;
        }
      } finally {
        await destinationHandle?.close().catch(() => {});
        await sourceHandle?.close().catch(() => {});
      }
      await syncDirectory(dirname(currentDestination));
      return;
    }
    if (kind !== "directory") {
      throw new CopyEntryError();
    }
    if (relativePath) copiedEntries.push([relativePath, "directory"]);
    if (relativePath && options.captureSourceRevision)
      sourceEntries.push([relativePath, "directory"]);
    const stableSource = snapshot
      ? undefined
      : await openStableDirectory(currentSource);
    let stableDestination:
      | Awaited<ReturnType<typeof openStableDirectory>>
      | undefined;
    try {
      await mkdir(currentDestination, {
        mode: (status?.mode ?? 0o700) & 0o777,
      });
      await syncDirectory(dirname(currentDestination));
      stableDestination = await openStableDirectory(currentDestination);
      if (root) await onRootOwned();
      if (
        !(await directoryStillMatches(
          currentDestination,
          stableDestination.identity,
        ))
      ) {
        throw new AtomicPathChangedError();
      }
      if (stableDestination.handle) await stableDestination.handle.sync();
      else await syncDirectory(dirname(currentDestination));
      const entries = snapshot
        ? (snapshotChildren.get(relativePath) ?? [])
        : await readdir(stableSource?.path ?? currentSource);
      entries.sort((left, right) => left.localeCompare(right));
      for (const entry of entries) {
        await copy(
          join(stableSource?.path ?? currentSource, entry),
          join(stableDestination.path, entry),
          false,
          relativePath ? `${relativePath}/${entry}` : entry,
        );
      }
      if (stableDestination.handle) await stableDestination.handle.sync();
      else await syncDirectory(currentDestination);
      if (
        (stableSource &&
          !(await directoryStillMatches(
            currentSource,
            stableSource.identity,
          ))) ||
        !(await directoryStillMatches(
          currentDestination,
          stableDestination.identity,
        ))
      ) {
        throw new AtomicPathChangedError();
      }
    } finally {
      await stableDestination?.handle?.close().catch(() => {});
      await stableSource?.handle?.close().catch(() => {});
    }
  };

  const stableDestinationParent = await openStableDirectory(
    dirname(destination),
  );
  try {
    await copy(
      source,
      join(stableDestinationParent.path, basename(destination)),
      true,
      "",
    );
    if (
      !(await directoryStillMatches(
        dirname(destination),
        stableDestinationParent.identity,
      ))
    ) {
      throw new AtomicPathChangedError();
    }
  } finally {
    await stableDestinationParent.handle?.close().catch(() => {});
  }
  return rootIsDirectory
    ? {
        treeRevision: createHash("sha256")
          .update(JSON.stringify(copiedEntries))
          .digest("hex"),
        ...(options.captureSourceRevision
          ? {
              sourceRevision: createHash("sha256")
                .update(JSON.stringify(sourceEntries))
                .digest("hex"),
            }
          : {}),
      }
    : {
        revision: rootRevision,
        ...(options.captureSourceRevision
          ? { sourceRevision: rootSourceRevision }
          : {}),
      };
}

export type DirectoryTreeSnapshotEntry = readonly [
  string,
  "directory" | "file" | "symlink",
  string?,
];

async function directorySnapshotRevision(
  root: string,
  allowUnsupported: boolean,
  allowSymlinks = false,
): Promise<{
  revision: string;
  unsupported: boolean;
  entries: Array<
    readonly [string, "directory" | "file" | "symlink" | "unsupported", string?]
  >;
}> {
  const entries: Array<
    readonly [string, "directory" | "file" | "symlink" | "unsupported", string?]
  > = [];
  let unsupported = false;
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const stableDirectory = await openStableDirectory(directory);
    try {
      const children = await readdir(stableDirectory.path, {
        withFileTypes: true,
      });
      children.sort((left, right) => left.name.localeCompare(right.name));
      for (let offset = 0; offset < children.length; offset += 16) {
        const results = await Promise.allSettled(
          children
            .slice(offset, offset + 16)
            .map(async (child): Promise<(typeof entries)[number]> => {
              const path = prefix ? `${prefix}/${child.name}` : child.name;
              const absolutePath = join(stableDirectory.path, child.name);
              const status = await lstat(absolutePath);
              if (status.isSymbolicLink()) {
                if (allowSymlinks) {
                  const entry = await readSymlinkEntry(absolutePath);
                  if (entry.dev !== status.dev || entry.ino !== status.ino)
                    throw new AtomicPathChangedError();
                  return [path, "symlink", entry.revision];
                }
                if (!allowUnsupported)
                  throw new VaultError("symlink_unsupported");
                const target = await readlink(absolutePath);
                const current = await lstat(absolutePath);
                if (
                  !current.isSymbolicLink() ||
                  current.dev !== status.dev ||
                  current.ino !== status.ino
                ) {
                  throw new AtomicPathChangedError();
                }
                unsupported = true;
                return [
                  path,
                  "symlink",
                  JSON.stringify([target, status.dev, status.ino]),
                ];
              }
              if (status.isDirectory()) {
                return [path, "directory"];
              }
              if (!status.isFile()) {
                if (!allowUnsupported) throw new CopyEntryError();
                unsupported = true;
                return [
                  path,
                  "unsupported",
                  JSON.stringify([
                    status.dev,
                    status.ino,
                    status.mode,
                    status.rdev,
                    status.size,
                  ]),
                ];
              }
              const handle = await open(
                absolutePath,
                constants.O_RDONLY | constants.O_NOFOLLOW,
              );
              try {
                const revision = await hashOpenFile(handle);
                return [path, "file", revision];
              } finally {
                await handle.close();
              }
            }),
        );
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
          const entry = result.value;
          entries.push(entry);
          if (entry[1] === "directory") {
            await visit(
              join(stableDirectory.path, basename(entry[0])),
              entry[0],
            );
          }
        }
      }
      if (!(await directoryStillMatches(directory, stableDirectory.identity))) {
        throw new AtomicPathChangedError();
      }
    } finally {
      await stableDirectory.handle?.close().catch(() => {});
    }
  };

  await visit(root, "");
  return {
    revision: createHash("sha256")
      .update(JSON.stringify(entries))
      .digest("hex"),
    unsupported,
    entries,
  };
}

export async function directoryTreeRevision(
  root: string,
  allowSymlinks = false,
): Promise<string> {
  return (await directorySnapshotRevision(root, false, allowSymlinks)).revision;
}

export async function directoryTreeSnapshot(
  root: string,
  allowSymlinks = false,
): Promise<{ revision: string; entries: DirectoryTreeSnapshotEntry[] }> {
  const snapshot = await directorySnapshotRevision(root, false, allowSymlinks);
  return {
    revision: snapshot.revision,
    entries: snapshot.entries as DirectoryTreeSnapshotEntry[],
  };
}

export async function trashDirectoryRevision(
  root: string,
  allowSymlinks = false,
): Promise<{ revision: string; unsupported: boolean }> {
  const snapshot = await directorySnapshotRevision(root, true, allowSymlinks);
  // Unsupported special entries retain the journal's legacy trash-tree-v1 hash.
  return allowSymlinks && snapshot.unsupported
    ? directorySnapshotRevision(root, true)
    : snapshot;
}
