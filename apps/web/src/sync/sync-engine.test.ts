// @vitest-environment node

import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { NetworkError } from "../api/client";
import { createBrowserMutationGate } from "../storage/browser-mutation";
import { putConflict, putPendingOperation } from "../storage/byte-snapshots";
import {
  deleteSlateDatabase,
  type HydratedPendingOperation,
  openSlateDatabase,
  type SlateDatabase,
} from "../storage/database";
import type { LocalVault } from "../storage/local-vault";
import {
  type RemoteEntry,
  type SaveResult,
  SyncEngine,
  type SyncOperation,
  type SyncTransport,
} from "./sync-engine";

const databaseName = "slate-sync-engine-test";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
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

class QuotaVault extends MemoryVault {
  constructor(private readonly capacity: number) {
    super();
  }

  override async write(path: string, content: Uint8Array) {
    const currentSize = this.files.get(path)?.byteLength ?? 0;
    const used = [...this.files.values()].reduce(
      (total, value) => total + value.byteLength,
      0,
    );
    if (used - currentSize + content.byteLength > this.capacity) {
      throw new DOMException("quota exceeded", "QuotaExceededError");
    }
    await super.write(path, content);
  }
}

class OneCanonicalWriteFailureVault extends MemoryVault {
  #failed = false;

  override async write(path: string, content: Uint8Array) {
    if (!this.#failed && decoder.decode(content) === "canonical server text") {
      this.#failed = true;
      throw new Error("local canonical write failed");
    }
    await super.write(path, content);
  }
}

function transport(overrides: Partial<SyncTransport> = {}): SyncTransport {
  return {
    listEntries: async () => [],
    readEntry: async () => new Uint8Array(),
    save: async (operation) => ({
      status: "saved",
      revision: `${operation.baseRevision}-next`,
    }),
    ...overrides,
  };
}

async function createEngine(options: {
  vault?: MemoryVault;
  remote?: SyncTransport;
}) {
  database = await openSlateDatabase(databaseName);
  const vault = options.vault ?? new MemoryVault();
  const engine = new SyncEngine({
    database,
    vault,
    transport: options.remote ?? transport(),
    readPersistence: async () => true,
  });
  return { engine, vault, database };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  database?.close();
  database = undefined;
  await deleteSlateDatabase(databaseName);
});

