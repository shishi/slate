// @vitest-environment node

import "fake-indexeddb/auto";
import { openDB } from "idb";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  deleteSlateDatabase,
  openSlateDatabase,
  upgradeSlateDatabase,
} from "./database";
import {
  createLocalVault,
  eraseLocalVault,
  OpfsLocalVault,
} from "./local-vault";

afterEach(() => vi.unstubAllGlobals());

function memoryOpfs(files: [string, Uint8Array][] = []) {
  const physical = new Map(files);
  const missing = () => new DOMException("missing", "NotFoundError");
  vi.stubGlobal(
    "FileSystemFileHandle",
    class {
      createWritable() {}
    },
  );
  return {
    getFileHandle: async (path: string, options?: { create: boolean }) => {
      if (!physical.has(path) && !options?.create) throw missing();
      return {
        getFile: async () => {
          const bytes = physical.get(path);
          if (!bytes) throw missing();
          return new Blob([bytes.slice()]);
        },
        createWritable: async () => ({
          write: async (bytes: Uint8Array) => physical.set(path, bytes.slice()),
          close: async () => {},
          abort: async () => {},
        }),
      };
    },
    removeEntry: async (path: string) => {
      if (!physical.delete(path)) throw missing();
    },
    async *entries() {
      for (const path of [...physical.keys()]) yield [path, { kind: "file" }];
    },
  };
}

function stubOpfs(getDirectory: () => Promise<unknown>) {
  vi.stubGlobal("navigator", { storage: { getDirectory } });
}

describe("createLocalVault", () => {
  test("closes only after an active OPFS write and rejects later mutations", async () => {
    let finishWrite!: () => void;
    let started!: () => void;
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const write = vi.fn(async () => {
      started();
      await new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
    });
    const root = {
      getFileHandle: vi.fn(async () => ({
        createWritable: async () => ({
          write,
          close: async () => {},
          abort: async () => {},
        }),
      })),
      removeEntry: vi.fn(),
    } as unknown as FileSystemDirectoryHandle;
    const vault = new OpfsLocalVault(root);
    const pending = vault.write("note.md", new Uint8Array([1]));
    await writing;
    let closed = false;
    const closing = vault.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    await expect(vault.write("late.md", new Uint8Array())).rejects.toThrow(
      "local_vault_closed",
    );
    await expect(vault.remove("note.md")).rejects.toThrow("local_vault_closed");
    finishWrite();
    await pending;
    await closing;
    expect(root.getFileHandle).toHaveBeenCalledTimes(1);
    expect(root.removeEntry).not.toHaveBeenCalled();
  });
  test("closing discards a prepared upload before it can replace a local file", async () => {
    const move = vi.fn();
    const writable = { write: vi.fn(), close: vi.fn() };
    const removeEntry = vi.fn(async () => {});
    vi.stubGlobal(
      "FileSystemFileHandle",
      class {
        move() {}
      },
    );
    vi.stubGlobal("navigator", {
      locks: {
        request: async (
          _name: string,
          _options: unknown,
          callback: (lock: object) => Promise<void>,
        ) => callback({}),
      },
    });
    const vault = new OpfsLocalVault({
      getFileHandle: async () => ({
        createWritable: async () => writable,
        move,
      }),
      removeEntry,
    } as unknown as FileSystemDirectoryHandle);
    const prepared = await vault.prepareWrite(new Uint8Array([1, 2, 3]));
    if (!prepared) throw Error("upload did not stage");
    const closing = vault.close();
    await expect(prepared.publish("existing.bin")).rejects.toThrow(
      "local_vault_closed",
    );
    await closing;
    expect(move).not.toHaveBeenCalled();
    expect(removeEntry).toHaveBeenCalledOnce();
  });

  test("persists files in IndexedDB when OPFS is unavailable", async () => {
    vi.stubGlobal("navigator", {});
    const databaseName = "slate-local-vault-fallback-test";
    const db = await openSlateDatabase(databaseName);
    const first = await createLocalVault(db);

    await first.write("notes/day.md", new TextEncoder().encode("draft"));

    await first.close();
    db.close();
    const next = await openSlateDatabase(databaseName);
    const reopened = await createLocalVault(next);
    expect(new TextDecoder().decode(await reopened.read("notes/day.md"))).toBe(
      "draft",
    );
    expect(await reopened.list()).toEqual(["notes/day.md"]);
    await reopened.remove("notes/day.md");
    expect(await reopened.read("notes/day.md")).toBeUndefined();
    await reopened.close();
    next.close();
    await deleteSlateDatabase(databaseName);
  });
});

