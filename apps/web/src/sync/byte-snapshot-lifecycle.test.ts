// @vitest-environment node

import "fake-indexeddb/auto";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { NetworkError } from "../api/client";
import type { BrowserApi } from "../app";
import {
  consumeMutationClaim,
  readMutationClaim,
  registerPendingMutationClaim,
} from "../storage/browser-mutation";
import {
  ByteSnapshotCapture,
  type ByteSnapshotId,
  collectUnreferencedByteSnapshotsIn,
  hydratePendingOperation,
  mapOperationBytes,
  putPendingOperation,
  readByteSnapshot,
} from "../storage/byte-snapshots";
import {
  deleteSlateDatabase,
  type HydratedPendingOperation,
  type LocalPendingOperationRecord,
  openSlateDatabase,
  type SlateDatabase,
} from "../storage/database";
import { DraftQueue } from "../storage/draft-queue";
import { createLocalVault, type LocalVault } from "../storage/local-vault";
import {
  type EnqueueOperation,
  type SaveResult,
  SyncEngine,
} from "./sync-engine";
import { createOfflineApi } from "./sync-provider";

const databaseName = "slate-byte-snapshot-lifecycle";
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  database?.close();
  database = undefined;
  await deleteSlateDatabase(databaseName);
});

function sha256(bytes: Uint8Array | undefined): string | undefined {
  return bytes && createHash("sha256").update(bytes).digest("hex");
}

function offlineUpload(
  operationId: string,
  bytes: Uint8Array,
): LocalPendingOperationRecord<Uint8Array> {
  return {
    operationId,
    path: `${operationId}.bin`,
    baseRevision: `local-upload:${operationId}`,
    content: "",
    createdAt: 1,
    upload: {
      actor: "user",
      client: "slate-web",
      content: bytes,
      mediaType: "application/octet-stream",
    },
  };
}

function engineFor(
  vault: LocalVault,
  save: (operation: HydratedPendingOperation) => Promise<SaveResult>,
): SyncEngine {
  if (!database) throw new Error("database unavailable");
  return new SyncEngine({
    database,
    vault,
    transport: {
      listEntries: async () => [],
      readEntry: async () => new Uint8Array(),
      save,
    },
    readPersistence: async () => true,
  });
}

function sentUploadDigests(sent: HydratedPendingOperation[]) {
  return sent.map((operation) =>
    operation.serverRequest ? undefined : sha256(operation.upload?.content),
  );
}

test("concurrent independent uploads keep one snapshot for the same bytes", async () => {
  database = await openSlateDatabase(databaseName);
  await Promise.all([
    putPendingOperation(
      database,
      offlineUpload("first", new Uint8Array([1, 2])),
    ),
    putPendingOperation(
      database,
      offlineUpload("second", new Uint8Array([1, 2])),
    ),
    putPendingOperation(
      database,
      offlineUpload("third", new Uint8Array([2, 1])),
    ),
  ]);
  expect(await database.count("byteSnapshots")).toBe(2);
  for (const [id, expected] of [
    ["first", [1, 2]],
    ["second", [1, 2]],
    ["third", [2, 1]],
  ] as const) {
    const op = await database.get("pendingOperations", id);
    if (!op?.upload) throw new Error("missing upload");
    expect(await readByteSnapshot(database, op.upload.content)).toEqual(
      new Uint8Array(expected),
    );
  }
});

test.each(["move", "trash"])(
  "keeps the confirmed file, directory and raw symlink target needed by a waiting %s",
  async (owner) => {
    database = await openSlateDatabase(databaseName);
    const files = (
      [
        ["a", "file", [1, 255]],
        ["b", "directory", []],
        ["c", "symlink", [128, 47, 120]],
      ] as const
    ).map(([path, entryType, content]) => ({
      path,
      entryType,
      content: Uint8Array.from(content),
      mediaType: "application/octet-stream",
      ...(entryType === "symlink" ? { linkTarget: "�/x" } : {}),
    }));
    const engine = engineFor(new MemoryVault(), async (operation) =>
      operation.operationId === "upload"
        ? {
            status: "saved",
            revision: "server",
            uploadedEntries: files.map(({ path }) => ({
              path,
              revision: `saved-${path}`,
            })),
          }
        : { status: "failed", kind: "network" },
    );
    await engine.enqueue({
      ...offlineUpload("upload", files[0].content),
      path: "a",
      upload: {
        actor: "user",
        client: "slate-web",
        content: files[0].content,
        files,
        mediaType: "application/octet-stream",
      },
    });
    const replicas = await database.getAll("replica");
    if (owner === "move") {
      await database.put("moveIntents", {
        actor: "user",
        client: "slate-web",
        operationId: "move",
        createdAt: 2,
        status: "queued",
        sourcePath: "a",
        destinationPath: "moved/a",
        mappings: [],
        offline: {
          applied: true,
          autoUpdateLinks: false,
          referenceRevisions: {},
          previewFiles: [],
          dependencies: [
            { operationId: "upload", paths: files.map((file) => file.path) },
          ],
          entries: replicas.map((replica) => ({
            replica,
            destinationPath: `moved/${replica.path}`,
          })),
        },
      });
    } else {
      await putPendingOperation(database, {
        operationId: "trash",
        path: "a",
        baseRevision: "local-upload:upload",
        createdAt: 2,
        content: "",
        trash: {
          actor: "user",
          client: "slate-web",
          items: replicas.map((replica, index) => ({
            path: replica.path,
            replica,
            baseRevision: replica.revision,
            pendingOperationId: "upload",
            content: files[index].content,
          })),
        },
      });
    }

    await engine.synchronize();

    if (owner === "move") {
      const entries = (await database.get("moveIntents", "move"))?.offline
        ?.entries;
      if (!entries?.[0]?.content) throw new Error("missing confirmed file");
      expect(await readByteSnapshot(database, entries[0].content)).toEqual(
        new Uint8Array([1, 255]),
      );
      expect(entries.slice(1).map((entry) => entry.content)).toEqual([
        undefined,
        undefined,
      ]);
      expect(entries[2].replica.linkTargetBytes).toEqual(
        new Uint8Array([128, 47, 120]),
      );
      expect(await database.count("byteSnapshots")).toBe(1);
    } else {
      const queued = await database.get("pendingOperations", "trash");
      if (!queued?.trash) throw new Error("missing trash");
      const hydrated = await hydratePendingOperation(
        database.transaction("fileContents").store,
        queued,
      );
      expect(
        hydrated.trash?.items.map(
          (item) => item.confirmed && [...item.confirmed.content],
        ),
      ).toEqual([[1, 255], [], [128, 47, 120]]);
      expect(await database.count("byteSnapshots")).toBe(3);
    }
  },
);

test.each([
  "claim only",
  "claim and pending operation",
  "pending operation only",
])(
  "restores and sends the original bytes after stopping with the %s stored",
  async (stage) => {
    database = await openSlateDatabase(databaseName);
    const bytes = new Uint8Array(randomBytes(64 * 1024));
    const operation = offlineUpload("stopped", bytes);
    const capture = new ByteSnapshotCapture();
    let stored = await capture.operation(operation);
    if (stage !== "pending operation only")
      await registerPendingMutationClaim(database, stored, capture);
    if (stage === "claim and pending operation")
      await database.put("pendingOperations", stored);
    if (stage === "pending operation only") {
      const written = await putPendingOperation(database, operation);
      if (written.serverRequest) throw new Error("expected a local upload");
      stored = written;
    }
    const sent: HydratedPendingOperation[] = [];
    const vault = new MemoryVault();
    const engine = engineFor(vault, async (sending) => {
      sent.push(sending);
      return { status: "saved", revision: "server-1" };
    });

    await engine.initializeLocal();
    expect(sha256(await vault.read("stopped.bin"))).toBe(sha256(bytes));
    await engine.synchronize();

    expect(sentUploadDigests(sent)).toEqual([sha256(bytes)]);
    expect(await database.count("pendingOperations")).toBe(0);
    expect(sha256(await vault.read("stopped.bin"))).toBe(sha256(bytes));
    if (!stored.upload) throw new Error("expected an upload");
    expect(
      await readByteSnapshot(database, stored.upload.content),
    ).toBeUndefined();
  },
);

test("leaves no bytes or claim behind when the claim cannot be written", async () => {
  database = await openSlateDatabase(databaseName);
  const engine = engineFor(new MemoryVault(), async () => ({
    status: "saved",
    revision: "server-1",
  }));
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<IDBObjectStore["put"]>
  ) {
    const [value] = args;
    if (
      this.name === "settings" &&
      typeof value === "object" &&
      value !== null &&
      "key" in value &&
      String(value.key).startsWith("mutationClaim:")
    )
      throw new DOMException("quota exceeded", "QuotaExceededError");
    return put.apply(this, args);
  });

  await expect(
    engine.enqueue(offlineUpload("full", new Uint8Array([1, 2, 3]))),
  ).rejects.toMatchObject({ name: "QuotaExceededError" });
  vi.restoreAllMocks();

  expect(await database.count("byteSnapshots")).toBe(0);
  expect(await readMutationClaim(database, "full", "pending")).toBeUndefined();
  expect(await database.count("pendingOperations")).toBe(0);
});

