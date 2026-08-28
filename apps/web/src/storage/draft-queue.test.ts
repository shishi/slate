// @vitest-environment node

import "fake-indexeddb/auto";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  deleteSlateDatabase,
  openSlateDatabase,
  type SlateDatabase,
  writeDraft,
} from "./database";
import {
  DraftQueue,
  type DraftSnapshot,
  type DraftStatus,
} from "./draft-queue";

const databaseName = "slate-draft-queue-test";
const openDatabases = new Set<SlateDatabase>();

async function openTestDatabase(): Promise<SlateDatabase> {
  const database = await openSlateDatabase(databaseName);
  openDatabases.add(database);
  return database;
}

function snapshot(revision: number): DraftSnapshot {
  return {
    path: "note.md",
    revision,
    content: `revision ${revision}`,
    updatedAt: revision,
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const database of openDatabases) database.close();
  openDatabases.clear();
  await deleteSlateDatabase(databaseName);
});

describe("DraftQueue", () => {
  test("uses the browser-wide Web Lock before persisting a draft", async () => {
    const database = await openTestDatabase();
    const lockRequested = Promise.withResolvers<void>();
    const lockFinished = Promise.withResolvers<void>();
    let runLocked: (() => void) | undefined;
    vi.stubGlobal("navigator", {
      locks: {
        request: (
          _name: string,
          _options: LockOptions,
          callback: () => Promise<void>,
        ) => {
          runLocked = () => {
            void callback().then(lockFinished.resolve, lockFinished.reject);
          };
          lockRequested.resolve();
          return lockFinished.promise;
        },
      },
    });
    const queue = new DraftQueue({ database });

    const write = queue.enqueue(snapshot(1));
    await Promise.race([write, lockRequested.promise]);

    expect(await database.get("drafts", "note.md")).toBeUndefined();

    runLocked?.();
    await write;
    expect(await database.get("drafts", "note.md")).toEqual(snapshot(1));
    database.close();
  });

  test("fallback clients serialize drafts and release the gate after a throw", async () => {
    vi.stubGlobal("navigator", {});
    const database = await openTestDatabase();
    const firstStarted = Promise.withResolvers<void>();
    const failFirst = Promise.withResolvers<void>();
    const first = new DraftQueue({
      database,
      write: async () => {
        firstStarted.resolve();
        await failFirst.promise;
        throw new Error("first write failed");
      },
    });
    let secondStarted = false;
    const second = new DraftQueue({
      database,
      write: async (db, draft) => {
        secondStarted = true;
        await writeDraft(db, draft);
      },
    });

    const failedWrite = first.enqueue(snapshot(1));
    await firstStarted.promise;
    const followingWrite = second.enqueue(snapshot(2));

    expect(secondStarted).toBe(false);

    failFirst.resolve();
    await expect(failedWrite).rejects.toThrow("first write failed");
    await followingWrite;
    expect(await database.get("drafts", "note.md")).toEqual(snapshot(2));
    database.close();
  });

  test("does not redirect a genuinely recreated old path with a new base revision", async () => {
    vi.stubGlobal("navigator", {});
    const database = await openTestDatabase();
    await database.put("moveIntents", {
      operationId: "completed-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "note.md",
      destinationPath: "renamed.md",
      baseRevision: "revision-1",
      createdAt: 1,
      status: "completed",
      mappings: [
        {
          sourcePath: "note.md",
          destinationPath: "renamed.md",
          baseRevision: "revision-1",
        },
      ],
    });
    const queue = new DraftQueue({ database });
    const recreated = {
      ...snapshot(2),
      baseRevision: "revision-2",
      content: "new file at old path",
    };

    await queue.enqueue(recreated);

    expect(await database.get("drafts", "note.md")).toEqual(recreated);
    expect(await database.get("drafts", "renamed.md")).toBeUndefined();
    database.close();
  });

  test("commits the active revision and coalesced latest revision with one writer", async () => {
    const database = await openTestDatabase();
    const committed: number[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = Promise.withResolvers<void>();
    let writes = 0;
    const queue = new DraftQueue({
      database,
      write: async (db, draft) => {
        writes += 1;
        if (writes === 1) {
          firstStarted.resolve();
          await firstBlocked;
        }
        await writeDraft(db, draft);
        committed.push(draft.revision);
      },
    });

    const first = queue.enqueue(snapshot(1));
    await firstStarted.promise;
    const second = queue.enqueue(snapshot(2));
    const third = queue.enqueue(snapshot(3));
    let flushed = false;
    const flush = queue.flush().then(() => {
      flushed = true;
    });

    await Promise.resolve();
    expect(flushed).toBe(false);
    releaseFirst?.();
    await Promise.all([first, second, third, flush]);

    expect(committed).toEqual([1, 3]);
    expect(await database.get("drafts", "note.md")).toEqual(snapshot(3));
    database.close();
  });

  test("reports draft_error and never draft_saved when the transaction fails", async () => {
    const database = await openTestDatabase();
    const statuses: DraftStatus[] = [];
    const queue = new DraftQueue({
      database,
      onStatus: (status) => statuses.push(status),
      write: async () => {
        throw new Error("transaction_failed");
      },
    });

    await expect(queue.enqueue(snapshot(1))).rejects.toThrow(
      "transaction_failed",
    );
    await expect(queue.flush()).rejects.toThrow("transaction_failed");

    expect(statuses).toEqual(["draft_saving", "draft_error"]);
    expect(await database.get("drafts", "note.md")).toBeUndefined();
    database.close();
  });

  test("distinguishes a quota failure from other draft errors", async () => {
    const database = await openTestDatabase();
    const statuses: DraftStatus[] = [];
    const queue = new DraftQueue({
      database,
      onStatus: (status) => statuses.push(status),
      write: async () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
    });

    await expect(queue.enqueue(snapshot(1))).rejects.toMatchObject({
      name: "QuotaExceededError",
    });

    expect(statuses).toEqual(["draft_saving", "quota_error"]);
    database.close();
  });
});