describe("SyncEngine", () => {
  const gone = {
    path: "gone.md",
    kind: "text" as const,
    revision: "gone-base",
    size: 4,
    entryType: "file" as const,
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
  };

  test("skips files the listing reports unchanged and rereads all on a full refresh", async () => {
    const listed: Array<ReadonlyMap<string, unknown> | undefined> = [];
    const readEntry = vi.fn(async () => "gone");
    const { engine, vault, database } = await createEngine({
      remote: transport({
        listEntries: async (known) => {
          listed.push(known);
          const {
            synced: _s,
            lastAccessed: _l,
            onlineOnly: _o,
            ...entry
          } = gone;
          return [known ? { ...entry, unchanged: true as const } : entry];
        },
        readEntry,
      }),
    });
    await vault.write("gone.md", encoder.encode("gone"));
    await database.put("replica", gone);
    const read = vi.spyOn(vault, "read");

    await engine.refresh();

    expect(listed[0]?.has("gone.md")).toBe(true);
    expect(readEntry).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(engine.state.replicaVersion).toBeUndefined();

    await engine.refresh(true);

    expect(listed[1]).toBeUndefined();
    expect(read).toHaveBeenCalledWith("gone.md");
    expect(engine.state.replicaVersion).toBe(1);
    await engine.stop();
  });

  test("reloads the views only after a refresh that changed rows", async () => {
    let revision = "gone-base";
    let failRead = false;
    const { engine, database } = await createEngine({
      remote: transport({
        listEntries: async (known) => {
          const {
            synced: _s,
            lastAccessed: _l,
            onlineOnly: _o,
            ...entry
          } = gone;
          return [
            known?.get(gone.path)?.revision === revision
              ? { ...entry, revision, unchanged: true as const }
              : { ...entry, revision },
          ];
        },
        readEntry: async () => {
          if (failRead) throw new NetworkError(new TypeError("offline"));
          return "edited elsewhere";
        },
      }),
    });
    await database.put("replica", gone);

    await engine.refresh();
    expect(engine.state.replicaVersion).toBeUndefined();

    revision = "edited";
    await engine.refresh();
    expect(engine.state.replicaVersion).toBe(1);
    expect(await database.get("replica", "gone.md")).toMatchObject({
      revision: "edited",
    });

    await engine.refresh();
    expect(engine.state.replicaVersion).toBe(1);

    revision = "edited-again";
    failRead = true;
    await engine.refresh();
    expect(engine.state.replicaVersion).toBe(1);
    await engine.stop();
  });

  test("finishes Trash of a file the server already removed", async () => {
    const { engine, vault, database } = await createEngine({
      remote: transport({
        save: async () => ({
          status: "trash_conflicts",
          files: [{ path: "gone.md" }],
        }),
      }),
    });
    await vault.write("gone.md", encoder.encode("gone"));
    await database.put("replica", gone);
    await putPendingOperation(database, {
      operationId: "trash-gone",
      path: "gone.md",
      baseRevision: "gone-base",
      content: "",
      createdAt: 1,
      trash: {
        actor: "user",
        client: "slate-web",
        items: [
          {
            path: "gone.md",
            baseRevision: "gone-base",
            content: encoder.encode("gone"),
            replica: gone,
          },
        ],
      },
    });

    await engine.synchronize();

    expect(await database.getAll("conflicts")).toEqual([]);
    expect(await database.getAll("pendingOperations")).toEqual([]);
    expect(await database.get("replica", "gone.md")).toBeUndefined();
    expect(await vault.read("gone.md")).toBeUndefined();
    expect(engine.state.confirmedTrash).toMatchObject({
      paths: ["gone.md"],
      alreadyRemoved: true,
    });
    await engine.stop();
  });

  test("finishes Trash of a folder whose files the server already removed", async () => {
    const { engine, vault, database } = await createEngine({
      remote: transport({
        save: async () => ({
          status: "trash_conflicts",
          notFound: true,
          files: [{ path: "folder/gone.md" }],
        }),
      }),
    });
    const folder = {
      path: "folder",
      kind: "metadata" as const,
      revision: "directory",
      size: 0,
      entryType: "directory" as const,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    };
    const file = { ...gone, path: "folder/gone.md" };
    await vault.write(file.path, encoder.encode("gone"));
    await database.put("replica", folder);
    await database.put("replica", file);
    await putPendingOperation(database, {
      operationId: "trash-folder",
      path: "folder",
      baseRevision: "folder-base",
      content: "",
      createdAt: 1,
      trash: {
        actor: "user",
        client: "slate-web",
        roots: [{ path: "folder", baseRevision: "folder-base" }],
        items: [
          {
            path: "folder",
            baseRevision: "folder-base",
            content: new Uint8Array(),
            replica: folder,
          },
          {
            path: file.path,
            baseRevision: "gone-base",
            content: encoder.encode("gone"),
            replica: file,
          },
        ],
      },
    });

    await engine.synchronize();

    expect(await database.getAll("conflicts")).toEqual([]);
    expect(await database.getAll("replica")).toEqual([]);
    expect(await vault.read(file.path)).toBeUndefined();
    expect(engine.state.confirmedTrash?.alreadyRemoved).toBe(true);
    await engine.stop();
  });

  test("drops a Trash conflict kept for a file the server already removed", async () => {
    const { engine, vault, database } = await createEngine({});
    await vault.write("gone.md", encoder.encode("gone"));
    await database.put("replica", gone);
    await putConflict(database, {
      operationId: "trash-gone:trash:0",
      path: "gone.md",
      baseRevision: "gone-base",
      createdAt: 1,
      trash: {
        actor: "user",
        client: "slate-web",
        items: [
          {
            path: "gone.md",
            baseRevision: "gone-base",
            content: encoder.encode("gone"),
            replica: gone,
          },
        ],
      },
      localValue: "gone",
      serverValue: "",
      serverRevision: "",
      serverDeleted: true,
    });

    await engine.initializeLocal();

    expect(await database.getAll("conflicts")).toEqual([]);
    expect(engine.state.conflicts).toEqual([]);
    expect(await database.get("replica", "gone.md")).toBeUndefined();
    expect(await vault.read("gone.md")).toBeUndefined();
    await engine.stop();
  });

  test("rejects Trash of a folder the server still has after its files left", async () => {
    const folder = {
      path: "folder",
      kind: "metadata" as const,
      revision: "directory",
      size: 0,
      entryType: "directory" as const,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    };
    const file = { ...gone, path: "folder/gone.md" };
    const { engine, database } = await createEngine({
      remote: transport({
        save: async () => ({
          status: "trash_conflicts",
          files: [{ path: file.path }],
        }),
      }),
    });
    await database.put("replica", folder);
    await database.put("replica", file);
    await putPendingOperation(database, {
      operationId: "trash-folder",
      path: "folder",
      baseRevision: "folder-base",
      content: "",
      createdAt: 1,
      trash: {
        actor: "user",
        client: "slate-web",
        roots: [{ path: "folder", baseRevision: "folder-base" }],
        items: [
          {
            path: "folder",
            baseRevision: "folder-base",
            content: new Uint8Array(),
            replica: folder,
          },
          {
            path: file.path,
            baseRevision: "gone-base",
            content: encoder.encode("gone"),
            replica: file,
          },
        ],
      },
    });

    await engine.synchronize();

    expect(await database.get("replica", "folder")).toEqual(folder);
    expect(engine.state.confirmedTrash).toBeUndefined();
    expect(engine.state.rejectedTrash).toMatchObject({
      paths: ["folder"],
      conflict: false,
    });
    expect(await database.getAll("pendingOperations")).toEqual([]);
    expect(engine.state.pendingTrash).toBeUndefined();
    await engine.stop();
  });

  test.each([
    ["an added file", "gone-base", []],
    ["a changed file", "outside", ["folder/changed.md"]],
  ])(
    "stops Trash of a folder after %s and keeps only real conflicts",
    async (_, changedRevision, conflicts) => {
      const folder = {
        ...gone,
        path: "folder",
        kind: "metadata" as const,
        entryType: "directory" as const,
      };
      const files = ["folder/same.md", "folder/changed.md"].map((path) => ({
        ...gone,
        path,
      }));
      const { engine, database } = await createEngine({
        remote: transport({
          save: async () => ({
            status: "trash_conflicts",
            files: files.map(({ path }) => ({
              path,
              serverValue: path,
              serverRevision:
                path === "folder/changed.md" ? changedRevision : "gone-base",
            })),
          }),
        }),
      });
      for (const replica of [folder, ...files])
        await database.put("replica", replica);
      await putPendingOperation(database, {
        operationId: "trash-folder",
        path: "folder",
        baseRevision: "folder-base",
        content: "",
        createdAt: 1,
        trash: {
          actor: "user",
          client: "slate-web",
          roots: [{ path: "folder", baseRevision: "folder-base" }],
          items: [folder, ...files].map((replica) => ({
            path: replica.path,
            baseRevision: replica.revision,
            content: new Uint8Array(),
            replica,
          })),
        },
      });

      await engine.synchronize();

      expect(
        (await database.getAll("conflicts")).map((conflict) => conflict.path),
      ).toEqual(conflicts);
      expect(await database.getAll("pendingOperations")).toEqual([]);
      expect(engine.state.rejectedTrash).toEqual({
        operationId: "trash-folder",
        paths: ["folder"],
        conflict: conflicts.length > 0,
      });
      await engine.stop();
    },
  );

  test("drops a Trash conflict kept for a file that never differed", async () => {
    const { engine, vault, database } = await createEngine({});
    await vault.write("gone.md", encoder.encode("gone"));
    await database.put("replica", gone);
    await putConflict(database, {
      operationId: "trash-same:trash:0",
      path: "gone.md",
      baseRevision: "gone-base",
      createdAt: 1,
      trash: {
        actor: "user",
        client: "slate-web",
        items: [
          {
            path: "gone.md",
            baseRevision: "gone-base",
            content: encoder.encode("gone"),
            replica: gone,
          },
        ],
      },
      localValue: "gone",
      serverValue: "gone",
      serverRevision: "gone-base",
    });

    await engine.initializeLocal();

    expect(await database.getAll("conflicts")).toEqual([]);
    expect(await database.get("replica", "gone.md")).toEqual(gone);
    expect(await vault.read("gone.md")).toEqual(encoder.encode("gone"));
    await engine.stop();
  });

  test("keeps a Trash conflict whose file carries an unsent edit", async () => {
    const { engine, vault, database } = await createEngine({});
    await vault.write("gone.md", encoder.encode("unsent edit"));
    await database.put("replica", { ...gone, synced: false });
    const conflict = {
      operationId: "trash-edited:trash:0",
      path: "gone.md",
      baseRevision: "gone-base",
      createdAt: 1,
      trash: {
        actor: "user",
        client: "slate-web",
        items: [
          {
            path: "gone.md",
            baseRevision: "gone-base",
            pendingOperationId: "unsent-save",
            content: encoder.encode("unsent edit"),
            replica: { ...gone, synced: false },
          },
        ],
      },
      localValue: "unsent edit",
      serverValue: "",
      serverRevision: "",
      serverDeleted: true as const,
    };
    const stored = await putConflict(database, conflict);

    await engine.initializeLocal();

    expect(await database.getAll("conflicts")).toEqual([stored]);
    expect(await vault.read("gone.md")).toEqual(encoder.encode("unsent edit"));
    await engine.stop();
  });

  test("keeps a row a save wrote while the server listing was in flight", async () => {
    const { engine, vault, database } = await createEngine({
      remote: transport({
        listEntries: async () => {
          await vault.write("created.md", encoder.encode("new"));
          await database.put("replica", {
            path: "created.md",
            kind: "text",
            revision: "created",
            size: 3,
            entryType: "file",
            synced: true,
            onlineOnly: false,
            lastAccessed: 1,
          });
          return [];
        },
      }),
    });

    await engine.refresh();

    expect(await database.get("replica", "created.md")).toBeDefined();
    expect(await vault.list()).toEqual(["created.md"]);
  });

  test("drops entries the server no longer lists unless local work still needs them", async () => {
    const listed: RemoteEntry[] = [];
    const { engine, vault, database } = await createEngine({
      remote: transport({ listEntries: async () => listed }),
    });
    for (const path of ["kept.md", "removed.md", "drafted.md"]) {
      await vault.write(path, encoder.encode(path));
      await database.put("replica", {
        path,
        kind: "text",
        revision: path,
        size: path.length,
        entryType: "file",
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
      });
    }
    await database.put("replica", {
      path: "removed-folder",
      kind: "metadata",
      revision: "directory",
      size: 0,
      entryType: "directory",
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });
    await database.put("drafts", {
      path: "drafted.md",
      revision: 1,
      content: "unsent",
      baseRevision: "drafted.md",
      updatedAt: 1,
    });
    listed.push({
      path: "kept.md",
      kind: "text",
      revision: createHash("sha256").update("kept.md").digest("hex"),
      size: 7,
      entryType: "file",
    });

    await engine.refresh();

    expect(
      (await database.getAll("replica")).map((entry) => entry.path),
    ).toEqual(["drafted.md", "kept.md"]);
    expect(await vault.list()).toEqual(["drafted.md", "kept.md"]);
  });

  test("keeps already restored pending content usable when storage cannot accept another write", async () => {
    const { engine, vault, database } = await createEngine({});
    const pending: SyncOperation[] = [
      {
        operationId: "earlier-edit",
        path: "note.md",
        baseRevision: "server-1",
        content: "earlier text",
        createdAt: 1,
      },
      {
        operationId: "latest-edit",
        path: "note.md",
        baseRevision: "local-create:earlier-edit:note.md",
        content: "latest retained text",
        createdAt: 2,
      },
    ];
    for (const operation of pending)
      await database.put("pendingOperations", operation);
    await vault.write("note.md", encoder.encode("latest retained text"));
    vi.spyOn(vault, "write").mockRejectedValue(
      new DOMException("quota exceeded", "QuotaExceededError"),
    );

    await engine.initializeLocal();

    expect(await vault.read("note.md")).toEqual(
      encoder.encode("latest retained text"),
    );
    expect(await database.getAll("pendingOperations")).toEqual(pending);
    expect(engine.state).toMatchObject({ status: "offline", pendingCount: 2 });
    await engine.stop();
  });

  test("keeps unrelated local saves available while restoring deleted edits waits for the server", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<SaveResult>();
    const { engine } = await createEngine({
      remote: transport({
        save: () => {
          started.resolve();
          return release.promise;
        },
      }),
    });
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
    const restoring = engine.restoreDeletedConflict(
      "deleted",
      "restored.md",
      "retained edit",
    );
    void restoring.catch(() => undefined);
    await started.promise;
    const localSave = engine.enqueue({
      operationId: "unrelated",
      path: "other.md",
      baseRevision: "other-base",
      content: "other edit",
    });
    const availability = await Promise.race([
      localSave.then(() => "available"),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 100)),
    ]);
    release.resolve({ status: "failed", kind: "network" });
    await restoring.catch(() => undefined);
    await localSave;
    expect(availability).toBe("available");
    expect(await database?.get("conflicts", "deleted")).toMatchObject({
      localValue: "retained edit",
    });
    await engine.stop();
  });

  test("interrupts the current flight without starting its already requested rerun", async () => {
    const started = Promise.withResolvers<void>();
    const first = Promise.withResolvers<SaveResult>();
    const later = Promise.withResolvers<SaveResult>();
    let attempts = 0;
    let finishing = false;
    const { engine } = await createEngine({
      remote: transport({
        save: async () => {
          attempts += 1;
          started.resolve();
          return finishing
            ? { status: "failed", kind: "network" }
            : attempts === 1
              ? first.promise
              : later.promise;
        },
        cancelPendingRequests: () =>
          first.resolve({ status: "failed", kind: "network" }),
      }),
    });
    await engine.enqueue({
      operationId: "retained-flight",
      path: "note.md",
      baseRevision: "base-1",
      content: "retained bytes",
    });
    const sending = engine.synchronize();
    await started.promise;
    await engine.enqueue({
      operationId: "later-flight",
      path: "other.md",
      baseRevision: "other-base",
      content: "later retained bytes",
    });
    const rerun = engine.synchronize();
    const interrupting = engine.interruptSynchronization();
    const outcome = await Promise.race([
      interrupting.then(() => "released"),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 100)),
    ]);
    finishing = true;
    later.resolve({ status: "failed", kind: "network" });
    await Promise.all([sending, rerun, interrupting]);
    expect(outcome).toBe("released");
    expect(attempts).toBe(1);
    expect(
      await database?.get("pendingOperations", "retained-flight"),
    ).toMatchObject({ content: "retained bytes", baseRevision: "base-1" });
    expect(
      await database?.get("pendingOperations", "later-flight"),
    ).toMatchObject({ content: "later retained bytes" });
    await engine.stop();
  });

  test.each(["listing", "content"])(
    "downloads binary bytes when a foreground metadata read races with initial %s",
    async (stage) => {
      const listing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const content = Uint8Array.from([0, 128, 255]);
      const revision = createHash("sha256").update(content).digest("hex");
      const entry: RemoteEntry = {
        path: "raw.bin",
        kind: "binary",
        revision,
        size: content.length,
        entryType: "file",
        mediaType: "application/octet-stream",
      };
      const { engine, vault } = await createEngine({
        remote: transport({
          listEntries: async () => {
            if (stage === "listing") {
              listing.resolve();
              await release.promise;
            }
            return [entry];
          },
          readEntry: async () => {
            if (stage === "content") {
              listing.resolve();
              await release.promise;
            }
            return content;
          },
        }),
      });
      const initializing = engine.initialize();
      await listing.promise;
      await database?.put("replica", {
        ...entry,
        synced: true,
        lastAccessed: 1,
        onlineOnly: true,
      });
      release.resolve();
      await initializing;

      expect(await vault.read("raw.bin")).toEqual(
        Uint8Array.from([0, 128, 255]),
      );
      expect(await database?.get("replica", "raw.bin")).toMatchObject({
        revision,
        synced: true,
        onlineOnly: false,
      });
      await engine.stop();
    },
  );

  // The whole test takes about 0.7 s alone, but exceeded 2 s while the parallel suite shared the host with
  // another worktree's E2E run. A retry keeps the 2 s limit and tolerates only a passing load spike.
  test("refreshes verified cached bytes within two seconds and repairs missing, corrupt or reclassified copies", {
    retry: 2,
  }, async () => {
    const content: Record<string, Uint8Array> = {};
    const entries: RemoteEntry[] = [];
    for (let index = 0; index < 160; index++) {
      const path = `${index}.bin`;
      const bytes = new Uint8Array(64 * 1024).fill(index);
      content[path] = bytes;
      entries.push({
        path,
        kind: "binary",
        entryType: "file",
        size: bytes.length,
        revision: createHash("sha256").update(bytes).digest("hex"),
        mediaType: "application/octet-stream",
        updatedAt: "2026-10-12T00:00:00.000Z",
      });
    }
    const { engine, vault } = await createEngine({
      remote: transport({
        listEntries: async () => entries,
        readEntry: async (entry) => {
          if (entry.path === "0.bin")
            throw new NetworkError(new TypeError("content unavailable"));
          await new Promise((resolve) => setTimeout(resolve, 16));
          return entry.kind === "text"
            ? new TextDecoder("utf-16le").decode(content[entry.path])
            : content[entry.path].slice();
        },
      }),
    });
    const localDatabase = database as SlateDatabase;
    for (const entry of entries) {
      await vault.write(entry.path, content[entry.path]);
      await localDatabase.put("replica", {
        ...entry,
        ...(entry.path === "0.bin" ? { kind: "text" as const } : {}),
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
        mediaType: "old/type",
        updatedAt: "2020-01-01T00:00:00.000Z",
      });
    }
    const utf16Original = Uint8Array.from([0xff, 0xfe, 0x68, 0, 0x69, 0]);
    const reclassified: RemoteEntry = {
      path: "text-limit.md",
      kind: "binary",
      entryType: "file",
      size: utf16Original.length,
      updatedAt: "2026-10-12T00:00:00.000Z",
      revision: createHash("sha256").update(utf16Original).digest("hex"),
      mediaType: "application/octet-stream",
    };
    content[reclassified.path] = utf16Original;
    entries.push(reclassified);
    await engine.refresh();
    expect(await localDatabase.get("replica", "0.bin")).toMatchObject({
      kind: "binary",
      synced: true,
    });
    expect(await vault.read(reclassified.path)).toEqual(utf16Original);
    expect(await localDatabase.get("replica", reclassified.path)).toMatchObject(
      {
        kind: "binary",
        revision: reclassified.revision,
      },
    );
    // Raising the editable-text size limit changes classification, not revision.
    reclassified.kind = "text";
    reclassified.mediaType = "text/markdown";
    reclassified.textFormat = {
      encoding: "utf-16le",
      bom: true,
      newline: "lf",
    };
    await vault.remove("2.bin");
    await vault.write("1.bin", new Uint8Array([255]));
    const started = performance.now();
    await engine.refresh();
    const elapsedMs = performance.now() - started;
    expect(decoder.decode(await vault.read(reclassified.path))).toBe("hi");
    for (const entry of entries) {
      expect(
        Buffer.from((await vault.read(entry.path)) ?? []).equals(
          Buffer.from(
            entry.kind === "text" ? encoder.encode("hi") : content[entry.path],
          ),
        ),
      ).toBe(true);
      expect(await localDatabase.get("replica", entry.path)).toMatchObject({
        revision: entry.revision,
        kind: entry.kind,
        onlineOnly: false,
        synced: true,
        mediaType: entry.mediaType,
        updatedAt: entry.updatedAt,
      });
    }
    expect(content[reclassified.path]).toEqual(
      Uint8Array.from([0xff, 0xfe, 0x68, 0, 0x69, 0]),
    );
    expect(await localDatabase.get("replica", reclassified.path)).toMatchObject(
      {
        textFormat: reclassified.textFormat,
      },
    );
    expect(engine.state.status).toBe("synced");
    await engine.stop();
    expect(elapsedMs).toBeLessThan(2_000);
  });

  test("restores original bytes when cached normalized text is reclassified as binary", async () => {
    const utf16Original = Uint8Array.from([0xff, 0xfe, 0x68, 0, 0x69, 0]);
    const entry: RemoteEntry = {
      path: "text-limit.md",
      kind: "binary",
      entryType: "file",
      size: utf16Original.length,
      updatedAt: "2026-10-12T00:00:00.000Z",
      revision: createHash("sha256").update(utf16Original).digest("hex"),
      mediaType: "text/markdown",
      textFormat: { encoding: "utf-16le", bom: true, newline: "lf" },
    };
    const { engine, vault, database } = await createEngine({
      remote: transport({
        listEntries: async () => [entry],
        readEntry: async () => utf16Original.slice(),
      }),
    });
    await vault.write(entry.path, encoder.encode("hi"));
    await database.put("replica", {
      ...entry,
      kind: "text",
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });

    await engine.refresh();

    expect(await vault.read(entry.path)).toEqual(utf16Original);
    expect(await database.get("replica", entry.path)).toMatchObject({
      kind: "binary",
      revision: entry.revision,
    });
    await engine.stop();
  });

  test.each(["listing", "content"])(
    "refreshes content when the file list updates metadata during %s",
    async (stage) => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { engine, vault } = await createEngine({
        remote: transport({
          listEntries: async () => {
            if (stage === "listing") {
              started.resolve();
              await release.promise;
            }
            return [
              {
                path: "note.md",
                kind: "text",
                revision: "remote-2",
                size: 10,
                entryType: "file",
              },
            ];
          },
          readEntry: async () => {
            if (stage === "content") {
              started.resolve();
              await release.promise;
            }
            return "new longer";
          },
        }),
      });
      const original = {
        path: "note.md",
        kind: "text" as const,
        revision: "remote-1",
        size: 3,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file" as const,
      };
      await database?.put("replica", original);
      await vault.write("note.md", encoder.encode("old"));
      await engine.initializeLocal();
      const refreshing = engine.refresh();
      await started.promise;
      await database?.put("replica", {
        ...original,
        size: 10,
        updatedAt: "2026-10-11T00:00:00Z",
      });
      release.resolve();
      await refreshing;
      expect(decoder.decode(await vault.read("note.md"))).toBe("new longer");
      expect(await database?.get("replica", "note.md")).toMatchObject({
        revision: "remote-2",
      });
      await engine.stop();
    },
  );

  test("restores local edits before downloading and protects saves made during a refresh", async () => {
    const listed = Promise.withResolvers<RemoteEntry[]>();
    const listEntries = vi.fn(() => listed.promise);
    const { engine, vault } = await createEngine({
      remote: transport({
        listEntries,
        readEntry: async () => "old",
        save: async () => ({ status: "saved", revision: "remote-2" }),
      }),
    });
    await database?.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "remote-1",
      size: 3,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
    });
    await vault.write("note.md", encoder.encode("old"));
    await engine.initializeLocal();
    expect(listEntries).not.toHaveBeenCalled();
    const refreshing = engine.refresh();
    await vi.waitFor(() => expect(listEntries).toHaveBeenCalledOnce());
    await engine.enqueue({
      path: "note.md",
      baseRevision: "remote-1",
      content: "new",
    });
    await engine.synchronize();
    listed.resolve([
      {
        path: "note.md",
        kind: "text",
        revision: "remote-1",
        size: 3,
        entryType: "file",
      },
    ]);
    await refreshing;
    expect(decoder.decode(await vault.read("note.md"))).toBe("new");
    expect(await database?.get("replica", "note.md")).toMatchObject({
      revision: "remote-2",
    });
    await engine.stop();
  });

  test("initializes from persistence status without requesting permission", async () => {
    const persisted = vi.fn().mockResolvedValue(false);
    const persist = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("navigator", { storage: { persisted, persist } });
    database = await openSlateDatabase(databaseName);
    const engine = new SyncEngine({
      database,
      vault: new MemoryVault(),
      transport: transport(),
    });
    await engine.initialize();
    expect(persist).not.toHaveBeenCalled();
    expect(persisted).toHaveBeenCalledOnce();
    expect(engine.state.persistentStorage).toBe(false);
    expect(await database.get("settings", "persistentStorage")).toEqual({
      key: "persistentStorage",
      value: false,
    });
    await engine.stop();
  });
  test("discards deleted edits locally including newer drafts and saves without touching other files", async () => {
    const save = vi.fn();
    const { engine, vault } = await createEngine({
      remote: transport({ save }),
    });
    if (!database) throw new Error("database unavailable");
    const localDatabase = database;
    const candidate = {
      operationId: "discard-me",
      path: "deleted.html",
      baseRevision: "old",
      localValue: "local",
      serverValue: "",
      serverRevision: "",
      serverDeleted: true as const,
      createdAt: 1,
    };
    await localDatabase.put("conflicts", candidate);
    await localDatabase.put("drafts", {
      path: candidate.path,
      baseRevision: "old",
      content: "newer draft",
      revision: 1,
      updatedAt: 2,
    });
    await localDatabase.put("pendingOperations", {
      operationId: "newer-save",
      path: candidate.path,
      baseRevision: "old",
      content: "newer save",
      createdAt: 3,
    });
    for (const path of [candidate.path, "kept.html"]) {
      await vault.write(path, encoder.encode("local"));
      await localDatabase.put("replica", {
        path,
        kind: "html",
        revision: "old",
        size: 5,
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
        entryType: "file",
      });
    }
    await expect(
      engine.discardDeletedConflict(candidate.operationId),
    ).resolves.toBe(candidate.path);
    expect(save).not.toHaveBeenCalled();
    expect(await localDatabase.getAll("conflicts")).toEqual([]);
    expect(await localDatabase.getAll("pendingOperations")).toEqual([]);
    expect(await localDatabase.getAll("drafts")).toEqual([]);
    expect(await localDatabase.get("replica", candidate.path)).toBeUndefined();
    expect(await vault.read(candidate.path)).toBeUndefined();
    expect(await localDatabase.get("replica", "kept.html")).toBeDefined();
    expect(decoder.decode(await vault.read("kept.html"))).toBe("local");
    await engine.initialize();
    expect(engine.state.conflicts).toEqual([]);
    expect(engine.state.pendingCount).toBe(0);
    expect(await vault.read(candidate.path)).toBeUndefined();
    await engine.stop();
  });

  test.each(["legacy", "created", "missing-created"])(
    "restores deleted edits with the latest draft and keeps the candidate across a failed attempt and restart: %s",
    async (timestamps) => {
      const authored = timestamps !== "legacy";
      const authoredAt = authored ? "2026-09-01T20:04:05.000-07:00" : undefined;
      const content = authored
        ? `---\r\n${timestamps === "created" ? "created_at: 2026-09-01T12:04:05.000+09:00\r\n" : ""}updated_at: 2026-09-01T12:04:05.000+09:00\r\n---\r\nlatest local edit 🐈`
        : "latest local edit 🐈";
      const restoredContent = authored
        ? content.replace(
            "updated_at: 2026-09-01T12:04:05.000+09:00",
            `updated_at: ${authoredAt}`,
          )
        : content;
      const restoredPath = authored ? "restored.md" : "restored.txt";
      const save = vi.fn(
        async (_operation: HydratedPendingOperation): Promise<SaveResult> => ({
          status: "failed",
          kind: "network",
        }),
      );
      const remote = transport({ save });
      const { engine, vault } = await createEngine({ remote });
      if (!database) throw new Error("database unavailable");
      const localDatabase = database;
      const candidate = {
        operationId: "deleted-edit",
        path: authored ? "deleted.md" : "deleted.txt",
        authoredAt: authored ? "2026-09-01T12:04:05.000+09:00" : undefined,
        baseRevision: "old",
        localValue: "older local edit",
        serverValue: "",
        serverRevision: "",
        serverDeleted: true as const,
        createdAt: 1,
      };
      await localDatabase.put("conflicts", candidate);
      await localDatabase.put("drafts", {
        path: candidate.path,
        revision: 2,
        baseRevision: "old",
        content,
        authoredAt,
        updatedAt: 2,
      });
      await vault.write(candidate.path, encoder.encode(candidate.localValue));
      await expect(
        engine.restoreDeletedConflict(
          candidate.operationId,
          restoredPath,
          content,
        ),
      ).rejects.toBeInstanceOf(NetworkError);
      expect(
        await localDatabase.get("conflicts", candidate.operationId),
      ).toEqual(candidate);
      expect(await localDatabase.get("drafts", candidate.path)).toMatchObject({
        content,
        authoredAt,
      });
      await localDatabase.delete("drafts", candidate.path);
      await localDatabase.put("pendingOperations", {
        operationId: "newer-edit",
        path: candidate.path,
        baseRevision: "old",
        content,
        authoredAt,
        createdAt: 3,
        confirmationRequired: true,
      });
      await localDatabase.put("replica", {
        path: restoredPath,
        kind: "text",
        revision: "restored-version",
        size: encoder.encode(restoredContent).byteLength,
        synced: true,
        onlineOnly: false,
        lastAccessed: 3,
        entryType: "file",
      });
      await engine.stop();
      const restarted = new SyncEngine({
        database: localDatabase,
        vault,
        transport: remote,
        readPersistence: async () => true,
      });
      save.mockResolvedValue({ status: "saved", revision: "restored-version" });
      await expect(
        restarted.restoreDeletedConflict(
          candidate.operationId,
          restoredPath,
          content,
        ),
      ).resolves.toEqual({
        path: restoredPath,
        content: restoredContent,
        revision: "restored-version",
      });
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[0]?.[0].operationId).toBe(
        save.mock.calls[1]?.[0].operationId,
      );
      expect(save.mock.calls[1]?.[0].upload?.content).toEqual(
        encoder.encode(restoredContent),
      );
      expect(await localDatabase.getAll("conflicts")).toEqual([]);
      expect(await localDatabase.getAll("pendingOperations")).toEqual([]);
      expect(await localDatabase.get("drafts", candidate.path)).toBeUndefined();
      expect(await localDatabase.get("replica", restoredPath)).toMatchObject({
        revision: "restored-version",
        synced: true,
      });
      expect(decoder.decode(await vault.read(restoredPath))).toBe(
        restoredContent,
      );
      expect(await vault.read(candidate.path)).toBeUndefined();
      await restarted.stop();
    },
  );

  test("retains edits to a server-deleted file as a durable recovery candidate", async () => {
    const save = vi.fn(async () => ({ status: "deleted" as const }));
    const remote = transport({ save });
    const { engine, vault } = await createEngine({ remote });
    await engine.enqueue({
      operationId: "deleted-edit",
      path: "deleted.html",
      baseRevision: "before-deletion",
      content: "<p>unsynced local edit</p>",
      createdAt: 1,
    });
    await engine.synchronize();
    expect(engine.state.status).toBe("conflict");
    expect(await database?.getAll("pendingOperations")).toEqual([]);
    const candidate = await database?.get("conflicts", "deleted-edit");
    expect(candidate).toMatchObject({
      serverDeleted: true,
      localValue: "<p>unsynced local edit</p>",
      baseRevision: "before-deletion",
    });
    await engine.stop();
    const restarted = new SyncEngine({
      database: database as SlateDatabase,
      vault,
      transport: remote,
      readPersistence: async () => true,
    });
    await restarted.initialize();
    expect(restarted.state.conflicts).toEqual([candidate]);
    await expect(
      restarted.resolveConflict("deleted-edit", "server"),
    ).rejects.toThrow("deleted_file_recovery_required");
    expect(await database?.get("conflicts", "deleted-edit")).toEqual(candidate);
    expect(save).toHaveBeenCalledTimes(1);
    await restarted.stop();
  });

  test("stops after the already submitted save without sending further pending work", async () => {
    let submitted!: () => void;
    let complete!: (result: SaveResult) => void;
    const started = new Promise<void>((resolve) => {
      submitted = resolve;
    });
    const save = vi.fn(async () => {
      submitted();
      return new Promise<SaveResult>((resolve) => {
        complete = resolve;
      });
    });
    const { engine } = await createEngine({ remote: transport({ save }) });
    await engine.enqueue({
      operationId: "first",
      path: "a.md",
      baseRevision: "1",
      content: "first",
      createdAt: 1,
    });
    await engine.enqueue({
      operationId: "second",
      path: "b.md",
      baseRevision: "1",
      content: "second",
      createdAt: 2,
    });
    const running = engine.synchronize();
    await started;
    let stopped = false;
    const stopping = engine.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    complete({ status: "saved", revision: "2" });
    await stopping;
    await running;
    await engine.synchronize();
    expect(save).toHaveBeenCalledTimes(1);
    expect(await database?.get("pendingOperations", "second")).toBeDefined();
  });
  test("persists canonical server content and byte size before reporting a save", async () => {
    const canonical = "canonical server text 🐈";
    const { engine, vault } = await createEngine({
      remote: transport({
        save: async (pending) => {
          if (pending.serverRequest || pending.upload || pending.trash)
            throw new Error("expected_local_operation");
          const { upload: _upload, trash: _trash, ...text } = pending;
          await database?.put("pendingOperations", {
            ...text,
            confirmationRequired: true,
          });
          return {
            status: "saved",
            revision: "server-2",
            content: canonical,
            updatedAt: "2026-08-30T08:15:00.000Z",
          };
        },
      }),
    });
    const operation = await engine.enqueue({
      operationId: "canonical-save",
      path: "note.md",
      baseRevision: "server-1",
      content: "local request text",
      confirmationRequired: false,
    });

    await expect(
      engine.synchronizeOperation(operation.operationId),
    ).resolves.toEqual({
      status: "saved",
      operationId: operation.operationId,
      path: operation.path,
      revision: "server-2",
      content: canonical,
    });
    expect(decoder.decode(await vault.read(operation.path))).toBe(canonical);
    expect(await database?.get("replica", operation.path)).toMatchObject({
      revision: "server-2",
      size: encoder.encode(canonical).byteLength,
      synced: true,
      updatedAt: "2026-08-30T08:15:00.000Z",
    });
    const receipt = await database?.get(
      "settings",
      `syncOperationOutcome:${operation.operationId}`,
    );
    expect(JSON.parse(receipt?.value as string)).toMatchObject({
      contentDigest:
        "c71b1a2efddf870debe395153c8dbcfc1c2b590d8af8fe8cd335af22b10b0817",
    });
    expect(
      await database?.get("pendingOperations", operation.operationId),
    ).toBeUndefined();
  });

  test.each(["identical", "changed", "missing", "unreadable"])(
    "commits uploaded bytes with an %s local copy",
    async (cached) => {
      const content = new Uint8Array([0, 128, 255, 13, 10]);
      const { engine, vault, database } = await createEngine({
        remote: transport({
          save: async () => ({
            status: "saved",
            revision: "uploaded",
            uploadedEntries: [{ path: "raw.bin", revision: "uploaded" }],
          }),
        }),
      });
      const operation = await engine.enqueue({
        operationId: "upload-cache",
        path: "raw.bin",
        baseRevision: "local-upload:upload-cache",
        content: "",
        upload: {
          actor: "user",
          client: "slate-web",
          content,
          mediaType: "application/octet-stream",
          files: [
            { path: "raw.bin", content, mediaType: "application/octet-stream" },
          ],
        },
      });
      if (cached === "changed" || cached === "unreadable")
        await vault.write(operation.path, new Uint8Array([0]));
      if (cached === "missing") await vault.remove(operation.path);
      const readFailure =
        cached === "unreadable"
          ? vi
              .spyOn(vault, "read")
              .mockRejectedValueOnce(new Error("read failed"))
          : undefined;
      if (cached === "identical")
        vi.spyOn(vault, "write").mockRejectedValue(
          new DOMException("quota exceeded", "QuotaExceededError"),
        );

      await expect(
        engine.synchronizeOperation(operation.operationId),
      ).resolves.toMatchObject({ status: "saved", revision: "uploaded" });
      readFailure?.mockRestore();
      expect(await vault.read(operation.path)).toEqual(content);
      expect(
        await database.get("pendingOperations", operation.operationId),
      ).toBeUndefined();
      expect(await database.get("replica", operation.path)).toMatchObject({
        synced: true,
        revision: "uploaded",
      });
      expect(
        await database.get(
          "settings",
          `syncOperationOutcome:${operation.operationId}`,
        ),
      ).toBeUndefined();
      await engine.stop();
    },
  );

  test("keeps a queued upload unsent until the server answers again", async () => {
    const content = new Uint8Array([0, 128, 255, 13, 10]);
    let answering = false;
    const sent: HydratedPendingOperation[] = [];
    const { engine, database } = await createEngine({
      remote: transport({
        serverAnswers: async () => answering,
        save: async (operation) => {
          sent.push(operation);
          return answering
            ? {
                status: "saved",
                revision: "uploaded",
                uploadedEntries: [{ path: "raw.bin", revision: "uploaded" }],
              }
            : { status: "failed", kind: "network" };
        },
      }),
    });
    const operation = await engine.enqueue({
      operationId: "upload-unanswered",
      path: "raw.bin",
      baseRevision: "local-upload:upload-unanswered",
      content: "",
      upload: {
        actor: "user",
        client: "slate-web",
        content,
        mediaType: "application/octet-stream",
      },
    });

    await expect(
      engine.synchronizeOperation(operation.operationId),
    ).resolves.toEqual({
      status: "retryable",
      operationId: operation.operationId,
      kind: "network",
    });
    expect(sent).toEqual([]);
    expect(engine.state.status).toBe("offline");
    expect(
      await database.get("pendingOperations", operation.operationId),
    ).toBeDefined();

    answering = true;
    await expect(
      engine.synchronizeOperation(operation.operationId),
    ).resolves.toMatchObject({ status: "saved", revision: "uploaded" });
    expect(sent.map((operation) => operation.upload?.content)).toEqual([
      content,
    ]);
    await engine.stop();
  });

  test("asks whether the server answers only after a request got no answer", async () => {
    let reachable = true;
    const serverAnswers = vi.fn(async () => reachable);
    const { engine } = await createEngine({
      remote: transport({
        serverAnswers,
        save: async (operation) =>
          !reachable
            ? { status: "failed", kind: "network" }
            : operation.upload
              ? {
                  status: "saved",
                  revision: "uploaded",
                  uploadedEntries: [
                    { path: operation.path, revision: "uploaded" },
                  ],
                }
              : { status: "saved", revision: "saved" },
      }),
    });
    const upload = (operationId: string) =>
      engine.enqueue({
        operationId,
        path: `${operationId}.bin`,
        baseRevision: `local-upload:${operationId}`,
        content: "",
        upload: {
          actor: "user",
          client: "slate-web",
          content: new Uint8Array([1, 2, 3]),
          mediaType: "application/octet-stream",
        },
      });
    const text = await engine.enqueue({
      operationId: "answered-text",
      path: "answered.md",
      baseRevision: "server-1",
      content: "answered",
    });
    await expect(
      engine.synchronizeOperation(text.operationId),
    ).resolves.toMatchObject({ status: "saved" });
    const answered = await upload("answered-upload");
    await expect(
      engine.synchronizeOperation(answered.operationId),
    ).resolves.toMatchObject({ status: "saved" });
    expect(serverAnswers).not.toHaveBeenCalled();

    reachable = false;
    const unanswered = await upload("unanswered-upload");
    await expect(
      engine.synchronizeOperation(unanswered.operationId),
    ).resolves.toMatchObject({ status: "retryable", kind: "network" });
    reachable = true;
    await expect(
      engine.synchronizeOperation(unanswered.operationId),
    ).resolves.toMatchObject({ status: "saved" });
    expect(serverAnswers).toHaveBeenCalledOnce();
    await engine.stop();
  });

  test("keeps remote success retryable until canonical content is durably persisted", async () => {
    const attempts: string[] = [];
    const vault = new OneCanonicalWriteFailureVault();
    const { engine } = await createEngine({
      vault,
      remote: transport({
        save: async (operation) => {
          attempts.push(operation.operationId);
          return {
            status: "saved",
            revision: "server-2",
            content: "canonical server text",
          };
        },
      }),
    });
    const operation = await engine.enqueue({
      operationId: "canonical-persistence-retry",
      path: "note.md",
      baseRevision: "server-1",
      content: "local request text",
      confirmationRequired: true,
    });

    await expect(
      engine.synchronizeOperation(operation.operationId),
    ).resolves.toEqual({
      status: "retryable",
      operationId: operation.operationId,
      kind: "deferred",
    });
    expect(
      await database?.get("pendingOperations", operation.operationId),
    ).toEqual(operation);
    expect(decoder.decode(await vault.read(operation.path))).toBe(
      "local request text",
    );

    await expect(
      engine.synchronizeOperation(operation.operationId),
    ).resolves.toMatchObject({
      status: "saved",
      operationId: operation.operationId,
      content: "canonical server text",
    });
    expect(attempts).toEqual([
      "canonical-persistence-retry",
      "canonical-persistence-retry",
    ]);
    expect(decoder.decode(await vault.read(operation.path))).toBe(
      "canonical server text",
    );
  });

  test("runs a requested follow-up pass for an operation enqueued outside the active snapshot", async () => {
    const firstSaveStarted = Promise.withResolvers<void>();
    const releaseFirstSave = Promise.withResolvers<void>();
    const attempts: string[] = [];
    const { engine } = await createEngine({
      remote: transport({
        save: async (operation) => {
          attempts.push(operation.operationId);
          if (operation.operationId === "first-snapshot-operation") {
            firstSaveStarted.resolve();
            await releaseFirstSave.promise;
          }
          return {
            status: "saved",
            revision: `${operation.operationId}-saved`,
          };
        },
      }),
    });
    await engine.enqueue({
      operationId: "first-snapshot-operation",
      path: "first.md",
      baseRevision: "first-1",
      content: "first literal",
    });

    const first = engine.synchronize();
    await firstSaveStarted.promise;
    await engine.enqueue({
      operationId: "late-operation",
      path: "late.md",
      baseRevision: "late-1",
      content: "late literal",
    });
    const followUp = engine.synchronize();
    releaseFirstSave.resolve();
    await Promise.all([first, followUp]);

    expect(attempts).toEqual(["first-snapshot-operation", "late-operation"]);
    expect(engine.state).toMatchObject({ status: "synced", pendingCount: 0 });
    expect(await database?.getAll("pendingOperations")).toEqual([]);
  });

  test.each([
    {
      name: "server result",
      firstResult: { status: "failed" as const, kind: "server" as const },
    },
    { name: "transport throw", firstResult: new Error("transport crashed") },
  ])(
    "honors a synchronize request made during a $name failure",
    async ({ firstResult }) => {
      const firstSaveStarted = Promise.withResolvers<void>();
      const releaseFirstSave = Promise.withResolvers<void>();
      let attempts = 0;
      const { engine } = await createEngine({
        remote: transport({
          save: async () => {
            attempts += 1;
            if (attempts === 1) {
              firstSaveStarted.resolve();
              await releaseFirstSave.promise;
              if (firstResult instanceof Error) throw firstResult;
              return firstResult;
            }
            return { status: "saved", revision: "server-2" };
          },
        }),
      });
      await engine.enqueue({
        operationId: "retry-during-pass",
        path: "note.md",
        baseRevision: "server-1",
        content: "literal",
      });

      const first = engine.synchronize();
      await firstSaveStarted.promise;
      const requestedRetry = engine.synchronize();
      releaseFirstSave.resolve();
      await Promise.all([first, requestedRetry]);

      expect(attempts).toBe(2);
      expect(engine.state).toMatchObject({ status: "synced", pendingCount: 0 });
    },
  );

  test("accepts the original upload against a v7 receipt after its UUID snapshot was collected", async () => {
    const { database, engine } = await createEngine({});
    const upload = {
      operationId: "old",
      path: "a.bin",
      baseRevision: "local-upload:old",
      createdAt: 4,
      content: "",
      upload: {
        actor: "user",
        client: "slate-web",
        mediaType: "application/octet-stream",
        request: { kind: "upload" as const, path: "a.bin" },
        content: new Uint8Array([0, 255, 1]),
      },
    };
    await database.put("settings", {
      key: "syncOperationOutcome:old",
      value: JSON.stringify({
        operationId: "old",
        path: "a.bin",
        revision: "confirmed",
        createdAt: 4,
        operationFingerprint:
          "51a1afc4bbb6c6fa6d8f3610b4bcdb43f857a50f69cd9323a0947fb8cd311229",
        referenceFingerprint:
          "12f8c6a53750ef6c3ff1c0eb08f5b1aa86196c5a1c1dd284cf5a2fef361d8853",
      }),
    });
    await expect(engine.enqueue(upload)).resolves.toMatchObject({
      operationId: "old",
    });
    await expect(
      engine.enqueue({
        ...upload,
        upload: { ...upload.upload, content: new Uint8Array([1, 255, 0]) },
      }),
    ).rejects.toThrow("operation_id_reused");
    expect(await database.count("pendingOperations")).toBe(0);
    expect(await database.count("byteSnapshots")).toBe(0);
  });

  test("does not accept an exact fingerprint when the receipt path differs", async () => {
    const attempts: HydratedPendingOperation[] = [];
    const { engine } = await createEngine({
      remote: transport({
        save: async (operation) => {
          attempts.push(operation);
          return { status: "failed", kind: "network" };
        },
      }),
    });
    const operation = {
      operationId: "receipt-path-mismatch",
      path: "expected.md",
      baseRevision: "server-1",
      content: "exact literal",
      createdAt: 1,
      confirmationRequired: true,
    };
    await database?.put("pendingOperations", operation);
    await database?.put("settings", {
      key: "syncOperationOutcome:receipt-path-mismatch",
      value: JSON.stringify({
        operationId: operation.operationId,
        path: "wrong.md",
        revision: "wrong-2",
        operationFingerprint:
          "87831b35a390cca0bbb9d6bf22eb380be610bdbefae45feedf82ee93d5bb8586",
      }),
    });

    await expect(
      engine.synchronizeOperation(operation.operationId),
    ).resolves.toEqual({
      status: "retryable",
      operationId: operation.operationId,
      kind: "network",
    });
    expect(attempts).toEqual([operation]);
    expect(
      await database?.get("pendingOperations", operation.operationId),
    ).toEqual(operation);
    await expect(
      engine.operationOutcome(operation.operationId),
    ).resolves.toEqual({
      status: "pending",
      operationId: operation.operationId,
    });
  });

  test("caps a continuously extended synchronization flight at four passes and leaves residual work retryable", async () => {
    const attempts: string[] = [];
    let engine!: SyncEngine;
    const created = await createEngine({
      remote: transport({
        save: async (operation) => {
          attempts.push(operation.operationId);
          const next = attempts.length + 1;
          await engine.enqueue({
            operationId: `continuous-${next}`,
            path: `continuous-${next}.md`,
            baseRevision: `server-${next}`,
            content: `literal ${next}`,
          });
          void engine.synchronize();
          return {
            status: "saved",
            revision: `${operation.operationId}-saved`,
          };
        },
      }),
    });
    engine = created.engine;
    await engine.enqueue({
      operationId: "continuous-1",
      path: "continuous-1.md",
      baseRevision: "server-1",
      content: "literal 1",
    });

    await engine.synchronize();

    expect(attempts).toEqual([
      "continuous-1",
      "continuous-2",
      "continuous-3",
      "continuous-4",
    ]);
    expect(engine.state).toMatchObject({ status: "offline", pendingCount: 1 });
    expect(await database?.getAll("pendingOperations")).toEqual([
      expect.objectContaining({ operationId: "continuous-5" }),
    ]);
  });

  test("returns an operation-ID-specific saved outcome after confirmed remote persistence", async () => {
    const digest = vi.spyOn(crypto.subtle, "digest");
    const { engine } = await createEngine({ remote: transport() });
    const operation = await engine.enqueue({
      operationId: "confirmed-save",
      path: "note.md",
      baseRevision: "server-1",
      content: "literal",
      confirmationRequired: true,
    });

    const outcome = await engine.synchronizeOperation(operation.operationId);

    expect(outcome).toEqual({
      status: "saved",
      operationId: "confirmed-save",
      path: "note.md",
      revision: "server-1-next",
      content: "literal",
    });
    expect(
      await database?.get("pendingOperations", "confirmed-save"),
    ).toBeUndefined();
    expect(
      await database?.get("settings", "syncOperationOutcome:confirmed-save"),
    ).toMatchObject({ key: "syncOperationOutcome:confirmed-save" });
    const receipt = await database?.get(
      "settings",
      "syncOperationOutcome:confirmed-save",
    );
    expect(receipt?.value).toEqual(expect.any(String));
    const parsedReceipt = JSON.parse(receipt?.value as string);
    expect(parsedReceipt).toEqual({
      operationId: "confirmed-save",
      path: "note.md",
      revision: "server-1-next",
      operationFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      contentDigest:
        "829f8d848b44fa3098194754af5b60e2fb1517b0195956841beb6cac9bc68067",
    });
    expect(parsedReceipt).not.toHaveProperty("content");
    expect(digest).toHaveBeenCalledTimes(3);
  });

  test("retires only a saved receipt without deleting a same-ID pending replacement", async () => {
    const { engine } = await createEngine({ remote: transport() });
    const replacement = {
      operationId: "receipt-retirement-replacement",
      path: "note.md",
      baseRevision: "replacement-1",
      content: "replacement literal",
      createdAt: 2,
      confirmationRequired: true,
    };
    const receiptKey =
      "syncOperationOutcome:receipt-retirement-replacement" as const;
    await Promise.all([
      database?.put("pendingOperations", replacement),
      database?.put("settings", {
        key: receiptKey,
        value: JSON.stringify({
          operationId: replacement.operationId,
          path: replacement.path,
          revision: "old-server-2",
        }),
      }),
    ]);

    await engine.retireOperationOutcome(replacement.operationId);

    expect(await database?.get("settings", receiptKey)).toBeUndefined();
    expect(
      await database?.get("pendingOperations", replacement.operationId),
    ).toEqual(replacement);
  });

  test.each([
    { name: "legacy", receiptIdentity: {} },
    {
      name: "malformed-identity",
      receiptIdentity: { operationFingerprint: "not-a-sha-256-digest" },
    },
  ])(
    "does not let a stale $name receipt suppress a different same-ID pending operation",
    async ({ receiptIdentity }) => {
      const attempts: HydratedPendingOperation[] = [];
      const { engine } = await createEngine({
        remote: transport({
          save: async (operation) => {
            attempts.push(operation);
            return { status: "saved", revision: "replacement-2" };
          },
        }),
      });
      const replacement = {
        operationId: "reused-persisted-receipt",
        path: "replacement.md",
        baseRevision: "replacement-1",
        content: "replacement literal",
        createdAt: 2,
        confirmationRequired: true,
      };
      await database?.put("pendingOperations", replacement);
      await database?.put("settings", {
        key: "syncOperationOutcome:reused-persisted-receipt",
        value: JSON.stringify({
          operationId: replacement.operationId,
          path: "old.md",
          revision: "old-2",
          ...receiptIdentity,
        }),
      });

      await expect(
        engine.operationOutcome(replacement.operationId),
      ).resolves.toEqual({
        status: "pending",
        operationId: replacement.operationId,
      });
      await expect(
        engine.synchronizeOperation(replacement.operationId),
      ).resolves.toEqual({
        status: "saved",
        operationId: replacement.operationId,
        path: replacement.path,
        revision: "replacement-2",
        content: "replacement literal",
      });
      expect(attempts).toEqual([replacement]);
    },
  );

  test("keeps a legacy saved receipt visible when no pending identity exists", async () => {
    const { engine } = await createEngine({ remote: transport() });
    await database?.put("settings", {
      key: "syncOperationOutcome:legacy-completed",
      value: JSON.stringify({
        operationId: "legacy-completed",
        path: "renamed.md",
        revision: "legacy-2",
      }),
    });

    await expect(engine.operationOutcome("legacy-completed")).resolves.toEqual({
      status: "saved",
      operationId: "legacy-completed",
      path: "renamed.md",
      revision: "legacy-2",
    });
  });

  test("keeps a persisted conflict visible when no pending identity exists", async () => {
    const { engine } = await createEngine({ remote: transport() });
    await database?.put("conflicts", {
      operationId: "completed-conflict",
      path: "note.md",
      baseRevision: "server-1",
      localValue: "local literal",
      serverValue: "server literal",
      serverRevision: "server-2",
      createdAt: 1,
    });

    await expect(
      engine.operationOutcome("completed-conflict"),
    ).resolves.toEqual({
      status: "conflict",
      operationId: "completed-conflict",
    });
  });

  test.each([
    ["path", { path: "replacement.md" }],
    ["baseRevision", { baseRevision: "replacement-1" }],
    ["content", { content: "replacement literal" }],
    ["createdAt", { createdAt: 2 }],
  ] as const)(
    "does not match a persisted receipt when only operation %s differs",
    async (_field, change) => {
      const attempts: HydratedPendingOperation[] = [];
      const { engine } = await createEngine({
        remote: transport({
          save: async (operation) => {
            attempts.push(operation);
            return {
              status: "saved",
              revision: `server-${attempts.length + 1}`,
            };
          },
        }),
      });
      const original = {
        operationId: "receipt-field-identity",
        path: "note.md",
        baseRevision: "server-1",
        content: "original literal",
        createdAt: 1,
        confirmationRequired: true,
      };
      await database?.put("pendingOperations", original);
      await engine.synchronizeOperation(original.operationId);
      const replacement = { ...original, ...change };
      await database?.put("pendingOperations", replacement);

      await expect(
        engine.synchronizeOperation(replacement.operationId),
      ).resolves.toMatchObject({
        status: "saved",
        operationId: replacement.operationId,
        path: replacement.path,
        revision: "server-3",
      });
      expect(attempts).toEqual([original, replacement]);
    },
  );

  test("does not let a stale conflict suppress a different same-ID pending operation", async () => {
    const attempts: HydratedPendingOperation[] = [];
    const { engine } = await createEngine({
      remote: transport({
        save: async (operation) => {
          attempts.push(operation);
          return {
            status: "conflict",
            serverValue: "replacement server literal",
            serverRevision: "replacement-server-2",
          };
        },
      }),
    });
    const replacement = {
      operationId: "reused-persisted-conflict",
      path: "replacement.md",
      baseRevision: "replacement-1",
      content: "replacement local literal",
      createdAt: 2,
      confirmationRequired: true,
    };
    await database?.put("pendingOperations", replacement);
    await database?.put("conflicts", {
      operationId: replacement.operationId,
      path: "old.md",
      baseRevision: "old-1",
      localValue: "old local literal",
      serverValue: "old server literal",
      serverRevision: "old-server-2",
      createdAt: 1,
    });

    await expect(
      engine.synchronizeOperation(replacement.operationId),
    ).resolves.toEqual({
      status: "conflict",
      operationId: replacement.operationId,
    });
    expect(attempts).toEqual([replacement]);
    expect(
      await database?.get("conflicts", replacement.operationId),
    ).toMatchObject({
      path: replacement.path,
      baseRevision: replacement.baseRevision,
      localValue: replacement.content,
      createdAt: replacement.createdAt,
      serverRevision: "replacement-server-2",
    });
  });

  test.each([
    ["path", { path: "replacement.md" }],
    ["baseRevision", { baseRevision: "replacement-1" }],
    ["content", { content: "replacement literal" }],
    ["createdAt", { createdAt: 2 }],
  ] as const)(
    "does not match a persisted conflict when only operation %s differs",
    async (_field, change) => {
      const attempts: HydratedPendingOperation[] = [];
      const { engine } = await createEngine({
        remote: transport({
          save: async (operation) => {
            attempts.push(operation);
            return { status: "saved", revision: "replacement-saved-2" };
          },
        }),
      });
      const original = {
        operationId: "conflict-field-identity",
        path: "note.md",
        baseRevision: "server-1",
        content: "original literal",
        createdAt: 1,
        confirmationRequired: true,
      };
      const replacement = { ...original, ...change };
      await database?.put("pendingOperations", replacement);
      await database?.put("conflicts", {
        operationId: original.operationId,
        path: original.path,
        baseRevision: original.baseRevision,
        localValue: original.content,
        serverValue: "server literal",
        serverRevision: "server-2",
        createdAt: original.createdAt,
      });

      await expect(
        engine.synchronizeOperation(replacement.operationId),
      ).resolves.toMatchObject({
        status: "saved",
        operationId: replacement.operationId,
        path: replacement.path,
        revision: "replacement-saved-2",
      });
      expect(attempts).toEqual([replacement]);
    },
  );

  test("does not accept a persisted receipt whose operation ID differs from its settings key", async () => {
    const { engine } = await createEngine({ remote: transport() });
    await database?.put("pendingOperations", {
      operationId: "expected-operation",
      path: "note.md",
      baseRevision: "server-1",
      content: "literal",
      createdAt: 1,
      confirmationRequired: true,
    });
    await database?.put("settings", {
      key: "syncOperationOutcome:expected-operation",
      value: JSON.stringify({
        operationId: "different-operation",
        path: "other.md",
        revision: "other-revision",
      }),
    });

    await expect(
      engine.operationOutcome("expected-operation"),
    ).resolves.toEqual({
      status: "pending",
      operationId: "expected-operation",
    });
  });

  test.each(["deleted", "replaced"] as const)(
    "does not create a receipt or remove a %s current pending record after a stale success snapshot",
    async (currentRecord) => {
      vi.stubGlobal("navigator", {});
      const firstDatabase = await openSlateDatabase(databaseName);
      const secondDatabase = await openSlateDatabase(databaseName);
      database = firstDatabase;
      const saveStarted = Promise.withResolvers<void>();
      const releaseSave = Promise.withResolvers<void>();
      const mutationGate = createBrowserMutationGate();
      const original = {
        operationId: "stale-success-snapshot",
        path: "note.md",
        baseRevision: "server-1",
        content: "original literal",
        createdAt: 1,
        confirmationRequired: true,
      };
      const replacement = {
        ...original,
        content: "replacement literal",
        createdAt: 2,
      };
      const existingReplica = {
        path: original.path,
        kind: "text" as const,
        revision: "server-1",
        size: 15,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file" as const,
        hidden: false,
      };
      const vault = new MemoryVault();
      try {
        await Promise.all([
          firstDatabase.put("pendingOperations", original),
          firstDatabase.put("replica", existingReplica),
          vault.write(original.path, encoder.encode(original.content)),
        ]);
        const engine = new SyncEngine({
          database: firstDatabase,
          vault,
          transport: transport({
            save: async () => {
              saveStarted.resolve();
              await releaseSave.promise;
              return {
                status: "saved",
                revision: "server-2",
                content: "canonical original literal",
              };
            },
          }),
          readPersistence: async () => true,
          mutationGate,
        });

        const synchronize = engine.synchronizeOperation(original.operationId);
        await saveStarted.promise;
        if (currentRecord === "deleted") {
          await mutationGate.runExclusive(async () => {
            await secondDatabase.delete(
              "pendingOperations",
              original.operationId,
            );
          });
        } else {
          await engine.enqueue(replacement);
        }
        releaseSave.resolve();
        await expect(synchronize).resolves.toEqual({
          status: "retryable",
          operationId: original.operationId,
          kind: "deferred",
        });

        expect(
          await firstDatabase.get(
            "settings",
            "syncOperationOutcome:stale-success-snapshot",
          ),
        ).toBeUndefined();
        const remaining = await firstDatabase.get(
          "pendingOperations",
          original.operationId,
        );
        if (currentRecord === "deleted") expect(remaining).toBeUndefined();
        else expect(remaining).toMatchObject(replacement);
        expect(await firstDatabase.get("replica", "note.md")).toEqual(
          existingReplica,
        );
        expect(decoder.decode(await vault.read(original.path))).toBe(
          currentRecord === "replaced" ? replacement.content : original.content,
        );
      } finally {
        releaseSave.resolve();
        firstDatabase.close();
        secondDatabase.close();
        database = undefined;
      }
    },
  );

  test.each(["deleted", "replaced"] as const)(
    "does not create an old conflict or remove a %s current pending record after a stale conflict snapshot",
    async (currentRecord) => {
      vi.stubGlobal("navigator", {});
      const firstDatabase = await openSlateDatabase(databaseName);
      const secondDatabase = await openSlateDatabase(databaseName);
      database = firstDatabase;
      const saveStarted = Promise.withResolvers<void>();
      const releaseSave = Promise.withResolvers<void>();
      const mutationGate = createBrowserMutationGate();
      const original = {
        operationId: "stale-conflict-snapshot",
        path: "note.md",
        baseRevision: "server-1",
        content: "original literal",
        createdAt: 1,
        confirmationRequired: true,
      };
      const replacement = {
        ...original,
        content: "replacement literal",
        createdAt: 2,
      };
      try {
        await firstDatabase.put("pendingOperations", original);
        const engine = new SyncEngine({
          database: firstDatabase,
          vault: new MemoryVault(),
          transport: transport({
            save: async () => {
              saveStarted.resolve();
              await releaseSave.promise;
              return {
                status: "conflict",
                serverValue: "server literal",
                serverRevision: "server-2",
              };
            },
          }),
          readPersistence: async () => true,
          mutationGate,
        });

        const synchronize = engine.synchronize();
        await saveStarted.promise;
        await mutationGate.runExclusive(async () => {
          if (currentRecord === "deleted") {
            await secondDatabase.delete(
              "pendingOperations",
              original.operationId,
            );
          } else {
            await secondDatabase.put("pendingOperations", replacement);
          }
        });
        releaseSave.resolve();
        await synchronize;

        expect(
          await firstDatabase.get("conflicts", original.operationId),
        ).toBeUndefined();
        expect(
          await firstDatabase.get("pendingOperations", original.operationId),
        ).toEqual(currentRecord === "deleted" ? undefined : replacement);
        expect(engine.state.conflicts).toEqual([]);
      } finally {
        releaseSave.resolve();
        firstDatabase.close();
        secondDatabase.close();
        database = undefined;
      }
    },
  );

  test.each([
    {
      name: "conflict",
      settleOld: async (): Promise<SaveResult> => ({
        status: "conflict",
        serverValue: "old server literal",
        serverRevision: "server-2",
      }),
    },
    {
      name: "saved",
      settleOld: async (): Promise<SaveResult> => ({
        status: "saved",
        revision: "old-saved-2",
      }),
    },
    {
      name: "failed",
      settleOld: async (): Promise<SaveResult> => ({
        status: "failed",
        kind: "network",
      }),
    },
    {
      name: "transport throw",
      settleOld: async (): Promise<SaveResult> => {
        throw new Error("old transport crashed");
      },
    },
  ])(
    "does not return an old same-ID $name outcome to a replacement caller",
    async ({ settleOld }) => {
      vi.stubGlobal("navigator", {});
      const firstDatabase = await openSlateDatabase(databaseName);
      const secondDatabase = await openSlateDatabase(databaseName);
      database = firstDatabase;
      const oldSaveStarted = Promise.withResolvers<void>();
      const releaseOldSave = Promise.withResolvers<void>();
      const followUpRequested = Promise.withResolvers<void>();
      const oldOperation = {
        operationId: "reused-operation",
        path: "old.md",
        baseRevision: "old-1",
        content: "old literal",
        createdAt: 1,
        confirmationRequired: true,
      };
      const blocker = {
        operationId: "earlier-blocker",
        path: "blocker.md",
        baseRevision: "blocker-1",
        content: "blocker literal",
        createdAt: 2,
      };
      const replacement = {
        ...oldOperation,
        path: "replacement.md",
        baseRevision: "replacement-1",
        content: "replacement literal",
        createdAt: 3,
        confirmationRequired: false,
      };
      const attempts: string[] = [];
      try {
        await firstDatabase.put("pendingOperations", oldOperation);
        const engine = new SyncEngine({
          database: firstDatabase,
          vault: new MemoryVault(),
          transport: transport({
            save: async (operation) => {
              if (operation.serverRequest)
                throw new Error("expected_local_operation");
              attempts.push(operation.content);
              if (operation.content === oldOperation.content) {
                oldSaveStarted.resolve();
                await releaseOldSave.promise;
                return settleOld();
              }
              if (operation.operationId === blocker.operationId) {
                return { status: "failed", kind: "protocol" };
              }
              return { status: "saved", revision: "replacement-saved-2" };
            },
          }),
          readPersistence: async () => true,
        });

        const oldSynchronization = engine.synchronize();
        await oldSaveStarted.promise;
        const synchronize = engine.synchronize.bind(engine);
        const synchronizeSpy = vi
          .spyOn(engine, "synchronize")
          .mockImplementation(() => {
            followUpRequested.resolve();
            return synchronize();
          });
        await Promise.all([
          secondDatabase.put("pendingOperations", blocker),
          secondDatabase.put("pendingOperations", replacement),
        ]);
        const replacementSynchronization = engine.synchronizeOperation(
          replacement.operationId,
        );
        await followUpRequested.promise;
        synchronizeSpy.mockRestore();
        releaseOldSave.resolve();

        await expect(replacementSynchronization).resolves.toEqual({
          status: "retryable",
          operationId: replacement.operationId,
          kind: "deferred",
        });
        await oldSynchronization;
        expect(attempts).toEqual([oldOperation.content, blocker.content]);
        expect(
          await firstDatabase.get("pendingOperations", replacement.operationId),
        ).toEqual(replacement);
        expect(
          await firstDatabase.get("conflicts", replacement.operationId),
        ).toBeUndefined();
        expect(
          await firstDatabase.get(
            "settings",
            "syncOperationOutcome:reused-operation",
          ),
        ).toBeUndefined();
      } finally {
        releaseOldSave.resolve();
        firstDatabase.close();
        secondDatabase.close();
        database = undefined;
      }
    },
  );

  test.each([
    {
      name: "saved receipt",
      settleReplacement: async (): Promise<SaveResult> => ({
        status: "saved",
        revision: "replacement-saved-2",
      }),
      replacementOutcome: {
        status: "saved" as const,
        path: "replacement.md",
        revision: "replacement-saved-2",
      },
    },
    {
      name: "conflict",
      settleReplacement: async (): Promise<SaveResult> => ({
        status: "conflict",
        serverValue: "replacement server literal",
        serverRevision: "replacement-server-2",
      }),
      replacementOutcome: { status: "conflict" as const },
    },
  ])(
    "does not return a replacement's persisted $name to an old same-ID caller",
    async ({ settleReplacement, replacementOutcome }) => {
      vi.stubGlobal("navigator", {});
      const firstDatabase = await openSlateDatabase(databaseName);
      const secondDatabase = await openSlateDatabase(databaseName);
      database = firstDatabase;
      const oldSaveStarted = Promise.withResolvers<void>();
      const releaseOldSave = Promise.withResolvers<void>();
      const replacementSaveStarted = Promise.withResolvers<void>();
      const oldOperation = {
        operationId: "persisted-replacement-operation",
        path: "old.md",
        baseRevision: "old-1",
        content: "old literal",
        createdAt: 1,
        confirmationRequired: true,
      };
      const replacement = {
        ...oldOperation,
        path: "replacement.md",
        baseRevision: "replacement-1",
        content: "replacement literal",
        createdAt: 2,
      };
      try {
        await firstDatabase.put("pendingOperations", oldOperation);
        const engine = new SyncEngine({
          database: firstDatabase,
          vault: new MemoryVault(),
          transport: transport({
            save: async (operation) => {
              if (operation.content === oldOperation.content) {
                oldSaveStarted.resolve();
                await releaseOldSave.promise;
                return { status: "saved", revision: "old-saved-2" };
              }
              replacementSaveStarted.resolve();
              return settleReplacement();
            },
          }),
          readPersistence: async () => true,
        });

        const oldCaller = engine.synchronizeOperation(oldOperation.operationId);
        await oldSaveStarted.promise;
        await secondDatabase.put("pendingOperations", replacement);
        const replacementCaller = engine.synchronizeOperation(
          replacement.operationId,
        );
        releaseOldSave.resolve();
        await replacementSaveStarted.promise;

        await expect(replacementCaller).resolves.toMatchObject({
          operationId: replacement.operationId,
          ...replacementOutcome,
        });
        await expect(oldCaller).resolves.toEqual({
          status: "retryable",
          operationId: oldOperation.operationId,
          kind: "deferred",
        });
      } finally {
        releaseOldSave.resolve();
        firstDatabase.close();
        secondDatabase.close();
        database = undefined;
      }
    },
  );

  test("lets a second engine confirm the exact content operation after the confirmation flag changes", async () => {
    vi.stubGlobal("navigator", {});
    const firstDatabase = await openSlateDatabase(databaseName);
    const secondDatabase = await openSlateDatabase(databaseName);
    database = firstDatabase;
    const saveStarted = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    let attempts = 0;
    const digest = vi.spyOn(crypto.subtle, "digest");
    const operation = {
      operationId: "cross-engine-persisted-outcome",
      path: "note.md",
      baseRevision: "server-1",
      content: "exact literal",
      createdAt: 1,
      confirmationRequired: false,
    };
    try {
      await firstDatabase.put("pendingOperations", operation);
      const remote = transport({
        save: async () => {
          attempts += 1;
          saveStarted.resolve();
          await releaseSave.promise;
          return { status: "saved", revision: "server-2" };
        },
      });
      const firstEngine = new SyncEngine({
        database: firstDatabase,
        vault: new MemoryVault(),
        transport: remote,
        readPersistence: async () => true,
      });
      const secondEngine = new SyncEngine({
        database: secondDatabase,
        vault: new MemoryVault(),
        transport: remote,
        readPersistence: async () => true,
      });

      const first = firstEngine.synchronizeOperation(operation.operationId);
      await saveStarted.promise;
      await secondDatabase.put("pendingOperations", {
        ...operation,
        confirmationRequired: true,
      });
      const second = secondEngine.synchronizeOperation(operation.operationId);
      releaseSave.resolve();

      await expect(first).resolves.toMatchObject({
        status: "saved",
        revision: "server-2",
      });
      await expect(second).resolves.toMatchObject({
        status: "saved",
        revision: "server-2",
      });
      expect(attempts).toBe(1);
      expect(digest).toHaveBeenCalledTimes(4);
    } finally {
      releaseSave.resolve();
      firstDatabase.close();
      secondDatabase.close();
      database = undefined;
    }
  });

  test.each([
    {
      name: "network",
      save: async () => ({
        status: "failed" as const,
        kind: "network" as const,
      }),
      expected: { status: "retryable", kind: "network" },
    },
    {
      name: "server",
      save: async () => ({
        status: "failed" as const,
        kind: "server" as const,
      }),
      expected: { status: "retryable", kind: "server" },
    },
    {
      name: "protocol",
      save: async () => ({
        status: "failed" as const,
        kind: "protocol" as const,
      }),
      expected: { status: "retryable", kind: "protocol" },
    },
    {
      name: "transport throw",
      save: async () => {
        throw new Error("transport crashed");
      },
      expected: { status: "retryable", kind: "transport" },
    },
    {
      name: "conflict",
      save: async () => ({
        status: "conflict" as const,
        serverValue: "server literal",
        serverRevision: "server-2",
      }),
      expected: { status: "conflict" },
    },
  ])(
    "returns an explicit $name outcome without guessing from aggregate state",
    async ({ name, save, expected }) => {
      const digest = vi.spyOn(crypto.subtle, "digest");
      const { engine } = await createEngine({ remote: transport({ save }) });
      const operation = await engine.enqueue({
        operationId: `confirmed-${name}`,
        path: "note.md",
        baseRevision: "server-1",
        content: "literal",
        confirmationRequired: true,
      });

      const outcome = await engine.synchronizeOperation(operation.operationId);

      expect(outcome).toMatchObject({
        operationId: operation.operationId,
        ...expected,
      });
      if (expected.status === "retryable") {
        expect(
          await database?.get("pendingOperations", operation.operationId),
        ).toEqual(operation);
      } else {
        expect(
          await database?.get("conflicts", operation.operationId),
        ).toMatchObject({ localValue: "literal" });
      }
      expect(digest).not.toHaveBeenCalled();
    },
  );

  test("keeps a remotely saved operation retryable when fingerprinting fails", async () => {
    const attempts: HydratedPendingOperation[] = [];
    const digest = vi
      .spyOn(crypto.subtle, "digest")
      .mockRejectedValueOnce(new Error("digest unavailable"));
    const { engine } = await createEngine({
      remote: transport({
        save: async (operation) => {
          attempts.push(operation);
          return { status: "saved", revision: "server-2" };
        },
      }),
    });
    const operation = await engine.enqueue({
      operationId: "digest-retry",
      path: "note.md",
      baseRevision: "server-1",
      content: "literal",
      confirmationRequired: true,
    });
    const existingReplica = {
      path: operation.path,
      kind: "html" as const,
      revision: "old-replica-revision",
      size: 41,
      synced: true,
      lastAccessed: 1234,
      onlineOnly: false,
      entryType: "file" as const,
      hidden: true,
    };
    const receiptKey: `syncOperationOutcome:${string}` = `syncOperationOutcome:${operation.operationId}`;
    const existingReceiptValue = JSON.stringify({
      operationId: "unrelated-completed-operation",
      path: "old.md",
      revision: "old-receipt-revision",
      operationFingerprint:
        "0000000000000000000000000000000000000000000000000000000000000000",
    });
    await Promise.all([
      database?.put("replica", existingReplica),
      database?.put("settings", {
        key: receiptKey,
        value: existingReceiptValue,
      }),
    ]);

    await expect(
      engine.synchronizeOperation(operation.operationId),
    ).resolves.toEqual({
      status: "retryable",
      operationId: operation.operationId,
      kind: "deferred",
    });
    expect(digest).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([operation]);
    expect(engine.state).toMatchObject({
      status: "save_error",
      pendingCount: 1,
    });
    expect(
      await database?.get("pendingOperations", operation.operationId),
    ).toEqual(operation);
    expect
      .soft(await database?.get("replica", operation.path))
      .toEqual(existingReplica);
    expect.soft(await database?.get("settings", receiptKey)).toEqual({
      key: receiptKey,
      value: existingReceiptValue,
    });

    digest.mockRestore();
    await expect(
      engine.synchronizeOperation(operation.operationId),
    ).resolves.toEqual({
      status: "saved",
      operationId: operation.operationId,
      path: operation.path,
      revision: "server-2",
      content: "literal",
    });
    expect(attempts).toEqual([operation, operation]);
    expect(
      await database?.get("pendingOperations", operation.operationId),
    ).toBeUndefined();
  });

  test("single-flights concurrent synchronize calls on one engine", async () => {
    const { engine } = await createEngine({
      remote: transport({
        save: async () => {
          attempts += 1;
          saveStarted.resolve();
          await releaseSave.promise;
          return { status: "saved", revision: "revision-2" };
        },
      }),
    });
    const saveStarted = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    let attempts = 0;
    await database?.put("pendingOperations", {
      operationId: "single-flight-operation",
      path: "note.md",
      baseRevision: "revision-1",
      content: "one literal",
      createdAt: 1,
    });

    const first = engine.synchronize();
    await saveStarted.promise;
    const second = engine.synchronize();
    await Promise.resolve();
    const attemptsDuringRequest = attempts;
    releaseSave.resolve();
    await Promise.all([first, second]);

    expect(attemptsDuringRequest).toBe(1);
    expect(attempts).toBe(1);
  });

  test("serializes synchronize across engines with the same-realm fallback", async () => {
    vi.stubGlobal("navigator", {});
    const firstDatabase = await openSlateDatabase(databaseName);
    database = firstDatabase;
    const secondDatabase = await openSlateDatabase(databaseName);
    const saveStarted = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    let attempts = 0;
    const remote = transport({
      save: async () => {
        attempts += 1;
        saveStarted.resolve();
        await releaseSave.promise;
        return { status: "saved", revision: "revision-2" };
      },
    });
    await firstDatabase.put("pendingOperations", {
      operationId: "fallback-operation",
      path: "note.md",
      baseRevision: "revision-1",
      content: "one literal",
      createdAt: 1,
    });
    const firstEngine = new SyncEngine({
      database: firstDatabase,
      vault: new MemoryVault(),
      transport: remote,
      readPersistence: async () => true,
    });
    const secondEngine = new SyncEngine({
      database: secondDatabase,
      vault: new MemoryVault(),
      transport: remote,
      readPersistence: async () => true,
    });

    const first = firstEngine.synchronize();
    await saveStarted.promise;
    const second = secondEngine.synchronize();
    await Promise.resolve();
    const attemptsDuringRequest = attempts;
    releaseSave.resolve();
    await Promise.all([first, second]);
    secondDatabase.close();

    expect(attemptsDuringRequest).toBe(1);
    expect(attempts).toBe(1);
  });

  test("releases the same-realm synchronization fallback after a transport throws", async () => {
    vi.stubGlobal("navigator", {});
    const firstDatabase = await openSlateDatabase(databaseName);
    database = firstDatabase;
    const secondDatabase = await openSlateDatabase(databaseName);
    const firstSaveStarted = Promise.withResolvers<void>();
    const releaseFirstSave = Promise.withResolvers<void>();
    let attempts = 0;
    const remote = transport({
      save: async () => {
        attempts += 1;
        if (attempts === 1) {
          firstSaveStarted.resolve();
          await releaseFirstSave.promise;
          throw new Error("transport crashed");
        }
        return { status: "saved", revision: "revision-2" };
      },
    });
    await firstDatabase.put("pendingOperations", {
      operationId: "fallback-release-operation",
      path: "note.md",
      baseRevision: "revision-1",
      content: "one literal",
      createdAt: 1,
    });
    const firstEngine = new SyncEngine({
      database: firstDatabase,
      vault: new MemoryVault(),
      transport: remote,
      readPersistence: async () => true,
    });
    const secondEngine = new SyncEngine({
      database: secondDatabase,
      vault: new MemoryVault(),
      transport: remote,
      readPersistence: async () => true,
    });

    const first = firstEngine.synchronize();
    await firstSaveStarted.promise;
    const second = secondEngine.synchronize();
    releaseFirstSave.resolve();
    await Promise.all([first, second]);
    secondDatabase.close();

    expect(attempts).toBe(2);
    expect(secondEngine.state.status).toBe("synced");
    expect(
      await firstDatabase.get(
        "pendingOperations",
        "fallback-release-operation",
      ),
    ).toBeUndefined();
  });

  test("uses a same-origin Web Lock to serialize synchronize across engines", async () => {
    const lockNames: string[] = [];
    const lockTails = new Map<string, Promise<void>>();
    vi.stubGlobal("navigator", {
      locks: {
        request: <T>(
          name: string,
          _options: LockOptions,
          callback: () => Promise<T>,
        ) => {
          lockNames.push(name);
          const running = (lockTails.get(name) ?? Promise.resolve()).then(
            callback,
          );
          lockTails.set(
            name,
            running.then(
              () => undefined,
              () => undefined,
            ),
          );
          return running;
        },
      },
    });
    const firstDatabase = await openSlateDatabase(databaseName);
    database = firstDatabase;
    const secondDatabase = await openSlateDatabase(databaseName);
    const saveStarted = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    let attempts = 0;
    const remote = transport({
      save: async () => {
        attempts += 1;
        saveStarted.resolve();
        await releaseSave.promise;
        return { status: "saved", revision: "revision-2" };
      },
    });
    await firstDatabase.put("pendingOperations", {
      operationId: "web-lock-operation",
      path: "note.md",
      baseRevision: "revision-1",
      content: "one literal",
      createdAt: 1,
    });
    const firstEngine = new SyncEngine({
      database: firstDatabase,
      vault: new MemoryVault(),
      transport: remote,
      readPersistence: async () => true,
    });
    const secondEngine = new SyncEngine({
      database: secondDatabase,
      vault: new MemoryVault(),
      transport: remote,
      readPersistence: async () => true,
    });

    const first = firstEngine.synchronize();
    await saveStarted.promise;
    const second = secondEngine.synchronize();
    await Promise.resolve();
    releaseSave.resolve();
    await Promise.all([first, second]);
    secondDatabase.close();

    expect(
      lockNames.filter((name) => name === "slate-browser-sync"),
    ).toHaveLength(2);
    expect(attempts).toBe(1);
  });

  test("durably registers one pending operation before waiting for the mutation gate", async () => {
    database = await openSlateDatabase(databaseName);
    const gateRequested = Promise.withResolvers<void>();
    const releaseGate = Promise.withResolvers<void>();
    const engine = new SyncEngine({
      database,
      vault: new MemoryVault(),
      transport: transport(),
      readPersistence: async () => true,
      mutationGate: {
        runExclusive: async (operation) => {
          gateRequested.resolve();
          await releaseGate.promise;
          return operation();
        },
      },
    });

    const enqueue = engine.enqueue({
      operationId: "one-durable-operation",
      path: "note.md",
      baseRevision: "server-1",
      content: "recoverable literal",
      createdAt: 1,
    });
    await gateRequested.promise;

    expect(await database.getAll("settings")).toContainEqual(
      expect.objectContaining({
        key: "mutationClaim:pending:one-durable-operation",
        value: expect.objectContaining({
          claimId: "one-durable-operation",
          kind: "pending",
          requestedPath: "note.md",
          effectivePath: "note.md",
          payload: expect.objectContaining({
            operationId: "one-durable-operation",
            content: "recoverable literal",
          }),
        }),
      }),
    );
    expect(
      await database.get("pendingOperations", "one-durable-operation"),
    ).toBeUndefined();

    releaseGate.resolve();
    await enqueue;
    expect(
      await database.get("pendingOperations", "one-durable-operation"),
    ).toMatchObject({ content: "recoverable literal" });
  });

  test("uses one durable claim and one remote save for a repeated operation ID", async () => {
    database = await openSlateDatabase(databaseName);
    const attempts: HydratedPendingOperation[] = [];
    const engine = new SyncEngine({
      database,
      vault: new MemoryVault(),
      transport: transport({
        save: async (operation) => {
          attempts.push(operation);
          return { status: "saved", revision: "server-2" };
        },
      }),
      readPersistence: async () => true,
    });
    const input = {
      operationId: "one-idempotent-operation",
      path: "note.md",
      baseRevision: "server-1",
      content: "same literal",
      createdAt: 1,
    };

    const outcomes = await Promise.allSettled([
      engine.enqueue(input),
      engine.enqueue(input),
    ]);
    await engine.synchronize();

    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      outcomes.filter((outcome) => outcome.status === "rejected"),
    ).toHaveLength(1);
    expect(attempts).toEqual([
      expect.objectContaining({ operationId: "one-idempotent-operation" }),
    ]);
  });

  test("does not automatically resend a recoverable stale-path claim after engine recreation", async () => {
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "mutationEpoch", value: 2 });
    const vault = new MemoryVault();
    let attempts = 0;
    const remote = transport({
      save: async () => {
        attempts += 1;
        return { status: "saved", revision: "server-2" };
      },
    });
    const first = new SyncEngine({
      database,
      vault,
      transport: remote,
      readPersistence: async () => true,
    });

    await expect(
      first.enqueue({
        operationId: "stale-path-operation",
        path: "note.md",
        baseRevision: "server-1",
        content: "literal from a stale tab",
      }),
    ).rejects.toThrow("stale_mutation_path");
    database.close();

    database = await openSlateDatabase(databaseName);
    const recreated = new SyncEngine({
      database,
      vault,
      transport: remote,
      readPersistence: async () => true,
    });
    await recreated.initialize();
    await recreated.synchronize();

    expect(attempts).toBe(0);
    expect(recreated.state.pendingCount).toBe(0);
    expect(await database.getAll("pendingOperations")).toEqual([]);
    expect(
      (await database.getAll("settings")).filter((record) =>
        record.key.startsWith("mutationClaim:"),
      ),
    ).toEqual([
      expect.objectContaining({
        key: "mutationClaim:pending:stale-path-operation",
        value: expect.objectContaining({
          payload: expect.objectContaining({
            content: "literal from a stale tab",
          }),
        }),
      }),
    ]);
  });

  test("recovers and retires a legacy completed redirect claim after engine recreation", async () => {
    database = await openSlateDatabase(databaseName);
    await database.put("replica", {
      path: "renamed.md",
      kind: "text",
      revision: "server-1",
      size: 17,
      synced: true,
      lastAccessed: 1,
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
      baseRevision: "server-1",
      createdAt: 1,
      status: "completed",
      mappings: [
        {
          sourcePath: "note.md",
          destinationPath: "renamed.md",
          baseRevision: "server-1",
        },
      ],
    });
    await database.put("settings", {
      key: "mutationClaim:save-after-crash",
      value: {
        claimId: "save-after-crash",
        kind: "pending",
        requestedPath: "note.md",
        effectivePath: "renamed.md",
        baseRevision: "server-1",
        moveIntentId: "legacy-completed-move",
        payload: {
          operationId: "save-after-crash",
          path: "note.md",
          baseRevision: "server-1",
          content: "recoverable literal",
          createdAt: 2,
        },
      },
    });
    const engine = new SyncEngine({
      database,
      vault: new MemoryVault(),
      transport: transport(),
      readPersistence: async () => true,
    });

    await engine.initialize();

    expect(
      await database.get("pendingOperations", "save-after-crash"),
    ).toMatchObject({ path: "renamed.md", content: "recoverable literal" });
    expect(
      await database.get("settings", "mutationClaim:save-after-crash"),
    ).toBeUndefined();
    expect(
      await database.get("moveIntents", "legacy-completed-move"),
    ).toBeUndefined();
  });

  test("requests persistence and replicates text before binaries", async () => {
    const order: string[] = [];
    const entries: RemoteEntry[] = [
      {
        path: "image.png",
        kind: "binary",
        revision: "binary-1",
        size: 3,
      },
      {
        path: "a-archive.zip",
        kind: "binary",
        revision: "archive-1",
        size: 3,
      },
      {
        path: "z-page.html",
        kind: "html",
        revision: "html-2",
        size: 4,
      },
      {
        path: "a-page.html",
        kind: "html",
        revision: "html-1",
        size: 4,
      },
      {
        path: "b-scan.PDF",
        kind: "binary",
        revision: "pdf-1",
        size: 3,
      },
      {
        path: "c-photo.JPG",
        kind: "binary",
        revision: "image-2",
        size: 3,
      },
      {
        path: "note.md",
        kind: "text",
        revision: "text-1",
        size: 4,
      },
    ];
    const { engine, vault } = await createEngine({
      remote: transport({
        listEntries: async () => {
          order.push("metadata");
          return entries;
        },
        readEntry: async (entry) => {
          order.push(entry.path);
          return entry.kind === "text" || entry.kind === "html"
            ? "note"
            : new Uint8Array([1, 2, 3]);
        },
      }),
    });

    await engine.initialize();

    expect(order).toEqual([
      "metadata",
      "a-page.html",
      "note.md",
      "z-page.html",
      "b-scan.PDF",
      "c-photo.JPG",
      "image.png",
      "a-archive.zip",
    ]);
    expect(decoder.decode(await vault.read("note.md"))).toBe("note");
    expect(engine.state.persistentStorage).toBe(true);
  });

  test("does not let a paused initial replica read overwrite a newer cross-engine synchronization", async () => {
    const firstReadStarted = Promise.withResolvers<void>();
    const releaseFirstRead = Promise.withResolvers<void>();
    const vault = new MemoryVault();
    const firstDatabase = await openSlateDatabase(databaseName);
    const secondDatabase = await openSlateDatabase(databaseName);
    database = firstDatabase;
    try {
      const firstEngine = new SyncEngine({
        database: firstDatabase,
        vault,
        transport: transport({
          listEntries: async () => [
            {
              path: "note.md",
              kind: "text",
              revision: "remote-1",
              size: 3,
              entryType: "file",
              hidden: false,
            },
          ],
          readEntry: async () => {
            firstReadStarted.resolve();
            await releaseFirstRead.promise;
            return "old";
          },
        }),
        readPersistence: async () => true,
      });
      const secondEngine = new SyncEngine({
        database: secondDatabase,
        vault,
        transport: transport({
          save: async () => ({ status: "saved", revision: "remote-2" }),
        }),
        readPersistence: async () => true,
      });

      const firstInitialization = firstEngine.initialize();
      await firstReadStarted.promise;
      await secondEngine.initialize();
      await secondEngine.enqueue({
        operationId: "newer-cross-engine-save",
        path: "note.md",
        baseRevision: "remote-1",
        content: "new",
      });
      await secondEngine.synchronize();
      expect(await secondDatabase.getAll("pendingOperations")).toEqual([]);

      releaseFirstRead.resolve();
      await firstInitialization;

      expect(decoder.decode(await vault.read("note.md"))).toBe("new");
      expect(await firstDatabase.get("replica", "note.md")).toMatchObject({
        revision: "remote-2",
        size: 3,
      });
    } finally {
      releaseFirstRead.resolve();
      firstDatabase.close();
      secondDatabase.close();
      database = undefined;
    }
  });

  test("survives engine recreation and reuses one operation ID across retries", async () => {
    const attempts: HydratedPendingOperation[] = [];
    const remote = transport({
      save: async (operation) => {
        attempts.push({ ...operation });
        if (attempts.length === 1) {
          return { status: "failed", kind: "network" };
        }
        return { status: "saved", revision: "server-2" };
      },
    });
    const vault = new MemoryVault();
    const first = await createEngine({ vault, remote });
    await first.engine.initialize();
    await database?.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "server-1",
      size: 4,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: true,
    });
    const queued = await first.engine.enqueue({
      path: "note.md",
      baseRevision: "server-1",
      content: "local edit",
    });
    await first.engine.synchronize();
    expect(first.engine.state.status).toBe("offline");
    database?.close();

    database = await openSlateDatabase(databaseName);
    const recreated = new SyncEngine({
      database,
      vault,
      transport: remote,
      readPersistence: async () => true,
    });
    await recreated.initialize();
    await recreated.synchronize();

    expect(attempts.map((attempt) => attempt.operationId)).toEqual([
      queued.operationId,
      queued.operationId,
    ]);
    expect(recreated.state.pendingCount).toBe(0);
    expect(await database.get("replica", "note.md")).toMatchObject({
      revision: "server-2",
      synced: true,
      entryType: "file",
      hidden: true,
    });
  });

  test("retains one operation ID across a typed network failure and retry", async () => {
    const attempts: HydratedPendingOperation[] = [];
    const { engine } = await createEngine({
      remote: transport({
        save: async (operation) => {
          attempts.push({ ...operation });
          return attempts.length === 1
            ? { status: "failed", kind: "network" }
            : { status: "saved", revision: "server-2" };
        },
      }),
    });
    await engine.initialize();
    const operation = await engine.enqueue({
      operationId: "stable-network-operation",
      path: "note.md",
      baseRevision: "server-1",
      content: "local literal",
    });

    await engine.synchronize();

    expect(engine.state.status).toBe("offline");
    expect(engine.state.pendingCount).toBe(1);
    expect(
      await database?.get("pendingOperations", operation.operationId),
    ).toEqual(operation);

    await engine.synchronize();

    expect(attempts.map((attempt) => attempt.operationId)).toEqual([
      "stable-network-operation",
      "stable-network-operation",
    ]);
    expect(engine.state.status).toBe("synced");
    expect(engine.state.pendingCount).toBe(0);
  });

  test.each([
    {
      name: "server",
      save: async () => ({
        status: "failed" as const,
        kind: "server" as const,
      }),
    },
    {
      name: "protocol",
      save: async () => ({
        status: "failed" as const,
        kind: "protocol" as const,
      }),
    },
    {
      name: "implementation",
      save: async () => {
        throw new Error("unexpected implementation failure");
      },
    },
  ])(
    "retains pending work and reports save_error for $name failure",
    async ({ name, save }) => {
      const { engine } = await createEngine({ remote: transport({ save }) });
      await engine.initialize();
      const operation = await engine.enqueue({
        operationId: `stable-${name}-operation`,
        path: "note.md",
        baseRevision: "server-1",
        content: "local literal",
      });

      await engine.synchronize();

      expect(engine.state.status).toBe("save_error");
      expect(engine.state.pendingCount).toBe(1);
      expect(
        await database?.get("pendingOperations", operation.operationId),
      ).toEqual(operation);
      expect(
        await database?.get("conflicts", operation.operationId),
      ).toBeUndefined();
    },
  );

  test("leaves an active owner's draft alone and recovers it after the owner closes", async () => {
    const vault = new MemoryVault();
    database = await openSlateDatabase(databaseName);
    await vault.write("note.md", encoder.encode("server content"));
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "server-1",
      size: 14,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await database.put("drafts", {
      path: "note.md",
      revision: 7,
      baseRevision: "server-1",
      content: "recovered literal draft",
      updatedAt: 7,
      authoredAt: "2026-08-20T12:34:56.000+09:00",
    });
    const engine = new SyncEngine({
      database,
      vault,
      transport: transport(),
      readPersistence: async () => true,
    });

    vi.stubGlobal("navigator", {
      locks: {
        request: async (
          _name: string,
          _options: unknown,
          callback: (lock: null) => Promise<void>,
        ) => callback(null),
      },
    });
    await engine.initialize();
    expect(await database.getAll("pendingOperations")).toHaveLength(0);
    expect(await database.get("drafts", "note.md")).toMatchObject({
      content: "recovered literal draft",
    });
    vi.unstubAllGlobals();
    await engine.initialize();

    const pending = await database.getAll("pendingOperations");
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      authoredAt: "2026-08-20T12:34:56.000+09:00",
      path: "note.md",
      baseRevision: "server-1",
      content: "recovered literal draft",
    });
    expect(engine.state.pendingCount).toBe(1);
    expect(decoder.decode(await vault.read("note.md"))).toBe(
      "recovered literal draft",
    );
  });

  test("keeps a draft's original base revision when the server advanced", async () => {
    const attempts: HydratedPendingOperation[] = [];
    let remoteReads = 0;
    const vault = new MemoryVault();
    database = await openSlateDatabase(databaseName);
    await vault.write("note.md", encoder.encode("server R1 literal"));
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "server-R1",
      size: 17,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await database.put("drafts", {
      path: "note.md",
      revision: 8,
      baseRevision: "server-R1",
      content: "local draft literal",
      updatedAt: 8,
    });
    const remote = transport({
      listEntries: async () => [
        {
          path: "note.md",
          kind: "text",
          revision: "server-R2",
          size: 17,
          entryType: "file",
          hidden: false,
        },
      ],
      readEntry: async () => {
        remoteReads += 1;
        return "server R2 literal";
      },
      save: async (operation) => {
        attempts.push({ ...operation });
        if (operation.baseRevision === "server-R1") {
          return {
            status: "conflict",
            serverValue: "server R2 literal",
            serverRevision: "server-R2",
          };
        }
        return { status: "saved", revision: "server-R3" };
      },
    });
    const engine = new SyncEngine({
      database,
      vault,
      transport: remote,
      readPersistence: async () => true,
    });

    await engine.initialize();
    await engine.synchronize();

    expect(attempts).toHaveLength(1);
    expect(remoteReads).toBe(0);
    expect(attempts[0]?.baseRevision).toBe("server-R1");
    expect(attempts[0]?.autoMerge).not.toBe(true);
    expect(attempts[0]?.operationId).toBeTruthy();
    expect(engine.state.conflicts).toEqual([
      expect.objectContaining({
        baseRevision: "server-R1",
        localValue: "local draft literal",
        serverValue: "server R2 literal",
        serverRevision: "server-R2",
      }),
    ]);
    expect(decoder.decode(await vault.read("note.md"))).toBe(
      "local draft literal",
    );
  });

  test("reconciles a cached-R1-equal draft against remote R2 instead of deleting it", async () => {
    const attempts: HydratedPendingOperation[] = [];
    const vault = new MemoryVault();
    database = await openSlateDatabase(databaseName);
    await vault.write("note.md", encoder.encode("server R1 literal"));
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "server-R1",
      size: 17,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await database.put("drafts", {
      path: "note.md",
      revision: 9,
      baseRevision: "server-R1",
      content: "server R1 literal",
      updatedAt: 9,
    });
    const engine = new SyncEngine({
      database,
      vault,
      transport: transport({
        listEntries: async () => [
          {
            path: "note.md",
            kind: "text",
            revision: "server-R2",
            size: 17,
            entryType: "file",
            hidden: false,
          },
        ],
        save: async (operation) => {
          attempts.push({ ...operation });
          return {
            status: "conflict",
            serverValue: "server R2 literal",
            serverRevision: "server-R2",
          };
        },
      }),
      readPersistence: async () => true,
    });

    await engine.initialize();
    await engine.synchronize();

    expect(attempts).toEqual([
      expect.objectContaining({
        path: "note.md",
        baseRevision: "server-R1",
        content: "server R1 literal",
      }),
    ]);
    expect(engine.state.status).toBe("conflict");
    expect(engine.state.conflicts).toEqual([
      expect.objectContaining({
        localValue: "server R1 literal",
        serverValue: "server R2 literal",
        serverRevision: "server-R2",
      }),
    ]);
    expect(await database.get("drafts", "note.md")).toBeUndefined();
  });

  test("resolves a cached-R1-equal draft normally when remote remains R1", async () => {
    const attempts: HydratedPendingOperation[] = [];
    const vault = new MemoryVault();
    database = await openSlateDatabase(databaseName);
    await vault.write("note.md", encoder.encode("server R1 literal"));
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "server-R1",
      size: 17,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await database.put("drafts", {
      path: "note.md",
      revision: 10,
      baseRevision: "server-R1",
      content: "server R1 literal",
      updatedAt: 10,
    });
    const engine = new SyncEngine({
      database,
      vault,
      transport: transport({
        listEntries: async () => [
          {
            path: "note.md",
            kind: "text",
            revision: "server-R1",
            size: 17,
            entryType: "file",
            hidden: false,
          },
        ],
        save: async (operation) => {
          attempts.push({ ...operation });
          return { status: "saved", revision: "server-R1" };
        },
      }),
      readPersistence: async () => true,
    });

    await engine.initialize();
    await engine.synchronize();

    expect(attempts).toEqual([
      expect.objectContaining({
        path: "note.md",
        baseRevision: "server-R1",
        content: "server R1 literal",
      }),
    ]);
    expect(engine.state.status).toBe("synced");
    expect(engine.state.pendingCount).toBe(0);
    expect(engine.state.conflicts).toEqual([]);
    expect(await database.get("drafts", "note.md")).toBeUndefined();
  });

  test("preserves a legacy draft as a conflict instead of guessing its base", async () => {
    let saveAttempts = 0;
    const vault = new MemoryVault();
    database = await openSlateDatabase(databaseName);
    await vault.write("legacy.md", encoder.encode("cached server literal"));
    await database.put("replica", {
      path: "legacy.md",
      kind: "text",
      revision: "cached-revision",
      size: 21,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await database.put("drafts", {
      path: "legacy.md",
      revision: 4,
      content: "legacy local literal",
      updatedAt: 4,
    });
    const engine = new SyncEngine({
      database,
      vault,
      transport: transport({
        listEntries: async () => [
          {
            path: "legacy.md",
            kind: "text",
            revision: "server-current",
            size: 21,
            entryType: "file",
            hidden: false,
          },
        ],
        readEntry: async () => "current server literal",
        save: async () => {
          saveAttempts += 1;
          return { status: "saved", revision: "unsafe-overwrite" };
        },
      }),
      readPersistence: async () => true,
    });

    await engine.initialize();
    await engine.synchronize();

    expect(saveAttempts).toBe(0);
    expect(await database.getAll("pendingOperations")).toEqual([]);
    expect(engine.state.conflicts).toEqual([
      expect.objectContaining({
        path: "legacy.md",
        localValue: "legacy local literal",
        serverValue: "current server literal",
        serverRevision: "server-current",
      }),
    ]);
    expect(decoder.decode(await vault.read("legacy.md"))).toBe(
      "legacy local literal",
    );
  });

  test("preserves literal local and server values after a conflict", async () => {
    const vault = new MemoryVault();
    const { engine } = await createEngine({
      vault,
      remote: transport({
        save: async () => ({
          status: "conflict",
          serverValue: "server literal\nvalue",
          serverRevision: "server-3",
        }),
      }),
    });
    await engine.initialize();
    const operation = await engine.enqueue({
      path: "note.md",
      baseRevision: "server-1",
      content: "local literal\nvalue",
    });

    await engine.synchronize();

    expect(decoder.decode(await vault.read("note.md"))).toBe(
      "local literal\nvalue",
    );
    expect(await database?.get("conflicts", operation.operationId)).toEqual({
      operationId: operation.operationId,
      path: "note.md",
      baseRevision: "server-1",
      localValue: "local literal\nvalue",
      serverValue: "server literal\nvalue",
      serverRevision: "server-3",
      createdAt: operation.createdAt,
    });
    expect(engine.state.status).toBe("conflict");
    expect(engine.state.pendingCount).toBe(0);
  });

  test("retains a conflict until an explicit server or local choice", async () => {
    const vault = new MemoryVault();
    const { engine } = await createEngine({
      vault,
      remote: transport({
        save: async () => ({
          status: "conflict",
          serverValue: "server choice",
          serverRevision: "server-2",
          serverUpdatedAt: "2026-08-30T08:16:00.000Z",
        }),
      }),
    });
    await engine.initialize();
    const serverChoice = await engine.enqueue({
      path: "server.md",
      baseRevision: "server-1",
      content: "local discarded only by choice",
    });
    const localChoice = await engine.enqueue({
      path: "local.md",
      baseRevision: "server-1",
      content: "local retained by choice",
    });
    await engine.synchronize();

    for (const path of ["server.md", "local.md"]) {
      await database?.put("drafts", {
        path,
        revision: 1,
        baseRevision: "server-1",
        content: `latest ${path}`,
        updatedAt: Date.now() + 1,
      });
    }
    await database?.put("pendingOperations", {
      operationId: "older-server-edit",
      path: "server.md",
      baseRevision: "server-1",
      content: "older than selected draft",
      createdAt: serverChoice.createdAt + 1,
    });
    await engine.resolveConflict(
      serverChoice.operationId,
      "server",
      "latest server.md",
    );
    const replacement = await engine.resolveConflict(
      localChoice.operationId,
      "local",
    );

    expect(decoder.decode(await vault.read("server.md"))).toBe("server choice");
    expect(
      await database?.get("conflicts", serverChoice.operationId),
    ).toBeUndefined();
    expect(
      await database?.get("conflicts", localChoice.operationId),
    ).toBeUndefined();
    expect(await database?.get("replica", "server.md")).toMatchObject({
      updatedAt: "2026-08-30T08:16:00.000Z",
    });
    expect(replacement).toMatchObject({
      path: "local.md",
      baseRevision: "server-2",
      content: "latest local.md",
    });
    expect(replacement?.operationId).not.toBe(localChoice.operationId);
    expect(engine.state.pendingCount).toBe(1);
    expect(await database?.getAll("drafts")).toEqual([]);
    await engine.initializeLocal();
    expect(decoder.decode(await vault.read("server.md"))).toBe("server choice");
    expect(
      (await database?.getAll("pendingOperations"))?.map((item) => item.path),
    ).toEqual(["local.md"]);
  });

  test("evicts only confirmed-synced binaries in least-recently-used order", async () => {
    const vault = new MemoryVault();
    const { engine } = await createEngine({ vault });
    await engine.initialize();
    const entries = [
      {
        path: "old.png",
        kind: "binary" as const,
        revision: "old",
        size: 4,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
      },
      {
        path: "new.png",
        kind: "binary" as const,
        revision: "new",
        size: 4,
        synced: true,
        lastAccessed: 2,
        onlineOnly: false,
      },
      {
        path: "pending.png",
        kind: "binary" as const,
        revision: "pending",
        size: 4,
        synced: false,
        lastAccessed: 0,
        onlineOnly: false,
      },
      {
        path: "note.md",
        kind: "text" as const,
        revision: "text",
        size: 4,
        synced: true,
        lastAccessed: 0,
        onlineOnly: false,
      },
    ];
    for (const entry of entries) {
      await vault.write(entry.path, encoder.encode(entry.path));
      await database?.put("replica", entry);
    }

    const evicted = await engine.evictSyncedBinaries(5);

    expect(evicted).toEqual(["old.png", "new.png"]);
    expect(await vault.list()).toEqual(["note.md", "pending.png"]);
    expect(await database?.get("replica", "old.png")).toMatchObject({
      onlineOnly: true,
      cacheExclusion: "lru",
    });
  });

  test("evicts the least-recently-used unprotected binary and retries initial sync", async () => {
    const vault = new QuotaVault(14);
    database = await openSlateDatabase(databaseName);
    const protectedEntries = [
      { path: "draft.bin", lastAccessed: 0 },
      { path: "conflict.bin", lastAccessed: 1 },
      { path: "pending.bin", lastAccessed: 2 },
    ];
    const candidates = [
      { path: "old.bin", lastAccessed: 10 },
      { path: "new.bin", lastAccessed: 20 },
    ];
    for (const entry of protectedEntries) {
      vault.files.set(entry.path, new Uint8Array([1]));
      await database.put("replica", {
        ...entry,
        kind: "binary",
        revision: entry.path,
        size: 1,
        synced: true,
        onlineOnly: false,
      });
    }
    for (const entry of candidates) {
      vault.files.set(entry.path, new Uint8Array([1, 2, 3, 4]));
      await database.put("replica", {
        ...entry,
        kind: "binary",
        revision: entry.path,
        size: 4,
        synced: true,
        onlineOnly: false,
      });
    }
    await database.put("drafts", {
      path: "draft.bin",
      revision: 1,
      baseRevision: "draft-base",
      content: "d",
      updatedAt: 1,
    });
    await database.put("conflicts", {
      operationId: "conflict-operation",
      path: "conflict.bin",
      baseRevision: "conflict-base",
      localValue: "local",
      serverValue: "server",
      serverRevision: "conflict-server",
      createdAt: 1,
    });
    await database.put("pendingOperations", {
      operationId: "pending-operation",
      path: "pending.bin",
      baseRevision: "pending-base",
      content: "p",
      createdAt: 1,
    });
    const engine = new SyncEngine({
      database,
      vault,
      transport: transport({
        listEntries: async () => [
          {
            path: "incoming.bin",
            kind: "binary",
            revision: "incoming-1",
            size: 4,
            entryType: "file",
            hidden: false,
          },
          // Listed but unreadable, so this sync neither drops nor refetches them.
          ...candidates.map(({ path }) => ({
            path,
            kind: "binary" as const,
            revision: path,
            size: 4,
            entryType: "file" as const,
            hidden: false,
            unavailable: true as const,
          })),
        ],
        readEntry: async () => new Uint8Array([5, 6, 7, 8]),
      }),
      readPersistence: async () => true,
    });

    await engine.initialize();

    expect(await vault.list()).toEqual([
      "conflict.bin",
      "draft.bin",
      "incoming.bin",
      "new.bin",
      "pending.bin",
    ]);
    expect(await database.get("replica", "old.bin")).toMatchObject({
      onlineOnly: true,
      cacheExclusion: "lru",
    });
    expect(await database.get("replica", "new.bin")).toMatchObject({
      onlineOnly: false,
    });
    expect(await database.get("replica", "incoming.bin")).toMatchObject({
      onlineOnly: false,
      revision: "incoming-1",
    });
  });

  test("marks lower-priority entries online-only when quota retry still fails", async () => {
    const vault = new QuotaVault(0);
    const { engine } = await createEngine({
      vault,
      remote: transport({
        listEntries: async () => [
          {
            path: "image.bin",
            kind: "binary",
            revision: "image-1",
            size: 2,
            entryType: "file",
            hidden: false,
          },
          {
            path: "archive.dat",
            kind: "other",
            revision: "archive-1",
            size: 3,
            entryType: "file",
            hidden: false,
          },
        ],
        readEntry: async (entry) =>
          entry.path === "image.bin"
            ? new Uint8Array([1, 2])
            : new Uint8Array([3, 4, 5]),
      }),
    });

    await engine.initialize();

    expect(engine.state.status).toBe("synced");
    expect(await vault.list()).toEqual([]);
    expect(await database?.get("replica", "image.bin")).toMatchObject({
      revision: "image-1",
      onlineOnly: true,
      cacheExclusion: "quota",
    });
    expect(await database?.get("replica", "archive.dat")).toMatchObject({
      revision: "archive-1",
      onlineOnly: true,
      cacheExclusion: "quota",
    });
  });

  test("reads a local storage snapshot while retaining file information without native estimates", async () => {
    const { engine } = await createEngine({});
    await engine.initialize();
    const entries = [
      {
        path: "z.bin",
        kind: "binary" as const,
        cacheExclusion: "lru" as const,
      },
      { path: "a.dat", kind: "other" as const },
      {
        path: "metadata.png",
        kind: "metadata" as const,
        entryType: "file" as const,
      },
      {
        path: "directory",
        kind: "metadata" as const,
        entryType: "directory" as const,
      },
      { path: "legacy-metadata", kind: "metadata" as const },
    ];
    for (const entry of entries) {
      await database?.put("replica", {
        revision: "one",
        size: 42,
        synced: true,
        lastAccessed: 1,
        onlineOnly: true,
        ...entry,
      });
    }
    await database?.put("replica", {
      path: "cached.png",
      kind: "binary",
      revision: "one",
      size: 42,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      cacheExclusion: "lru",
    });
    const estimate = vi.fn().mockResolvedValue({ usage: 100, quota: 1000 });
    vi.stubGlobal("navigator", { storage: { estimate } });
    const snapshot = await engine.getStorageOverview();
    expect(snapshot).toEqual({
      estimate: { usage: 100, quota: 1000 },
      persistentStorage: true,
      onlineOnlyFiles: [
        { path: "a.dat", size: 42, cacheExclusion: undefined },
        { path: "metadata.png", size: 42, cacheExclusion: undefined },
        { path: "z.bin", size: 42, cacheExclusion: "lru" },
      ],
    });
    estimate.mockRejectedValueOnce(new Error("unavailable"));
    expect(await engine.getStorageOverview()).toEqual({
      ...snapshot,
      estimate: undefined,
    });
    vi.stubGlobal("navigator", {});
    expect(await engine.getStorageOverview()).toEqual({
      ...snapshot,
      estimate: undefined,
    });
    vi.stubGlobal("navigator", { storage: { persisted: async () => false } });
    expect((await engine.getStorageOverview()).persistentStorage).toBe(false);
    vi.stubGlobal("navigator", { storage: { persisted: async () => true } });
    expect((await engine.getStorageOverview()).persistentStorage).toBe(true);
    expect(await database?.getAll("replica")).toHaveLength(6);
  });

  test("opens retained files after an upload exhausts storage and recovers its bytes when space returns", async () => {
    const {
      engine,
      vault,
      database: retainedDatabase,
    } = await createEngine({});
    const original = encoder.encode("saved note");
    const attachment = new Uint8Array(32).fill(7);
    await vault.write("note.md", original);
    const write = vi
      .spyOn(vault, "write")
      .mockRejectedValue(
        new DOMException("quota exceeded", "QuotaExceededError"),
      );
    await expect(
      engine.enqueue({
        operationId: "quota-upload",
        path: "_assets/upload.bin",
        baseRevision: "local-create:quota-upload",
        content: "",
        upload: {
          content: attachment,
          actor: "test",
          client: "test",
          mediaType: "application/octet-stream",
        },
      }),
    ).rejects.toMatchObject({ name: "QuotaExceededError" });
    await database?.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "v1",
      size: original.byteLength,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
      entryType: "file",
    });
    await database?.put("drafts", {
      path: "note.md",
      content: "retained draft",
      revision: 1,
      baseRevision: "v1",
      updatedAt: 2,
    });
    const restarted = new SyncEngine({
      database: retainedDatabase,
      vault,
      transport: transport(),
      readPersistence: async () => true,
    });

    await restarted.initializeLocal();

    expect(await vault.read("note.md")).toEqual(original);
    expect((await database?.get("drafts", "note.md"))?.content).toBe(
      "retained draft",
    );
    expect(restarted.state).toMatchObject({
      status: "quota_error",
      pendingCount: 1,
    });
    expect(
      (await database?.get("replica", "_assets/upload.bin"))?.uploadOperationId,
    ).toBe("quota-upload");

    write.mockRestore();
    await restarted.initializeLocal();
    expect(await vault.read("_assets/upload.bin")).toEqual(attachment);
    expect(await vault.read("note.md")).toEqual(
      encoder.encode("retained draft"),
    );
    expect(restarted.state).toMatchObject({
      status: "offline",
      pendingCount: 2,
    });
  });

  test("surfaces quota failure without marking supported text synchronized", async () => {
    const vault = new QuotaVault(0);
    const { engine } = await createEngine({
      vault,
      remote: transport({
        listEntries: async () => [
          {
            path: "note.md",
            kind: "text",
            revision: "note-1",
            size: 12,
            entryType: "file",
            hidden: false,
          },
        ],
        readEntry: async () => "text literal",
      }),
    });

    await engine.initialize();

    expect(engine.state.status).toBe("quota_error");
    expect(await vault.list()).toEqual([]);
    expect(await database?.get("replica", "note.md")).toBeUndefined();
  });
});

