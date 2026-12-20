import { hashByteCopy } from "../ui/browser-crypto";
import { createBrowserMutationGate } from "./browser-mutation";
import {
  type ByteSnapshotId,
  commitAtomically,
  writeAtomically,
} from "./byte-snapshots";
import { readStoredBytes } from "./bytes";
import {
  deleteSlateDatabase,
  durableTransaction,
  openSlateDatabase,
  type SlateDatabase,
} from "./database";
import {
  ByteSnapshotMissingError,
  deleteUnownedFileContent,
  ensureFileContent,
  type FileContentRecord,
} from "./file-contents";
import {
  parentDirectory,
  readOpfsFile,
  removeOpfsFile,
  setOpfsInUse,
  supportsOpfsWrites,
} from "./opfs-file";

export interface PreparedVaultWrite {
  publish(path: string): Promise<void>;
  discard(): Promise<void>;
}

export interface LocalVault {
  prepareWrite?(
    content: Uint8Array | Blob,
  ): Promise<PreparedVaultWrite | undefined>;
  read(path: string): Promise<Uint8Array | undefined>;
  readContent?(path: string): Promise<FileContentRecord | undefined>;
  write(
    path: string,
    content: Uint8Array,
    contentId?: ByteSnapshotId,
  ): Promise<void>;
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

const uploadStageName = ".slate-tmp-upload-cache";
const uploadStageLock = "slate-local-vault-upload-cache";

async function removeUploadStage(root: FileSystemDirectoryHandle) {
  try {
    await root.removeEntry(uploadStageName);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError"))
      throw error;
  }
}

export class OpfsLocalVault implements LocalVault {
  #closed = false;
  readonly #cancelPreparations = new Set<() => void>();
  readonly #mutations = new Set<Promise<void>>();

  constructor(
    private readonly root: FileSystemDirectoryHandle,
    private readonly fallback?: IndexedDbLocalVault,
  ) {}

