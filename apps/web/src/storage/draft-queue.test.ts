// @vitest-environment node

import "fake-indexeddb/auto";
import { afterEach, describe, expect, test } from "vitest";
import { deleteSlateDatabase, openSlateDatabase, writeDraft } from "./database";
import {
  DraftQueue,
  type DraftSnapshot,
  type DraftStatus,
} from "./draft-queue";

const databaseName = "slate-draft-queue-test";

function snapshot(revision: number): DraftSnapshot {
  return {
    path: "note.md",
    revision,
    content: `revision ${revision}`,
    updatedAt: revision,
  };
}

afterEach(async () => {
  await deleteSlateDatabase(databaseName);
});

describe("DraftQueue", () => {
  test("commits the active revision and coalesced latest revision with one writer", async () => {
    const database = await openSlateDatabase(databaseName);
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
    const database = await openSlateDatabase(databaseName);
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
    const database = await openSlateDatabase(databaseName);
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
