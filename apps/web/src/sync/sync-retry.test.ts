// @vitest-environment jsdom

import "fake-indexeddb/auto";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { BrowserApi } from "../app";
import {
  deleteSlateDatabase,
  openSlateDatabase,
  type SlateDatabase,
} from "../storage/database";
import { DraftQueue } from "../storage/draft-queue";
import type { LocalVault } from "../storage/local-vault";
import { SyncEngine, type SyncTransport } from "./sync-engine";
import {
  BrowserSyncTransport,
  createOfflineApi,
  startAutomaticSync,
} from "./sync-provider";

const databaseName = "slate-sync-retry-test";
let database: SlateDatabase | undefined;
let ownedEngine: SyncEngine | undefined;
let stopAutomaticSync: (() => void) | undefined;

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

async function engineWith(transport: SyncTransport): Promise<SyncEngine> {
  database = await openSlateDatabase(databaseName);
  ownedEngine = new SyncEngine({
    database,
    vault: new MemoryVault(),
    transport,
    readPersistence: async () => true,
  });
  return ownedEngine;
}

afterEach(async () => {
  stopAutomaticSync?.();
  stopAutomaticSync = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  await ownedEngine?.stop();
  ownedEngine = undefined;
  database?.close();
  database = undefined;
  await deleteSlateDatabase(databaseName);
});