  async close(): Promise<void> {
    this.#closed = true;
    for (const cancel of this.#cancelPreparations) cancel();
    await Promise.allSettled(this.#mutations);
    await this.fallback?.close();
  }

  async read(path: string): Promise<Uint8Array | undefined> {
    const replacement = await this.fallback?.readContent(path, true);
    if (replacement) return readStoredBytes(replacement.bytes);
    const file = await readOpfsFile(this.root, pathSegments(path));
    return file
      ? new Uint8Array(await file.arrayBuffer())
      : this.fallback?.read(path);
  }

  async write(
    path: string,
    content: Uint8Array,
    contentId?: ByteSnapshotId,
  ): Promise<void> {
    if (this.#closed) throw new Error("local_vault_closed");
    if (this.fallback?.previousRoot)
      return this.fallback.write(path, content, contentId);
    const writing = this.#write(path, content);
    this.#mutations.add(writing);
    try {
      await writing;
    } finally {
      this.#mutations.delete(writing);
    }
  }

  async #write(path: string, content: Uint8Array | Blob): Promise<void> {
    const segments = pathSegments(path);
    const directory = await parentDirectory(this.root, segments, true);
    const handle = await directory.getFileHandle(segments.at(-1) as string, {
      create: true,
    });
    const writable = await handle.createWritable();
    try {
      // A view over a plain ArrayBuffer is written as is; copying 100 MiB costs about 0.1 s.
      await writable.write(
        content instanceof Blob
          ? content
          : content.buffer instanceof ArrayBuffer
            ? (content as Uint8Array<ArrayBuffer>)
            : content.slice(),
      );
      await writable.close();
    } catch (error) {
      await writable.abort(error);
      throw error;
    }
    await this.fallback?.remove(path);
  }

  async prepareWrite(
    content: Uint8Array | Blob,
  ): Promise<PreparedVaultWrite | undefined> {
    if (
      this.#closed ||
      this.fallback?.previousRoot ||
      typeof FileSystemFileHandle === "undefined" ||
      !("move" in FileSystemFileHandle.prototype) ||
      !navigator.locks
    )
      return;
    const ready = Promise.withResolvers<PreparedVaultWrite | undefined>();
    const destination = Promise.withResolvers<string | undefined>();
    const cancel = () => destination.resolve(undefined);
    this.#cancelPreparations.add(cancel);
    const work = navigator.locks.request(
      uploadStageLock,
      { ifAvailable: true },
      async (lock) => {
        if (!lock || this.#closed) return;
        try {
          await this.#write(uploadStageName, content);
          const handle = (await this.root.getFileHandle(
            uploadStageName,
          )) as FileSystemFileHandle & {
            move(
              parent: FileSystemDirectoryHandle,
              name: string,
            ): Promise<void>;
          };
          ready.resolve({
            publish: async (path) => {
              if (this.#closed) throw new Error("local_vault_closed");
              destination.resolve(path);
              await work;
            },
            discard() {
              destination.resolve(undefined);
              return work.catch(() => undefined);
            },
          });
          const path = await destination.promise;
          if (path) {
            const segments = pathSegments(path);
            const directory = await parentDirectory(this.root, segments, true);
            await handle.move(directory, segments.at(-1) as string);
            await this.fallback?.remove(path);
          }
        } finally {
          await removeUploadStage(this.root);
        }
      },
    );
    this.#mutations.add(work);
    const settled = () => {
      this.#cancelPreparations.delete(cancel);
      this.#mutations.delete(work);
      ready.resolve(undefined);
    };
    void work.then(settled, settled);
    return ready.promise;
  }

  async list(): Promise<string[]> {
    const paths: string[] = [];
    const visit = async (directory: DirectoryHandle, prefix: string) => {
      for await (const [name, handle] of directory.entries()) {
        if (!prefix && name === uploadStageName) continue;
        const path = prefix ? `${prefix}/${name}` : name;
        if (handle.kind === "file") paths.push(path);
        else await visit(handle as DirectoryHandle, path);
      }
    };
    await visit(this.root as DirectoryHandle, "");
    return this.fallback
      ? [...new Set([...paths, ...(await this.fallback.list())])].sort()
      : paths.sort();
  }

  async remove(path: string): Promise<void> {
    if (this.#closed) throw new Error("local_vault_closed");
    const removing = this.fallback
      ? this.fallback.remove(path, this.root)
      : removeOpfsFile(this.root, pathSegments(path));
    this.#mutations.add(removing);
    try {
      await removing;
    } finally {
      this.#mutations.delete(removing);
    }
  }
}

class IndexedDbLocalVault implements LocalVault {
  readonly #mutations = new Map<string, Promise<void>>();
  #closed = false;
  constructor(
    private readonly database: SlateDatabase,
    readonly previousRoot?: FileSystemDirectoryHandle,
  ) {}

  async close() {
    this.#closed = true;
    await Promise.allSettled(this.#mutations.values());
  }

  async readContent(path: string, replacementsOnly = false) {
    pathSegments(path);
    const tx = this.database.transaction(["localFiles", "fileContents"]);
    const file = await tx.objectStore("localFiles").get(path);
    if (!file || (replacementsOnly && !file.replacesOpfs)) return undefined;
    const content = await tx.objectStore("fileContents").get(file.contentId);
    if (!content) throw new ByteSnapshotMissingError();
    return content;
  }

  async read(path: string) {
    const file = await this.readContent(path);
    return file && readStoredBytes(file.bytes);
  }

  async finishOpfsReplacement(
    root: FileSystemDirectoryHandle,
    path: string,
    id: ByteSnapshotId,
  ) {
    const segments = pathSegments(path);
    try {
      if (await readOpfsFile(root, segments))
        await removeOpfsFile(root, segments);
      await writeAtomically(this.database, ["localFiles"], async (tx) => {
        const files = tx.objectStore("localFiles");
        const row = await files.get(path);
        if (row?.replacesOpfs && row.contentId === id)
          await files.put({ path, contentId: id });
      });
    } catch {
      // The committed IDB file stays readable. Startup retries removal of the older file.
    }
  }

  async #mutate(path: string, apply: () => Promise<void>) {
    pathSegments(path);
    if (this.#closed) throw new Error("local_vault_closed");
    // Hashing precedes the transaction, so a later removal must wait for a write to the same path.
    const previous = this.#mutations.get(path);
    const current = previous ? previous.then(apply, apply) : apply();
    this.#mutations.set(path, current);
    try {
      await current;
    } finally {
      if (this.#mutations.get(path) === current) this.#mutations.delete(path);
    }
  }

  write(path: string, bytes: Uint8Array, contentId?: ByteSnapshotId) {
    return this.#mutate(path, async () => {
      const input = contentId
        ? { digest: contentId, bytes: undefined }
        : await hashByteCopy(bytes);
      const id = input.digest as ByteSnapshotId;
      const replacesPhysicalFile =
        this.previousRoot &&
        Boolean(await readOpfsFile(this.previousRoot, pathSegments(path)));
      const stores = ["localFiles", "fileContents", "byteSnapshots"] as const;
      const transaction = replacesPhysicalFile
        ? durableTransaction(this.database, stores)
        : this.database.transaction(stores, "readwrite");
      await commitAtomically(transaction, async (tx) => {
        await ensureFileContent(tx, id, input.bytes);
        const files = tx.objectStore("localFiles");
        const old = await files.get(path);
        const replacesOpfs = replacesPhysicalFile ?? Boolean(old?.replacesOpfs);
        if (old?.contentId === id && Boolean(old.replacesOpfs) === replacesOpfs)
          return;
        await files.put({
          path,
          contentId: id,
          ...(replacesOpfs ? { replacesOpfs: true as const } : {}),
        });
        if (old) await deleteUnownedFileContent(tx, old.contentId);
      });
      if (this.previousRoot && replacesPhysicalFile)
        await this.finishOpfsReplacement(this.previousRoot, path, id);
    });
  }

  async list() {
    return this.database.getAllKeys("localFiles");
  }

  remove(path: string, root = this.previousRoot) {
    return this.#mutate(path, async () => {
      // An interrupted removal must keep the version readers currently see.
      const replacesOpfs =
        root && (await this.database.get("localFiles", path))?.replacesOpfs;
      if (root && replacesOpfs) await removeOpfsFile(root, pathSegments(path));
      await writeAtomically(
        this.database,
        ["localFiles", "fileContents", "byteSnapshots"],
        async (tx) => {
          const files = tx.objectStore("localFiles");
          const old = await files.get(path);
          if (!old) return;
          await files.delete(path);
          await deleteUnownedFileContent(tx, old.contentId);
        },
      );
      if (root && !replacesOpfs) await removeOpfsFile(root, pathSegments(path));
    });
  }
}

function chooseFileStorage(database: SlateDatabase, opfsOpened: boolean) {
  const stores = [...database.objectStoreNames];
  return commitAtomically(
    durableTransaction(database, stores),
    async (transaction) => {
      const settings = transaction.objectStore("settings");
      const stored = await settings.get("fileStorage");
      if (stored?.key === "fileStorage") return stored.value;
      const counts = await Promise.all(
        stores.map((store) => transaction.objectStore(store).count()),
      );
      // These records already rule out a fallback, and a full device cannot store another.
      if (counts.some((count) => count > 0)) return "opfs";
      const value = opfsOpened ? "opfs" : "indexeddb";
      await settings.put({ key: "fileStorage", value });
      return value;
    },
  );
}

/**
 * Returns undefined when this device keeps its files in IndexedDB. Safari and
 * Firefox private windows have getDirectory() but reject it, and a passing
 * failure looks the same. Only a device without any records may fall back then:
 * otherwise files already in OPFS would seem missing.
 */
async function openOpfsRoot(
  database: SlateDatabase,
): Promise<FileSystemDirectoryHandle | undefined> {
  if (typeof navigator.storage?.getDirectory !== "function") return undefined;
  const stored = await database.get("settings", "fileStorage");
  if (stored?.value === "indexeddb") return undefined;
  const opening = navigator.storage.getDirectory();
  const opened = await opening.then(
    () => true,
    () => false,
  );
  const storage = stored?.value ?? (await chooseFileStorage(database, opened));
  return storage === "indexeddb" ? undefined : opening;
}

export async function createLocalVault(
  database: SlateDatabase,
): Promise<LocalVault & { close(): Promise<void> }> {
  const root = await openOpfsRoot(database);
  setOpfsInUse(Boolean(root));
  if (root) {
    if (navigator.locks)
      await navigator.locks.request(
        uploadStageLock,
        { ifAvailable: true },
        async (lock) => {
          if (lock) await removeUploadStage(root);
        },
      );
    const writable = supportsOpfsWrites();
    const files = await database.getAll("localFiles");
    if (writable && !files.length) return new OpfsLocalVault(root);
    const fallback = new IndexedDbLocalVault(
      database,
      writable ? undefined : root,
    );
    const interrupted = files.filter((file) => file.replacesOpfs);
    if (interrupted.length)
      await createBrowserMutationGate().runExclusive(async () => {
        for (const { path } of interrupted) {
          const row = await database.get("localFiles", path);
          if (!row?.replacesOpfs) continue;
          await fallback.finishOpfsReplacement(root, path, row.contentId);
        }
      });
    return new OpfsLocalVault(root, fallback);
  }
  return new IndexedDbLocalVault(database);
}

export async function eraseLocalVault(): Promise<void> {
  if (typeof caches !== "undefined")
    await caches.delete("slate-shared-attachments");
  if (typeof navigator.storage?.getDirectory === "function") {
    const root = (await navigator.storage.getDirectory().catch(async () => {
      const database = await openSlateDatabase();
      try {
        return await openOpfsRoot(database);
      } finally {
        database.close();
      }
    })) as DirectoryHandle | undefined;
    if (root)
      for await (const [name] of root.entries()) {
        await root.removeEntry(name, { recursive: true });
      }
  }
  // A previous browser session may have used the fallback before OPFS existed.
  await deleteSlateDatabase("slate-local-vault");
}
