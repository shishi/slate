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

    const next = await openDB(name, 5);

    expect(next.version).toBe(5);
    next.close();
    database.close();
  });
});