describe("startAutomaticSync", () => {
  test("finishes restoring deleted edits during an automatic reconnect", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const uploadFile: BrowserApi["uploadFile"] = async (request, signal) => {
      started.resolve();
      signal?.addEventListener("abort", () => release.reject(signal.reason), {
        once: true,
      });
      await release.promise;
      return {
        operationId: request.operationId,
        path: request.path,
        kind: "upload",
        revision: "restored",
        warnings: [],
        replayed: false,
      };
    };
    const engine = await engineWith(
      new BrowserSyncTransport({ uploadFile } as BrowserApi),
    );
    await database?.put("conflicts", {
      operationId: "deleted",
      path: "deleted.md",
      baseRevision: "old",
      localValue: "retained edit",
      serverValue: "",
      serverRevision: "",
      serverDeleted: true,
      createdAt: 1,
    });
    let online = false;
    stopAutomaticSync = startAutomaticSync(engine, () => online, window);
    const restoring = engine.restoreDeletedConflict(
      "deleted",
      "restored.md",
      "retained edit",
    );
    void restoring.catch(() => undefined);
    try {
      await started.promise;
      online = true;
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
      release.resolve();
      await expect(restoring).resolves.toMatchObject({
        path: "restored.md",
        content: "retained edit",
      });
      expect(await database?.getAll("conflicts")).toEqual([]);
    } finally {
      release.resolve();
    }
  });

  test.each(["startup", "later outage"])(
    "refreshes remote files after a server-only %s failure without pending edits or an online event",
    async (failure) => {
      let reachable = failure !== "startup";
      const engine = await engineWith({
        listEntries: async () => {
          if (!reachable) throw new TypeError("server unreachable");
          return [
            { path: "remote.md", kind: "text", revision: "remote-1", size: 7 },
          ];
        },
        readEntry: async () => new TextEncoder().encode("remote\n"),
        save: async () => ({ status: "saved", revision: "unused" }),
      });
      await engine.initialize();
      if (failure === "later outage") {
        await database?.delete("replica", "remote.md");
        reachable = false;
      }
      const reconnect = vi.fn(async () => {
        await engine.interruptSynchronization();
        await engine.synchronize();
        await engine.refresh();
      });
      const checkConnection = vi.fn(async () => reachable);
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      stopAutomaticSync = startAutomaticSync(
        engine,
        () => true,
        window,
        reconnect,
        undefined,
        checkConnection,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reconnect).not.toHaveBeenCalled();
      reachable = true;
      await vi.advanceTimersByTimeAsync(1_000);
      vi.useRealTimers();

      await vi.waitFor(async () => {
        expect(await database?.get("replica", "remote.md")).toMatchObject({
          revision: "remote-1",
        });
      });
      expect(engine.state).toMatchObject({ status: "synced", pendingCount: 0 });
      expect(reconnect).toHaveBeenCalledTimes(1);
      expect(checkConnection).toHaveBeenCalledTimes(2);
    },
  );

  test("replays a retained server failure once the server itself becomes reachable", async () => {
    let reachable = false;
    const saved: string[] = [];
    const engine = await engineWith({
      listEntries: async () => [],
      readEntry: async () => new Uint8Array(),
      save: async (operation) => {
        if (!reachable) return { status: "failed", kind: "server" };
        saved.push(operation.content ?? "");
        return { status: "saved", revision: "confirmed" };
      },
    });
    await engine.initialize();
    await engine.enqueue({
      operationId: "server-return",
      path: "note.md",
      baseRevision: "base",
      content: "retained\n日本語\n",
    });
    await engine.synchronize();
    expect(engine.state.status).toBe("save_error");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    stopAutomaticSync = startAutomaticSync(
      engine,
      () => true,
      window,
      async () => {
        await engine.synchronize();
        await engine.refresh();
      },
      undefined,
      async () => reachable,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(saved).toEqual([]);
    reachable = true;
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();

    await vi.waitFor(() =>
      expect({ saved, state: engine.state }).toMatchObject({
        saved: ["retained\n日本語\n"],
        state: { pendingCount: 0 },
      }),
    );
    expect(saved).toEqual(["retained\n日本語\n"]);
    expect(await database?.getAll("pendingOperations")).toEqual([]);
  });

  test.each(["interval", "reconnect", "server recovery"])(
    "retains hidden pending edits until visible after %s",
    async (trigger) => {
      const save = vi.fn(async () => ({
        status: "saved" as const,
        revision: "confirmed",
      }));
      const engine = await engineWith({
        listEntries: async () => [],
        readEntry: async () => new Uint8Array(),
        save,
      });
      await engine.initialize();
      const pending = {
        operationId: "hidden-edit",
        path: "note.md",
        baseRevision: "base",
        content: "retained\n日本語\n",
        authoredAt: "2026-10-20T11:15:00+09:00",
      };
      await engine.enqueue(pending);
      const visibility = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue("hidden");
      let online = trigger !== "reconnect";
      const checkConnection = vi.fn(async () => true);
      const reconnect = vi.fn(async () => {
        await engine.interruptSynchronization();
        await engine.synchronize();
      });
      vi.useFakeTimers();
      stopAutomaticSync = startAutomaticSync(
        engine,
        () => online,
        window,
        reconnect,
        undefined,
        trigger === "server recovery" ? checkConnection : undefined,
      );
      if (trigger === "reconnect") {
        window.dispatchEvent(new Event("offline"));
        online = true;
        window.dispatchEvent(new Event("online"));
      }
      await vi.advanceTimersByTimeAsync(3_000);
      vi.useRealTimers();
      expect(save).not.toHaveBeenCalled();
      expect(reconnect).not.toHaveBeenCalled();
      expect(checkConnection).not.toHaveBeenCalled();
      expect(await database?.getAll("pendingOperations")).toEqual([
        expect.objectContaining(pending),
      ]);

      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(engine.state.pendingCount).toBe(0));
      expect(save).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining(pending),
      );
      // Only the offline event marks a lost connection; edits never sent do not.
      expect(reconnect).toHaveBeenCalledTimes(trigger === "reconnect" ? 1 : 0);
    },
  );

  test("bounds server probes, prevents overlap, and cancels them when stopped", async () => {
    const engine = await engineWith({
      listEntries: async () => [],
      readEntry: async () => new Uint8Array(),
      save: async () => ({ status: "saved", revision: "unused" }),
    });
    await engine.initialize();
    const signals: AbortSignal[] = [];
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    });
    stopAutomaticSync = startAutomaticSync(
      engine,
      () => true,
      window,
      undefined,
      undefined,
      async (signal) => {
        signals.push(signal);
        return new Promise<boolean>((resolve) =>
          signal.addEventListener("abort", () => resolve(false), {
            once: true,
          }),
        );
      },
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(signals[0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(signals).toHaveLength(2);
    stopAutomaticSync();
    expect(signals[1].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(signals).toHaveLength(2);
  });

  test("requests a follow-up pass when an online event arrives during synchronization", async () => {
    const firstSaveStarted = Promise.withResolvers<void>();
    const releaseFirstSave = Promise.withResolvers<void>();
    const attempts: string[] = [];
    const engine = await engineWith({
      listEntries: async () => [],
      readEntry: async () => new Uint8Array(),
      save: async (operation) => {
        attempts.push(operation.operationId);
        if (operation.operationId === "automatic-first") {
          firstSaveStarted.resolve();
          await releaseFirstSave.promise;
        }
        return { status: "saved", revision: `${operation.operationId}-saved` };
      },
    });
    await engine.initialize();
    await engine.enqueue({
      operationId: "automatic-first",
      path: "first.md",
      baseRevision: "first-1",
      content: "first literal",
    });
    stopAutomaticSync = startAutomaticSync(engine, () => true, window);

    window.dispatchEvent(new Event("online"));
    await firstSaveStarted.promise;
    await engine.enqueue({
      operationId: "automatic-late",
      path: "late.md",
      baseRevision: "late-1",
      content: "late literal",
    });
    window.dispatchEvent(new Event("online"));
    releaseFirstSave.resolve();
    await vi.waitFor(() => expect(engine.state.pendingCount).toBe(0));

    expect(attempts).toEqual(["automatic-first", "automatic-late"]);
    expect(engine.state.status).toBe("synced");
  });

  test.each([false, true])(
    "caps one automatic trigger at its initial pass plus one requested follow-up with reconnect=%s",
    async (withReconnect) => {
      const attempts: string[] = [];
      let engine!: SyncEngine;
      engine = await engineWith({
        listEntries: async () => [],
        readEntry: async () => new Uint8Array(),
        save: async (operation) => {
          attempts.push(operation.operationId);
          if (attempts.length <= 2) {
            const next = attempts.length + 1;
            await engine.enqueue({
              operationId: `automatic-chain-${next}`,
              path: `automatic-chain-${next}.md`,
              baseRevision: `server-${next}`,
              content: `literal ${next}`,
            });
            window.dispatchEvent(new Event("online"));
          }
          return {
            status: "saved",
            revision: `${operation.operationId}-saved`,
          };
        },
      });
      await engine.initialize();
      await engine.enqueue({
        operationId: "automatic-chain-1",
        path: "automatic-chain-1.md",
        baseRevision: "server-1",
        content: "literal 1",
      });
      stopAutomaticSync = startAutomaticSync(
        engine,
        () => true,
        window,
        withReconnect
          ? async () => {
              await engine.interruptSynchronization();
              await engine.synchronize();
            }
          : undefined,
      );

      window.dispatchEvent(new Event("online"));
      await vi.waitFor(() => expect(attempts.length).toBeGreaterThanOrEqual(2));

      await vi.waitFor(async () => {
        expect(engine.state).toMatchObject({
          status: "offline",
          pendingCount: 1,
        });
        expect(await database?.getAll("pendingOperations")).toEqual([
          expect.objectContaining({ operationId: "automatic-chain-3" }),
        ]);
      });

      expect(attempts).toEqual(["automatic-chain-1", "automatic-chain-2"]);
    },
  );

  test("interrupts a stalled automatic flight only after an offline to online transition", async () => {
    const began = Promise.withResolvers<void>();
    const stalled = Promise.withResolvers<import("./sync-engine").SaveResult>();
    const attempts: string[] = [];
    let online = true;
    const engine = await engineWith({
      listEntries: async () => [],
      readEntry: async () => new Uint8Array(),
      save: async (operation) => {
        attempts.push(operation.operationId);
        if (attempts.length === 1) {
          began.resolve();
          return stalled.promise;
        }
        return { status: "saved", revision: "confirmed" };
      },
      cancelPendingRequests: () =>
        stalled.resolve({ status: "failed", kind: "network" }),
    });
    await engine.initialize();
    await engine.enqueue({
      operationId: "reconnected",
      path: "note.md",
      baseRevision: "base",
      content: "retained",
    });
    const reconnect = vi.fn(async () => {
      await engine.interruptSynchronization();
      await engine.synchronize();
    });
    stopAutomaticSync = startAutomaticSync(
      engine,
      () => online,
      window,
      reconnect,
    );
    try {
      window.dispatchEvent(new Event("online"));
      await began.promise;
      online = false;
      window.dispatchEvent(new Event("offline"));
      online = true;
      window.dispatchEvent(new Event("online"));
      await vi.waitFor(() => expect(engine.state.pendingCount).toBe(0));
      expect(attempts).toEqual(["reconnected", "reconnected"]);
      expect(reconnect).toHaveBeenCalled();
    } finally {
      stalled.resolve({ status: "failed", kind: "network" });
      await engine.stop();
    }
  });

  test.each([
    ["has only just been queued", "saved", false],
    ["got no answer", "failed", true],
  ] as const)(
    "treats the first server answer as a return only when a request %s",
    async (_case, firstSend, reconnects) => {
      const sent: string[] = [];
      const engine = await engineWith({
        listEntries: async () => [],
        readEntry: async () => new Uint8Array(),
        save: async (operation) => {
          sent.push(operation.operationId);
          return sent.length === 1 && firstSend === "failed"
            ? { status: "failed", kind: "network" }
            : { status: "saved", revision: "server-2" };
        },
      });
      await engine.initialize();
      await engine.enqueue({
        operationId: "first-check",
        path: "note.md",
        baseRevision: "server-1",
        content: "local literal",
      });
      if (firstSend === "failed") await engine.synchronize();
      // Queued work waits for its own send in both cases.
      expect(engine.state.status).toBe("offline");
      const reconnect = vi.fn(async () => {
        await engine.interruptSynchronization();
        await engine.synchronize();
      });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      stopAutomaticSync = startAutomaticSync(
        engine,
        () => true,
        window,
        reconnect,
        undefined,
        async () => true,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      vi.useRealTimers();

      await vi.waitFor(() => expect(engine.state.status).toBe("synced"));
      expect(reconnect).toHaveBeenCalledTimes(reconnects ? 1 : 0);
      expect(sent.at(-1)).toBe("first-check");
    },
  );

  test("does not retry save_error pending work on the interval", async () => {
    let attempts = 0;
    const engine = await engineWith({
      listEntries: async () => [],
      readEntry: async () => new Uint8Array(),
      save: async () => {
        attempts += 1;
        return { status: "failed", kind: "server" };
      },
    });
    await engine.initialize();
    await engine.enqueue({
      operationId: "stable-server-operation",
      path: "note.md",
      baseRevision: "server-1",
      content: "local literal",
    });
    await engine.synchronize();
    expect(engine.state.status).toBe("save_error");
    expect(attempts).toBe(1);
    vi.useFakeTimers();

    stopAutomaticSync = startAutomaticSync(engine, () => true, window);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(attempts).toBe(1);
    expect(engine.state.pendingCount).toBe(1);
  });

  test("retries offline pending work after connectivity returns", async () => {
    let attempts = 0;
    const engine = await engineWith({
      listEntries: async () => [],
      readEntry: async () => new Uint8Array(),
      save: async () => {
        attempts += 1;
        return attempts === 1
          ? { status: "failed", kind: "network" }
          : { status: "saved", revision: "server-2" };
      },
    });
    await engine.initialize();
    await engine.enqueue({
      operationId: "stable-network-operation",
      path: "note.md",
      baseRevision: "server-1",
      content: "local literal",
    });
    await engine.synchronize();
    expect(engine.state.status).toBe("offline");
    expect(attempts).toBe(1);

    stopAutomaticSync = startAutomaticSync(engine, () => true, window);
    window.dispatchEvent(new Event("online"));

    await vi.waitFor(() => expect(engine.state.status).toBe("synced"));
    expect(attempts).toBe(2);
    expect(engine.state.pendingCount).toBe(0);
  });

  test("does not synchronize while move recovery is unresolved", async () => {
    let attempts = 0;
    const engine = await engineWith({
      listEntries: async () => [],
      readEntry: async () => new Uint8Array(),
      save: async () => {
        attempts += 1;
        return { status: "saved", revision: "server-2" };
      },
    });
    await engine.initialize();
    await engine.enqueue({
      operationId: "blocked-by-move-recovery",
      path: "renamed.md",
      baseRevision: "server-1",
      content: "recoverable literal",
    });
    await database?.put("moveIntents", {
      operationId: "unresolved-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "note.md",
      destinationPath: "renamed.md",
      baseRevision: "server-1",
      createdAt: 1,
      status: "moving",
      mappings: [
        {
          sourcePath: "note.md",
          destinationPath: "renamed.md",
          baseRevision: "server-1",
        },
      ],
    });
    vi.useFakeTimers();

    stopAutomaticSync = startAutomaticSync(engine, () => true, window);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(3_000);

    expect(attempts).toBe(0);
    expect(engine.state.pendingCount).toBe(2);
    expect(engine.state.status).toBe("save_error");
  });

  test("retries pending work after move reconciliation clears its save_error", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let saveAttempts = 0;
    const remote = {
      getTree: async () => ({
        entries: [
          {
            path: "renamed.md",
            type: "file" as const,
            hidden: false,
            size: 17,
          },
        ],
      }),
      readFile: async () => ({
        kind: "text" as const,
        content: "server literal",
        revision: "server-1",
        size: 14,
        encoding: "utf-8" as const,
        bom: false,
        newline: "lf" as const,
      }),
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
        saveAttempts += 1;
        return {
          operationId: request.operationId,
          kind: "save" as const,
          path: request.path,
          replayed: false,
          warnings: [],
          revision: "server-2",
          content: request.content,
        };
      },
      moveEntry: vi.fn(
        async (request: Parameters<BrowserApi["moveEntry"]>[0]) => ({
          operationId: request.operationId,
          kind: "move" as const,
          path: request.destinationPath,
          originalPath: request.sourcePath,
          destinationPath: request.destinationPath,
          replayed: true,
          warnings: [],
        }),
      ),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    await engine.initialize();
    await engine.enqueue({
      operationId: "retry-after-recovery",
      path: "renamed.md",
      baseRevision: "server-1",
      content: "recoverable literal",
    });
    await database.put("moveIntents", {
      operationId: "recover-before-retry",
      actor: "user",
      client: "slate-web",
      sourcePath: "note.md",
      destinationPath: "renamed.md",
      baseRevision: "server-1",
      createdAt: 1,
      status: "moving",
      mappings: [
        {
          sourcePath: "note.md",
          destinationPath: "renamed.md",
          baseRevision: "server-1",
        },
      ],
    });
    await engine.synchronize();
    expect(engine.state.status).toBe("save_error");
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );

    await api.getTree();
    vi.useFakeTimers();
    stopAutomaticSync = startAutomaticSync(engine, () => true, window);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(1_000);

    await vi.waitFor(() => {
      expect(engine.state).toMatchObject({ status: "synced", pendingCount: 0 });
    });
    expect(saveAttempts).toBe(1);
    expect(remote.moveEntry).toHaveBeenCalledOnce();
  });
});

