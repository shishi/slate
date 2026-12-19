let opfsInUse = true;

/** Records for this session whether the device keeps its files in OPFS. */
export function setOpfsInUse(inUse: boolean): void {
  opfsInUse = inUse;
}

export function supportsOpfsWrites(): boolean {
  return (
    opfsInUse &&
    typeof globalThis.navigator?.storage?.getDirectory === "function" &&
    typeof globalThis.FileSystemFileHandle?.prototype.createWritable ===
      "function"
  );
}

export async function parentDirectory(
  root: FileSystemDirectoryHandle,
  segments: string[],
  create: boolean,
): Promise<FileSystemDirectoryHandle> {
  let directory = root;
  for (const segment of segments.slice(0, -1)) {
    directory = await directory.getDirectoryHandle(segment, { create });
  }
  return directory;
}

export async function readOpfsFile(
  root: FileSystemDirectoryHandle,
  segments: string[],
): Promise<File | undefined> {
  try {
    const directory = await parentDirectory(root, segments, false);
    const handle = await directory.getFileHandle(segments.at(-1) as string);
    return await handle.getFile();
  } catch (error) {
    if (
      error instanceof DOMException &&
      (error.name === "NotFoundError" || error.name === "TypeMismatchError")
    )
      return undefined;
    throw error;
  }
}

export async function removeOpfsFile(
  root: FileSystemDirectoryHandle,
  segments: string[],
): Promise<void> {
  try {
    const directory = await parentDirectory(root, segments, false);
    await directory.removeEntry(segments.at(-1) as string);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return;
    throw error;
  }
}
