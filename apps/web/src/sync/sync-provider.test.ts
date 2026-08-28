// @vitest-environment node

import "fake-indexeddb/auto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { browserApi, NetworkError } from "../api/client";
import type { BrowserApi } from "../app";
import {
  deleteSlateDatabase,
  openSlateDatabase,
  type SlateDatabase,
} from "../storage/database";
import { DraftQueue, type DraftSnapshot } from "../storage/draft-queue";
import type { LocalVault } from "../storage/local-vault";
import { SyncEngine } from "./sync-engine";
import { BrowserSyncTransport, createOfflineApi } from "./sync-provider";

const databaseName = "slate-sync-provider-test";
let database: SlateDatabase | undefined;
let secondDatabase: SlateDatabase | undefined;

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class TestMutationGateCoordinator {
  readonly #queue: Array<() => void> = [];
  readonly #queueWaiters: Array<{ count: number; resolve: () => void }> = [];
  #active = false;

  client() {
    return {
      runExclusive: async <T>(operation: () => Promise<T>): Promise<T> => {
        await new Promise<void>((resolve) => {
          this.#queue.push(resolve);
          this.#notifyQueueWaiters();
          this.#startNext();
        });
        try {
          return await operation();
        } finally {
          this.#active = false;
          this.#startNext();
        }
      },
    };
  }

  waitForQueued(count: number): Promise<void> {
    if (this.#queue.length >= count) return Promise.resolve();
    return new Promise((resolve) => {
      this.#queueWaiters.push({ count, resolve });
    });
  }

  #notifyQueueWaiters(): void {
    for (let index = this.#queueWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.#queueWaiters[index];
      if (this.#queue.length < waiter.count) continue;
      this.#queueWaiters.splice(index, 1);
      waiter.resolve();
    }
  }

  #startNext(): void {
    if (this.#active) return;
    const next = this.#queue.shift();
    if (!next) return;
    this.#active = true;
    next();
  }
}

class MemoryVault implements LocalVault {
  readonly files = new Map<string, Uint8Array>();

  async read(path: string) {
    return this.files.get(path)?.slice();
  }

  async write(path: string, content: Uint8Array) {
    this.files.set(path, content.slice());
  }

  async list() {
    return [...this.files.keys()].sort();
  }

  async remove(path: string) {
    this.files.delete(path);
  }
}

afterEach(async () => {
  vi.unstubAllGlobals();
  database?.close();
  secondDatabase?.close();
  database = undefined;
  secondDatabase = undefined;
  await deleteSlateDatabase(databaseName);
});

describe("createOfflineApi", () => {
  test("serializes conflict persistence with the browser-wide mutation gate", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const gateCoordinator = new TestMutationGateCoordinator();
    const blockerStarted = deferred<void>();
    const releaseBlocker = deferred<void>();
    const saveConflict = deferred<void>();
    const blocker = gateCoordinator.client().runExclusive(async () => {
      blockerStarted.resolve();
      await releaseBlocker.promise;
    });
    await blockerStarted.promise;
    await database.put("pendingOperations", {
      operationId: "conflict-during-mutation",
      path: "note.md",
      baseRevision: "revision-1",
      content: "local literal",
      createdAt: 1,
    });
    const engine = new SyncEngine({
      database,
      vault,
      transport: {
        listEntries: async () => [],
        readEntry: async () => "",
        save: async () => {
          await saveConflict.promise;
          return {
            status: "conflict" as const,
            serverValue: "server literal",
            serverRevision: "revision-2",
          };
        },
      },
      requestPersistence: async () => true,
      mutationGate: gateCoordinator.client(),
    });

    const synchronize = engine.synchronize();
    saveConflict.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const conflictBeforeRelease = await database.get(
      "conflicts",
      "conflict-during-mutation",
    );
    const pendingBeforeRelease = await database.get(
      "pendingOperations",
      "conflict-during-mutation",
    );

    releaseBlocker.resolve();
    await blocker;
    await synchronize;
    expect(conflictBeforeRelease).toBeUndefined();
    expect(pendingBeforeRelease).toBeDefined();
    expect(
      await database.get("conflicts", "conflict-during-mutation"),
    ).toMatchObject({ localValue: "local literal" });
    expect(
      await database.get("pendingOperations", "conflict-during-mutation"),
    ).toBeUndefined();
  });

  test("serializes a cross-tab move with draft and pending writers and redirects recoverable content", async () => {
    database = await openSlateDatabase(databaseName);
    secondDatabase = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const gateCoordinator = new TestMutationGateCoordinator();
    const moveStarted = deferred<void>();
    const finishMove = deferred<void>();
    const remote = {
      getTree: async () => ({
        entries: [
          {
            path: "renamed.md",
            type: "file" as const,
            hidden: false,
            size: 12,
          },
        ],
      }),
      readFile: async () => ({
        kind: "text" as const,
        content: "server value",
        revision: "revision-1",
        size: 12,
        encoding: "utf-8" as const,
        bom: false,
        newline: "lf" as const,
      }),
      moveEntry: async () => {
        moveStarted.resolve();
        await finishMove.promise;
        return {
          operationId: "cross-tab-move",
          kind: "move" as const,
          path: "note.md",
          destinationPath: "renamed.md",
          replayed: false,
          warnings: [],
        };
      },
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "revision-1",
      size: 12,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await vault.write("note.md", new TextEncoder().encode("server value"));
    const moveGate = gateCoordinator.client();
    const writerGate = gateCoordinator.client();
    const moveEngine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
      mutationGate: moveGate,
    });
    const moveApi = createOfflineApi(
      remote,
      database,
      vault,
      moveEngine,
      new DraftQueue({ database, mutationGate: moveGate }),
      moveGate,
    );
    const writerEngine = new SyncEngine({
      database: secondDatabase,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
      mutationGate: writerGate,
    });
    const writerQueue = new DraftQueue({
      database: secondDatabase,
      mutationGate: writerGate,
    });

    const move = moveApi.moveEntry({
      operationId: "cross-tab-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "note.md",
      destinationPath: "renamed.md",
      baseRevision: "revision-1",
    });
    await moveStarted.promise;
    const draft: DraftSnapshot = {
      path: "note.md",
      revision: 2,
      baseRevision: "revision-1",
      content: "draft during move",
      updatedAt: 2,
    };
    const draftWrite = writerQueue.enqueue(draft);
    const pendingWrite = writerEngine.enqueue({
      operationId: "pending-during-move",
      path: "note.md",
      baseRevision: "revision-1",
      content: "pending during move",
      createdAt: 3,
    });
    await Promise.race([
      Promise.all([draftWrite, pendingWrite]).then(() => undefined),
      gateCoordinator.waitForQueued(2),
    ]);

    expect(await secondDatabase.get("drafts", "note.md")).toBeUndefined();
    expect(
      await secondDatabase.get("pendingOperations", "pending-during-move"),
    ).toBeUndefined();

    finishMove.resolve();
    await move;
    await Promise.all([draftWrite, pendingWrite]);

    expect(await secondDatabase.get("drafts", "note.md")).toBeUndefined();
    expect(await secondDatabase.get("drafts", "renamed.md")).toMatchObject({
      content: "draft during move",
    });
    expect(
      await secondDatabase.get("pendingOperations", "pending-during-move"),
    ).toMatchObject({
      path: "renamed.md",
      content: "pending during move",
    });

    database.close();
    secondDatabase.close();
    database = undefined;
    secondDatabase = await openSlateDatabase(databaseName);
    const recreated = new SyncEngine({
      database: secondDatabase,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
      mutationGate: gateCoordinator.client(),
    });
    await recreated.initialize();

    expect(recreated.state).toMatchObject({ pendingCount: 1 });
    expect(await secondDatabase.get("drafts", "renamed.md")).toMatchObject({
      content: "draft during move",
    });
    expect(new TextDecoder().decode(await vault.read("renamed.md"))).toBe(
      "pending during move",
    );
  });

  test("releases the cross-tab gate and removes a redirect intent when the remote move fails", async () => {
    database = await openSlateDatabase(databaseName);
    secondDatabase = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const gateCoordinator = new TestMutationGateCoordinator();
    const moveStarted = deferred<void>();
    const failMove = deferred<void>();
    const remote = {
      moveEntry: async () => {
        moveStarted.resolve();
        await failMove.promise;
        throw new Error("remote move failed");
      },
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "revision-1",
      size: 12,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    const moveGate = gateCoordinator.client();
    const writerGate = gateCoordinator.client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
      mutationGate: moveGate,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database, mutationGate: moveGate }),
      moveGate,
    );

    const move = api.moveEntry({
      operationId: "failed-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "note.md",
      destinationPath: "renamed.md",
      baseRevision: "revision-1",
    });
    await moveStarted.promise;
    const draftWrite = new DraftQueue({
      database: secondDatabase,
      mutationGate: writerGate,
    }).enqueue({
      path: "note.md",
      revision: 2,
      baseRevision: "revision-1",
      content: "keep after failure",
      updatedAt: 2,
    });
    await Promise.race([
      draftWrite.then(() => undefined),
      gateCoordinator.waitForQueued(1),
    ]);

    expect(await secondDatabase.get("drafts", "note.md")).toBeUndefined();

    failMove.resolve();
    await expect(move).rejects.toThrow("remote move failed");
    await draftWrite;

    expect(await secondDatabase.get("drafts", "note.md")).toMatchObject({
      content: "keep after failure",
    });
    expect(await secondDatabase.get("drafts", "renamed.md")).toBeUndefined();
  });

  test("preserves a writer at the destination while an ambiguous move is replayed", async () => {
    database = await openSlateDatabase(databaseName);
    secondDatabase = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const gateCoordinator = new TestMutationGateCoordinator();
    const moveStarted = deferred<void>();
    const failMove = deferred<void>();
    let remotePath = "note.md";
    let moveCalls = 0;
    const remote = {
      getTree: async () => ({
        entries: [
          {
            path: remotePath,
            type: "file" as const,
            hidden: false,
            size: 12,
          },
        ],
      }),
      readFile: async () => ({
        kind: "text" as const,
        content: "server value",
        revision: "revision-1",
        size: 12,
        encoding: "utf-8" as const,
        bom: false,
        newline: "lf" as const,
      }),
      moveEntry: async (request: { destinationPath: string }) => {
        moveCalls += 1;
        if (moveCalls === 1) {
          moveStarted.resolve();
          await failMove.promise;
          throw new NetworkError(new TypeError("connection lost"));
        }
        remotePath = request.destinationPath;
        return {
          operationId: "ambiguous-move",
          kind: "move" as const,
          path: "note.md",
          destinationPath: remotePath,
          replayed: true,
          warnings: [],
        };
      },
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "revision-1",
      size: 12,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await vault.write("note.md", new TextEncoder().encode("server value"));
    const moveGate = gateCoordinator.client();
    const writerGate = gateCoordinator.client();
    const moveEngine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
      mutationGate: moveGate,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      moveEngine,
      new DraftQueue({ database, mutationGate: moveGate }),
      moveGate,
    );
    const writerQueue = new DraftQueue({
      database: secondDatabase,
      mutationGate: writerGate,
    });

    const move = api.moveEntry({
      operationId: "ambiguous-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "note.md",
      destinationPath: "renamed.md",
      baseRevision: "revision-1",
    });
    await moveStarted.promise;
    const draftWrite = writerQueue.enqueue({
      path: "note.md",
      revision: 2,
      baseRevision: "revision-1",
      content: "literal during disconnect",
      updatedAt: 2,
    });
    await gateCoordinator.waitForQueued(1);

    failMove.resolve();
    await expect(move).rejects.toThrow("network_request_failed");
    await expect(draftWrite).rejects.toThrow("move_reconciliation_pending");

    expect(await secondDatabase.get("drafts", "note.md")).toBeUndefined();
    expect(await secondDatabase.get("drafts", "renamed.md")).toMatchObject({
      content: "literal during disconnect",
    });
    expect(
      await secondDatabase.get("moveIntents", "ambiguous-move"),
    ).toMatchObject({ status: "moving" });

    await api.getTree();
    expect(moveCalls).toBe(2);
    expect(
      await secondDatabase.get("moveIntents", "ambiguous-move"),
    ).toMatchObject({ status: "completed" });

    database.close();
    secondDatabase.close();
    database = undefined;
    secondDatabase = await openSlateDatabase(databaseName);
    const recreated = new SyncEngine({
      database: secondDatabase,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
      mutationGate: gateCoordinator.client(),
    });
    await recreated.initialize();

    expect(await secondDatabase.get("drafts", "renamed.md")).toBeUndefined();
    expect(await secondDatabase.getAll("pendingOperations")).toEqual([
      expect.objectContaining({
        path: "renamed.md",
        baseRevision: "revision-1",
        content: "literal during disconnect",
      }),
    ]);
    expect(new TextDecoder().decode(await vault.read("renamed.md"))).toBe(
      "literal during disconnect",
    );
  });

  test("replays a source-only moving intent with the same operation ID", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let remotePath = "note.md";
    const moveRequests: Array<{ operationId: string; sourcePath: string }> = [];
    const remote = {
      getTree: async () => ({
        entries: [
          {
            path: remotePath,
            type: "file" as const,
            hidden: false,
            size: 12,
          },
        ],
      }),
      moveEntry: async (request: {
        operationId: string;
        sourcePath: string;
        destinationPath: string;
      }) => {
        moveRequests.push({
          operationId: request.operationId,
          sourcePath: request.sourcePath,
        });
        remotePath = request.destinationPath;
        return {
          operationId: request.operationId,
          kind: "move" as const,
          path: request.sourcePath,
          destinationPath: request.destinationPath,
          replayed: true,
          warnings: [],
        };
      },
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "revision-1",
      size: 12,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await vault.write("note.md", new TextEncoder().encode("server value"));
    await database.put("moveIntents", {
      operationId: "interrupted-move",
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
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
      mutationGate: gate,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database, mutationGate: gate }),
      gate,
    );

    await expect(api.getTree()).resolves.toEqual({
      entries: [
        {
          path: "renamed.md",
          type: "file",
          hidden: false,
          size: 12,
        },
      ],
    });

    expect(moveRequests).toEqual([
      { operationId: "interrupted-move", sourcePath: "note.md" },
    ]);
    expect(await database.get("moveIntents", "interrupted-move")).toMatchObject(
      { status: "completed" },
    );
    expect(await database.get("replica", "note.md")).toBeUndefined();
    expect(await database.get("replica", "renamed.md")).toMatchObject({
      revision: "revision-1",
    });
  });

  test("finishes local cache recovery for a destination-only moving intent", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let moveCalls = 0;
    const remote = {
      getTree: async () => ({
        entries: [
          {
            path: "renamed.md",
            type: "file" as const,
            hidden: false,
            size: 12,
          },
        ],
      }),
      moveEntry: async () => {
        moveCalls += 1;
        throw new Error("completed remote move must not replay");
      },
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "revision-1",
      size: 12,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await vault.write("note.md", new TextEncoder().encode("cached value"));
    await database.put("moveIntents", {
      operationId: "cache-interrupted",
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
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
      mutationGate: gate,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database, mutationGate: gate }),
      gate,
    );

    await api.getTree();

    expect(moveCalls).toBe(0);
    expect(
      await database.get("moveIntents", "cache-interrupted"),
    ).toMatchObject({ status: "completed" });
    expect(await vault.read("note.md")).toBeUndefined();
    expect(new TextDecoder().decode(await vault.read("renamed.md"))).toBe(
      "cached value",
    );
  });

  test.each([
    {
      state: "both",
      entries: [
        { path: "note.md", type: "file" as const, hidden: false, size: 12 },
        {
          path: "renamed.md",
          type: "file" as const,
          hidden: false,
          size: 12,
        },
      ],
    },
    { state: "neither", entries: [] },
  ])(
    "marks a $state-path moving intent as conflict and preserves a later draft",
    async ({ entries }) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const remote = {
        getTree: async () => ({ entries }),
      } as unknown as BrowserApi;
      await database.put("replica", {
        path: "note.md",
        kind: "text",
        revision: "revision-1",
        size: 12,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
        hidden: false,
      });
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
      const gate = new TestMutationGateCoordinator().client();
      const queue = new DraftQueue({ database, mutationGate: gate });
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        requestPersistence: async () => true,
        mutationGate: gate,
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        queue,
        gate,
      );

      await expect(api.getTree()).rejects.toThrow(
        "move_reconciliation_conflict",
      );
      expect(await database.get("moveIntents", "ambiguous-move")).toMatchObject(
        { status: "conflict" },
      );
      await expect(
        queue.enqueue({
          path: "note.md",
          revision: 2,
          baseRevision: "revision-1",
          content: "literal conflict recovery",
          updatedAt: 2,
        }),
      ).rejects.toThrow("move_reconciliation_conflict");
      expect(await database.get("drafts", "note.md")).toMatchObject({
        content: "literal conflict recovery",
      });
      expect(await database.get("drafts", "renamed.md")).toBeUndefined();
    },
  );

  test("refuses a file move with a recovery draft and recovers the old path after engine recreation", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const serverContent = "server value";
    let moveCalls = 0;
    const remote = {
      getTree: async () => ({
        entries: [
          {
            path: "draft.md",
            type: "file" as const,
            hidden: false,
            size: serverContent.length,
          },
        ],
      }),
      readFile: async () => ({
        kind: "text" as const,
        content: serverContent,
        revision: "revision-1",
        size: serverContent.length,
        encoding: "utf-8" as const,
        bom: false,
        newline: "lf" as const,
      }),
      moveEntry: async () => {
        moveCalls += 1;
        throw new Error("server move must not run");
      },
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "draft.md",
      kind: "text",
      revision: "revision-1",
      size: serverContent.length,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await database.put("drafts", {
      path: "draft.md",
      revision: 1,
      baseRevision: "revision-1",
      content: "recover me",
      updatedAt: 2,
    });
    await vault.write("draft.md", new TextEncoder().encode(serverContent));
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );

    await expect(
      api.moveEntry({
        operationId: "blocked-draft-move",
        actor: "user",
        client: "slate-web",
        sourcePath: "draft.md",
        destinationPath: "moved.md",
        baseRevision: "revision-1",
      }),
    ).rejects.toThrow("move_blocked_by_unsynced_work");
    expect(moveCalls).toBe(0);
    expect(await database.get("drafts", "draft.md")).toMatchObject({
      content: "recover me",
    });
    expect(new TextDecoder().decode(await vault.read("draft.md"))).toBe(
      serverContent,
    );

    database.close();
    database = await openSlateDatabase(databaseName);
    const recreated = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
    });
    await recreated.initialize();

    expect(recreated.state).toMatchObject({
      pendingCount: 1,
      status: "offline",
    });
    expect(await database.getAll("pendingOperations")).toEqual([
      expect.objectContaining({
        path: "draft.md",
        baseRevision: "revision-1",
        content: "recover me",
      }),
    ]);
    expect(await database.get("drafts", "draft.md")).toBeUndefined();
    expect(new TextDecoder().decode(await vault.read("draft.md"))).toBe(
      "recover me",
    );
  });

  test("refuses directory moves for pending work and conflicts without matching sibling prefixes", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const moveRequests: Array<{ sourcePath: string; destinationPath: string }> =
      [];
    const remote = {
      moveEntry: async (request: {
        sourcePath: string;
        destinationPath: string;
      }) => {
        moveRequests.push(request);
        return {
          operationId: "clean-directory-move",
          kind: "move" as const,
          path: request.sourcePath,
          destinationPath: request.destinationPath,
          replayed: false,
          warnings: [],
        };
      },
    } as unknown as BrowserApi;
    await database.put("pendingOperations", {
      operationId: "pending-descendant",
      path: "notes/day.md",
      baseRevision: "revision-1",
      content: "pending value",
      createdAt: 1,
    });
    await database.put("conflicts", {
      operationId: "conflict-descendant",
      path: "notes/deep/conflict.md",
      baseRevision: "revision-1",
      localValue: "local value",
      serverValue: "server value",
      serverRevision: "revision-2",
      createdAt: 2,
    });
    await database.put("drafts", {
      path: "notes-old/sibling.md",
      revision: 1,
      baseRevision: "revision-1",
      content: "sibling draft",
      updatedAt: 3,
    });
    await database.put("replica", {
      path: "notes",
      kind: "metadata",
      revision: "directory",
      size: 0,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "directory",
      hidden: false,
    });
    await database.put("replica", {
      path: "notes/day.md",
      kind: "text",
      revision: "revision-1",
      size: 12,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await vault.write("notes/day.md", new TextEncoder().encode("cached value"));
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const request = {
      operationId: "clean-directory-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "notes",
      destinationPath: "archive",
    };

    await expect(api.moveEntry(request)).rejects.toThrow(
      "move_blocked_by_unsynced_work",
    );
    expect(moveRequests).toHaveLength(0);
    expect(
      await database.get("pendingOperations", "pending-descendant"),
    ).toMatchObject({ path: "notes/day.md", content: "pending value" });

    await database.delete("pendingOperations", "pending-descendant");
    await expect(api.moveEntry(request)).rejects.toThrow(
      "move_blocked_by_unsynced_work",
    );
    expect(moveRequests).toHaveLength(0);
    expect(
      await database.get("conflicts", "conflict-descendant"),
    ).toMatchObject({
      path: "notes/deep/conflict.md",
      localValue: "local value",
    });

    await database.delete("conflicts", "conflict-descendant");
    await expect(api.moveEntry(request)).resolves.toMatchObject({
      kind: "move",
      destinationPath: "archive",
    });
    expect(moveRequests).toEqual([
      {
        operationId: "clean-directory-move",
        actor: "user",
        client: "slate-web",
        sourcePath: "notes",
        destinationPath: "archive",
      },
    ]);
    expect(await database.get("drafts", "notes-old/sibling.md")).toMatchObject({
      content: "sibling draft",
    });
    expect(await database.get("replica", "notes")).toBeUndefined();
    expect(await database.get("replica", "notes/day.md")).toBeUndefined();
    expect(await database.get("replica", "archive")).toMatchObject({
      entryType: "directory",
    });
    expect(await database.get("replica", "archive/day.md")).toMatchObject({
      entryType: "file",
      revision: "revision-1",
    });
    expect(await vault.read("notes/day.md")).toBeUndefined();
    expect(new TextDecoder().decode(await vault.read("archive/day.md"))).toBe(
      "cached value",
    );
  });

  test("prunes unneeded legacy replicas while retaining remote and protected ancestors", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {
      getTree: async () => ({
        entries: [
          {
            path: "remote-parent/day.md",
            type: "file" as const,
            hidden: false,
            size: 6,
          },
          {
            path: "sibling-old/day.md",
            type: "file" as const,
            hidden: false,
            size: 6,
          },
        ],
      }),
    } as unknown as BrowserApi;
    const legacyReplica = (path: string) => ({
      path,
      kind: "text" as const,
      revision: "legacy",
      size: 6,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
    });
    for (const path of [
      "stale.md",
      "remote-parent",
      "protected-parent",
      "sibling",
    ]) {
      await database.put("replica", legacyReplica(path));
      await vault.write(path, new TextEncoder().encode("legacy"));
    }
    await database.put("drafts", {
      path: "protected-parent/draft.md",
      revision: 1,
      baseRevision: "revision-1",
      content: "keep protected ancestor",
      updatedAt: 2,
    });
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );

    await api.getTree();

    expect(await database.get("replica", "stale.md")).toBeUndefined();
    expect(await vault.read("stale.md")).toBeUndefined();
    expect(await database.get("replica", "sibling")).toBeUndefined();
    expect(await vault.read("sibling")).toBeUndefined();
    expect(await database.get("replica", "remote-parent")).toBeDefined();
    expect(await vault.read("remote-parent")).toBeDefined();
    expect(await database.get("replica", "protected-parent")).toBeDefined();
    expect(await vault.read("protected-parent")).toBeDefined();
  });

  test("keeps a renamed cached file available offline and removes the old path", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let online = true;
    let remotePath = "journey.md";
    const content = "# Journey\n\nrenamed offline";
    const remote = {
      getTree: async () => {
        if (!online) throw new TypeError("offline");
        return {
          entries: [
            {
              path: remotePath,
              type: "file" as const,
              hidden: false,
              size: content.length,
            },
          ],
        };
      },
      readFile: async (path: string) => {
        if (!online) throw new TypeError("offline");
        if (path !== remotePath) throw new Error("not_found");
        return {
          kind: "text" as const,
          content,
          revision: "revision-1",
          size: content.length,
          encoding: "utf-8" as const,
          bom: false,
          newline: "lf" as const,
        };
      },
      moveEntry: async (request: { destinationPath: string }) => {
        remotePath = request.destinationPath;
        return {
          operationId: "move-1",
          kind: "move" as const,
          path: "journey.md",
          destinationPath: remotePath,
          replayed: false,
          warnings: [],
        };
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );

    await api.getTree();
    await api.readFile("journey.md");
    await api.moveEntry({
      operationId: "move-1",
      actor: "user",
      client: "slate-web",
      sourcePath: "journey.md",
      destinationPath: "renamed.md",
      baseRevision: "revision-1",
    });
    await api.getTree();
    online = false;

    expect(await api.getTree()).toEqual({
      entries: [
        {
          path: "renamed.md",
          type: "file",
          hidden: false,
          size: content.length,
        },
      ],
    });
    await expect(api.readFile("renamed.md")).resolves.toMatchObject({
      kind: "text",
      content,
      revision: "revision-1",
    });
    await expect(api.readFile("journey.md")).rejects.toThrow(
      "offline_file_unavailable",
    );
  });

  test("rejects a server save failure without losing pending work or its operation ID", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {
      saveText: async () => {
        throw { status: 503 };
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );

    await expect(
      api.saveText({
        operationId: "stable-server-operation",
        actor: "user",
        client: "slate-web",
        path: "note.md",
        baseRevision: "server-1",
        content: "local literal",
      }),
    ).rejects.toThrow("sync_save_failed");

    expect(engine.state.status).toBe("save_error");
    expect(
      await database.get("pendingOperations", "stable-server-operation"),
    ).toMatchObject({
      operationId: "stable-server-operation",
      baseRevision: "server-1",
      content: "local literal",
    });
  });

  test("reports response-processing TypeError as save_error instead of offline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw new TypeError("response processing failed");
        },
      }),
    );
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(browserApi),
      requestPersistence: async () => true,
    });
    const api = createOfflineApi(
      browserApi,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );

    await expect(
      api.saveText({
        operationId: "stable-protocol-operation",
        actor: "user",
        client: "slate-web",
        path: "note.md",
        baseRevision: "server-1",
        content: "local literal",
      }),
    ).rejects.toThrow("sync_save_failed");

    expect(engine.state.status).toBe("save_error");
    expect(engine.state.pendingCount).toBe(1);
    expect(
      await database.get("pendingOperations", "stable-protocol-operation"),
    ).toMatchObject({
      operationId: "stable-protocol-operation",
      baseRevision: "server-1",
      content: "local literal",
    });
  });
});
