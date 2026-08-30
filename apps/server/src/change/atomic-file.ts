import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { VaultError } from "../domain/errors";

export class CopyEntryError extends Error {
  readonly code = "unsupported_entry_type";

  constructor() {
    super("unsupported_entry_type");
    this.name = "CopyEntryError";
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
): Promise<{ updatedAt: string }> {
  if (dirname(destination) !== dirname(tempPath)) {
    throw new Error("atomic_temp_not_sibling");
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let owned = false;
  try {
    handle = await open(
      tempPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    owned = true;
    await handle.writeFile(bytes);
    await handle.sync();
    const updatedAt = (await handle.stat()).mtime.toISOString();
    await handle.close();
    handle = undefined;
    await renameAndSync(tempPath, destination);
    return { updatedAt };
  } catch (error) {
    await handle?.close().catch(() => {});
    if (owned) await rm(tempPath, { force: true }).catch(() => {});
    throw error;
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
