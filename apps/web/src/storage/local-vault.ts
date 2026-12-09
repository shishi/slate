import { type DBSchema, type IDBPDatabase, openDB } from "idb";
import { deleteSlateDatabase } from "./database";

export interface LocalVault {
  read(path: string): Promise<Uint8Array | undefined>;
  write(path: string, content: Uint8Array): Promise<void>;
  list(): Promise<string[]>;
  remove(path: string): Promise<void>;
}

interface IndexedDbLocalVaultSchema extends DBSchema {
  files: {
    key: string;
    value: { path: string; content: Uint8Array };
  };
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
  #closed = false;
  readonly #mutations = new Set<Promise<void>>();

  constructor(private readonly root: FileSystemDirectoryHandle) {}

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.allSettled(this.#mutations);
  }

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
    if (this.#closed) throw new Error("local_vault_closed");
    const writing = this.#write(path, content);
    this.#mutations.add(writing);
    try {
      await writing;
    } finally {
      this.#mutations.delete(writing);
    }
  }

  async #write(path: string, content: Uint8Array): Promise<void> {
    const segments = pathSegments(path);
    const directory = await parentDirectory(this.root, segments, true);
    const handle = await directory.getFileHandle(segments.at(-1) as string, {
      create: true,
    });
    const writable = await handle.createWritable();
    try {
      // A view over a plain ArrayBuffer is written as is; copying 100 MiB costs about 0.1 s.
      await writable.write(
        content.buffer instanceof ArrayBuffer
          ? (content as Uint8Array<ArrayBuffer>)
          : content.slice(),
      );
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
    if (this.#closed) throw new Error("local_vault_closed");
    const removing = this.#remove(path);
    this.#mutations.add(removing);
    try {
      await removing;
    } finally {
      this.#mutations.delete(removing);
    }
  }

  async #remove(path: string): Promise<void> {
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

export class IndexedDbLocalVault implements LocalVault {
  readonly #mutations = new Set<Promise<unknown>>();

  constructor(
    private readonly database: IDBPDatabase<IndexedDbLocalVaultSchema>,
  ) {}

  async close(): Promise<void> {
    this.database.close();
    await Promise.allSettled(this.#mutations);
  }

  async read(path: string): Promise<Uint8Array | undefined> {
    pathSegments(path);
    return (await this.database.get("files", path))?.content.slice();
  }

  async write(path: string, content: Uint8Array): Promise<void> {
    pathSegments(path);
    const writing = this.database.put("files", {
      path,
      content: content.slice(),
    });
    this.#mutations.add(writing);
    try {
      await writing;
    } finally {
      this.#mutations.delete(writing);
    }
  }

  async list(): Promise<string[]> {
    return (await this.database.getAllKeys("files")).sort();
  }

  async remove(path: string): Promise<void> {
    pathSegments(path);
    const removing = this.database.delete("files", path);
    this.#mutations.add(removing);
    try {
      await removing;
    } finally {
      this.#mutations.delete(removing);
    }
  }
}

export async function createLocalVault(
  indexedDbName = "slate-local-vault",
): Promise<LocalVault & { close(): Promise<void> }> {
  const storage = navigator.storage as
    | (StorageManager & {
        getDirectory?: () => Promise<FileSystemDirectoryHandle>;
      })
    | undefined;
  if (typeof storage?.getDirectory === "function") {
    return new OpfsLocalVault(await storage.getDirectory());
  }
  const database = await openDB<IndexedDbLocalVaultSchema>(indexedDbName, 1, {
    upgrade(nextDatabase) {
      nextDatabase.createObjectStore("files", { keyPath: "path" });
    },
  });
  return new IndexedDbLocalVault(database);
}

export async function eraseLocalVault(): Promise<void> {
  if (typeof caches !== "undefined")
    await caches.delete("slate-shared-attachments");
  if (typeof navigator.storage?.getDirectory === "function") {
    const root = (await navigator.storage.getDirectory()) as DirectoryHandle;
    for await (const [name] of root.entries()) {
      await root.removeEntry(name, { recursive: true });
    }
  }
  // A previous browser session may have used the fallback before OPFS existed.
  await deleteSlateDatabase("slate-local-vault");
}