test("keeps a rejected upload's bytes for download until its record is retired", async () => {
  database = await openSlateDatabase(databaseName);
  const bytes = new Uint8Array(randomBytes(4096));
  const engine = engineFor(new MemoryVault(), async () => ({
    status: "server_rejected",
    statusCode: 413,
    code: "upload_too_large",
  }));
  await engine.enqueue({
    ...offlineUpload("rejected", bytes),
    baseRevision: "local-upload:rejected",
    upload: {
      actor: "user",
      client: "slate-web",
      content: bytes,
      mediaType: "application/octet-stream",
      request: { kind: "upload", path: "rejected.bin" },
    },
  });

  await engine.synchronize();

  const [file] = await engine.readRetainedUploadFiles("rejected");
  expect(sha256(file?.content)).toBe(sha256(bytes));
  await engine.retireOperationOutcome("rejected");
  await engine.synchronize();
  await expect(engine.readRetainedUploadFiles("rejected")).rejects.toThrow(
    "upload_recovery_unavailable",
  );
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("keeps an upload conflict's bytes until the conflict is resolved", async () => {
  database = await openSlateDatabase(databaseName);
  const first = new Uint8Array(randomBytes(2048));
  const second = new Uint8Array(randomBytes(1024));
  const engine = engineFor(new MemoryVault(), async () => ({
    status: "upload_conflicts",
    files: ["a.bin", "b.bin"].map((path) => ({
      path,
      serverRevision: `${path}-server`,
      serverBytes: new Uint8Array([9]),
      serverMediaType: "application/octet-stream",
    })),
  }));
  await engine.enqueue({
    ...offlineUpload("batch", first),
    path: "a.bin",
    upload: {
      actor: "user",
      client: "slate-web",
      content: first,
      mediaType: "application/octet-stream",
      files: [
        {
          path: "a.bin",
          content: first,
          mediaType: "application/octet-stream",
        },
        {
          path: "b.bin",
          content: second,
          mediaType: "application/octet-stream",
        },
      ],
    },
  });

  await engine.synchronize();

  const conflicts = await Promise.all(
    ["batch:upload:0", "batch:upload:1"].map((operationId) =>
      engine.readConflictBytes(operationId),
    ),
  );
  expect(conflicts.map((conflict) => sha256(conflict.upload?.content))).toEqual(
    [sha256(first), sha256(second)],
  );
  expect(conflicts.map((conflict) => conflict.serverBytes)).toEqual([
    new Uint8Array([9]),
    new Uint8Array([9]),
  ]);
  for (const operationId of ["batch:upload:0", "batch:upload:1"])
    await engine.resolveConflict(operationId, "server");
  await engine.synchronize();
  await expect(engine.readConflictBytes("batch:upload:0")).rejects.toThrow(
    "conflict_unavailable",
  );
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("sends the uploaded text before a later edit and keeps the edit", async () => {
  database = await openSlateDatabase(databaseName);
  const original = new TextEncoder().encode("uploaded text\n");
  const sent: HydratedPendingOperation[] = [];
  const vault = new MemoryVault();
  const engine = engineFor(vault, async (sending) => {
    sent.push(sending);
    return { status: "saved", revision: `server-${sent.length}` };
  });
  const upload = await engine.enqueue({
    ...offlineUpload("note", original),
    path: "note.md",
    upload: {
      actor: "user",
      client: "slate-web",
      content: original,
      mediaType: "text/markdown",
      textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
    },
  });
  const replica = await database.get("replica", "note.md");
  expect(replica?.revision.startsWith("local-create:")).toBe(true);
  await engine.enqueue({
    path: "note.md",
    baseRevision: replica?.revision ?? "",
    content: "edited text\n",
  });

  await engine.synchronize();

  expect(
    sent.map((operation) =>
      operation.serverRequest
        ? undefined
        : operation.upload
          ? sha256(operation.upload.content)
          : operation.content,
    ),
  ).toEqual([sha256(original), "edited text\n"]);
  expect(sent[1]?.baseRevision).toBe("server-1");
  expect(new TextDecoder().decode(await vault.read("note.md"))).toBe(
    "edited text\n",
  );
  if (upload.serverRequest || !upload.upload)
    throw new Error("expected an upload");
  expect(
    await readByteSnapshot(database, upload.upload.content),
  ).toBeUndefined();
});

test.each([
  ["releases", false],
  ["keeps", true],
] as const)(
  "%s a discarded claim's bytes (a pending operation still refers to them: %s)",
  async (_outcome, pendingStillRefers) => {
    database = await openSlateDatabase(databaseName);
    const capture = new ByteSnapshotCapture();
    const stored = await capture.operation(
      offlineUpload("discarded", new Uint8Array([5, 6, 7])),
    );
    const claim = await registerPendingMutationClaim(database, stored, capture);
    if (pendingStillRefers) await database.put("pendingOperations", stored);

    await consumeMutationClaim(database, claim);

    if (!stored.upload) throw new Error("expected an upload");
    expect(await readByteSnapshot(database, stored.upload.content)).toEqual(
      pendingStillRefers ? new Uint8Array([5, 6, 7]) : undefined,
    );
  },
);

test("restores and sends a queued Trash's file bytes after a restart, then releases them", async () => {
  database = await openSlateDatabase(databaseName);
  const bytes = new Uint8Array(randomBytes(8192));
  const replica = {
    path: "trashed.bin",
    kind: "binary" as const,
    revision: "server-1",
    size: bytes.byteLength,
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
    entryType: "file" as const,
  };
  await database.put("replica", replica);
  const vault = new MemoryVault();
  await vault.write("trashed.bin", bytes);
  const offline = engineFor(vault, async () => ({
    status: "failed",
    kind: "network",
  }));
  await offline.enqueue({
    operationId: "trash",
    path: "trashed.bin",
    baseRevision: "server-1",
    content: "",
    trash: {
      actor: "user",
      client: "slate-web",
      items: [
        {
          path: "trashed.bin",
          baseRevision: "server-1",
          content: bytes,
          replica,
        },
      ],
    },
  });
  await offline.stop();
  const restartedVault = new MemoryVault();
  const sent: HydratedPendingOperation[] = [];
  const restarted = engineFor(restartedVault, async (sending) => {
    sent.push(sending);
    return { status: "saved", revision: "" };
  });

  await restarted.initializeLocal();
  expect(sha256(await restartedVault.read("trashed.bin"))).toBe(sha256(bytes));
  await restarted.synchronize();

  expect(
    sent.map((operation) =>
      operation.serverRequest
        ? undefined
        : operation.trash?.items.map((item) => sha256(item.content)),
    ),
  ).toEqual([[sha256(bytes)]]);
  expect(await database.count("pendingOperations")).toBe(0);
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("sends a queued edit and the Trash after it once storing the edit's result can be written again", async () => {
  database = await openSlateDatabase(databaseName);
  const replica = {
    path: "note.md",
    kind: "text" as const,
    revision: "server-1",
    size: 4,
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
    entryType: "file" as const,
  };
  await database.put("replica", replica);
  const vault = new MemoryVault();
  await vault.write("note.md", new TextEncoder().encode("old\n"));
  const sent: string[] = [];
  const engine = engineFor(vault, async (sending) => {
    sent.push(sending.operationId);
    return {
      status: "saved",
      revision: `server-${sent.length + 1}`,
      content: "server edit\n",
    };
  });
  await engine.enqueue({
    operationId: "edit",
    path: "note.md",
    baseRevision: "server-1",
    content: "edited\n",
  });
  await engine.enqueue({
    operationId: "trash",
    path: "note.md",
    baseRevision: "server-1",
    content: "",
    trash: {
      actor: "user",
      client: "slate-web",
      items: [
        {
          path: "note.md",
          baseRevision: "server-1",
          pendingOperationId: "edit",
          content: new TextEncoder().encode("edited\n"),
          replica,
        },
      ],
    },
  });
  const add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<IDBObjectStore["add"]>
  ) {
    if (this.name === "fileContents")
      throw new DOMException("quota exceeded", "QuotaExceededError");
    return add.apply(this, args);
  });
  await engine.synchronize();
  vi.restoreAllMocks();

  await engine.synchronize();

  expect(sent).toEqual(["edit", "edit", "trash"]);
  expect(await database.count("pendingOperations")).toBe(0);
});

async function queueUploadWithoutBytes(): Promise<void> {
  if (!database) throw new Error("database unavailable");
  await database.put(
    "pendingOperations",
    mapOperationBytes(offlineUpload("unreadable", new Uint8Array([1])), () => ({
      byteSnapshotId: "never-stored" as ByteSnapshotId,
      byteLength: 1,
    })),
  );
}

test("reports a save error instead of skipping a queued upload whose bytes cannot be read", async () => {
  database = await openSlateDatabase(databaseName);
  await queueUploadWithoutBytes();
  const sent: string[] = [];
  const engine = engineFor(new MemoryVault(), async (sending) => {
    sent.push(sending.operationId);
    return { status: "saved", revision: "server-1" };
  });

  await engine.synchronize();

  expect(sent).toEqual([]);
  expect(engine.state).toMatchObject({
    status: "save_error",
    pendingCount: 1,
    failedOperations: [{ operationId: "unreadable", path: "unreadable.bin" }],
  });
});

test("reports a save error on start when a queued upload's bytes cannot be read", async () => {
  database = await openSlateDatabase(databaseName);
  await queueUploadWithoutBytes();
  const engine = engineFor(new MemoryVault(), async () => ({
    status: "saved",
    revision: "server-1",
  }));

  await engine.initializeLocal();

  expect(engine.state).toMatchObject({ status: "save_error", pendingCount: 1 });
});

/** A folder's Trash, queued behind an edit inside the folder that the server has since confirmed. */
function folderTrashAfterConfirmedEdit(): LocalPendingOperationRecord<Uint8Array> {
  const synced = { synced: true, onlineOnly: false, lastAccessed: 1 } as const;
  const edited = new TextEncoder().encode("edited\n");
  return {
    operationId: "trash",
    path: "folder",
    baseRevision: "server:folder",
    content: "",
    createdAt: 1,
    trash: {
      actor: "user",
      client: "slate-web",
      roots: [{ path: "folder", baseRevision: "server:folder" }],
      items: [
        {
          path: "folder",
          baseRevision: "server:folder",
          content: new Uint8Array(),
          replica: {
            path: "folder",
            kind: "other",
            revision: "server:folder",
            size: 0,
            entryType: "directory",
            ...synced,
          },
        },
        {
          path: "folder/note.md",
          baseRevision: "server-1",
          pendingOperationId: "edit",
          confirmed: { revision: "server-2", content: edited },
          content: edited,
          replica: {
            path: "folder/note.md",
            kind: "text",
            revision: "server-1",
            size: 4,
            entryType: "file",
            ...synced,
          },
        },
      ],
    },
  };
}

test("reports a save error for a queued folder Trash whose bytes cannot be read", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put(
    "pendingOperations",
    mapOperationBytes(folderTrashAfterConfirmedEdit(), () => ({
      byteSnapshotId: "never-stored" as ByteSnapshotId,
      byteLength: 1,
    })),
  );
  const sent: string[] = [];
  const engine = engineFor(new MemoryVault(), async (sending) => {
    sent.push(sending.operationId);
    return { status: "saved", revision: "" };
  });

  await engine.synchronize();

  expect(sent).toEqual([]);
  expect(engine.state).toMatchObject({
    status: "save_error",
    pendingCount: 1,
    failedOperations: [{ operationId: "trash", path: "folder" }],
  });
  expect(await database.count("pendingOperations")).toBe(1);
});

test("reports full storage for a queued folder Trash and sends it once there is room", async () => {
  database = await openSlateDatabase(databaseName);
  await putPendingOperation(database, folderTrashAfterConfirmedEdit());
  const sent: string[] = [];
  const engine = engineFor(new MemoryVault(), async (sending) => {
    sent.push(sending.operationId);
    return { status: "saved", revision: "" };
  });
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<IDBObjectStore["put"]>
  ) {
    if (this.name === "pendingOperations")
      throw new DOMException("quota exceeded", "QuotaExceededError");
    return put.apply(this, args);
  });

  await engine.synchronize();

  expect(sent).toEqual([]);
  expect(engine.state).toMatchObject({
    status: "quota_error",
    pendingCount: 1,
  });
  expect(await database.count("pendingOperations")).toBe(1);
  vi.restoreAllMocks();
  await engine.synchronize();
  expect(sent).toEqual(["trash"]);
  expect(await database.count("pendingOperations")).toBe(0);
});

test("sends the current upload if another tab replaces it while checking the server", async () => {
  database = await openSlateDatabase(databaseName);
  const original = offlineUpload("a-upload", new Uint8Array([1, 2]));
  const replacement = offlineUpload("a-upload", new Uint8Array([3, 4]));
  await putPendingOperation(database, original);
  await putPendingOperation(database, {
    ...original,
    operationId: "other",
    path: "other.bin",
  });
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  const sent: number[][] = [];
  const engine = new SyncEngine({
    database,
    vault: new MemoryVault(),
    transport: {
      listEntries: async () => [],
      readEntry: async () => new Uint8Array(),
      serverAnswers: () => {
        checking.resolve();
        return release.promise;
      },
      save: async (op) => {
        if (op.operationId === "a-upload" && op.upload)
          sent.push([...op.upload.content]);
        return { status: "saved", revision: "server" };
      },
    },
    readPersistence: async () => true,
  });
  const syncing = engine.synchronize();
  await checking.promise;
  await putPendingOperation(database, replacement);
  release.resolve(true);
  await syncing;
  await engine.synchronize();
  expect(sent).toEqual([[3, 4]]);
});

test("sends nothing when sync stops while a queued upload's bytes are read", async () => {
  database = await openSlateDatabase(databaseName);
  await putPendingOperation(
    database,
    offlineUpload("stopping", new Uint8Array([1, 2, 3])),
  );
  const sent: string[] = [];
  const engine = engineFor(new MemoryVault(), async (sending) => {
    sent.push(sending.operationId);
    return { status: "saved", revision: "server-1" };
  });
  let stopping: Promise<void> | undefined;
  const get = IDBObjectStore.prototype.get;
  vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<IDBObjectStore["get"]>
  ) {
    if (this.name === "fileContents") stopping ??= engine.stop();
    return get.apply(this, args);
  });

  await engine.synchronize();
  await stopping;

  expect(stopping).toBeDefined();
  expect(sent).toEqual([]);
  expect(await database.count("pendingOperations")).toBe(1);
});