describe("server check before reading queued bytes", () => {
  test("counts a server check that takes longer than the periodic one as no answer", async () => {
    vi.useFakeTimers();
    const transport = new BrowserSyncTransport({
      serverAnswers: (signal?: AbortSignal) =>
        new Promise<boolean>((resolve) =>
          signal?.addEventListener("abort", () => resolve(false)),
        ),
    } as unknown as BrowserApi);
    const answered = vi.fn();

    void transport.serverAnswers().then(answered);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(answered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(answered).toHaveBeenCalledWith(false);
  });

  test("keeps a queued upload for the next pass when the server check fails", async () => {
    const sent: string[] = [];
    const engine = await engineWith({
      listEntries: async () => [],
      readEntry: async () => new Uint8Array(),
      save: async (operation) => {
        sent.push(operation.operationId);
        return { status: "saved", revision: "server-1" };
      },
      serverAnswers: async () => {
        throw new Error("status_unreadable");
      },
    });
    await engine.enqueue({
      operationId: "queued-upload",
      path: "queued.bin",
      baseRevision: "local-upload:queued-upload",
      content: "",
      upload: {
        actor: "user",
        client: "slate-web",
        content: new Uint8Array([1, 2, 3]),
        mediaType: "application/octet-stream",
      },
    });

    await engine.synchronize();

    expect(sent).toEqual([]);
    expect(engine.state).toMatchObject({ status: "offline", pendingCount: 1 });
  });
});