test.each(["md", "txt", "html"])(
  "restores deleted incomplete frontmatter to %s with exact UTF-8 bytes and destination-appropriate source",
  async (extension) => {
    const frontmatterSource =
      "\ufeff---\r\ncreated_at: original\r\nupdated_at: original\r\n---\r\n";
    const content = `\ufeff${frontmatterSource.slice(6)}Body 🐈\r\n`;
    const save = vi.fn(
      async (operation: HydratedPendingOperation): Promise<SaveResult> => ({
        status: "saved",
        revision: "restored",
        content: operation.content,
        frontmatterSource: operation.frontmatterSource,
      }),
    );
    const { engine, vault, database } = await createEngine({
      remote: transport({ save }),
    });
    await database.put("conflicts", {
      operationId: "deleted",
      path: "note.md",
      baseRevision: "base",
      localValue: content,
      frontmatterSource,
      authoredAt: "2026-10-23T12:00:00+09:00",
      serverDeleted: true,
      serverValue: "",
      serverRevision: "",
      createdAt: 1,
    });
    const destinationPath = `restored.${extension}`;
    const restored = await engine.restoreDeletedConflict(
      "deleted",
      destinationPath,
      content,
    );
    const operation = save.mock.calls[0][0];
    expect(operation.content).toBe(content);
    if (extension === "md")
      expect(operation).toMatchObject({
        frontmatterSource,
        createFile: { actor: "user", client: "slate-web" },
      });
    else {
      expect(operation.operationId).toBe(
        `restore-deleted:${createHash("sha256")
          .update(JSON.stringify(["deleted", destinationPath, content]))
          .digest("hex")}`,
      );
      expect(operation).not.toHaveProperty("frontmatterSource");
      expect(operation).not.toHaveProperty("createFile");
      expect(operation.upload).toEqual({
        actor: "user",
        client: "slate-web",
        content: encoder.encode(content),
        mediaType: "text/plain",
      });
    }
    expect(await vault.read(destinationPath)).toEqual(encoder.encode(content));
    const replica = await database.get("replica", destinationPath);
    expect(replica?.frontmatterSource).toBe(
      extension === "md" ? frontmatterSource : undefined,
    );
    expect(restored.frontmatterSource).toBe(
      extension === "md" ? frontmatterSource : undefined,
    );
    await engine.stop();
  },
);