/** Queues work that can be cancelled until its request starts: Trash of kept.bin, or a copy of it. */
async function queueCancellable(
  engine: SyncEngine,
  kind: "Trash" | "copy",
): Promise<void> {
  const bytes = new Uint8Array([4, 5, 6]);
  const replica = {
    path: "kept.bin",
    kind: "binary" as const,
    revision: "server-1",
    size: bytes.byteLength,
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
    entryType: "file" as const,
  };
  await database?.put("replica", replica);
  await engine.enqueue(
    kind === "Trash"
      ? {
          operationId: "queued",
          path: "kept.bin",
          baseRevision: "server-1",
          content: "",
          trash: {
            actor: "user",
            client: "slate-web",
            items: [
              {
                path: "kept.bin",
                baseRevision: "server-1",
                content: bytes,
                replica,
              },
            ],
          },
        }
      : {
          operationId: "queued",
          path: "kept copy.bin",
          baseRevision: "local-upload:queued",
          content: "",
          upload: {
            actor: "user",
            client: "slate-web",
            copy: "single",
            copyItems: [
              { sourcePath: "kept.bin", destinationPath: "kept copy.bin" },
            ],
            content: bytes,
            mediaType: "application/octet-stream",
            files: [
              {
                path: "kept copy.bin",
                content: bytes,
                mediaType: "application/octet-stream",
              },
            ],
          },
        },
  );
}

function cancelQueued(
  engine: SyncEngine,
  kind: "Trash" | "copy",
): Promise<boolean> {
  return kind === "Trash"
    ? engine.cancelTrash("queued")
    : engine.cancelCopy("queued");
}

test.each(["Trash", "copy"] as const)(
  "keeps a %s cancellable when the server did not answer before sending",
  async (kind) => {
    database = await openSlateDatabase(databaseName);
    const sent: string[] = [];
    const engine = new SyncEngine({
      database,
      vault: new MemoryVault(),
      transport: {
        listEntries: async () => [],
        readEntry: async () => new Uint8Array(),
        save: async (sending) => {
          sent.push(sending.operationId);
          return { status: "saved", revision: "server-2" };
        },
        serverAnswers: async () => false,
      },
      readPersistence: async () => true,
    });
    await queueCancellable(engine, kind);

    await engine.synchronize();

    expect(sent).toEqual([]);
    expect(await cancelQueued(engine, kind)).toBe(true);
  },
);

test.each(["Trash", "copy"] as const)(
  "keeps a %s cancellable when sync is interrupted as its request is about to start",
  async (kind) => {
    database = await openSlateDatabase(databaseName);
    const sent: string[] = [];
    const engine = engineFor(new MemoryVault(), async (sending) => {
      sent.push(sending.operationId);
      return { status: "saved", revision: "server-2" };
    });
    await queueCancellable(engine, kind);
    let interrupting: Promise<void> | undefined;
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["put"]>
    ) {
      // The one record a run writes before this request notes that it starts.
      if (this.name === "pendingOperations")
        interrupting ??= engine.interruptSynchronization();
      return put.apply(this, args);
    });

    await engine.synchronize();
    await interrupting;
    vi.restoreAllMocks();

    expect(interrupting).toBeDefined();
    expect(sent).toEqual([]);
    expect(engine.state.pendingCopy?.operationId).toBe(
      kind === "copy" ? "queued" : undefined,
    );
    expect(await cancelQueued(engine, kind)).toBe(true);
  },
);

test("reports an upload another tab sent as saved after its bytes are released", async () => {
  database = await openSlateDatabase(databaseName);
  await putPendingOperation(database, {
    ...offlineUpload("shared", new Uint8Array([7, 8, 9])),
    upload: {
      actor: "user",
      client: "slate-web",
      content: new Uint8Array([7, 8, 9]),
      mediaType: "application/octet-stream",
      offlineRequest: {
        operationId: "shared",
        actor: "user",
        client: "slate-web",
        path: "shared.bin",
      },
    },
  });
  const sent: string[] = [];
  let releaseSend!: () => void;
  const sending = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  const sender = engineFor(new MemoryVault(), async (operation) => {
    sent.push(operation.operationId);
    await sending;
    return { status: "saved", revision: "server-1" };
  });
  const waiter = engineFor(new MemoryVault(), async (operation) => {
    sent.push(operation.operationId);
    return { status: "saved", revision: "server-1" };
  });

  const senderPass = sender.synchronize();
  await vi.waitFor(() => expect(sent).toEqual(["shared"]));
  const waited = waiter.synchronizeOperation("shared");
  releaseSend();
  await senderPass;

  expect(await waited).toMatchObject({
    status: "saved",
    operationId: "shared",
    revision: "server-1",
  });
  expect(sent).toEqual(["shared"]);
  expect(await database.count("byteSnapshots")).toBe(0);
});

const audit = { actor: "user", client: "slate-web" };
const photo = new Uint8Array([255, 0, 8, 17]);

