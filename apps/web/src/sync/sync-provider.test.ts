// @vitest-environment node

import "fake-indexeddb/auto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { browserApi } from "../api/client";
import type { BrowserApi } from "../app";
import {
  deleteSlateDatabase,
  openSlateDatabase,
  type SlateDatabase,
} from "../storage/database";
import { DraftQueue } from "../storage/draft-queue";
import type { LocalVault } from "../storage/local-vault";
import { SyncEngine } from "./sync-engine";
import { BrowserSyncTransport, createOfflineApi } from "./sync-provider";

const databaseName = "slate-sync-provider-test";
let database: SlateDatabase | undefined;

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
  database = undefined;
  await deleteSlateDatabase(databaseName);
});

describe("createOfflineApi", () => {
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
