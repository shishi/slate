import { type IDBPTransaction, type StoreNames, unwrap } from "idb";
import { localBytesBlob } from "./bytes";
import type { SlateDatabaseSchema } from "./database";
import { canStoreFileContentBlob } from "./file-content-format";
import { supportsOpfsWrites } from "./opfs-file";

export class ByteSnapshotMissingError extends Error {
  constructor() {
    super("byte_snapshot_missing");
  }
}

declare const fileContentIdBrand: unique symbol;
export type FileContentId = string & { readonly [fileContentIdBrand]: true };

export type FileContentRecord = {
  id: FileContentId;
  bytes: Blob | Uint8Array;
};

type ContentTransaction = IDBPTransaction<
  SlateDatabaseSchema,
  ArrayLike<StoreNames<SlateDatabaseSchema>>,
  "readwrite" | "versionchange"
>;

export async function ensureFileContent(
  transaction: ContentTransaction,
  id: FileContentId,
  bytes?: Uint8Array,
  prepared?: Blob,
) {
  const store = transaction.objectStore("fileContents");
  if ((await store.getKey(id)) !== undefined) return;
  if (!bytes) throw new ByteSnapshotMissingError();
  const value =
    canStoreFileContentBlob(unwrap(transaction.db)) &&
    (prepared || !supportsOpfsWrites())
      ? (prepared ?? localBytesBlob(bytes))
      : bytes;
  await store.add({ id, bytes: value });
}

export async function deleteUnownedFileContent(
  transaction: ContentTransaction,
  id: FileContentId,
) {
  const [snapshot, path] = await Promise.all([
    transaction.objectStore("byteSnapshots").getKey(id),
    transaction.objectStore("localFiles").index("contentId").getKey(id),
  ]);
  if (snapshot === undefined && path === undefined)
    await transaction.objectStore("fileContents").delete(id);
}
