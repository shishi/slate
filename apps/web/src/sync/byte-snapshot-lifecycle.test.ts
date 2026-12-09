// @vitest-environment node

import "fake-indexeddb/auto";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import {
  consumeMutationClaim,
  readMutationClaim,
  registerPendingMutationClaim,
} from "../storage/browser-mutation";
import {
  ByteSnapshotCapture,
  type ByteSnapshotId,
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
import type { LocalVault } from "../storage/local-vault";
import { type SaveResult, SyncEngine } from "./sync-engine";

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
  vi.restoreAllMocks();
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
    let stored = mapOperationBytes(operation, capture.ref);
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
    const stored = mapOperationBytes(
      offlineUpload("discarded", new Uint8Array([5, 6, 7])),
      capture.ref,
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
    return { status: "saved", revision: `server-${sent.length + 1}` };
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
    if (this.name === "byteSnapshots")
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
    if (this.name === "byteSnapshots") stopping ??= engine.stop();
    return get.apply(this, args);
  });

  await engine.synchronize();
  await stopping;

  expect(stopping).toBeDefined();
  expect(sent).toEqual([]);
  expect(await database.count("pendingOperations")).toBe(1);
});

test.each(["Trash", "copy"] as const)(
  "keeps a %s cancellable when the server did not answer before sending",
  async (kind) => {
    database = await openSlateDatabase(databaseName);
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
    await database.put("replica", replica);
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

    await engine.synchronize();

    expect(sent).toEqual([]);
    expect(
      kind === "Trash"
        ? await engine.cancelTrash("queued")
        : await engine.cancelCopy("queued"),
    ).toBe(true);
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
