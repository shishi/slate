// @vitest-environment node

import "fake-indexeddb/auto";
import { openDB } from "idb";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DatabaseUpgradeBlockedError,
  deleteSlateDatabase,
  openSlateDatabase,
  readPendingTrashOperations,
  upgradeSlateDatabase,
} from "./database";

const databaseNames = new Set<string>();

async function openLegacyVersion2(name: string) {
  databaseNames.add(name);
  return openDB(name, 2, {
    upgrade(database) {
      database.createObjectStore("drafts", { keyPath: "path" });
      database.createObjectStore("replica", { keyPath: "path" });
      database.createObjectStore("pendingOperations", {
        keyPath: "operationId",
      });
      database.createObjectStore("conflicts", { keyPath: "operationId" });
      database.createObjectStore("settings", { keyPath: "key" });
    },
  });
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const name of databaseNames) await deleteSlateDatabase(name);
  databaseNames.clear();
});

describe("trash index migration", () => {
  test("does not retain a settled opening when abort arrives before public cleanup", async () => {
    const name = "slate-abort-after-open-success";
    databaseNames.add(name);
    await upgradeSlateDatabase(name);
    const controller = new AbortController();
    const open = indexedDB.open.bind(indexedDB);
    vi.spyOn(indexedDB, "open").mockImplementation((databaseName, version) => {
      const request = open(databaseName, version);
      if (databaseName === name && version === 6)
        request.addEventListener(
          "success",
          () => {
            queueMicrotask(() => queueMicrotask(() => controller.abort()));
          },
          { once: true },
        );
      return request;
    });
    await upgradeSlateDatabase(name, controller.signal).catch((error) => {
      expect(error).toMatchObject({ name: "AbortError" });
    });
    expect(controller.signal.aborted).toBe(true);
    const reopened = await openSlateDatabase(name);
    expect(reopened.version).toBe(6);
    reopened.close();
  });

  test.each([1, 2, 3, 4, 5])(
    "preserves stores and payloads while upgrading v%s",
    async (version) => {
      const name = `slate-trash-upgrade-${version}`;
      databaseNames.add(name);
      const legacy = await openDB(name, version, {
        upgrade(database) {
          database.createObjectStore("drafts", { keyPath: "path" });
          if (version >= 2) {
            database.createObjectStore("replica", { keyPath: "path" });
            database.createObjectStore("pendingOperations", {
              keyPath: "operationId",
            });
            database.createObjectStore("conflicts", { keyPath: "operationId" });
            database.createObjectStore("settings", { keyPath: "key" });
          }
          if (version >= 3)
            database.createObjectStore("moveIntents", {
              keyPath: "operationId",
            });
          if (version >= 4)
            database.createObjectStore("undoIntents", {
              keyPath: "operationId",
            });
        },
      });
      const fixtures = {
        drafts: {
          path: "kept.md",
          revision: 2,
          baseRevision: "base",
          content: "draft",
          updatedAt: 3,
        },
        replica: {
          path: "kept.bin",
          kind: "binary",
          revision: "base",
          size: 3,
          synced: false,
          onlineOnly: false,
          lastAccessed: 1,
        },
        pendingOperations: {
          operationId: "kept-upload",
          path: "kept.bin",
          baseRevision: "base",
          content: "",
          createdAt: 4,
          upload: {
            actor: "user",
            client: "slate-web",
            content: new Uint8Array([0, 128, 255]),
            mediaType: "application/octet-stream",
          },
        },
        conflicts: {
          operationId: "kept-conflict",
          path: "other.md",
          baseRevision: "base",
          localValue: "local",
          serverValue: "server",
          serverRevision: "server-2",
          createdAt: 4,
        },
        settings: { key: "persistentStorage", value: true },
        moveIntents: {
          operationId: "kept-move",
          actor: "user",
          client: "slate-web",
          sourcePath: "source.md",
          destinationPath: "destination.md",
          status: "queued",
          mappings: [],
          createdAt: 4,
        },
        undoIntents: {
          operationId: "kept-undo",
          actor: "user",
          client: "slate-web",
          targetOperationId: "kept-move",
          createdAt: 5,
        },
      };
      const records = [...legacy.objectStoreNames].map((store) => ({
        store: store as keyof typeof fixtures,
        value: fixtures[store as keyof typeof fixtures],
      }));
      for (const { store, value } of records) await legacy.put(store, value);
      legacy.close();
      await upgradeSlateDatabase(name);
      const current = await openSlateDatabase(name);
      try {
        expect(current.version).toBe(6);
        expect([...current.objectStoreNames]).toEqual([
          "conflicts",
          "drafts",
          "moveIntents",
          "pendingOperations",
          "replica",
          "settings",
          "undoIntents",
        ]);
        expect(
          current
            .transaction("pendingOperations")
            .store.indexNames.contains("trashActor"),
        ).toBe(true);
        for (const { store, value } of records)
          expect(await current.getAll(store)).toEqual([value]);
      } finally {
        current.close();
      }
    },
  );

  test.each([5, 6])(
    "finds every pending trash after same-ID replacement in v%s",
    async (version) => {
      const name = `slate-trash-query-${version}`;
      databaseNames.add(name);
      if (version === 6) await upgradeSlateDatabase(name);
      const database = await openSlateDatabase(name);
      try {
        const base = {
          operationId: "same-id",
          path: "file.bin",
          baseRevision: "base",
          content: "",
          createdAt: 7,
        };
        await database.put("pendingOperations", {
          ...base,
          upload: {
            actor: "user",
            client: "slate-web",
            content: new Uint8Array([0, 255]),
            mediaType: "application/octet-stream",
          },
        });
        expect(await readPendingTrashOperations(database)).toEqual([]);
        const records = ["", "user", "user", "other"].map((actor, index) => ({
          ...base,
          operationId: index ? `trash-${index}` : base.operationId,
          trash: {
            actor,
            client: "slate-web",
            items: [
              {
                path: `${index}.bin`,
                baseRevision: "base",
                content: new Uint8Array([index, 255]),
                replica: {
                  path: `${index}.bin`,
                  kind: "binary" as const,
                  revision: "base",
                  size: 2,
                  synced: true,
                  onlineOnly: false,
                  lastAccessed: 1,
                },
              },
            ],
          },
        }));
        for (const record of records)
          await database.put("pendingOperations", record);
        expect(
          (await readPendingTrashOperations(database)).sort((a, b) =>
            a.operationId.localeCompare(b.operationId),
          ),
        ).toEqual(records);
        await database.delete("pendingOperations", base.operationId);
        expect(
          (await readPendingTrashOperations(database)).sort((a, b) =>
            a.operationId.localeCompare(b.operationId),
          ),
        ).toEqual(records.slice(1));
      } finally {
        database.close();
      }
    },
  );

  test("rejects retries until a blocked raw migration settles without altering v5", async () => {
    const name = "slate-trash-blocked";
    databaseNames.add(name);
    (await openSlateDatabase(name)).close();
    const legacy = await openDB(name, 5);
    let retry: Promise<void> | undefined;
    try {
      await expect(upgradeSlateDatabase(name)).rejects.toBeInstanceOf(
        DatabaseUpgradeBlockedError,
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      retry = upgradeSlateDatabase(name);
      const result = Promise.race([
        retry.catch((error) => error),
        new Promise((resolve) =>
          setTimeout(() => resolve("still queued"), 2000),
        ),
      ]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await result).toBeInstanceOf(DatabaseUpgradeBlockedError);
    } finally {
      legacy.close();
      vi.useRealTimers();
      await retry?.catch(() => undefined);
    }
    (await openDB(name)).close();
    const current = await openSlateDatabase(name);
    expect(current.version).toBe(5);
    expect(
      current
        .transaction("pendingOperations")
        .store.indexNames.contains("trashActor"),
    ).toBe(false);
    current.close();
    await upgradeSlateDatabase(name);
    const retried = await openSlateDatabase(name);
    expect(retried.version).toBe(6);
    retried.close();
  });

  test.each(["timeout", "abort"])(
    "rejects an unstarted open from another module after %s and keeps retries finite",
    async (mode) => {
      const name = `slate-queued-other-module-${mode}`;
      databaseNames.add(name);
      (await openSlateDatabase(name)).close();
      const legacy = await openDB(name, 5);
      let opening: Promise<void> | undefined;
      let retry: Promise<unknown> | undefined;
      try {
        await expect(upgradeSlateDatabase(name)).rejects.toBeInstanceOf(
          DatabaseUpgradeBlockedError,
        );
        vi.resetModules();
        const other = await import("./database");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const controller = new AbortController();
        opening = other.upgradeSlateDatabase(name, controller.signal);
        const first = Promise.race([
          opening.catch((error) => error),
          new Promise((resolve) =>
            setTimeout(() => resolve("still queued"), 2001),
          ),
        ]);
        if (mode === "abort") controller.abort();
        await vi.advanceTimersByTimeAsync(2001);
        expect(await first).toMatchObject(
          mode === "abort"
            ? { name: "AbortError" }
            : { message: "database_open_start_timeout" },
        );
        retry = other.openSlateDatabase(name).then((database) => {
          database.close();
        });
        const second = Promise.race([
          retry.catch((error) => error),
          new Promise((resolve) =>
            setTimeout(() => resolve("still queued"), 2001),
          ),
        ]);
        await vi.advanceTimersByTimeAsync(2001);
        expect(await second).toBeInstanceOf(other.DatabaseUpgradeBlockedError);
      } finally {
        legacy.close();
        vi.useRealTimers();
        await Promise.allSettled([opening, retry]);
      }
      (await openDB(name)).close();
      const current = await openSlateDatabase(name);
      expect(current.version).toBe(5);
      current.close();
    },
  );

  test("does not apply the open-start deadline after migration begins", async () => {
    const name = "slate-started-upgrade";
    databaseNames.add(name);
    (await openSlateDatabase(name)).close();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const createIndex = IDBObjectStore.prototype.createIndex;
    vi.spyOn(IDBObjectStore.prototype, "createIndex").mockImplementationOnce(
      function (this: IDBObjectStore, ...args) {
        vi.advanceTimersByTime(2001);
        return createIndex.apply(this, args);
      },
    );
    await upgradeSlateDatabase(name);
    const current = await openSlateDatabase(name);
    expect(current.version).toBe(6);
    current.close();
    await vi.advanceTimersByTimeAsync(2001);
    (await openSlateDatabase(name)).close();
  });

  test.each(["QuotaExceededError", "UnknownError", "NotAllowedError"])(
    "waits for aborted migration and preserves its %s cause",
    async (nameOfError) => {
      const name = `slate-trash-failed-${nameOfError}`;
      databaseNames.add(name);
      (await openSlateDatabase(name)).close();
      let aborted = false;
      const failure = new DOMException("index unavailable", nameOfError);
      vi.spyOn(IDBObjectStore.prototype, "createIndex").mockImplementationOnce(
        function (this: IDBObjectStore) {
          this.transaction.addEventListener("abort", () => {
            aborted = true;
          });
          throw failure;
        },
      );
      await expect(upgradeSlateDatabase(name)).rejects.toBe(failure);
      expect(aborted).toBe(true);
      const current = await openSlateDatabase(name);
      expect(current.version).toBe(5);
      current.close();
    },
  );

  test("waits for transaction abort when cancelled during index creation", async () => {
    const name = "slate-trash-aborted";
    databaseNames.add(name);
    (await openSlateDatabase(name)).close();
    const controller = new AbortController();
    let aborted = false;
    const createIndex = IDBObjectStore.prototype.createIndex;
    vi.spyOn(IDBObjectStore.prototype, "createIndex").mockImplementationOnce(
      function (this: IDBObjectStore, ...args) {
        this.transaction.addEventListener("abort", () => {
          aborted = true;
        });
        const index = createIndex.apply(this, args);
        controller.abort();
        return index;
      },
    );
    await expect(
      upgradeSlateDatabase(name, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(aborted).toBe(true);
    const current = await openSlateDatabase(name);
    expect(current.version).toBe(5);
    current.close();
  });
});

describe("openSlateDatabase", () => {
  test("does not recreate v6 during a compatible version attempt after erasure", async () => {
    const name = "slate-compatible-erasure-race";
    databaseNames.add(name);
    (await openDB(name, 6)).close();
    const open = indexedDB.open.bind(indexedDB);
    let eraseQueued = false;
    vi.spyOn(indexedDB, "open").mockImplementation((databaseName, version) => {
      const request = open(databaseName, version);
      if (databaseName === name && version === 5 && !eraseQueued) {
        eraseQueued = true;
        request.addEventListener(
          "error",
          () => {
            indexedDB.deleteDatabase(name);
          },
          { once: true },
        );
      }
      return request;
    });
    await expect(openSlateDatabase(name)).rejects.toMatchObject({
      name: "AbortError",
    });
    const current = await openSlateDatabase(name);
    expect(current.version).toBe(5);
    current.close();
  });

  test.each([5, 6])(
    "reopens v%s without changing its version or durable payloads",
    async (version) => {
      const name = `slate-compatible-version-${version}`;
      databaseNames.add(name);
      const initial = await openSlateDatabase(name);
      const draft = {
        path: "kept.md",
        revision: 2,
        baseRevision: "base",
        content: "draft",
        updatedAt: 3,
      };
      const pending = {
        operationId: "kept-upload",
        path: "kept.bin",
        baseRevision: "base",
        content: "",
        createdAt: 4,
        confirmationRequired: true,
        upload: {
          actor: "user",
          client: "slate-web",
          content: new Uint8Array([0, 128, 255]),
          mediaType: "application/octet-stream",
        },
      };
      await initial.put("drafts", draft);
      await initial.put("pendingOperations", pending);
      initial.close();
      const fixture = await openDB(name, version);
      fixture.close();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const reopened = await openSlateDatabase(name);
        try {
          expect(reopened.version).toBe(version);
          expect(await reopened.get("drafts", draft.path)).toEqual(draft);
          expect(
            await reopened.get("pendingOperations", pending.operationId),
          ).toEqual(pending);
        } finally {
          reopened.close();
        }
      }
    },
  );

  test("refuses a database version newer than v6", async () => {
    const name = "slate-future-version";
    databaseNames.add(name);
    const future = await openDB(name, 7);
    future.close();
    await expect(openSlateDatabase(name)).rejects.toMatchObject({
      name: "VersionError",
    });
  });

  test.each([4])(
    "keeps legacy work and closes v%s readers before new pending requests are enabled",
    async (version) => {
      const name = `slate-canonical-upload-version-test-${version}`;
      const initial = await openLegacyVersion2(name);
      initial.close();
      let closed = false;
      const legacy = await openDB(name, version, {
        upgrade(database) {
          database.createObjectStore("moveIntents", { keyPath: "operationId" });
          database.createObjectStore("undoIntents", { keyPath: "operationId" });
        },
        blocking() {
          closed = true;
          legacy.close();
        },
      });
      await legacy.put("drafts", {
        path: "kept.md",
        revision: 1,
        content: "local draft",
        updatedAt: 1,
      });
      await legacy.put("pendingOperations", {
        operationId: "kept-operation",
        path: "kept.md",
        baseRevision: "base-1",
        content: "local pending",
        createdAt: 1,
      });
      const current = await openSlateDatabase(name);
      try {
        expect(closed).toBe(true);
        expect(await current.get("drafts", "kept.md")).toMatchObject({
          content: "local draft",
        });
        expect(
          await current.get("pendingOperations", "kept-operation"),
        ).toMatchObject({ content: "local pending" });
        await expect(openDB(name, version)).rejects.toMatchObject({
          name: "VersionError",
        });
      } finally {
        legacy.close();
        current.close();
      }
    },
  );

  test("rejects a blocked v2 upgrade promptly and succeeds after the old connection closes", async () => {
    const name = "slate-database-blocked-test";
    const legacy = await openLegacyVersion2(name);
    const opening = openSlateDatabase(name);
    const outcome = await Promise.race([
      opening.catch((error) => error),
      new Promise((resolve) => setTimeout(() => resolve("timed_out"), 25)),
    ]);
    legacy.close();
    if (outcome === "timed_out") (await opening).close();

    expect(outcome).toBeInstanceOf(DatabaseUpgradeBlockedError);

    (await openDB(name)).close();
    const retry = await openSlateDatabase(name);
    expect(retry.objectStoreNames).toContain("moveIntents");
    expect(retry.objectStoreNames).toContain("undoIntents");
    retry.close();
  });

  test("closes an open Slate connection when a later version requests an upgrade", async () => {
    const name = "slate-database-versionchange-test";
    databaseNames.add(name);
    const database = await openSlateDatabase(name);

    const nextVersion = database.version + 1;
    const next = await openDB(name, nextVersion);

    expect(next.version).toBe(nextVersion);
    next.close();
    database.close();
  });
});
