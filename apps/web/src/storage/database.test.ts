// @vitest-environment node

import "fake-indexeddb/auto";
import { openDB } from "idb";
import { afterEach, describe, expect, test } from "vitest";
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
  for (const name of databaseNames) await deleteSlateDatabase(name);
  databaseNames.clear();
});

describe("openSlateDatabase", () => {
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