/** A device with the network off, and the server it reaches once `online` is set. */
function offlineDevice(vault: LocalVault = new MemoryVault()) {
  if (!database) throw new Error("database unavailable");
  vi.stubGlobal("navigator", { onLine: false });
  const server = new Map<string, Uint8Array>();
  const sent: HydratedPendingOperation[] = [];
  const deliveries: string[] = [];
  /** What the server answers for an operation instead of accepting it. */
  const answers = new Map<string, SaveResult>();
  const network = { online: false };
  const unreachable = () => new NetworkError(new TypeError("offline"));
  const engine = new SyncEngine({
    database,
    vault,
    transport: {
      listEntries: async () => {
        if (!network.online) throw unreachable();
        return [...server].map(([path, bytes]) => ({
          path,
          kind: "binary" as const,
          revision: `server:${path}`,
          size: bytes.byteLength,
          entryType: "file" as const,
          mediaType: "application/octet-stream",
        }));
      },
      readEntry: async (entry) => server.get(entry.path) ?? new Uint8Array(),
      save: async (operation) => {
        if (!network.online) return { status: "failed", kind: "network" };
        const answer = answers.get(operation.operationId);
        if (answer) return answer;
        sent.push(operation);
        deliveries.push(operation.operationId);
        if (operation.serverRequest) throw new Error("unexpected request");
        if (operation.trash) {
          for (const item of operation.trash.items) server.delete(item.path);
          return { status: "saved", revision: "" };
        }
        const files = operation.upload?.files ?? [];
        for (const file of files) server.set(file.path, file.content);
        return {
          status: "saved",
          revision: `server:${operation.path}`,
          uploadedEntries: files.map((file) => ({
            path: file.path,
            revision: `server:${file.path}`,
          })),
        };
      },
    },
    readPersistence: async () => true,
  });
  const remote = {
    uploadFiles: async () => {
      throw unreachable();
    },
    previewMove: async (request: Parameters<BrowserApi["previewMove"]>[0]) => {
      if (!network.online) throw unreachable();
      return {
        confirmationId: "server-move",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        sourcePath: request.sourcePath,
        destinationPath: request.destinationPath,
        files: [],
        totalOccurrences: 0,
      };
    },
    moveEntry: async (request: Parameters<BrowserApi["moveEntry"]>[0]) => {
      if (!network.online) throw unreachable();
      deliveries.push(request.operationId);
      const bytes = server.get(request.sourcePath);
      if (bytes) server.set(request.destinationPath, bytes);
      server.delete(request.sourcePath);
      return {
        operationId: request.operationId,
        kind: "move",
        path: request.destinationPath,
        revision: `server:${request.destinationPath}`,
        replayed: false,
        warnings: [],
      };
    },
  } as unknown as BrowserApi;
  const api = createOfflineApi(
    remote,
    database,
    vault,
    engine,
    new DraftQueue({ database }),
  );
  const reconnect = async () => {
    network.online = true;
    await engine.synchronize();
  };
  return {
    api,
    engine,
    vault,
    server,
    sent,
    deliveries,
    answers,
    network,
    reconnect,
  };
}

/** The bytes each sent operation carried, file by file. */
function sentFiles(sent: HydratedPendingOperation[]) {
  return sent.map((operation) => ({
    operationId: operation.operationId,
    files: operation.serverRequest
      ? []
      : operation.trash
        ? operation.trash.items.map((item) => [...item.content])
        : (operation.upload?.files ?? []).map((file) => [...file.content]),
  }));
}

async function uploadPhoto(api: BrowserApi): Promise<void> {
  await api.uploadFiles?.({
    ...audit,
    operationId: "upload",
    parentPath: "",
    files: [new File([photo], "photo.bin")],
  });
}

async function movePhoto(api: BrowserApi): Promise<void> {
  const move = {
    ...audit,
    sourcePath: "photo.bin",
    destinationPath: "moved.bin",
  };
  const preview = await api.previewMove(move);
  await api.moveEntry({
    ...move,
    operationId: "move",
    confirmationId: preview.confirmationId,
  });
}

test("stores an unedited upload once when it is moved to Trash offline", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await uploadPhoto(device.api);

  await device.api.trashEntry({
    ...audit,
    operationId: "trash",
    path: "photo.bin",
  });

  expect(await database.count("byteSnapshots")).toBe(1);
  await device.reconnect();
  expect(sentFiles(device.sent)).toEqual([
    { operationId: "upload", files: [[255, 0, 8, 17]] },
    { operationId: "trash", files: [[255, 0, 8, 17]] },
  ]);
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("stores an unedited upload once when it is moved offline", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  await uploadPhoto(device.api);

  await movePhoto(device.api);

  expect(await database.count("byteSnapshots")).toBe(1);
  expect(await device.vault.read("moved.bin")).toEqual(photo);
  await device.reconnect();
  expect(sentFiles(device.sent)).toEqual([
    { operationId: "upload", files: [[255, 0, 8, 17]] },
  ]);
  expect(device.server.get("moved.bin")).toEqual(photo);
  expect(device.server.has("photo.bin")).toBe(false);
  expect(await device.vault.read("moved.bin")).toEqual(photo);
  expect(await database.count("byteSnapshots")).toBe(0);
});

function copyPhoto(api: BrowserApi) {
  return api.duplicateEntry({
    ...audit,
    operationId: "copy",
    sourcePath: "photo.bin",
    destinationPath: "copy.bin",
  });
}

test("opening another tab cannot restore a copy cancelled while checking its device contents", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await uploadPhoto(device.api);
  await copyPhoto(device.api);
  await device.vault.remove("copy.bin");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const read = device.vault.read.bind(device.vault);
  const opening = engineFor(device.vault, async () => ({
    status: "failed",
    kind: "network",
  }));
  vi.spyOn(device.vault, "read").mockImplementation(async (path) => {
    const content = await read(path);
    if (path === "copy.bin") {
      started.resolve();
      await release.promise;
    }
    return content;
  });
  const restoring = opening.initializeLocal();
  try {
    await started.promise;
    expect(await device.engine.cancelCopy("copy")).toBe(true);
  } finally {
    release.resolve();
    await restoring;
  }

  expect(await device.vault.read("photo.bin")).toEqual(photo);
  expect(await device.vault.read("copy.bin")).toBeUndefined();
  expect(await database.get("replica", "copy.bin")).toBeUndefined();
  expect(opening.state.pendingCopy).toBeUndefined();
  expect(opening.state.pendingCount).toBe(1);
});

test("a save in another tab finishes while startup reads the old file and keeps its contents", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await uploadNote(device.api);
  await device.vault.remove("note.md");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const read = device.vault.read.bind(device.vault);
  vi.spyOn(device.vault, "read").mockImplementationOnce(async (path) => {
    const content = await read(path);
    started.resolve();
    await release.promise;
    return content;
  });
  const opening = engineFor(device.vault, async () => ({
    status: "failed",
    kind: "network",
  }));
  const restoring = opening.initializeLocal();
  try {
    await started.promise;
    const replica = await database.get("replica", "note.md");
    if (!replica) throw new Error("missing note");
    await device.engine.enqueue({
      operationId: "edit",
      path: replica.path,
      baseRevision: replica.revision,
      content: "# newer\n",
    });
  } finally {
    release.resolve();
    await restoring;
  }

  expect(new TextDecoder().decode(await device.vault.read("note.md"))).toBe(
    "# newer\n",
  );
  expect(opening.state.pendingCount).toBe(2);
});

test.each([false, true])(
  "preserves an ambiguous legacy queue at startup (cache present: %s)",
  async (cached) => {
    database = await openSlateDatabase(databaseName);
    const device = offlineDevice();
    for (const content of ["first", "second"]) {
      await database.put("pendingOperations", {
        path: "note.md",
        operationId: content,
        baseRevision: "server",
        content,
        createdAt: 1,
      });
    }
    const before = cached
      ? new TextEncoder().encode("still usable")
      : undefined;
    if (before) await device.vault.write("note.md", before);
    await device.engine.initializeLocal();
    expect(await device.vault.read("note.md")).toEqual(before);
    expect(device.engine.state.pendingCount).toBe(2);
    if (!cached) expect(device.engine.state.status).toBe("save_error");
  },
);

test("stores an unedited upload once when it is copied offline", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await uploadPhoto(device.api);

  await copyPhoto(device.api);

  expect(await database.count("byteSnapshots")).toBe(1);
  expect(await device.vault.read("copy.bin")).toEqual(photo);
  await device.reconnect();
  expect(sentFiles(device.sent)).toEqual([
    { operationId: "upload", files: [[255, 0, 8, 17]] },
    { operationId: "copy", files: [[255, 0, 8, 17]] },
  ]);
  expect(device.server.get("copy.bin")).toEqual(photo);
  expect(await database.count("byteSnapshots")).toBe(0);
});

const note = new TextEncoder().encode("# note\n");

async function uploadNote(api: BrowserApi): Promise<void> {
  await api.uploadFiles?.({
    ...audit,
    operationId: "upload",
    parentPath: "",
    files: [new File([note], "note.md")],
  });
}

async function renameOffline(
  api: BrowserApi,
  sourcePath: string,
  destinationPath: string,
): Promise<void> {
  const move = { ...audit, sourcePath, destinationPath };
  const preview = await api.previewMove(move);
  await api.moveEntry({
    ...move,
    operationId: `move:${sourcePath}:${destinationPath}`,
    confirmationId: preview.confirmationId,
  });
}

test("stores an unedited UTF-8 text upload once when it is moved to Trash offline", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await uploadNote(device.api);

  await device.api.trashEntry({
    ...audit,
    operationId: "trash",
    path: "note.md",
  });

  expect(await database.count("byteSnapshots")).toBe(1);
  await device.reconnect();
  expect(sentFiles(device.sent)).toEqual([
    { operationId: "upload", files: [[35, 32, 110, 111, 116, 101, 10]] },
    { operationId: "trash", files: [[35, 32, 110, 111, 116, 101, 10]] },
  ]);
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("stores an unedited UTF-8 text upload once when it is moved offline", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  await uploadNote(device.api);

  await renameOffline(device.api, "note.md", "moved.md");

  expect(await database.count("byteSnapshots")).toBe(1);
  expect(await device.vault.read("moved.md")).toEqual(note);
  await device.reconnect();
  expect(device.server.get("moved.md")).toEqual(note);
  expect(device.server.has("note.md")).toBe(false);
  expect(await database.count("byteSnapshots")).toBe(0);
});

const memo = new TextEncoder().encode("memo\n");

async function uploadMemo(api: BrowserApi): Promise<void> {
  await api.uploadFiles?.({
    ...audit,
    operationId: "upload",
    parentPath: "",
    files: [new File([memo], "memo.txt")],
  });
}

function copyMemo(api: BrowserApi, sourcePath = "memo.txt") {
  return api.duplicateEntry({
    ...audit,
    operationId: "copy",
    sourcePath,
    destinationPath: "copy.txt",
  });
}