test.each(["conflicts", "pendingOperations"] as const)(
  "restores deleted edits when %s are stored out of creation order",
  async (store) => {
    const save = vi.fn(
      async (): Promise<SaveResult> => ({
        status: "saved",
        revision: "restored",
      }),
    );
    const { engine, vault, database } = await createEngine({
      remote: transport({ save }),
    });
    const deleted = {
      path: "deleted.txt",
      baseRevision: "base",
      serverDeleted: true as const,
      serverValue: "",
      serverRevision: "",
    };
    if (store === "conflicts") {
      await database.put("conflicts", {
        ...deleted,
        operationId: "b-older",
        localValue: "older edit",
        createdAt: 1,
      });
      await database.put("conflicts", {
        ...deleted,
        operationId: "a-newer",
        localValue: "latest edit",
        createdAt: 2,
      });
    } else {
      await database.put("conflicts", {
        ...deleted,
        operationId: "deleted",
        localValue: "first edit",
        createdAt: 1,
      });
      await database.put("pendingOperations", {
        operationId: "b-older",
        path: deleted.path,
        baseRevision: "base",
        content: "older edit",
        createdAt: 2,
      });
      await database.put("pendingOperations", {
        operationId: "a-newer",
        path: deleted.path,
        baseRevision: "base",
        content: "latest edit",
        createdAt: 3,
      });
    }
    await expect(
      engine.restoreDeletedConflict(
        store === "conflicts" ? "a-newer" : "deleted",
        "restored.txt",
        "latest edit",
      ),
    ).resolves.toMatchObject({ path: "restored.txt", revision: "restored" });
    expect(await database.getAll("conflicts")).toEqual([]);
    expect(await database.getAll("pendingOperations")).toEqual([]);
    expect(decoder.decode(await vault.read("restored.txt"))).toBe(
      "latest edit",
    );
    await engine.stop();
  },
);

