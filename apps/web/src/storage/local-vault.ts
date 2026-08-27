export interface LocalVault {
  read(path: string): Promise<Uint8Array | undefined>;
  write(path: string, content: Uint8Array): Promise<void>;
  list(): Promise<string[]>;
  remove(path: string): Promise<void>;
}

type DirectoryHandle = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

function pathSegments(path: string): string[] {
  const segments = path.split("/");
  if (
    path.startsWith("/") ||
    path.includes("\\") ||
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    throw new Error("invalid_local_vault_path");
  }
  return segments;
}

async function parentDirectory(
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

export class OpfsLocalVault implements LocalVault {
  constructor(private readonly root: FileSystemDirectoryHandle) {}

  async read(path: string): Promise<Uint8Array | undefined> {
    const segments = pathSegments(path);
    try {
      const directory = await parentDirectory(this.root, segments, false);
      const handle = await directory.getFileHandle(segments.at(-1) as string);
      return new Uint8Array(await (await handle.getFile()).arrayBuffer());
    } catch (error) {
      if (
        error instanceof DOMException &&
        (error.name === "NotFoundError" || error.name === "TypeMismatchError")
      ) {
        return undefined;
      }
      throw error;
    }
  }

  async write(path: string, content: Uint8Array): Promise<void> {
    const segments = pathSegments(path);
    const directory = await parentDirectory(this.root, segments, true);
    const handle = await directory.getFileHandle(segments.at(-1) as string, {
      create: true,
    });
    const writable = await handle.createWritable();
    try {
      await writable.write(content.slice().buffer);
      await writable.close();
    } catch (error) {
      await writable.abort(error);
      throw error;
    }
  }

  async list(): Promise<string[]> {
    const paths: string[] = [];
    const visit = async (directory: DirectoryHandle, prefix: string) => {
      for await (const [name, handle] of directory.entries()) {
        const path = prefix ? `${prefix}/${name}` : name;
        if (handle.kind === "file") paths.push(path);
        else await visit(handle as DirectoryHandle, path);
      }
    };
    await visit(this.root as DirectoryHandle, "");
    return paths.sort();
  }

  async remove(path: string): Promise<void> {
    const segments = pathSegments(path);
    try {
      const directory = await parentDirectory(this.root, segments, false);
      await directory.removeEntry(segments.at(-1) as string);
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotFoundError")
        return;
      throw error;
    }
  }
}

export async function createLocalVault(): Promise<LocalVault> {
  const storage = navigator.storage as StorageManager & {
    getDirectory(): Promise<FileSystemDirectoryHandle>;
  };
  return new OpfsLocalVault(await storage.getDirectory());
}
