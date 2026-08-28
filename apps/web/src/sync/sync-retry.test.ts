// @vitest-environment jsdom

import "fake-indexeddb/auto";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  deleteSlateDatabase,
  openSlateDatabase,
  type SlateDatabase,
} from "../storage/database";
import type { LocalVault } from "../storage/local-vault";
import { SyncEngine, type SyncTransport } from "./sync-engine";
import { startAutomaticSync } from "./sync-provider";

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
});
