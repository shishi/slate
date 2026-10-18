// @vitest-environment node

import "fake-indexeddb/auto";
import { openDB } from "idb";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DatabaseUpgradeBlockedError,
  deleteSlateDatabase,
  openSlateDatabase,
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

describe("openSlateDatabase", () => {
  test.each([false, true])(
    "keeps a queued compatible open finite across modules: %s",
    async (differentModule) => {
      const name = `slate-compatible-queue-${differentModule}`;
      const legacy = await openLegacyVersion2(name);
      let retry: Promise<unknown> | undefined;
      try {
        await expect(openSlateDatabase(name)).rejects.toBeInstanceOf(
          DatabaseUpgradeBlockedError,
        );
        if (differentModule) vi.resetModules();
        const next = differentModule
          ? await import("./database")
          : { openSlateDatabase, DatabaseUpgradeBlockedError };
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        retry = next.openSlateDatabase(name).then((database) => {
          database.close();
        });
        const result = Promise.race([
          retry.catch((error) => error),
          new Promise((resolve) =>
            setTimeout(() => resolve("still queued"), 2001),
          ),
        ]);
        await vi.advanceTimersByTimeAsync(2001);
        if (differentModule)
          expect(await result).toMatchObject({
            message: "database_open_start_timeout",
          });
        else expect(await result).toBeInstanceOf(DatabaseUpgradeBlockedError);
      } finally {
        legacy.close();
        vi.useRealTimers();
        await retry?.catch(() => undefined);
      }
      (await openDB(name)).close();
      const current = await openSlateDatabase(name);
      expect(current.version).toBe(5);
      current.close();
    },
  );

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
