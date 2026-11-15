// @vitest-environment node

import "fake-indexeddb/auto";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  consumeMutationClaim,
  isSamePendingOperation,
  registerDraftMutationClaim,
  registerPendingMutationClaim,
} from "./browser-mutation";
import {
  deleteSlateDatabase,
  type LocalPendingOperationRecord,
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
  test("prepares the latest registered input without waiting for the writer gate", async () => {
    const database = await openTestDatabase();
    const gateRequested = Promise.withResolvers<void>();
    const releaseGate = Promise.withResolvers<void>();
    const queue = new DraftQueue({
      database,
      mutationGate: {
        runExclusive: async (operation) => {
          gateRequested.resolve();
          await releaseGate.promise;
          return operation();
        },
      },
    });
    const first = queue.enqueue(snapshot(1));
    await gateRequested.promise;

    const preparation = queue.prepareForReload().then(() => "prepared");
    const latest = { ...snapshot(2), content: "latest literal before reload" };
    const second = queue.enqueue(latest);
    const result = await Promise.race([
      preparation,
      new Promise<"writer_blocked">((resolve) =>
        setTimeout(() => resolve("writer_blocked"), 1_000),
      ),
    ]);
    const claimBeforeWriter = await database.get(
      "settings",
      "mutationClaim:draft:note.md",
    );
    const draftBeforeWriter = await database.get("drafts", "note.md");
    releaseGate.resolve();
    await Promise.all([first, second, preparation]);

    expect(result).toBe("prepared");
    expect(claimBeforeWriter).toMatchObject({ value: { payload: latest } });
    expect(draftBeforeWriter).toBeUndefined();
  });

  test("rejects an undurable path after another path saves successfully", async () => {
    const database = await openTestDatabase();
    await database.put("settings", {
      key: "mutationClaimGeneration:note.md",
      value: Number.MAX_SAFE_INTEGER,
    });
    const queue = new DraftQueue({ database });
    await expect(queue.enqueue(snapshot(1))).rejects.toThrow(
      "mutation_claim_generation_exhausted",
    );
    await queue.enqueue({ ...snapshot(2), path: "other.md" });

    await expect(queue.prepareForReload()).rejects.toThrow(
      "mutation_claim_generation_exhausted",
    );
    expect(await database.get("drafts", "other.md")).toMatchObject({
      content: "revision 2",
    });
    expect(
      await database.get("settings", "mutationClaim:draft:note.md"),
    ).toBeUndefined();
  });

  test("retries only the latest failed input and retains it across failed preparation", async () => {
    const database = await openTestDatabase();
    await database.put("settings", {
      key: "mutationClaimGeneration:note.md",
      value: Number.MAX_SAFE_INTEGER,
    });
    const queue = new DraftQueue({ database });
    await expect(queue.enqueue(snapshot(1))).rejects.toThrow(
      "mutation_claim_generation_exhausted",
    );
    const latest = {
      ...snapshot(2),
      authoredAt: "2026-11-15T00:00:00Z",
      baseRevision: "base-revision",
      frontmatterSource: "---\ntitle: Latest\n---\n",
      content: "latest failed literal",
    };
    await expect(queue.enqueue(latest)).rejects.toThrow(
      "mutation_claim_generation_exhausted",
    );
    await expect(queue.prepareForReload()).rejects.toThrow(
      "mutation_claim_generation_exhausted",
    );
    await database.put("settings", {
      key: "mutationClaimGeneration:note.md",
      value: 0,
    });

    await expect(queue.prepareForReload()).resolves.toBeUndefined();
    expect(
      await database.get("settings", "mutationClaim:draft:note.md"),
    ).toMatchObject({ value: { generation: 1, payload: latest } });
  });

  test("accepts a later durable input that supersedes a failed input at the same path", async () => {
    const database = await openTestDatabase();
    await database.put("settings", {
      key: "mutationClaimGeneration:note.md",
      value: Number.MAX_SAFE_INTEGER,
    });
    const queue = new DraftQueue({ database });
    await expect(queue.enqueue(snapshot(1))).rejects.toThrow(
      "mutation_claim_generation_exhausted",
    );
    await database.put("settings", {
      key: "mutationClaimGeneration:note.md",
      value: 0,
    });
    await queue.enqueue(snapshot(2));

    await expect(queue.prepareForReload()).resolves.toBeUndefined();
    expect(await database.get("drafts", "note.md")).toEqual(snapshot(2));
  });

  test.each([
    [
      "operationId",
      (operation: LocalPendingOperationRecord) => ({
        ...operation,
        operationId: "other-operation",
      }),
    ],
    [
      "path",
      (operation: LocalPendingOperationRecord) => ({
        ...operation,
        path: "other.md",
      }),
    ],
    [
      "baseRevision",
      (operation: LocalPendingOperationRecord) => ({
        ...operation,
        baseRevision: "other-revision",
      }),
    ],
    [
      "content",
      (operation: LocalPendingOperationRecord) => ({
        ...operation,
        content: "other literal",
      }),
    ],
    [
      "frontmatterSource",
      (operation: LocalPendingOperationRecord) => ({
        ...operation,
        frontmatterSource: "---\ncreated_at: original\n---\n",
      }),
    ],
    [
      "createdAt",
      (operation: LocalPendingOperationRecord) => ({
        ...operation,
        createdAt: 2,
      }),
    ],
    [
      "confirmationRequired",
      (operation: LocalPendingOperationRecord) => ({
        ...operation,
        confirmationRequired: false,
      }),
    ],
  ])(
    "compares complete pending operation identity when %s differs",
    (_field, change) => {
      const operation: LocalPendingOperationRecord = {
        operationId: "operation-1",
        path: "note.md",
        baseRevision: "revision-1",
        content: "literal",
        createdAt: 1,
        confirmationRequired: true,
      };

      expect(isSamePendingOperation(operation, operation)).toBe(true);
      expect(isSamePendingOperation(operation, change(operation))).toBe(false);
    },
  );

  test("assigns every same-path enqueue a new durable generation across database connections", async () => {
    const firstDatabase = await openTestDatabase();
    const secondDatabase = await openTestDatabase();
    const firstSnapshot = {
      ...snapshot(7),
      content: "first tab literal",
      updatedAt: 1_000,
    };
    const secondSnapshot = {
      ...firstSnapshot,
      content: "second tab later literal",
    };

    const firstClaim = await registerDraftMutationClaim(
      firstDatabase,
      firstSnapshot,
    );
    const secondClaim = await registerDraftMutationClaim(
      secondDatabase,
      secondSnapshot,
    );

    expect(firstClaim).toMatchObject({ generation: 1, payload: firstSnapshot });
    expect(secondClaim).toMatchObject({
      generation: 2,
      payload: secondSnapshot,
    });
    await consumeMutationClaim(firstDatabase, firstClaim);
    expect(
      await secondDatabase.get("settings", "mutationClaim:draft:note.md"),
    ).toMatchObject({
      value: { generation: 2, payload: secondSnapshot },
    });
  });

  test("allocates independent monotonic draft generations per path", async () => {
    const database = await openTestDatabase();

    const firstNote = await registerDraftMutationClaim(database, snapshot(1));
    const other = await registerDraftMutationClaim(database, {
      ...snapshot(1),
      path: "other.md",
      content: "other literal",
    });
    const secondNote = await registerDraftMutationClaim(database, {
      ...snapshot(1),
      content: "same metadata, later enqueue",
    });

    expect(firstNote).toMatchObject({ generation: 1 });
    expect(other).toMatchObject({ generation: 1 });
    expect(secondNote).toMatchObject({ generation: 2 });
  });

  test("migrates a legacy draft claim even when its tab-local metadata compares equal", async () => {
    const database = await openTestDatabase();
    const legacy = snapshot(3);
    await database.put("settings", {
      key: "mutationClaim:draft:note.md",
      value: {
        claimId: "draft:note.md",
        kind: "draft",
        requestedPath: "note.md",
        effectivePath: "note.md",
        payload: legacy,
      },
    });
    const replacement = { ...legacy, content: "later legacy-tab literal" };

    const claim = await registerDraftMutationClaim(database, replacement);

    expect(claim).toMatchObject({ generation: 1, payload: replacement });
    expect(
      await database.get("settings", "mutationClaimGeneration:note.md"),
    ).toEqual({ key: "mutationClaimGeneration:note.md", value: 1 });
  });

  test.each([Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an exhausted or unsafe draft generation %s without replacing the recoverable literal",
    async (counter) => {
      const database = await openTestDatabase();
      const existing = await registerDraftMutationClaim(database, snapshot(1));
      await database.put("settings", {
        key: "mutationClaimGeneration:note.md",
        value: counter,
      });

      await expect(
        registerDraftMutationClaim(database, {
          ...snapshot(1),
          content: "must not overwrite at exhaustion",
        }),
      ).rejects.toThrow("mutation_claim_generation_exhausted");
      expect(
        await database.get("settings", "mutationClaim:draft:note.md"),
      ).toMatchObject({ value: existing });
    },
  );

  test("keeps draft and pending claims distinct when an operation ID matches a draft claim ID", async () => {
    const database = await openTestDatabase();
    const draft = await registerDraftMutationClaim(database, snapshot(1));

    const pending = await registerPendingMutationClaim(database, {
      operationId: draft.claimId,
      path: "another.md",
      baseRevision: "revision-1",
      content: "pending literal",
      createdAt: 1,
    });

    expect(pending.kind).toBe("pending");
    expect(
      (await database.getAll("settings")).filter((record) =>
        record.key.startsWith("mutationClaim:"),
      ),
    ).toEqual([
      expect.objectContaining({
        value: expect.objectContaining({ kind: "draft" }),
      }),
      expect.objectContaining({
        value: expect.objectContaining({ kind: "pending" }),
      }),
    ]);
  });

  test("migrates a colliding legacy pending claim before upserting a draft claim", async () => {
    const database = await openTestDatabase();
    const operationId = "draft:note.md";
    await database.put("settings", {
      key: `mutationClaim:${operationId}`,
      value: {
        claimId: operationId,
        kind: "pending",
        requestedPath: "another.md",
        effectivePath: "another.md",
        baseRevision: "revision-1",
        payload: {
          operationId,
          path: "another.md",
          baseRevision: "revision-1",
          content: "legacy pending literal",
          createdAt: 1,
        },
      },
    });

    await registerDraftMutationClaim(database, snapshot(1));

    expect(
      (await database.getAll("settings")).filter((record) =>
        record.key.startsWith("mutationClaim:"),
      ),
    ).toEqual([
      expect.objectContaining({
        key: "mutationClaim:draft:note.md",
        value: expect.objectContaining({ kind: "draft" }),
      }),
      expect.objectContaining({
        key: "mutationClaim:pending:draft%3Anote.md",
        value: expect.objectContaining({
          kind: "pending",
          payload: expect.objectContaining({
            content: "legacy pending literal",
          }),
        }),
      }),
    ]);
  });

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

  test("durably registers literal draft content before waiting for the browser-wide lock", async () => {
    const database = await openTestDatabase();
    const lockRequested = Promise.withResolvers<void>();
    const lockFinished = Promise.withResolvers<void>();
    vi.stubGlobal("navigator", {
      locks: {
        request: () => {
          lockRequested.resolve();
          return lockFinished.promise;
        },
      },
    });
    const queue = new DraftQueue({ database });
    const draft = {
      ...snapshot(1),
      baseRevision: "revision-1",
      content: "recoverable literal",
    };

    const write = queue.enqueue(draft);
    await lockRequested.promise;

    expect(
      (await database.getAll("settings")).filter((record) =>
        record.key.startsWith("mutationClaim:"),
      ),
    ).toEqual([
      expect.objectContaining({
        key: expect.stringMatching(/^mutationClaim:/),
        value: expect.objectContaining({
          kind: "draft",
          requestedPath: "note.md",
          effectivePath: "note.md",
          payload: draft,
        }),
      }),
    ]);

    lockFinished.reject(new Error("stop after claim assertion"));
    await expect(write).rejects.toThrow("stop after claim assertion");
    database.close();
  });

  test("keeps the latest coalesced literal durable and settles every waiter when move recovery is ambiguous", async () => {
    const database = await openTestDatabase();
    await database.put("moveIntents", {
      operationId: "ambiguous-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "note.md",
      destinationPath: "renamed.md",
      baseRevision: "revision-1",
      createdAt: 1,
      status: "moving",
      mappings: [
        {
          sourcePath: "note.md",
          destinationPath: "renamed.md",
          baseRevision: "revision-1",
        },
      ],
    });
    const gateRequested = Promise.withResolvers<void>();
    const releaseGate = Promise.withResolvers<void>();
    const queue = new DraftQueue({
      database,
      mutationGate: {
        runExclusive: async (operation) => {
          gateRequested.resolve();
          await releaseGate.promise;
          return operation();
        },
      },
    });
    const drafts = [1, 2, 3].map((revision) => ({
      ...snapshot(revision),
      baseRevision: "revision-1",
    }));

    const first = queue.enqueue(drafts[0]);
    await gateRequested.promise;
    const second = queue.enqueue(drafts[1]);
    const third = queue.enqueue(drafts[2]);

    await vi.waitFor(async () => {
      expect(
        (await database.getAll("settings")).filter((record) =>
          record.key.startsWith("mutationClaim:"),
        ),
      ).toEqual([
        expect.objectContaining({
          value: expect.objectContaining({
            effectivePath: "renamed.md",
            payload: drafts[2],
          }),
        }),
      ]);
    });

    releaseGate.resolve();
    const settlements = await Promise.race([
      Promise.allSettled([first, second, third]),
      new Promise<"timed_out">((resolve) =>
        setTimeout(() => resolve("timed_out"), 1_000),
      ),
    ]);
    expect(settlements).not.toBe("timed_out");
    expect(settlements).toEqual([
      expect.objectContaining({ status: "rejected" }),
      expect.objectContaining({ status: "rejected" }),
      expect.objectContaining({ status: "rejected" }),
    ]);

    database.close();
    openDatabases.delete(database);
    const restarted = await openTestDatabase();
    expect(
      (await restarted.getAll("settings")).filter((record) =>
        record.key.startsWith("mutationClaim:"),
      ),
    ).toEqual([
      expect.objectContaining({
        value: expect.objectContaining({
          effectivePath: "renamed.md",
          errorCode: "move_reconciliation_pending",
          payload: drafts[2],
        }),
      }),
    ]);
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

  test("retires a legacy completed redirect when the old path is recreated with identical content", async () => {
    vi.stubGlobal("navigator", {});
    const database = await openTestDatabase();
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "same-content-hash",
      size: 12,
      synced: true,
      lastAccessed: 2,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await database.put("moveIntents", {
      operationId: "legacy-completed-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "note.md",
      destinationPath: "renamed.md",
      baseRevision: "same-content-hash",
      createdAt: 1,
      status: "completed",
      mappings: [
        {
          sourcePath: "note.md",
          destinationPath: "renamed.md",
          baseRevision: "same-content-hash",
        },
      ],
    });
    const queue = new DraftQueue({ database });
    const recreated = {
      ...snapshot(2),
      baseRevision: "same-content-hash",
      content: "identical bytes",
    };

    await queue.enqueue(recreated);

    expect(await database.get("drafts", "note.md")).toEqual(recreated);
    expect(await database.get("drafts", "renamed.md")).toBeUndefined();
    expect(
      await database.get("moveIntents", "legacy-completed-move"),
    ).toBeUndefined();
    database.close();
  });

  test("keeps a post-move stale writer recoverable without recreating the old path", async () => {
    vi.stubGlobal("navigator", {});
    const database = await openTestDatabase();
    await database.put("settings", { key: "mutationEpoch", value: 2 });
    const statuses: DraftStatus[] = [];
    const queue = new DraftQueue({
      database,
      onStatus: (status) => statuses.push(status),
    });

    await expect(
      queue.enqueue({
        ...snapshot(2),
        baseRevision: "same-content-hash",
        content: "literal from a stale tab",
      }),
    ).rejects.toThrow("stale_mutation_path");

    await expect(queue.prepareForReload()).resolves.toBeUndefined();
    expect(await database.get("drafts", "note.md")).toBeUndefined();
    expect(statuses).toEqual(["draft_saving", "stale_path_error"]);
    expect(
      (await database.getAll("settings")).filter((record) =>
        record.key.startsWith("mutationClaim:"),
      ),
    ).toEqual([
      expect.objectContaining({
        value: expect.objectContaining({
          requestedPath: "note.md",
          payload: expect.objectContaining({
            content: "literal from a stale tab",
          }),
        }),
      }),
    ]);
    database.close();
  });

  test("maps stale and previously unmapped descendants through an active directory move without matching siblings", async () => {
    vi.stubGlobal("navigator", {});
    const database = await openTestDatabase();
    await database.put("settings", { key: "mutationEpoch", value: 1 });
    await database.put("replica", {
      path: "notes-old/new.md",
      kind: "text",
      revision: "sibling-revision",
      size: 15,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await database.put("moveIntents", {
      operationId: "active-directory-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "notes",
      destinationPath: "archive",
      createdAt: 1,
      status: "moving",
      mappings: [
        {
          sourcePath: "notes/known.md",
          destinationPath: "archive/known.md",
          baseRevision: "current-revision",
        },
      ],
    });
    const staleKnown = new DraftQueue({ database })
      .enqueue({
        path: "notes/known.md",
        revision: 1,
        baseRevision: "stale-revision",
        content: "stale known literal",
        updatedAt: 1,
      })
      .catch((error) => error);
    const unmappedDescendant = new DraftQueue({ database })
      .enqueue({
        path: "notes/new.md",
        revision: 1,
        baseRevision: "unknown-revision",
        content: "unmapped descendant literal",
        updatedAt: 2,
      })
      .catch((error) => error);
    const sibling = {
      path: "notes-old/new.md",
      revision: 1,
      baseRevision: "sibling-revision",
      content: "sibling literal",
      updatedAt: 3,
    };
    const siblingWrite = new DraftQueue({ database }).enqueue(sibling);

    await expect(staleKnown).resolves.toMatchObject({
      code: "move_reconciliation_pending",
    });
    await expect(unmappedDescendant).resolves.toMatchObject({
      code: "move_reconciliation_pending",
    });
    await siblingWrite;

    expect(await database.get("drafts", "archive/known.md")).toMatchObject({
      content: "stale known literal",
    });
    expect(await database.get("drafts", "archive/new.md")).toMatchObject({
      content: "unmapped descendant literal",
    });
    expect(await database.get("drafts", "notes-old/new.md")).toEqual(sibling);
    expect(await database.get("drafts", "notes/known.md")).toBeUndefined();
    expect(await database.get("drafts", "notes/new.md")).toBeUndefined();

    const activeMove = await database.get(
      "moveIntents",
      "active-directory-move",
    );
    if (!activeMove) throw new Error("active move disappeared");
    await database.put("moveIntents", {
      ...activeMove,
      status: "conflict",
    });
    const conflictWriter = new DraftQueue({ database })
      .enqueue({
        path: "notes/conflicted.md",
        revision: 1,
        baseRevision: "another-stale-revision",
        content: "conflict literal",
        updatedAt: 4,
      })
      .catch((error) => error);

    await expect(conflictWriter).resolves.toMatchObject({
      code: "move_reconciliation_conflict",
    });
    expect(await database.get("drafts", "archive/conflicted.md")).toMatchObject(
      { content: "conflict literal" },
    );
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

  test("settles and persists queued edits for different paths while a write is running", async () => {
    const database = await openTestDatabase();
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let writes = 0;
    const queue = new DraftQueue({
      database,
      write: async (db, draft) => {
        writes += 1;
        if (writes === 1) {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        await writeDraft(db, draft);
      },
    });
    const first = queue.enqueue(snapshot(1));
    await firstStarted.promise;
    const secondDraft = { ...snapshot(2), path: "second.md" };
    const thirdDraft = { ...snapshot(3), path: "third.md" };
    const second = queue.enqueue(secondDraft);
    const third = queue.enqueue(thirdDraft);
    await vi.waitFor(async () => {
      expect(
        (await database.getAll("settings")).filter((record) =>
          record.key.startsWith("mutationClaim:"),
        ),
      ).toHaveLength(3);
    });

    releaseFirst.resolve();
    const settlements = await Promise.race([
      Promise.allSettled([first, second, third]),
      new Promise<"timed_out">((resolve) =>
        setTimeout(() => resolve("timed_out"), 1_000),
      ),
    ]);

    expect(settlements).not.toBe("timed_out");
    expect(await database.get("drafts", "second.md")).toEqual(secondDraft);
    expect(await database.get("drafts", "third.md")).toEqual(thirdDraft);
    expect(
      (await database.getAll("settings")).filter((record) =>
        record.key.startsWith("mutationClaim:"),
      ),
    ).toEqual([]);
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
    await expect(queue.prepareForReload()).resolves.toBeUndefined();

    expect(statuses).toEqual(["draft_saving", "draft_error"]);
    expect(await database.get("drafts", "note.md")).toBeUndefined();
    expect(
      await database.get("settings", "mutationClaim:draft:note.md"),
    ).toMatchObject({
      value: {
        generation: 1,
        payload: expect.objectContaining({ content: snapshot(1).content }),
      },
    });
    database.close();
  });

  test("distinguishes a quota failure from other draft errors", async () => {
    const database = await openTestDatabase();
    const statuses: DraftStatus[] = [];
    const existing = { ...snapshot(0), content: "existing recovery draft" };
    await database.put("drafts", existing);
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
    expect(await database.get("drafts", "note.md")).toEqual(existing);
    expect(
      await database.get("settings", "mutationClaim:draft:note.md"),
    ).toMatchObject({
      value: {
        generation: 1,
        payload: expect.objectContaining({ content: snapshot(1).content }),
      },
    });
    database.close();
  });
});