test("publishes failed save identities until their operation succeeds", async () => {
  let fail = true;
  const { engine } = await createEngine({
    remote: transport({
      save: async () =>
        fail
          ? { status: "failed", kind: "server" }
          : { status: "saved", revision: "server-2" },
    }),
  });
  const operation = await engine.enqueue({
    operationId: "failed-visible-save",
    path: "note.md",
    baseRevision: "server-1",
    content: "retained edit",
    confirmationRequired: true,
  });
  await engine.synchronizeOperation(operation.operationId);
  expect(engine.state.failedOperations).toEqual([
    { operationId: "failed-visible-save", path: "note.md" },
  ]);
  fail = false;
  await engine.synchronizeOperation(operation.operationId);
  expect(engine.state.failedOperations ?? []).toEqual([]);
});

test("opening another tab during confirmation keeps the later offline edit", async () => {
  const remote = transport({
    save: async (operation) =>
      operation.operationId === "first"
        ? { status: "saved", revision: "confirmed" }
        : { status: "failed", kind: "network" },
  });
  const { engine, vault, database } = await createEngine({ remote });
  const path = "note.md";
  await database.put("replica", {
    path,
    revision: "base",
    kind: "text",
    size: 0,
    synced: true,
    onlineOnly: false,
    lastAccessed: 0,
    entryType: "file",
  });
  await engine.enqueue({
    operationId: "first",
    path,
    baseRevision: "base",
    content: "first edit",
    confirmationRequired: true,
  });
  await engine.enqueue({
    operationId: "second",
    path,
    baseRevision: "base",
    content: "latest edit",
  });
  const checked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const opening = new SyncEngine({
    database,
    transport: remote,
    vault: {
      read: async (path) => {
        const content = await vault.read(path);
        checked.resolve();
        await resume.promise;
        return content;
      },
      write: vault.write.bind(vault),
      remove: vault.remove.bind(vault),
      list: vault.list.bind(vault),
    },
  });
  const initializing = opening.initializeLocal();
  try {
    await checked.promise;
    await engine.synchronize();
    expect(decoder.decode(await vault.read(path))).toBe("latest edit");
  } finally {
    resume.resolve();
    await initializing;
  }
  expect(decoder.decode(await vault.read(path))).toBe("latest edit");
  expect(await database.getAllKeys("pendingOperations")).toEqual(["second"]);
  expect(await opening.operationOutcome("first")).toMatchObject({
    status: "saved",
    revision: "confirmed",
  });
});