test("stores an unedited UTF-8 text upload once when it is copied offline", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await uploadMemo(device.api);

  await copyMemo(device.api);

  expect(await database.count("byteSnapshots")).toBe(1);
  expect(await device.vault.read("copy.txt")).toEqual(memo);
  await device.reconnect();
  expect(sentFiles(device.sent)).toEqual([
    { operationId: "upload", files: [[109, 101, 109, 111, 10]] },
    { operationId: "copy", files: [[109, 101, 109, 111, 10]] },
  ]);
  expect(device.server.get("copy.txt")).toEqual(memo);
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("stores an unedited UTF-8 text upload once when it is moved offline and then copied", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  await uploadMemo(device.api);
  await renameOffline(device.api, "memo.txt", "moved.txt");

  await copyMemo(device.api, "moved.txt");

  expect(await database.count("byteSnapshots")).toBe(1);
  expect(await device.vault.read("copy.txt")).toEqual(memo);
  await device.reconnect();
  expect(device.server.get("moved.txt")).toEqual(memo);
  expect(device.server.get("copy.txt")).toEqual(memo);
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("stores the edited text for a copy of a text upload edited offline", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await uploadMemo(device.api);
  const replica = await database.get("replica", "memo.txt");
  await device.engine.enqueue({
    path: "memo.txt",
    baseRevision: replica?.revision ?? "",
    content: "edit\n",
  });

  await copyMemo(device.api);

  expect(await database.count("byteSnapshots")).toBe(2);
  expect(await device.vault.read("copy.txt")).toEqual(
    new Uint8Array([101, 100, 105, 116, 10]),
  );
});

test("queues a text copy with its own bytes when the upload it follows is sent meanwhile", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await uploadMemo(device.api);
  const enqueue = device.engine.enqueue.bind(device.engine);
  let sentMeanwhile = false;
  vi.spyOn(device.engine, "enqueue").mockImplementation((async (
    input: EnqueueOperation,
  ) => {
    if (!sentMeanwhile && "upload" in input && input.upload?.copy) {
      sentMeanwhile = true;
      // The upload is sent, and its bytes released, after the copy read its record.
      await device.reconnect();
      device.network.online = false;
    }
    return enqueue(input);
  }) as SyncEngine["enqueue"]);

  expect(await copyMemo(device.api)).toMatchObject({ queued: true });

  expect(sentMeanwhile).toBe(true);
  expect(await device.vault.read("copy.txt")).toEqual(memo);
  await device.reconnect();
  expect(sentFiles(device.sent)).toEqual([
    { operationId: "upload", files: [[109, 101, 109, 111, 10]] },
    { operationId: "copy", files: [[109, 101, 109, 111, 10]] },
  ]);
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("stores an upload once when it is moved offline and then moved to Trash", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  await uploadPhoto(device.api);
  await movePhoto(device.api);

  await device.api.trashEntry({
    ...audit,
    operationId: "trash",
    path: "moved.bin",
  });

  expect(await database.count("byteSnapshots")).toBe(1);
  await device.reconnect();
  expect(sentFiles(device.sent)).toEqual([
    { operationId: "upload", files: [[255, 0, 8, 17]] },
    { operationId: "trash", files: [[255, 0, 8, 17]] },
  ]);
  expect(device.server.size).toBe(0);
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("stores an upload once when it is moved offline and then copied", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  await uploadPhoto(device.api);
  await movePhoto(device.api);

  await device.api.duplicateEntry({
    ...audit,
    operationId: "copy",
    sourcePath: "moved.bin",
    destinationPath: "copy.bin",
  });

  expect(await database.count("byteSnapshots")).toBe(1);
  expect(await device.vault.read("copy.bin")).toEqual(photo);
  await device.reconnect();
  expect(sentFiles(device.sent)).toEqual([
    { operationId: "upload", files: [[255, 0, 8, 17]] },
    { operationId: "copy", files: [[255, 0, 8, 17]] },
  ]);
  expect(device.server.get("copy.bin")).toEqual(photo);
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("stores an upload once when it is moved offline twice", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  await uploadPhoto(device.api);
  await movePhoto(device.api);

  await renameOffline(device.api, "moved.bin", "final.bin");

  expect(await database.count("byteSnapshots")).toBe(1);
  expect(await device.vault.read("final.bin")).toEqual(photo);
  await device.reconnect();
  expect(device.server.get("final.bin")).toEqual(photo);
  expect(await database.count("byteSnapshots")).toBe(0);
});

/** The bytes a queued Trash holds for each of its entries. */
async function queuedTrashFiles(operationId: string) {
  const stored = await database?.get("pendingOperations", operationId);
  if (!database || !stored || stored.serverRequest)
    throw new Error("expected a queued Trash");
  const queued = await hydratePendingOperation(
    database.transaction("fileContents").store,
    stored,
  );
  return Object.fromEntries(
    (queued.trash?.items ?? []).map((item) => [item.path, [...item.content]]),
  );
}

test.each([
  ["in the same millisecond as", 0],
  ["after", 1],
])(
  "moves a file edited %s its offline move to Trash with the edited bytes",
  async (_when, elapsed) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    const device = offlineDevice();
    await uploadNote(device.api);
    vi.setSystemTime(2_000);
    await renameOffline(device.api, "note.md", "moved.md");
    vi.setSystemTime(2_000 + elapsed);
    await device.engine.enqueue({
      operationId: "edit",
      path: "moved.md",
      baseRevision: (await database.get("replica", "moved.md"))?.revision ?? "",
      content: "edited\n",
    });

    await device.api.trashEntry({
      ...audit,
      operationId: "trash",
      path: "moved.md",
    });

    expect(await queuedTrashFiles("trash")).toEqual({
      "moved.md": [101, 100, 105, 116, 101, 100, 10],
    });
  },
);

/** Device clocks under which timestamps do not say what was written last. */
const misleadingClocks = [
  ["two offline moves and the edit share one clock value", 2, 2_000],
  ["the device clock moved back before the edit", 1, 1_500],
] as const;

/** Uploads a note, renames it `renames` times at one clock value, then edits it with the clock at `editAt`. */
async function editAfterRenames(
  device: ReturnType<typeof offlineDevice>,
  renames: number,
  editAt: number,
): Promise<string> {
  vi.setSystemTime(1_000);
  await uploadNote(device.api);
  vi.setSystemTime(2_000);
  let path = "note.md";
  for (let index = 0; index < renames; index += 1) {
    await renameOffline(device.api, path, `renamed-${index}.md`);
    path = `renamed-${index}.md`;
  }
  vi.setSystemTime(editAt);
  await device.engine.enqueue({
    operationId: "edit",
    path,
    baseRevision: (await database?.get("replica", path))?.revision ?? "",
    content: "edited\n",
  });
  return path;
}

test.each(misleadingClocks)(
  "moves a file offline with its edited bytes when %s",
  async (_case, renames, editAt) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    const device = offlineDevice();
    const path = await editAfterRenames(device, renames, editAt);

    await renameOffline(device.api, path, "final.md");

    expect(new TextDecoder().decode(await device.vault.read("final.md"))).toBe(
      "edited\n",
    );
  },
);

test.each(misleadingClocks)(
  "moves a file to Trash with its edited bytes when %s",
  async (_case, renames, editAt) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    const device = offlineDevice();
    const path = await editAfterRenames(device, renames, editAt);

    await device.api.trashEntry({ ...audit, operationId: "trash", path });

    expect(await queuedTrashFiles("trash")).toEqual({
      [path]: [101, 100, 105, 116, 101, 100, 10],
    });
  },
);

test.each(misleadingClocks)(
  "sends Trash for the revision its file's edit got when %s",
  async (_case, renames, editAt) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    const device = offlineDevice();
    const path = await editAfterRenames(device, renames, editAt);
    device.answers.set("edit", { status: "saved", revision: "server:edited" });
    await device.api.trashEntry({ ...audit, operationId: "trash", path });

    await device.reconnect();

    const trash = device.sent.find(
      (operation) => operation.operationId === "trash",
    );
    expect(
      trash?.trash?.items.map(
        (item) => item.confirmed?.revision ?? item.baseRevision,
      ),
    ).toEqual(["server:edited"]);
  },
);

/** Leaves queued writes and offline moves as a version that kept no write order stored them. */
async function storeWithoutWriteOrder(): Promise<void> {
  if (!database) throw new Error("database unavailable");
  for (const operation of await database.getAll("pendingOperations")) {
    if (operation.serverRequest) continue;
    const { deviceWriteOrder: _order, ...stored } = operation;
    await database.put("pendingOperations", stored);
  }
  for (const intent of await database.getAll("moveIntents")) {
    const { deviceWriteOrder: _order, ...stored } = intent;
    await database.put("moveIntents", stored);
  }
}

function interruptPendingWrite(operationId: string) {
  const original = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<IDBObjectStore["put"]>
  ) {
    if (
      this.name === "pendingOperations" &&
      args[0].operationId === operationId
    )
      throw new Error("interrupted");
    return original.apply(this, args);
  });
}

test.each(["legacy pending records", "an interrupted edit"])(
  "moves the edited upload to Trash with %s",
  async (stage) => {
    database = await openSlateDatabase(databaseName);
    const device = offlineDevice();
    await uploadNote(device.api);
    const edit = {
      operationId: "edit",
      path: "note.md",
      baseRevision: (await database.get("replica", "note.md"))?.revision ?? "",
      content: "edited\n",
    };
    if (stage === "legacy pending records") {
      await device.engine.enqueue(edit);
      await storeWithoutWriteOrder();
    } else {
      const stop = interruptPendingWrite("edit");
      await expect(device.engine.enqueue(edit)).rejects.toThrow("interrupted");
      stop.mockRestore();
    }
    device.engine.stop();
    const restarted = offlineDevice();
    await restarted.engine.initializeLocal();
    await restarted.engine.initializeLocal();
    restarted.answers.set("edit", {
      status: "saved",
      revision: "server:edited",
    });
    await restarted.api.trashEntry({
      ...audit,
      operationId: "trash",
      path: "note.md",
    });
    expect(await queuedTrashFiles("trash")).toEqual({
      "note.md": [101, 100, 105, 116, 101, 100, 10],
    });
    await restarted.reconnect();
    const trash = restarted.sent.find((operation) => operation.trash);
    expect(trash?.trash?.items[0].confirmed?.revision).toBe("server:edited");
  },
);