test("carries fallback files across the schema upgrade and never restores a removed path on retry", async () => {
  vi.stubGlobal("navigator", {});
  const mainName = "slate-old-vault-upgrade";
  const oldVaultName = "slate-local-vault";
  const previousDatabase = await openDB(mainName, 8, {
    upgrade(db) {
      db.createObjectStore("settings", { keyPath: "key" });
      db.createObjectStore("byteSnapshots", { keyPath: "id" });
    },
  });
  previousDatabase.close();
  const previousVault = await openDB(oldVaultName, 1, {
    upgrade(db) {
      db.createObjectStore("files", { keyPath: "path" });
    },
  });
  await previousVault.put("files", {
    path: "original.bin",
    content: new Uint8Array([0, 254, 53]),
  });
  previousVault.close();
  try {
    await upgradeSlateDatabase(mainName);
    const database = await openSlateDatabase(mainName);
    try {
      const vault = await createLocalVault(database);
      expect(await vault.read("original.bin")).toEqual(
        new Uint8Array([0, 254, 53]),
      );
      await vault.remove("original.bin");
      await vault.close();
    } finally {
      database.close();
    }
    await upgradeSlateDatabase(mainName);
    const reopened = await openSlateDatabase(mainName);
    try {
      const vault = await createLocalVault(reopened);
      expect(await vault.read("original.bin")).toBeUndefined();
      await vault.close();
    } finally {
      reopened.close();
    }
  } finally {
    await deleteSlateDatabase(oldVaultName);
    await deleteSlateDatabase(mainName);
  }
});

test("keeps files from the IDB vault readable when OPFS becomes available and removes both copies on deletion", async () => {
  const name = "slate-vault-gained-opfs";
  const db = await openSlateDatabase(name);
  try {
    vi.stubGlobal("navigator", {});
    const fallback = await createLocalVault(db);
    await fallback.write("old.bin", new Uint8Array([21]));
    await fallback.write("both.bin", new Uint8Array([33]));
    await fallback.close();
    const root = memoryOpfs([["both.bin", new Uint8Array([88])]]);
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => root } });
    const vault = await createLocalVault(db);
    expect(await vault.read("old.bin")).toEqual(new Uint8Array([21]));
    expect(await vault.read("both.bin")).toEqual(new Uint8Array([88]));
    expect(await vault.list()).toEqual(["both.bin", "old.bin"]);
    const interrupted = vi
      .spyOn(IDBObjectStore.prototype, "delete")
      .mockImplementationOnce(() => {
        throw new DOMException("interrupted deleting fallback", "AbortError");
      });
    await expect(vault.remove("both.bin")).rejects.toMatchObject({
      name: "AbortError",
    });
    interrupted.mockRestore();
    expect(await vault.read("both.bin")).toEqual(new Uint8Array([88]));
    await vault.remove("both.bin");
    await vault.write("old.bin", new Uint8Array([77]));
    expect(await vault.read("old.bin")).toEqual(new Uint8Array([77]));
    expect(await db.getAllKeys("localFiles")).toEqual([]);
    await vault.close();
    const reopened = await createLocalVault(db);
    expect(await reopened.read("both.bin")).toBeUndefined();
    expect(await reopened.read("old.bin")).toEqual(new Uint8Array([77]));
    await reopened.close();
  } finally {
    db.close();
    await deleteSlateDatabase(name);
  }
});

test("a removal issued while hashing a fallback write leaves the path deleted", async () => {
  vi.stubGlobal("navigator", {});
  const name = "slate-vault-ordered-delete";
  const db = await openSlateDatabase(name);
  const vault = await createLocalVault(db);
  try {
    const write = vault.write("removed.bin", new Uint8Array([13, 25]));
    const remove = vault.remove("removed.bin");
    await Promise.all([write, remove]);
    expect(await vault.read("removed.bin")).toBeUndefined();
    expect(await db.count("fileContents")).toBe(0);
  } finally {
    await vault.close();
    db.close();
    await deleteSlateDatabase(name);
  }
});