test("a confirmed upload leaves a later edit at its path while confirming each file", async () => {
  const { engine, vault, database } = await createEngine({
    remote: transport({
      save: async (operation) =>
        operation.upload
          ? {
              status: "saved",
              revision: "uploaded",
              uploadedEntries: [
                { path: "a.txt", revision: "server-a" },
                { path: "b.txt", revision: "server-b" },
              ],
            }
          : { status: "failed", kind: "network" },
    }),
  });
  const files = ["a.txt", "b.txt"].map((path) => ({
    path,
    content: encoder.encode(path),
    mediaType: "text/plain",
    textFormat: { encoding: "utf-8", bom: false, newline: "lf" } as const,
  }));
  await engine.enqueue({
    operationId: "batch",
    path: "a.txt",
    baseRevision: "local-upload:batch",
    content: "",
    upload: { actor: "user", client: "slate-web", ...files[0], files },
  });
  const replica = await database.get("replica", "a.txt");
  await engine.enqueue({
    operationId: "later",
    path: "a.txt",
    baseRevision: replica?.revision ?? "",
    content: "edited a",
  });
  await engine.synchronize();
  expect(decoder.decode(await vault.read("a.txt"))).toBe("edited a");
  expect(decoder.decode(await vault.read("b.txt"))).toBe("b.txt");
  expect((await database.get("replica", "b.txt"))?.revision).toBe("server-b");
  expect(
    (await database.get("pendingOperations", "later"))?.resolvedBaseRevision,
  ).toBe("server-a");
});

