import { wrap } from "idb";

const blobSupport = new WeakMap<IDBDatabase, boolean>();

export function canStoreFileContentBlob(database: IDBDatabase): boolean {
  return blobSupport.get(database) === true;
}

export async function prepareFileContentFormat(
  database: IDBDatabase,
): Promise<void> {
  if (blobSupport.has(database)) return;
  const transaction = wrap(database).transaction("settings", "readwrite");
  const key = "fileContentBlobProbe";
  let supported = false;
  try {
    const checking = async () => {
      await transaction.store.put({ key, value: new Blob(["x"]) });
      const record = await transaction.store.get(key);
      await transaction.store.delete(key);
      return record?.value;
    };
    const [value] = await Promise.all([checking(), transaction.done]);
    supported =
      value instanceof Blob &&
      typeof value.arrayBuffer === "function" &&
      new Uint8Array(await value.arrayBuffer())[0] === 120;
  } catch {
    // Private WebKit can expose Blob while refusing to store it in IndexedDB.
    try {
      transaction.abort();
    } catch {
      // The failed write may have already aborted the transaction.
    }
  }
  blobSupport.set(database, supported);
}