test("applies unfinished edits once after another tab's queued edit, in their dependency order", async () => {
  database = await openSlateDatabase(databaseName);
  const first = offlineDevice();
  await uploadNote(first.api);
  const baseRevision =
    (await database.get("replica", "note.md"))?.revision ?? "";
  const common = { path: "note.md", baseRevision, createdAt: 10 };
  const base = { ...common, operationId: "z-base", content: "base" };
  await registerPendingMutationClaim(database, base);
  const last = {
    ...common,
    operationId: "a-last",
    baseRevision: "local-create:z-base:note.md",
    content: "last",
  };
  await registerPendingMutationClaim(database, last);
  await first.engine.enqueue({
    ...common,
    operationId: "other-tab",
    content: "other",
    createdAt: 11,
  });
  first.engine.stop();
  const restarted = offlineDevice();
  const stop = interruptPendingWrite(last.operationId);
  await expect(restarted.engine.initializeLocal()).rejects.toThrow(
    "interrupted",
  );
  stop.mockRestore();
  await restarted.engine.initializeLocal();
  await registerPendingMutationClaim(database, base);
  await restarted.engine.initializeLocal();
  expect(new TextDecoder().decode(await restarted.vault.read("note.md"))).toBe(
    "last",
  );
  expect(await restarted.api.readFile("note.md")).toMatchObject({
    content: "last",
  });
  await restarted.api.trashEntry({
    ...audit,
    operationId: "trash",
    path: "note.md",
  });
  expect(await queuedTrashFiles("trash")).toEqual({
    "note.md": [108, 97, 115, 116],
  });
  await restarted.reconnect();
  expect(restarted.sent.map((operation) => operation.operationId)).toEqual([
    "upload",
    "other-tab",
    "z-base",
    "a-last",
    "trash",
  ]);
});

test.each(misleadingClocks)(
  "moves a file offline with its edited bytes when no write order was stored and %s",
  async (_case, renames, editAt) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    const device = offlineDevice();
    const path = await editAfterRenames(device, renames, editAt);
    await storeWithoutWriteOrder();

    await renameOffline(device.api, path, "final.md");

    expect(new TextDecoder().decode(await device.vault.read("final.md"))).toBe(
      "edited\n",
    );
  },
);

test.each(misleadingClocks)(
  "follows the edit based on the legacy move when %s",
  async (_case, renames, editAt) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    const device = offlineDevice();
    const path = await editAfterRenames(device, renames, editAt);
    await storeWithoutWriteOrder();
    device.answers.set("edit", { status: "saved", revision: "server:edited" });

    await device.api.trashEntry({ ...audit, operationId: "trash", path });
    await device.reconnect();

    const trash = device.sent.find((operation) => operation.trash);
    expect(trash?.trash?.items[0].confirmed?.revision).toBe("server:edited");
  },
);

test("refuses Trash for independent legacy edits based on the same upload", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await uploadNote(device.api);
  const baseRevision =
    (await database.get("replica", "note.md"))?.revision ?? "";
  for (const operationId of ["edit A", "edit B"])
    await device.engine.enqueue({
      operationId,
      content: operationId,
      path: "note.md",
      baseRevision,
    });
  await storeWithoutWriteOrder();

  await expect(
    device.api.trashEntry({ ...audit, operationId: "trash", path: "note.md" }),
  ).rejects.toThrow("trash_blocked_by_unsynced_work");
  expect(await database.get("pendingOperations", "trash")).toBeUndefined();
});

test("moves a file to Trash with an edit queued after records stored without a write order", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  await uploadNote(device.api);
  await renameOffline(device.api, "note.md", "renamed.md");
  await storeWithoutWriteOrder();
  await device.engine.enqueue({
    operationId: "edit",
    path: "renamed.md",
    baseRevision: (await database.get("replica", "renamed.md"))?.revision ?? "",
    content: "edited\n",
  });
  device.answers.set("edit", { status: "saved", revision: "server:edited" });

  await device.api.trashEntry({
    ...audit,
    operationId: "trash",
    path: "renamed.md",
  });

  expect(await queuedTrashFiles("trash")).toEqual({
    "renamed.md": [101, 100, 105, 116, 101, 100, 10],
  });
  await device.reconnect();
  expect(
    device.sent
      .find((operation) => operation.operationId === "trash")
      ?.trash?.items.map(
        (item) => item.confirmed?.revision ?? item.baseRevision,
      ),
  ).toEqual(["server:edited"]);
});

test("copies a file from the server as text after an offline move when its bytes are text", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  const json = new TextEncoder().encode('{"a":1}\n');
  await database.put("replica", {
    path: "data.json",
    kind: "other",
    revision: "server:data.json",
    size: json.byteLength,
    mediaType: "application/json",
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
    entryType: "file",
  });
  await device.vault.write("data.json", json);
  await renameOffline(device.api, "data.json", "moved.json");

  await device.api.duplicateEntry({
    ...audit,
    operationId: "copy",
    sourcePath: "moved.json",
    destinationPath: "copy.json",
  });

  expect(await device.api.readFile("copy.json")).toMatchObject({
    kind: "text",
    content: '{"a":1}\n',
  });
});

test("copies a file offline with the bytes the last of several offline moves put at its path", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  for (const [path, bytes] of [
    ["x.bin", new Uint8Array([1])],
    ["y.bin", new Uint8Array([2])],
  ] as const) {
    await database.put("replica", {
      path,
      kind: "binary",
      revision: `server:${path}`,
      size: bytes.byteLength,
      mediaType: "application/octet-stream",
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
      entryType: "file",
    });
    await device.vault.write(path, bytes);
  }
  await renameOffline(device.api, "x.bin", "p.bin");
  await renameOffline(device.api, "p.bin", "q.bin");
  await renameOffline(device.api, "y.bin", "p.bin");

  await device.api.duplicateEntry({
    ...audit,
    operationId: "copy",
    sourcePath: "p.bin",
    destinationPath: "copy.bin",
  });

  expect(await device.vault.read("copy.bin")).toEqual(new Uint8Array([2]));
});

test("moves a file to Trash with the bytes the device holds once the server confirmed an edit its offline move waited for", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  const synced = { synced: true, onlineOnly: false, lastAccessed: 1 } as const;
  await database.put("replica", {
    path: "folder",
    kind: "other",
    revision: "server:folder",
    size: 0,
    entryType: "directory",
    ...synced,
  });
  for (const path of ["folder/a.md", "folder/b.md"]) {
    await database.put("replica", {
      path,
      kind: "text",
      revision: `server:${path}`,
      size: 4,
      textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
      entryType: "file",
      ...synced,
    });
    await device.vault.write(path, new TextEncoder().encode("old\n"));
    await device.engine.enqueue({
      operationId: `edit:${path}`,
      path,
      baseRevision: `server:${path}`,
      content: "edited\n",
    });
  }
  await renameOffline(device.api, "folder", "moved");
  // The server rewrites the first edit; the second one does not reach it, so the move keeps waiting.
  device.answers.set("edit:folder/a.md", {
    status: "saved",
    revision: "server:a2",
    content: "rewritten by the server\n",
  });
  device.answers.set("edit:folder/b.md", { status: "failed", kind: "network" });
  await device.reconnect();
  device.network.online = false;

  await device.api.trashEntry({
    ...audit,
    operationId: "trash",
    path: "moved/a.md",
  });

  expect(await queuedTrashFiles("trash")).toEqual({
    "moved/a.md": [101, 100, 105, 116, 101, 100, 10],
  });
});

/** Uploads `f/a.bin` and `f/b.bin`, renames `f` to `g`, and lets only `a.bin` reach the server, so the move keeps waiting. */
async function confirmOneOfTwoMovedUploads(
  device: ReturnType<typeof offlineDevice>,
): Promise<void> {
  if (!database) throw new Error("database unavailable");
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  await database.put("replica", {
    path: "f",
    kind: "other",
    revision: "server:f",
    size: 0,
    entryType: "directory",
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
  });
  for (const [name, bytes] of [
    ["a.bin", new Uint8Array([1, 2, 3, 4])],
    ["b.bin", photo],
  ] as const)
    await device.api.uploadFiles?.({
      ...audit,
      operationId: `upload:${name}`,
      parentPath: "f",
      files: [new File([bytes], name)],
    });
  await renameOffline(device.api, "f", "g");
  device.answers.set("upload:b.bin", { status: "failed", kind: "network" });
  await device.reconnect();
  device.network.online = false;
}

test("stores an unedited upload once when it is moved to Trash after the server confirmed another file its folder's offline move waited for", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await confirmOneOfTwoMovedUploads(device);
  const storedBefore = await database.count("byteSnapshots");

  await device.api.trashEntry({
    ...audit,
    operationId: "trash",
    path: "g/b.bin",
  });

  expect(await queuedTrashFiles("trash")).toEqual({
    "g/b.bin": [255, 0, 8, 17],
  });
  expect(await database.count("byteSnapshots")).toBe(storedBefore);
});

test("uses the current device bytes when another file in a moved folder was confirmed", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await confirmOneOfTwoMovedUploads(device);
  await device.vault.write("g/b.bin", new Uint8Array([7, 8, 9, 0]));

  await device.api.trashEntry({
    ...audit,
    operationId: "trash",
    path: "g/b.bin",
  });

  expect(await queuedTrashFiles("trash")).toEqual({ "g/b.bin": [7, 8, 9, 0] });
});

test("replays an in-flight move from a previous version before delivering its unsent queue", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  const other = new Uint8Array([1, 2, 3]);
  device.server.set("other.bin", other);
  device.network.online = true;
  await device.engine.initialize();
  device.network.online = false;
  await uploadPhoto(device.api);
  await renameOffline(device.api, "other.bin", "renamed.bin");
  const id = "move:other.bin:renamed.bin";
  const move = await database.get("moveIntents", id);
  if (!move) throw new Error("move not queued");
  await database.put("moveIntents", {
    ...move,
    confirmationId: "server-move",
    status: "moving",
  });

  await device.reconnect();

  expect(device.deliveries).toEqual([id, "upload"]);
  expect(device.server.get("renamed.bin")).toEqual(other);
  expect(device.server.get("photo.bin")).toEqual(photo);
  expect(device.engine.state.status).toBe("synced");
});