test("keeps the current edit rebased onto its predecessor's confirmed content", async () => {
  const { engine, vault, database } = await createEngine({
    remote: transport({
      save: async (operation) =>
        operation.operationId === "first"
          ? {
              status: "saved",
              revision: "confirmed",
              content: "canonical\nbase\nend",
            }
          : { status: "failed", kind: "network" },
    }),
  });
  await engine.enqueue({
    operationId: "first",
    path: "note.txt",
    baseRevision: "original",
    content: "base\nend",
  });
  await engine.enqueue({
    operationId: "second",
    path: "note.txt",
    baseRevision: "local-create:first:note.txt",
    content: "base\nnew end",
  });
  await engine.synchronize();
  expect(
    (await database.get("pendingOperations", "second"))?.resolvedContent,
  ).toBe("canonical\nbase\nnew end");
  expect(decoder.decode(await vault.read("note.txt"))).toBe(
    "canonical\nbase\nnew end",
  );
});

test("accepting the server for a conflict leaves an edit made after the selection in place", async () => {
  const { engine, vault, database } = await createEngine({});
  await database.put("conflicts", {
    operationId: "conflict",
    path: "note.md",
    baseRevision: "one",
    localValue: "selection",
    serverValue: "server",
    serverRevision: "two",
    createdAt: 1,
  });
  await engine.enqueue({
    operationId: "newer",
    path: "note.md",
    baseRevision: "one",
    content: "typed after selection",
  });
  await expect(
    engine.resolveConflict("conflict", "local", "selection"),
  ).rejects.toThrow("conflict_selection_changed");
  await engine.resolveConflict("conflict", "server", "selection");
  expect(await database.getAllKeys("pendingOperations")).toEqual(["newer"]);
  expect(decoder.decode(await vault.read("note.md"))).toBe(
    "typed after selection",
  );
});

test("resolving a conflict with a draft leaves its replacement available offline", async () => {
  const { engine, vault, database } = await createEngine({});
  const path = "note.md";
  await vault.write(path, encoder.encode("original edit"));
  await database.put("conflicts", {
    operationId: "conflict",
    path,
    baseRevision: "one",
    localValue: "original edit",
    serverValue: "server",
    serverRevision: "two",
    createdAt: 1,
  });
  await database.put("drafts", {
    path,
    baseRevision: "one",
    content: "selected draft",
    revision: 3,
    updatedAt: 3,
  });
  const replacement = await engine.resolveConflict(
    "conflict",
    "local",
    "selected draft",
  );
  expect(replacement?.content).toBe("selected draft");
  expect(decoder.decode(await vault.read(path))).toBe("selected draft");
});
