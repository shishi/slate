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
  return new SyncEngine({
    database,
    vault: new MemoryVault(),
    transport,
    requestPersistence: async () => true,
  });
}

afterEach(async () => {
  stopAutomaticSync?.();
  stopAutomaticSync = undefined;
  vi.useRealTimers();
  database?.close();
  database = undefined;
  await deleteSlateDatabase(databaseName);
});

describe("startAutomaticSync", () => {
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
    vi.useFakeTimers();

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
    expect(engine.state.pendingCount).toBe(1);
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
      saveText: async (request: { operationId: string; path: string }) => {
        saveAttempts += 1;
        return {
          operationId: request.operationId,
          kind: "save" as const,
          path: request.path,
          replayed: false,
          warnings: [],
          revision: "server-2",
        };
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      requestPersistence: async () => true,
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

    expect(saveAttempts).toBe(1);
    expect(engine.state).toMatchObject({ status: "synced", pendingCount: 0 });
  });
});