test.each(["current", "legacy"])(
  "delivers interleaved uploads and moves in one connection with a %s queue",
  async (version) => {
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    const device = offlineDevice();
    const expected = [];
    for (const path of ["a", "b", "c", "d", "e", "f"]) {
      await device.api.uploadFiles?.({
        ...audit,
        operationId: path,
        parentPath: "",
        files: [new File([path], path)],
      });
      await renameOffline(device.api, path, `${path}.bin`);
      expected.push(path, `move:${path}:${path}.bin`);
    }
    if (version === "legacy") await storeWithoutWriteOrder();

    await device.reconnect();

    expect(device.deliveries).toEqual(expected);
    expect(device.engine.state.status).toBe("synced");
  },
);

test.each(["current", "legacy"])(
  "sends an upload before reusing its path across two moves with a %s queue",
  async (version) => {
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    const device = offlineDevice();
    const other = new Uint8Array([1, 2, 3]);
    device.server.set("other.bin", other);
    device.network.online = true;
    await device.engine.initialize();
    device.network.online = false;

    await uploadPhoto(device.api);
    await movePhoto(device.api);
    await renameOffline(device.api, "other.bin", "photo.bin");
    if (version === "legacy") await storeWithoutWriteOrder();

    await device.reconnect();

    expect(device.server.get("photo.bin")).toEqual(other);
    expect(device.server.get("moved.bin")).toEqual(photo);
    expect(device.engine.state.status).toBe("synced");
  },
);

test("stores a file once when it is moved offline and records stored without a write order hold the bytes on the device", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const other = new Uint8Array([1, 2, 3]);
  await database.put("replica", {
    path: "other.bin",
    kind: "binary",
    revision: "server:other.bin",
    size: other.byteLength,
    mediaType: "application/octet-stream",
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
    entryType: "file",
  });
  const device = offlineDevice();
  await device.vault.write("other.bin", other);
  await uploadPhoto(device.api);
  await movePhoto(device.api);
  await renameOffline(device.api, "other.bin", "photo.bin");
  await storeWithoutWriteOrder();
  const storedBefore = await database.count("byteSnapshots");

  await renameOffline(device.api, "photo.bin", "final.bin");

  expect(await device.vault.read("final.bin")).toEqual(other);
  expect(await database.count("byteSnapshots")).toBe(storedBefore);
});

test("moves a file whose links an offline move rewrote to Trash with the rewritten bytes", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: true });
  const target = new TextEncoder().encode("target\n");
  await database.put("replica", {
    path: "b.md",
    kind: "text",
    revision: "server:b.md",
    size: target.byteLength,
    textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
    entryType: "file",
  });
  const device = offlineDevice();
  await device.vault.write("b.md", target);
  await device.api.uploadFiles?.({
    ...audit,
    operationId: "upload",
    parentPath: "",
    files: [new File(["[b](b.md)\n"], "a.md")],
  });
  await renameOffline(device.api, "b.md", "c.md");

  await device.api.trashEntry({
    ...audit,
    operationId: "trash",
    path: "a.md",
  });

  expect(
    new TextDecoder().decode(
      new Uint8Array((await queuedTrashFiles("trash"))["a.md"]),
    ),
  ).toBe("[b](c.md)\n");
});

/** Files whose device copy no longer matches the bytes their upload stored. */
const changedOnDevice = [
  [
    "edited after the upload",
    async (device: ReturnType<typeof offlineDevice>) => {
      await device.engine.enqueue({
        ...offlineUpload("upload", photo),
        path: "photo.bin",
        upload: {
          ...audit,
          content: photo,
          mediaType: "application/octet-stream",
          files: [
            {
              path: "photo.bin",
              content: photo,
              mediaType: "application/octet-stream",
            },
          ],
        },
      });
      await device.engine.enqueue({
        operationId: "edit",
        path: "photo.bin",
        baseRevision:
          (await database?.get("replica", "photo.bin"))?.revision ?? "",
        content: "edited\n",
      });
    },
    [...new TextEncoder().encode("edited\n")],
  ],
  [
    "converted to UTF-8 when uploaded",
    async (device: ReturnType<typeof offlineDevice>) => {
      await device.api.uploadFiles?.({
        ...audit,
        operationId: "upload",
        parentPath: "",
        files: [
          new File(
            [new Uint8Array([0xef, 0xbb, 0xbf, 104, 105, 10])],
            "photo.bin",
          ),
        ],
      });
    },
    [104, 105, 10],
  ],
  [
    "stored as text whose format does not mention its BOM",
    async (device: ReturnType<typeof offlineDevice>) => {
      const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 104, 105, 10]);
      const file = {
        content: bytes,
        mediaType: "text/plain",
        textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
      } as const;
      await device.engine.enqueue({
        ...offlineUpload("upload", bytes),
        path: "photo.bin",
        upload: { ...audit, ...file, files: [{ path: "photo.bin", ...file }] },
      });
    },
    [104, 105, 10],
  ],
] as const;

test.each(changedOnDevice)(
  "moves a file %s to Trash with the bytes the device holds",
  async (_case, prepare, held) => {
    database = await openSlateDatabase(databaseName);
    const device = offlineDevice();
    await prepare(device);

    await device.api.trashEntry({
      ...audit,
      operationId: "trash",
      path: "photo.bin",
    });

    await device.reconnect();
    expect(
      sentFiles(device.sent).find(
        (operation) => operation.operationId === "trash",
      ),
    ).toEqual({ operationId: "trash", files: [held] });
    expect(await database.count("byteSnapshots")).toBe(0);
  },
);

test.each(changedOnDevice)(
  "moves a file %s offline with the bytes the device holds",
  async (_case, prepare, held) => {
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    const device = offlineDevice();
    await prepare(device);

    await movePhoto(device.api);

    expect([...((await device.vault.read("moved.bin")) ?? [])]).toEqual(held);
  },
);

test.each(changedOnDevice)(
  "copies a file %s offline with the bytes the device holds",
  async (_case, prepare, held) => {
    database = await openSlateDatabase(databaseName);
    const device = offlineDevice();
    await prepare(device);

    await copyPhoto(device.api);

    expect([...((await device.vault.read("copy.bin")) ?? [])]).toEqual(held);
  },
);

test("copies a file offline with the bytes an earlier offline move put at its path", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const other = new Uint8Array([1, 2, 3]);
  await database.put("replica", {
    path: "other.bin",
    kind: "binary",
    revision: "server:other.bin",
    size: other.byteLength,
    mediaType: "application/octet-stream",
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
    entryType: "file",
  });
  const device = offlineDevice();
  await device.vault.write("other.bin", other);
  await uploadPhoto(device.api);
  await movePhoto(device.api);
  const move = {
    ...audit,
    sourcePath: "other.bin",
    destinationPath: "photo.bin",
  };
  const preview = await device.api.previewMove(move);
  await device.api.moveEntry({
    ...move,
    operationId: "move:photo.bin",
    confirmationId: preview.confirmationId,
  });

  await copyPhoto(device.api);

  expect(await device.vault.read("copy.bin")).toEqual(other);
});

test("queues a copy with the device's bytes when the upload it follows is sent meanwhile", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await uploadPhoto(device.api);
  const enqueue = device.engine.enqueue.bind(device.engine);
  let sentMeanwhile = false;
  vi.spyOn(device.engine, "enqueue").mockImplementation((async (
    input: EnqueueOperation,
  ) => {
    if (!sentMeanwhile && "upload" in input && input.upload?.copy) {
      sentMeanwhile = true;
      // The upload is sent, and its bytes released, after the copy read its record.
      await device.reconnect();
      device.network.online = false;
    }
    return enqueue(input);
  }) as SyncEngine["enqueue"]);

  expect(await copyPhoto(device.api)).toMatchObject({ queued: true });

  expect(sentMeanwhile).toBe(true);
  expect(await device.vault.read("copy.bin")).toEqual(photo);
  await device.reconnect();
  expect(sentFiles(device.sent)).toEqual([
    { operationId: "upload", files: [[255, 0, 8, 17]] },
    { operationId: "copy", files: [[255, 0, 8, 17]] },
  ]);
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("moves a file offline with the bytes an earlier offline move put at its path", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const other = new Uint8Array([1, 2, 3]);
  await database.put("replica", {
    path: "other.bin",
    kind: "binary",
    revision: "server:other.bin",
    size: other.byteLength,
    mediaType: "application/octet-stream",
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
    entryType: "file",
  });
  const device = offlineDevice();
  await device.vault.write("other.bin", other);
  await uploadPhoto(device.api);
  await movePhoto(device.api);
  const moveOffline = async (sourcePath: string, destinationPath: string) => {
    const move = { ...audit, sourcePath, destinationPath };
    const preview = await device.api.previewMove(move);
    await device.api.moveEntry({
      ...move,
      operationId: `move:${destinationPath}`,
      confirmationId: preview.confirmationId,
    });
  };
  await moveOffline("other.bin", "photo.bin");

  await moveOffline("photo.bin", "final.bin");

  expect(await device.vault.read("final.bin")).toEqual(other);
});

