// @vitest-environment node

import "fake-indexeddb/auto";
import { deleteDB, openDB, unwrap } from "idb";
import { expect, test, vi } from "vitest";
import {
  canStoreFileContentBlob,
  prepareFileContentFormat,
} from "./file-content-format";

test.each([true, false])(
  "checks Blob storage on the current connection (supported: %s)",
  async (supported) => {
    const name = `slate-file-format-${supported}`;
    const db = await openDB(name, 1, {
      upgrade(database) {
        database.createObjectStore("settings", { keyPath: "key" });
      },
    });
    try {
      await db.put("settings", { key: "assetDirectory", value: "files" });
      const put = IDBObjectStore.prototype.put;
      const probe = vi
        .spyOn(IDBObjectStore.prototype, "put")
        .mockImplementation(function (this: IDBObjectStore, value, key) {
          if (!supported && value.value instanceof Blob)
            throw new DOMException("Blob storage unavailable", "UnknownError");
          return put.call(this, value, key);
        });
      await prepareFileContentFormat(unwrap(db));
      expect(canStoreFileContentBlob(unwrap(db))).toBe(supported);
      await prepareFileContentFormat(unwrap(db));
      expect(probe).toHaveBeenCalledTimes(1);
      expect(await db.getAll("settings")).toEqual([
        { key: "assetDirectory", value: "files" },
      ]);
    } finally {
      vi.restoreAllMocks();
      db.close();
      await deleteDB(name);
    }
  },
);