describe("when the browser refuses to open OPFS", () => {
  const replica = {
    path: "day.md",
    kind: "text",
    entryType: "file",
    revision: "synced",
    size: 4,
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
  } as const;
  const bytes = new Uint8Array([100, 97, 121, 49]);

  function refuseOpfs(name = "UnknownError") {
    stubOpfs(async () => {
      throw new DOMException("private window", name);
    });
  }

  async function withDatabase<T>(
    use: (database: Awaited<ReturnType<typeof openSlateDatabase>>) => T,
  ): Promise<Awaited<T>> {
    const database = await openSlateDatabase();
    try {
      return await use(database);
    } finally {
      database.close();
    }
  }

  afterEach(() => deleteSlateDatabase());

  test.each(["UnknownError", "SecurityError"])(
    "keeps files in IndexedDB from the first start through a reload (%s)",
    async (name) => {
      memoryOpfs();
      refuseOpfs(name);
      await withDatabase(async (database) => {
        const vault = await createLocalVault(database);
        await database.put("replica", replica);
        await vault.write("day.md", bytes);
        await vault.close();
      });
      await withDatabase(async (database) => {
        const vault = await createLocalVault(database);
        expect(await vault.read("day.md")).toEqual(bytes);
        await vault.close();
      });
    },
  );

  test("stores file contents as Blobs, as in a browser without OPFS", async () => {
    memoryOpfs();
    refuseOpfs();
    await withDatabase(async (database) => {
      const vault = await createLocalVault(database);
      await vault.write("day.md", bytes);
      const [content] = await database.getAll("fileContents");
      expect(content?.bytes).toBeInstanceOf(Blob);
      await vault.close();
    });
  });

  test("stays on IndexedDB for a device that started there when OPFS opens later", async () => {
    const root = memoryOpfs();
    refuseOpfs();
    await withDatabase(async (database) => {
      const first = await createLocalVault(database);
      stubOpfs(async () => root);
      const second = await createLocalVault(database);
      await second.write("day.md", bytes);
      expect(await first.read("day.md")).toEqual(bytes);
      await first.close();
      await second.close();
    });
  });

  test("does not start without the files an earlier version stored in OPFS", async () => {
    const root = memoryOpfs([["day.md", bytes]]);
    await withDatabase(async (database) => {
      await database.put("replica", replica);
      refuseOpfs();
      await expect(createLocalVault(database)).rejects.toMatchObject({
        name: "UnknownError",
      });
      stubOpfs(async () => root);
      const vault = await createLocalVault(database);
      expect(await vault.read("day.md")).toEqual(bytes);
      await vault.close();
    });
  });

  test("starts with the files of an earlier version when the device is full", async () => {
    const root = memoryOpfs([["day.md", bytes]]);
    stubOpfs(async () => root);
    await withDatabase(async (database) => {
      await database.put("replica", replica);
      const full = vi
        .spyOn(IDBObjectStore.prototype, "put")
        .mockImplementation(() => {
          throw new DOMException("full", "QuotaExceededError");
        });
      try {
        const vault = await createLocalVault(database);
        expect(await vault.read("day.md")).toEqual(bytes);
        await vault.close();
      } finally {
        full.mockRestore();
      }
    });
  });

  test("does not start without a file written to OPFS before any other record", async () => {
    const root = memoryOpfs();
    stubOpfs(async () => root);
    await withDatabase(async (database) => {
      const vault = await createLocalVault(database);
      await vault.write("day.md", bytes);
      await vault.close();
      refuseOpfs();
      await expect(createLocalVault(database)).rejects.toMatchObject({
        name: "UnknownError",
      });
    });
  });

  test("erases a device that keeps its files in IndexedDB", async () => {
    memoryOpfs();
    refuseOpfs();
    await withDatabase(async (database) => {
      const vault = await createLocalVault(database);
      await database.put("replica", replica);
      await vault.close();
    });
    await expect(eraseLocalVault()).resolves.toBeUndefined();
    await deleteSlateDatabase();
    // The erasure can be interrupted here and run again.
    await expect(eraseLocalVault()).resolves.toBeUndefined();
  });

  test("does not report files left in OPFS as erased", async () => {
    memoryOpfs([["day.md", bytes]]);
    await withDatabase((database) => database.put("replica", replica));
    refuseOpfs();
    await expect(eraseLocalVault()).rejects.toMatchObject({
      name: "UnknownError",
    });
  });
});

test("deletes a database whose connection is still closing", async () => {
  const name = "slate-closing";
  const database = await openDB(name, 1, {
    blocking() {},
  });
  const deleting = deleteSlateDatabase(name);
  // WebKit can report such a connection as blocking the deletion.
  await new Promise((resolve) => setTimeout(resolve, 20));
  database.close();
  await expect(deleting).resolves.toBeUndefined();
});