test("moves a folder to Trash offline with the file an offline move put where its upload was", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const other = new Uint8Array([1, 2, 3]);
  const synced = {
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
  } as const;
  await database.put("replica", {
    path: "folder",
    kind: "other",
    revision: "server:folder",
    size: 0,
    entryType: "directory",
    ...synced,
  });
  await database.put("replica", {
    path: "other.bin",
    kind: "binary",
    revision: "server:other.bin",
    size: other.byteLength,
    mediaType: "application/octet-stream",
    entryType: "file",
    ...synced,
  });
  const device = offlineDevice();
  device.server.set("other.bin", other);
  await device.vault.write("other.bin", other);
  await device.api.uploadFiles?.({
    ...audit,
    operationId: "upload",
    parentPath: "folder",
    files: [new File([photo], "photo.bin")],
  });
  const moveOffline = async (sourcePath: string, destinationPath: string) => {
    const move = { ...audit, sourcePath, destinationPath };
    const preview = await device.api.previewMove(move);
    await device.api.moveEntry({
      ...move,
      operationId: `move:${destinationPath}`,
      confirmationId: preview.confirmationId,
    });
  };
  await moveOffline("folder/photo.bin", "folder/moved.bin");
  await moveOffline("other.bin", "folder/photo.bin");

  await device.api.trashEntry({
    ...audit,
    operationId: "trash",
    path: "folder",
  });

  await device.reconnect();
  const trash = device.sent.find(
    (operation) => operation.operationId === "trash",
  );
  // A move keeps a file's revision, so each file carries the revision of the
  // file that was moved to its path last.
  expect(
    Object.fromEntries(
      (trash?.trash?.items ?? [])
        .filter((item) => item.replica.entryType === "file")
        .map((item) => [
          item.path,
          [item.confirmed?.revision ?? item.baseRevision, [...item.content]],
        ]),
    ),
  ).toEqual({
    "folder/moved.bin": ["server:folder/photo.bin", [255, 0, 8, 17]],
    "folder/photo.bin": ["server:other.bin", [1, 2, 3]],
  });
});

test("queues Trash with the device's bytes when the upload it follows is sent meanwhile", async () => {
  database = await openSlateDatabase(databaseName);
  const device = offlineDevice();
  await uploadPhoto(device.api);
  const enqueue = device.engine.enqueuePreparedTrash.bind(device.engine);
  let sentMeanwhile = false;
  vi.spyOn(device.engine, "enqueuePreparedTrash").mockImplementation(
    async (prepare) => {
      await device.reconnect();
      sentMeanwhile = true;
      device.network.online = false;
      return enqueue(prepare);
    },
  );

  expect(
    await device.api.trashEntry({
      ...audit,
      operationId: "trash",
      path: "photo.bin",
    }),
  ).toMatchObject({ queued: true });

  expect(sentMeanwhile).toBe(true);
  expect(await database.count("byteSnapshots")).toBe(1);
  await device.reconnect();
  expect(sentFiles(device.sent)).toEqual([
    { operationId: "upload", files: [[255, 0, 8, 17]] },
    { operationId: "trash", files: [[255, 0, 8, 17]] },
  ]);
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("moves an upload sent after the move preview once the move is previewed again", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  await uploadPhoto(device.api);
  const move = {
    ...audit,
    sourcePath: "photo.bin",
    destinationPath: "moved.bin",
  };
  const stale = await device.api.previewMove(move);
  await device.reconnect();
  device.network.online = false;

  await expect(
    device.api.moveEntry({
      ...move,
      operationId: "move",
      confirmationId: stale.confirmationId,
    }),
  ).rejects.toThrow("revision_conflict");
  const preview = await device.api.previewMove(move);
  await device.api.moveEntry({
    ...move,
    operationId: "move",
    confirmationId: preview.confirmationId,
  });

  expect(await device.vault.read("moved.bin")).toEqual(photo);
  await device.reconnect();
  expect(device.server.get("moved.bin")).toEqual(photo);
  expect(await database.count("byteSnapshots")).toBe(0);
});

test("opening the vault with full storage keeps an already applied offline move visible", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  await device.engine.enqueue({
    operationId: "other",
    path: "other.md",
    baseRevision: "base",
    content: "pending",
  });
  await uploadPhoto(device.api);
  await movePhoto(device.api);
  await device.vault.remove("other.md");
  vi.spyOn(device.vault, "write").mockRejectedValue(
    new DOMException("full", "QuotaExceededError"),
  );
  await device.engine.initializeLocal();
  expect(device.engine.state.status).toBe("quota_error");
  expect(device.engine.state.pendingMove?.destinationPath).toBe("moved.bin");
});

test("a pending move keeps the copy it depends on until it can synchronize", async () => {
  database = await openSlateDatabase(databaseName);
  await database.put("settings", { key: "autoUpdateLinks", value: false });
  const device = offlineDevice();
  await uploadPhoto(device.api);
  await copyPhoto(device.api);
  const move = {
    ...audit,
    sourcePath: "copy.bin",
    destinationPath: "moved-copy.bin",
  };
  const preview = await device.api.previewMove(move);
  await device.api.moveEntry({
    ...move,
    operationId: "move-copy",
    confirmationId: preview.confirmationId,
  });
  await expect(device.engine.cancelCopy("copy")).rejects.toThrow(
    "copy_blocked_by_unsynced_work",
  );
  expect(await database.get("pendingOperations", "copy")).toBeDefined();
  expect(await device.vault.read("moved-copy.bin")).toEqual(photo);
});

test.each([true, false])(
  "shares one payload between a pending upload and ordinary device files across restart (Blob storage: %s)",
  async (supportsBlob) => {
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      value,
      key,
    ) {
      if (!supportsBlob && value.value instanceof Blob)
        throw new DOMException("Blob storage unavailable", "UnknownError");
      return put.call(this, value, key);
    });
    database = await openSlateDatabase(databaseName);
    const vault = await createLocalVault(database);
    const bytes = new Uint8Array([0xff, 0x11, 0x8e]);
    const engine = engineFor(vault, async () => ({
      status: "failed",
      kind: "network",
    }));
    const capture = new ByteSnapshotCapture();
    const [content] = await capture.readFiles([new Blob([bytes])]);
    const uploaded = await engine.enqueue(
      offlineUpload("immutable", content),
      capture,
    );
    if (!uploaded.upload) throw new Error("missing queued upload");
    expect(database.objectStoreNames.contains("localFiles")).toBe(true);
    const row = await database.get("localFiles", "immutable.bin");
    expect(row).toEqual({
      path: "immutable.bin",
      contentId: uploaded.upload.content.byteSnapshotId,
    });
    const snapshot = await database.get(
      "byteSnapshots",
      uploaded.upload.content.byteSnapshotId,
    );
    expect(snapshot).toEqual({ id: uploaded.upload.content.byteSnapshotId });
    const stored = await database.get(
      "fileContents",
      uploaded.upload.content.byteSnapshotId,
    );
    expect(stored?.bytes).toBeInstanceOf(supportsBlob ? Blob : Uint8Array);
    expect(await database.count("fileContents")).toBe(1);
    await vault.close();
    database.close();
    database = await openSlateDatabase(databaseName);
    const reopened = await createLocalVault(database);
    expect(await reopened.read("immutable.bin")).toEqual(bytes);
    expect(await readByteSnapshot(database, uploaded.upload.content)).toEqual(
      bytes,
    );
    await reopened.write("second.bin", bytes.slice());
    expect(await database.count("fileContents")).toBe(1);
    await database.delete("pendingOperations", "immutable");
    await collectUnreferencedByteSnapshotsIn(database);
    expect(await database.count("byteSnapshots")).toBe(0);
    expect(
      await readByteSnapshot(database, uploaded.upload.content),
    ).toBeUndefined();
    await reopened.write("immutable.bin", new Uint8Array([0]));
    expect(await database.count("fileContents")).toBe(2);
    expect(await reopened.read("second.bin")).toEqual(bytes);
    await reopened.remove("second.bin");
    expect(await database.count("fileContents")).toBe(1);
    await reopened.remove("immutable.bin");
    expect(await database.count("fileContents")).toBe(0);
    await reopened.close();
  },
);

test.each(["copy", "move", "trash"] as const)(
  "links the existing payload without writing its bytes again when preparing an offline %s after its upload settled",
  async (kind) => {
    database = await openSlateDatabase(databaseName);
    vi.stubGlobal("navigator", { onLine: false });
    const vault = await createLocalVault(database);
    const device = offlineDevice(vault);
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    await uploadPhoto(device.api);
    await device.reconnect();
    expect(await database.count("byteSnapshots")).toBe(0);
    device.network.online = false;
    const payloadWrites: IDBValidKey[] = [];
    for (const method of ["add", "put"] as const) {
      const write = IDBObjectStore.prototype[method];
      vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (
        this: IDBObjectStore,
        value,
        key,
      ) {
        if (this.name === "fileContents") payloadWrites.push(value.id);
        return write.call(this, value, key);
      });
    }
    if (kind === "copy") await copyPhoto(device.api);
    else if (kind === "move") await movePhoto(device.api);
    else
      await device.api.trashEntry({
        ...audit,
        operationId: "trash",
        path: "photo.bin",
      });
    expect(await database.count("byteSnapshots")).toBe(1);
    expect(await database.count("fileContents")).toBe(1);
    expect(payloadWrites).toEqual([]);
    expect(
      await vault.read(
        kind === "copy"
          ? "copy.bin"
          : kind === "move"
            ? "moved.bin"
            : "photo.bin",
      ),
    ).toEqual(photo);
    await vault.close();
  },
);

test("prepares the immutable fallback Blob before opening the snapshot write transaction", async () => {
  vi.stubGlobal("navigator", {});
  const file = new File([new Uint8Array([0x55, 0xff])], "picked.bin");
  const capture = new ByteSnapshotCapture();
  const [bytes] = await capture.readFiles([file]);
  database = await openSlateDatabase(databaseName);
  bytes.fill(0);
  await putPendingOperation(
    database,
    offlineUpload("immutable", bytes),
    capture,
  );
  const held = await database.get(
    "fileContents",
    capture.ref(bytes).byteSnapshotId,
  );
  expect(held?.bytes).toBeInstanceOf(Blob);
  if (!(held?.bytes instanceof Blob)) throw new Error("missing prepared Blob");
  expect(new Uint8Array(await held.bytes.arrayBuffer())).toEqual(
    new Uint8Array([0x55, 0xff]),
  );
});
