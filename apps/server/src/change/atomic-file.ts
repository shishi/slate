import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { VaultError } from "../domain/errors";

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

type DirectoryIdentity = { dev: number; ino: number };

async function openStableDirectory(path: string): Promise<{
  handle?: Awaited<ReturnType<typeof open>>;
  identity?: DirectoryIdentity;
  path: string;
}> {
  if (process.platform !== "linux") return { path };
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  const status = await handle.stat();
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

export async function writeAtomicFile(
  destination: string,
  tempPath: string,
  bytes: Uint8Array,
  options: {
    replaceExisting?: boolean;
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
    const updatedAt = (await handle.stat()).mtime.toISOString();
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
      await rename(stableTempPath, stableDestination);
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
    if (owned) await rm(stableTempPath, { force: true }).catch(() => {});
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
): Promise<void> {
  const copy = async (
    currentSource: string,
    currentDestination: string,
    root: boolean,
  ): Promise<void> => {
    const status = await lstat(currentSource);
    if (status.isSymbolicLink()) {
      throw new VaultError("symlink_unsupported");
    }
    if (status.isFile()) {
      const sourceHandle = await open(currentSource, constants.O_RDONLY);
      let destinationHandle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        destinationHandle = await open(
          currentDestination,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          status.mode & 0o777,
        );
        if (root) await onRootOwned();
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
        await destinationHandle.sync();
      } finally {
        await destinationHandle?.close().catch(() => {});
        await sourceHandle.close().catch(() => {});
      }
      await syncDirectory(dirname(currentDestination));
      return;
    }
    if (!status.isDirectory()) {
      throw new CopyEntryError();
    }
    await mkdir(currentDestination, { mode: status.mode & 0o777 });
    if (root) await onRootOwned();
    await syncDirectory(dirname(currentDestination));
    for (const entry of await readdir(currentSource)) {
      await copy(
        join(currentSource, entry),
        join(currentDestination, entry),
        false,
      );
    }
    await syncDirectory(currentDestination);
  };

  await copy(source, destination, true);
}
