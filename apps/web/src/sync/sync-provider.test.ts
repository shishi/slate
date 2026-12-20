// @vitest-environment node

import { reportTiming } from "../../../../shared/test-timing";
import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { openDB } from "idb";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  decodeEditableText,
  encodeEditableText,
} from "../../../../shared/text-codec";
import { mergeText } from "../../../../shared/text-merge";
import {
  ApiError,
  browserApi,
  NetworkError,
  RequestTimeoutError,
} from "../api/client";
import type { BrowserApi } from "../app";
import {
  readMutationClaim,
  registerDraftMutationClaim,
  registerPendingMutationClaim,
} from "../storage/browser-mutation";
import {
  hydrateConflict,
  hydratePendingOperation,
  putPendingOperation,
  readByteSnapshot,
} from "../storage/byte-snapshots";
import {
  deleteSlateDatabase,
  type HydratedPendingOperation,
  openSlateDatabase,
  type SlateDatabase,
  upgradeSlateDatabase,
} from "../storage/database";
import { DraftQueue, type DraftSnapshot } from "../storage/draft-queue";
import type { LocalVault } from "../storage/local-vault";
import { sha256Digest } from "../ui/browser-crypto";
import { OfflineMoves } from "./offline-moves";
import { SyncEngine } from "./sync-engine";
import {
  BrowserSyncTransport,
  createOfflineApi,
  ServerReachability,
} from "./sync-provider";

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  database?.close();
  secondDatabase?.close();
  database = undefined;
  secondDatabase = undefined;
  await deleteSlateDatabase(databaseName);
});

/** A stored pending operation with the bytes its references point at. */
async function storedPending(source: SlateDatabase, operationId: string) {
  const transaction = source.transaction(
    ["pendingOperations", "fileContents"],
    "readonly",
  );
  const pending = await transaction
    .objectStore("pendingOperations")
    .get(operationId);
  return (
    pending &&
    hydratePendingOperation(transaction.objectStore("fileContents"), pending)
  );
}

/** A stored conflict with the bytes its references point at. */
async function storedConflict(source: SlateDatabase, operationId: string) {
  const transaction = source.transaction(
    ["conflicts", "fileContents"],
    "readonly",
  );
  const conflict = await transaction.objectStore("conflicts").get(operationId);
  return (
    conflict &&
    hydrateConflict(transaction.objectStore("fileContents"), conflict)
  );
}

/** Writes records in the v6 layout, whose rows held their bytes inline. */
async function createV6Database(records: Record<string, unknown[]>) {
  const legacy = await openDB(databaseName, 6, {
    upgrade(source, _oldVersion, _newVersion, transaction) {
      source.createObjectStore("drafts", { keyPath: "path" });
      source.createObjectStore("replica", { keyPath: "path" });
      source.createObjectStore("pendingOperations", { keyPath: "operationId" });
      source.createObjectStore("conflicts", { keyPath: "operationId" });
      source.createObjectStore("settings", { keyPath: "key" });
      source.createObjectStore("moveIntents", { keyPath: "operationId" });
      source.createObjectStore("undoIntents", { keyPath: "operationId" });
      transaction
        .objectStore("pendingOperations")
        .createIndex("trashActor", "trash.actor", { unique: false });
    },
  });
  for (const [store, values] of Object.entries(records))
    for (const value of values) await legacy.put(store, value);
  legacy.close();
}

/**
 * `operationIdentityFingerprint` from ce45ea3, the last v6 build, which hashed
 * bytes inline. Only its name, parameter type and local encoder differ, so
 * receipts built with it stay what that build wrote.
 */
async function legacyOperationFingerprint(
  operation: HydratedPendingOperation,
): Promise<string> {
  const encoder = new TextEncoder();
  if (operation.serverRequest)
    return sha256Digest(
      encoder.encode(
        JSON.stringify([
          operation.operationId,
          operation.createdAt,
          operation.serverRequest,
        ]),
      ),
    );
  const serialized = JSON.stringify([
    "slate-content-operation-v1",
    ["operationId", "string", operation.operationId],
    ["path", "string", operation.path],
    ["baseRevision", "string", operation.baseRevision],
    ["content", "string", operation.content],
    ...(operation.authoredAt !== undefined
      ? [["authoredAt", "string", operation.authoredAt]]
      : []),
    ...(operation.frontmatterSource !== undefined
      ? [["frontmatterSource", "string", operation.frontmatterSource]]
      : []),
    ...(operation.trash
      ? [
          [
            "trash",
            operation.trash.actor,
            operation.trash.client,
            operation.trash.batch === true,
            operation.trash.roots,
            await Promise.all(
              operation.trash.items.map(async (item) => [
                item.path,
                item.baseRevision,
                item.replica,
                await sha256Digest(item.content),
              ]),
            ),
          ],
        ]
      : []),
    ["createdAt", "number", operation.createdAt],
    ...(operation.createFile
      ? [
          [
            "createFile",
            operation.createFile.actor,
            operation.createFile.client,
            ...(operation.createFile.contentOmitted ? [true] : []),
          ],
        ]
      : []),
    ...(operation.createDirectory
      ? [
          [
            "createDirectory",
            operation.createDirectory.actor,
            operation.createDirectory.client,
          ],
        ]
      : []),
    ...(operation.upload
      ? [
          [
            "upload",
            operation.upload.actor,
            operation.upload.client,
            ...(operation.upload.request ? [operation.upload.request] : []),
            ...(operation.upload.offlineRequest
              ? [["offlineRequest", operation.upload.offlineRequest]]
              : []),
            ...(operation.upload.attachment ? ["attachment"] : []),
            operation.upload.mediaType,
            await sha256Digest(operation.upload.content),
            ...(operation.upload.textFormat
              ? [
                  [
                    "textFormat",
                    operation.upload.textFormat.encoding,
                    operation.upload.textFormat.bom,
                    operation.upload.textFormat.newline,
                  ],
                ]
              : []),
            ...(operation.upload.files
              ? [
                  await Promise.all(
                    operation.upload.files.map(async (file) => [
                      file.path,
                      file.mediaType,
                      await sha256Digest(file.content),
                      ...(file.frontmatterSource !== undefined
                        ? [["frontmatterSource", file.frontmatterSource]]
                        : []),
                    ]),
                  ),
                ]
              : []),
          ],
        ]
      : []),
    ...(operation.autoMerge === true ? [["autoMerge", "boolean", true]] : []),
  ]);
  return sha256Digest(encoder.encode(serialized));
}

describe("upload reachability", () => {
  test("shares one pending check across uploads and treats an HTTP error response as an answer", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    const response = deferred<{ answered: boolean; ready: boolean }>();
    const probe = vi.fn(() => response.promise);
    const status = new ServerReachability(probe);
    const periodic = status.check();
    const uploads = [
      status.offlineForNewUpload(),
      status.offlineForNewUpload(),
    ];
    response.resolve({ answered: true, ready: false });
    expect(await periodic).toEqual({ answered: true, ready: false });
    expect(await Promise.all(uploads)).toEqual([false, false]);
    expect(await status.offlineForNewUpload()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
  });
  test("keeps an upload on the device if the offline event interrupts its check", async () => {
    const connectivity = { onLine: true };
    vi.stubGlobal("navigator", connectivity);
    const response = deferred<{ answered: boolean; ready: boolean }>();
    const reachability = new ServerReachability(() => response.promise);
    const choosing = reachability.offlineForNewUpload();
    connectivity.onLine = false;
    reachability.reset();
    response.reject(new TypeError("disconnected"));
    expect(await choosing).toBe(true);
  });
  test("a new upload checks again when the network disappears just after a successful poll", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    const probe = vi
      .fn()
      .mockResolvedValueOnce({ answered: true, ready: true })
      .mockRejectedValueOnce(new TypeError("lost"));
    const state = new ServerReachability(probe);
    expect(await state.check()).toEqual({ answered: true, ready: true });
    expect(await state.offlineForNewUpload()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  test("an invalidated check cannot mark a resumed session offline", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    const previous = deferred<{ answered: boolean; ready: boolean }>();
    const status = new ServerReachability(
      vi
        .fn()
        .mockReturnValueOnce(previous.promise)
        .mockResolvedValue({ answered: true, ready: true }),
    );
    const stopped = status.check();
    status.reset();
    expect(await status.offlineForNewUpload()).toBe(false);
    previous.reject(new TypeError("aborted"));
    expect(await stopped).toBeUndefined();
    expect(await status.offlineForNewUpload()).toBe(false);
  });
});

describe("createOfflineApi", () => {
  test.each(["ArrayBuffer", "SharedArrayBuffer", "ResizableArrayBuffer"])(
    "snapshots only the uploaded subarray from %s before the caller changes it",
    async (kind) => {
      const backing = new Uint8Array(
        kind === "SharedArrayBuffer"
          ? new SharedArrayBuffer(7)
          : kind === "ResizableArrayBuffer"
            ? Reflect.construct(ArrayBuffer, [7, { maxByteLength: 14 }])
            : new ArrayBuffer(7),
      );
      if (kind === "ResizableArrayBuffer")
        expect("resizable" in backing.buffer && backing.buffer.resizable).toBe(
          true,
        );
      backing.set([99, 0, 128, 255, 13, 10, 88]);
      const content = backing.subarray(1, 6);
      let received: Uint8Array | undefined;
      const remote = {
        uploadFiles: async (
          request: Parameters<NonNullable<BrowserApi["uploadFiles"]>>[0],
        ) => {
          backing.fill(42);
          received = new Uint8Array(await request.files[0].arrayBuffer());
          return {
            operationId: request.operationId,
            kind: "batch_upload",
            path: "raw.bin",
            replayed: false,
            warnings: [],
            uploadedEntries: [{ path: "raw.bin", revision: "uploaded" }],
          };
        },
      } as unknown as BrowserApi;
      const transport = new BrowserSyncTransport(remote);
      await expect(
        transport.save({
          operationId: "upload-snapshot",
          path: "raw.bin",
          baseRevision: "local-upload:upload-snapshot",
          content: "",
          createdAt: 1,
          upload: {
            actor: "user",
            client: "slate-web",
            content,
            mediaType: "application/octet-stream",
            files: [
              {
                path: "raw.bin",
                content,
                mediaType: "application/octet-stream",
              },
            ],
          },
        }),
      ).resolves.toMatchObject({ status: "saved" });
      expect(received).toEqual(new Uint8Array([0, 128, 255, 13, 10]));
    },
  );

  test.each(["upload", "batch_upload"] as const)(
    "confirms the original bytes of a resizable subarray sent by %s",
    async (kind) => {
      const buffer = new ArrayBuffer(7, { maxByteLength: 14 });
      const bytes = new Uint8Array(buffer);
      bytes.set([99, 0, 128, 255, 13, 10, 88]);
      const content = bytes.subarray(1, 6);
      const expected = new Uint8Array([0, 128, 255, 13, 10]);
      const revision = createHash("sha256").update(expected).digest("hex");
      const result = {
        operationId: "resize",
        kind,
        path: "raw.bin",
        replayed: false,
        warnings: [],
        revision,
      };
      const received = async (blob: Blob) => {
        buffer.resize(1);
        expect(new Uint8Array(await blob.arrayBuffer())).toEqual(expected);
      };
      const transport = new BrowserSyncTransport({
        uploadFile: async ({ content: blob }) => {
          await received(blob);
          return result;
        },
        uploadFiles: async ({ files }) => {
          await received(files[0]);
          return {
            ...result,
            uploadedEntries: [{ path: "raw.bin", revision }],
          };
        },
      } as Pick<BrowserApi, "uploadFile" | "uploadFiles"> as BrowserApi);
      const file = {
        path: "raw.bin",
        mediaType: "application/octet-stream",
        content,
      };
      const upload =
        kind === "upload"
          ? { request: { kind, path: file.path } }
          : {
              request: { kind, parentPath: "", names: [file.path] },
              files: [file],
            };
      await expect(
        transport.save({
          operationId: "resize",
          createdAt: 1,
          path: file.path,
          baseRevision: "local-upload:resize",
          content: "",
          upload: { ...file, actor: "user", client: "slate-web", ...upload },
        }),
      ).resolves.toMatchObject({ status: "saved", revision });
    },
  );

  test.each(["single", "batch"])(
    "keeps cached work available after a confirmed %s Move while reference reads wait",
    async (mode) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      for (const path of ["source.html", "other.html", "third.html"]) {
        await database.put("replica", {
          path,
          revision: "base",
          kind: "html",
          entryType: "file",
          size: 8,
          synced: true,
          onlineOnly: false,
          lastAccessed: 1,
        });
        await vault.write(path, new TextEncoder().encode("original"));
      }
      const release = deferred<void>();
      const move = vi.fn(async (request: { operationId: string }) => ({
        operationId: request.operationId,
        kind: mode === "single" ? "move" : "batch_move",
        path: "source.html",
        destinationPath: "moved.html",
        movedEntries:
          mode === "batch"
            ? [{ sourcePath: "source.html", destinationPath: "moved.html" }]
            : undefined,
        updatedLinks: [
          { path: "reference.html", revision: "reference-new" },
          { path: "reference-2.html", revision: "reference-2-new" },
        ],
        replayed: false,
        warnings: [],
      }));
      const save = vi.fn(
        async (request: Parameters<BrowserApi["saveText"]>[0]) => ({
          operationId: request.operationId,
          kind: "save",
          path: request.path,
          revision: "saved",
          content: request.content,
          replayed: false,
          warnings: [],
        }),
      );
      const remote = {
        moveEntry: move,
        moveEntries: move,
        saveText: save,
        readFile: async (path: string) => {
          await release.promise;
          return {
            kind: "text",
            content: "new reference",
            revision:
              path === "reference.html" ? "reference-new" : "reference-2-new",
            size: 13,
          };
        },
        getTree: async () => ({ entries: [] }),
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      const audit = {
        operationId: "confirmed-move",
        actor: "user",
        client: "slate-web",
        confirmationId: "confirmed",
      };
      let moving: ReturnType<BrowserApi["moveEntry"]> | undefined;
      try {
        moving =
          mode === "single"
            ? api.moveEntry({
                ...audit,
                sourcePath: "source.html",
                destinationPath: "moved.html",
                baseRevision: "base",
              })
            : api.moveEntries({
                ...audit,
                moves: [
                  {
                    sourcePath: "source.html",
                    destinationPath: "moved.html",
                    baseRevision: "base",
                  },
                ],
              });
        const outcome = await Promise.race([
          moving,
          new Promise((resolve) => setTimeout(() => resolve("blocked"), 900)),
        ]);
        expect(outcome).toMatchObject({
          operationId: audit.operationId,
          warnings: ["replica_refresh_pending"],
        });
        await expect(api.readCachedFile?.("other.html")).resolves.toMatchObject(
          { content: "original" },
        );
        await expect(
          api.saveText({
            operationId: "other-edit-after-move",
            actor: "user",
            client: "slate-web",
            path: "other.html",
            baseRevision: "base",
            content: "retained edit",
          }),
        ).resolves.toMatchObject({ queued: true });
        const next = api.readCachedFile?.("third.html");
        const availability = await Promise.race([
          next,
          new Promise((resolve) => setTimeout(() => resolve("blocked"), 100)),
        ]);
        expect(availability).toMatchObject({ content: "original" });
        expect(save).not.toHaveBeenCalled();
        expect(
          await database.get("pendingOperations", "other-edit-after-move"),
        ).toMatchObject({ content: "retained edit" });
        release.resolve();
        await engine.synchronize();
        expect(move).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[0]?.[0]).toMatchObject({
          operationId: "other-edit-after-move",
          content: "retained edit",
        });
      } finally {
        release.resolve();
        await moving?.catch(() => undefined);
        await engine.stop();
      }
    },
    3_000,
  );
  test.each(["periodic", "restart"])(
    "keeps edits durable behind Undo readback during %s without sending them early",
    async (mode) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      for (const path of ["other.html", "third.html"]) {
        await database.put("replica", {
          path,
          revision: "base",
          kind: "html",
          entryType: "file",
          size: 8,
          synced: true,
          onlineOnly: false,
          lastAccessed: 1,
        });
        await vault.write(path, new TextEncoder().encode("original"));
      }
      const reads = deferred<{
        kind: "text";
        content: string;
        revision: string;
        size: number;
      }>();
      const undoOperation = vi.fn<BrowserApi["undoOperation"]>(
        async (request) => ({
          operationId: request.operationId,
          kind: "undo",
          path: "undone.html",
          revision: "restored",
          warnings: [],
          replayed: false,
        }),
      );
      const saveText = vi.fn<BrowserApi["saveText"]>(async (request) => ({
        operationId: request.operationId,
        kind: "save",
        path: request.path,
        revision: "saved",
        content: request.content,
        warnings: [],
        replayed: false,
      }));
      const remote = {
        undoOperation,
        saveText,
        getTree: async () => ({ entries: [] }),
        readFile: (_path: string, _priority: unknown, signal?: AbortSignal) =>
          new Promise((resolve, reject) => {
            reads.promise.then(resolve, reject);
            signal?.addEventListener(
              "abort",
              () => reject(new NetworkError(new TypeError("interrupted"))),
              { once: true },
            );
          }),
      } as unknown as BrowserApi;
      let controller = new AbortController();
      let engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
        undefined,
        () => true,
        undefined,
        () => controller.signal,
      );
      const originalUndo = "held-undo";
      let saving: ReturnType<BrowserApi["saveText"]> | undefined;
      try {
        await api.undoOperation({
          operationId: originalUndo,
          actor: "user",
          client: "slate-web",
          targetOperationId: "original",
        });
        saving = api.saveText({
          operationId: "other-edit",
          actor: "user",
          client: "slate-web",
          path: "other.html",
          baseRevision: "base",
          content: "retained edit",
        });
        const outcome = await Promise.race([
          saving,
          new Promise((resolve) => setTimeout(() => resolve("blocked"), 900)),
        ]);
        expect(outcome).toMatchObject({
          queued: true,
          operationId: "other-edit",
        });
        expect(
          await database.get("pendingOperations", "other-edit"),
        ).toMatchObject({ content: "retained edit" });
        if (mode === "restart") {
          controller.abort();
          await engine.stop();
          database.close();
          database = await openSlateDatabase(databaseName);
          controller = new AbortController();
          engine = new SyncEngine({
            database,
            vault,
            transport: new BrowserSyncTransport(remote),
          });
          api = createOfflineApi(
            remote,
            database,
            vault,
            engine,
            new DraftQueue({ database }),
            undefined,
            () => true,
            undefined,
            () => controller.signal,
          );
          await engine.initializeLocal();
        }
        const sending = engine.synchronize();
        await vi.waitFor(() =>
          expect(undoOperation.mock.calls.length).toBeGreaterThan(1),
        );
        expect(saveText).not.toHaveBeenCalled();
        await expect(api.readCachedFile?.("third.html")).resolves.toMatchObject(
          { content: "original" },
        );
        reads.resolve({
          kind: "text",
          content: "restored",
          revision: "restored",
          size: 8,
        });
        await sending;
        await vi.waitFor(() => expect(saveText).toHaveBeenCalled());
        expect(saveText.mock.calls[0]?.[0]).toMatchObject({
          operationId: "other-edit",
          content: "retained edit",
        });
        expect(
          undoOperation.mock.calls.every(
            ([request]) => request.operationId === originalUndo,
          ),
        ).toBe(true);
        expect(await database.get("undoIntents", originalUndo)).toBeUndefined();
      } finally {
        reads.resolve({
          kind: "text",
          content: "restored",
          revision: "restored",
          size: 8,
        });
        controller.abort();
        await saving?.catch(() => undefined);
        await engine.stop();
      }
    },
    3_000,
  );
  test("returns a confirmed Undo while a follow-up read waits and keeps cached reads available", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    await database.put("replica", {
      path: "other.html",
      revision: "other-1",
      kind: "html",
      entryType: "file",
      size: 5,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });
    await vault.write("other.html", new TextEncoder().encode("other"));
    const reads = deferred<never>();
    void reads.promise.catch(() => undefined);
    const gate = new TestMutationGateCoordinator().client();
    const result = {
      operationId: "confirmed-undo",
      kind: "undo",
      path: "note.html",
      revision: "restored",
      warnings: [],
      replayed: false,
    };
    const remote = {
      undoOperation: async () => result,
      readFile: () => reads.promise,
      getTree: async () => ({ entries: [] }),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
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
    const sending = api.undoOperation({
      operationId: result.operationId,
      actor: "user",
      client: "slate-web",
      targetOperationId: "original",
    });
    const outcome = await Promise.race([
      sending,
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 900)),
    ]);
    const cached = api.readCachedFile?.("other.html");
    const availability = await Promise.race([
      cached,
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 100)),
    ]);
    reads.reject(new NetworkError(new TypeError("unavailable")));
    await sending.catch(() => undefined);
    await cached;
    expect(outcome).toMatchObject({
      operationId: result.operationId,
      warnings: ["replica_refresh_pending"],
    });
    expect(availability).toMatchObject({ content: "other" });
    expect(await database.get("undoIntents", result.operationId)).toBeDefined();
    await engine.stop();
  });
  test("tells the workspace when a pending Undo refresh lands", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const tree = deferred<{
      entries: { path: string; type: "file"; hidden: boolean }[];
    }>();
    const result = {
      operationId: "slow-undo",
      kind: "undo",
      path: "restored.html",
      warnings: [],
      replayed: false,
    };
    const remote = {
      undoOperation: async () => result,
      getTree: () => tree.promise,
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const cacheUpdated = vi.fn();
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
      undefined,
      undefined,
      cacheUpdated,
    );
    const outcome = await api.undoOperation({
      operationId: result.operationId,
      actor: "user",
      client: "slate-web",
      targetOperationId: "original",
    });
    expect(outcome.warnings).toContain("replica_refresh_pending");
    tree.resolve({
      entries: [{ path: "restored.html", type: "file", hidden: false }],
    });
    await vi.waitFor(() => expect(cacheUpdated).toHaveBeenCalled());
    expect(await database.get("replica", "restored.html")).toBeDefined();
    await engine.stop();
  });
  test.each([
    ["single", 404, "vault_path_not_found"],
    ["batch", 409, "batch_upload_partial"],
  ] as const)(
    "retains original %s upload bytes after terminal %s/%s without a local file conflict",
    async (mode, status, code) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const send = vi.fn().mockRejectedValue(new ApiError(status, code));
      const remote = {
        uploadFile: send,
        uploadFiles: send,
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      const bytes = Uint8Array.from([0, 128, 255]);
      const audit = {
        operationId: "terminal-upload",
        actor: "user",
        client: "slate-web",
      };
      const sending =
        mode === "single"
          ? api.uploadFile?.({
              ...audit,
              path: "removed/raw.bin",
              content: new Blob([bytes]),
            })
          : api.uploadFiles?.({
              ...audit,
              parentPath: "removed",
              files: [new File([bytes], "raw.bin")],
            });
      await expect(sending).rejects.toMatchObject({ status, code });
      expect(await database.count("pendingOperations")).toBe(0);
      expect(await database.count("conflicts")).toBe(0);
      expect(await database.get("replica", "removed/raw.bin")).toBeUndefined();
      expect(await vault.read("removed/raw.bin")).toBeUndefined();
      await engine.synchronize();
      expect(send).toHaveBeenCalledTimes(1);
      expect(await engine.readRetainedUploadFiles(audit.operationId)).toEqual([
        { path: "removed/raw.bin", content: bytes },
      ]);
      await engine.stop();
    },
  );
  test("preserves a confirmed canonical upload when an older tree response arrives afterwards", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const oldTree = deferred<{ entries: [] }>();
    const began = deferred<void>();
    const bytes = new TextEncoder().encode("uploaded content");
    const revision = await sha256Digest(bytes);
    const getTree = vi
      .fn()
      .mockImplementationOnce(() => {
        began.resolve();
        return oldTree.promise;
      })
      .mockResolvedValue({
        entries: [
          {
            path: "canonical.html",
            type: "file",
            revision,
            size: bytes.length,
            hidden: false,
          },
        ],
      });
    const remote = {
      getTree,
      uploadFile: async () => ({
        operationId: "race-upload",
        kind: "upload",
        path: "canonical.html",
        revision,
        warnings: [],
        replayed: false,
      }),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const stale = api.getTree();
    await began.promise;
    await expect(
      api.uploadFile?.({
        operationId: "race-upload",
        actor: "user",
        client: "slate-web",
        path: "requested.html",
        content: new Blob([bytes], { type: "text/html" }),
      }),
    ).resolves.toMatchObject({ path: "canonical.html", queued: false });
    oldTree.resolve({ entries: [] });
    await stale;
    expect(await database.get("replica", "canonical.html")).toMatchObject({
      revision,
      synced: true,
    });
    expect(await vault.read("canonical.html")).toEqual(bytes);
    await engine.stop();
  });

  test("returns a confirmed batch result while follow-up cache reads are still waiting", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const reads = deferred<never>();
    void reads.promise.catch(() => undefined);
    const result = {
      operationId: "confirmed-batch",
      kind: "batch_save",
      path: "one.html",
      savedEntries: [
        { path: "one.html", revision: "one-2" },
        { path: "two.html", revision: "two-2" },
      ],
      warnings: [],
      replayed: false,
    };
    const remote = {
      replaceTexts: async () => result,
      readFile: () => reads.promise,
      getTree: async () => ({ entries: [] }),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const request = {
      operationId: result.operationId,
      actor: "user",
      client: "slate-web",
      items: result.savedEntries.map((entry) => ({
        path: entry.path,
        baseRevision: "old",
        content: "new",
      })),
    };
    const sending = api.replaceTexts?.(request);
    const outcome = await Promise.race([
      sending,
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 900)),
    ]);
    reads.reject(new NetworkError(new TypeError("read unavailable")));
    await sending;
    expect(outcome).toMatchObject({
      operationId: result.operationId,
      warnings: ["replica_refresh_pending"],
    });
    expect(
      await database.get("pendingOperations", result.operationId),
    ).toBeUndefined();
    await engine.stop();
  });

  test("identifies only a durably queued server request as an unconfirmed mutation", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {
      replaceTexts: async () => {
        throw new NetworkError(new TypeError("response lost"));
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const request = {
      operationId: "retained-request",
      actor: "user",
      client: "slate-web",
      items: [{ path: "note.html", baseRevision: "base", content: "new" }],
    };
    await expect(api.replaceTexts?.(request)).rejects.toMatchObject({
      name: "PendingMutationError",
      operationId: request.operationId,
    });
    vi.stubGlobal("navigator", { onLine: false });
    await expect(
      api.replaceTexts?.({ ...request, operationId: "not-started" }),
    ).rejects.not.toMatchObject({ name: "PendingMutationError" });
    expect(
      await database.get("pendingOperations", "not-started"),
    ).toBeUndefined();
    await engine.stop();
  });
  test("keeps a partial batch result as a receipt and releases its targets instead of endlessly replaying", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const send = vi
      .fn()
      .mockRejectedValue(new ApiError(409, "batch_save_partial"));
    const remote = { replaceTexts: send } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const request = {
      operationId: "partial-batch",
      actor: "user",
      client: "slate-web",
      items: [
        { path: "note.html", baseRevision: "before", content: "replacement" },
      ],
    };
    await expect(api.replaceTexts?.(request)).rejects.toMatchObject({
      code: "batch_save_partial",
    });
    expect(await database.count("pendingOperations")).toBe(0);
    const receipt = await database.get(
      "settings",
      "syncOperationOutcome:partial-batch",
    );
    expect(JSON.parse(String(receipt?.value))).toMatchObject({
      serverRequest: { request },
      partial: true,
    });
    expect(engine.state.serverRequests).toContainEqual(
      expect.objectContaining({
        operationId: request.operationId,
        status: "partial",
      }),
    );
    await engine.synchronize();
    expect(send).toHaveBeenCalledTimes(1);
    await expect(
      api.replaceTexts?.({
        ...request,
        operationId: "fresh-batch",
        items: [{ ...request.items[0], baseRevision: "new-server-revision" }],
      }),
    ).rejects.toMatchObject({ code: "batch_save_partial" });
    expect(send).toHaveBeenCalledTimes(2);
    await engine.stop();
  });
  test.each([
    [503, "operation_pending"],
    [500, "internal_error"],
  ] as const)(
    "replays an ambiguous server response %s/%s with the original request after reload",
    async (status, code) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const request = {
        operationId: "original-online",
        actor: "user",
        client: "slate-web",
        items: [
          {
            path: "target.html",
            baseRevision: "base",
            content: "selected replacement",
          },
        ],
      };
      const send = vi
        .fn()
        .mockRejectedValueOnce(new ApiError(status, code))
        .mockResolvedValue({
          operationId: request.operationId,
          kind: "batch_save",
          path: "target.html",
          savedEntries: [{ path: "target.html", revision: "confirmed" }],
          warnings: [],
          replayed: true,
        });
      const remote = { replaceTexts: send } as unknown as BrowserApi;
      let engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await expect(api.replaceTexts?.(request)).rejects.toBeInstanceOf(
        NetworkError,
      );
      expect(
        await database.get("pendingOperations", request.operationId),
      ).toMatchObject({ serverRequest: { request } });
      await engine.stop();
      engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await engine.initializeLocal();
      await engine.synchronize();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[0][0]).toEqual(request);
      expect(send.mock.calls[1][0]).toEqual(request);
      expect(
        await database.get("pendingOperations", request.operationId),
      ).toBeUndefined();
      expect(engine.state.serverRequests).toContainEqual(
        expect.objectContaining({
          operationId: request.operationId,
          status: "saved",
        }),
      );
      await engine.stop();
    },
  );

  test.each([
    "confirmation_expired",
    "confirmation_stale",
    "confirmation_invalid",
  ])(
    "retires a definitive %s result with the original request and permits a new confirmation",
    async (code) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const send = vi.fn().mockRejectedValue(new ApiError(409, code));
      const remote = { repairLinks: send } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      const request = {
        operationId: "expired-request",
        actor: "user",
        client: "slate-web",
        confirmationId: "expired-token",
      };
      await expect(
        api.repairLinks?.(request, ["target.html"]),
      ).rejects.toMatchObject({ status: 409, code });
      expect(await database.count("pendingOperations")).toBe(0);
      const receipt = await database.get(
        "settings",
        `syncOperationOutcome:${request.operationId}`,
      );
      expect(JSON.parse(String(receipt?.value))).toMatchObject({
        serverRequest: { request },
        rejection: { status: 409, code },
      });
      await engine.synchronize();
      expect(send).toHaveBeenCalledTimes(1);
      const fresh = {
        ...request,
        operationId: "fresh-request",
        confirmationId: "fresh-token",
      };
      send.mockResolvedValueOnce({
        operationId: fresh.operationId,
        kind: "batch_save",
        path: "target.html",
        warnings: [],
        replayed: false,
      });
      await expect(
        api.repairLinks?.(fresh, ["target.html"]),
      ).resolves.toMatchObject({ operationId: fresh.operationId });
      await engine.stop();
    },
  );

  test.each(["revision_conflict", "destination_exists"])(
    "keeps a remote-only copy's definitive %s rejection out of file conflicts",
    async (code) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      await database.put("replica", {
        path: "source.bin",
        kind: "binary",
        revision: "base",
        size: 7,
        synced: true,
        onlineOnly: true,
        lastAccessed: 1,
        entryType: "file",
      });
      const read = vi.fn();
      const remote = {
        duplicateEntry: vi.fn().mockRejectedValue(new ApiError(409, code)),
        readFile: read,
        readFileBytes: read,
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await expect(
        api.duplicateEntry({
          operationId: "rejected-copy",
          actor: "user",
          client: "slate-web",
          sourcePath: "source.bin",
          destinationPath: "destination.bin",
        }),
      ).rejects.toMatchObject({ code });
      expect(read).not.toHaveBeenCalled();
      expect(await database.count("pendingOperations")).toBe(0);
      expect(await database.count("conflicts")).toBe(0);
      expect(await database.get("replica", "destination.bin")).toBeUndefined();
      await engine.stop();
    },
  );
  test.each([
    "replaceText",
    "replaceTexts",
    "restoreRevision",
    "repairTimestamps",
    "repairLinks",
    "restoreTrash",
    "purgeTrash",
  ] as const)(
    "retains an unconfirmed online-only %s request without blocking cached reads",
    async (kind) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      await vault.write("other.html", new TextEncoder().encode("other"));
      await database.put("replica", {
        path: "other.html",
        kind: "html",
        revision: "other-1",
        size: 5,
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
        entryType: "file",
      });
      const sending = deferred<never>();
      const remote = {
        [kind === "replaceText" ? "saveText" : kind]: () => sending.promise,
      } as unknown as BrowserApi;
      const gate = new TestMutationGateCoordinator().client();
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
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
      const audit = {
        operationId: "server-request",
        actor: "user",
        client: "slate-web",
      };
      const request =
        kind === "replaceTexts"
          ? {
              ...audit,
              items: [
                { path: "target.html", baseRevision: "base", content: "new" },
              ],
            }
          : kind === "restoreTrash" || kind === "purgeTrash"
            ? { ...audit, trashId: "trash-1" }
            : {
                ...audit,
                path: "target.html",
                baseRevision: "base",
                content: "new",
                revision: "old",
                confirmationId: "confirmed",
              };
      const call = (
        api[kind] as (request: unknown, paths?: string[]) => Promise<unknown>
      )(request, ["target.html"]);
      try {
        await expect(call).rejects.toBeInstanceOf(NetworkError);
        expect(
          await database.get("pendingOperations", audit.operationId),
        ).toMatchObject({ serverRequest: { kind, request } });
        await expect(api.readCachedFile?.("other.html")).resolves.toMatchObject(
          { content: "other" },
        );
      } finally {
        sending.reject(new NetworkError(new TypeError("offline")));
        await engine.stop();
      }
    },
    2_000,
  );

  test.each(["duplicateEntry", "trashEntry"] as const)(
    "keeps online-only %s available without projecting an unconfirmed target",
    async (kind) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      await database.put("replica", {
        path: "remote.bin",
        kind: "binary",
        revision: "remote-1",
        size: 10,
        synced: true,
        onlineOnly: true,
        lastAccessed: 1,
        entryType: "file",
      });
      const sending = deferred<never>();
      const remote = { [kind]: () => sending.promise } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      const audit = {
        operationId: "remote-only",
        actor: "user",
        client: "slate-web",
      };
      const request =
        kind === "duplicateEntry"
          ? { ...audit, sourcePath: "remote.bin", destinationPath: "copy.bin" }
          : { ...audit, path: "remote.bin", baseRevision: "remote-1" };
      try {
        await expect(
          (api[kind] as (r: unknown) => Promise<unknown>)(request),
        ).rejects.toBeInstanceOf(NetworkError);
        expect(
          await database.get("pendingOperations", audit.operationId),
        ).toMatchObject({ serverRequest: { kind } });
        expect(await database.get("replica", "remote.bin")).toMatchObject({
          onlineOnly: true,
          synced: true,
        });
        expect(await database.get("replica", "copy.bin")).toBeUndefined();
      } finally {
        sending.reject(new NetworkError(new TypeError("offline")));
        await engine.stop();
      }
    },
    2_000,
  );

  test.each(["file", "directory", "copy", "trash"])(
    "keeps a %s mutation durable without waiting for a stalled server",
    async (kind) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const content = "original local content";
      await database.put("replica", {
        path: "source.html",
        kind: "html",
        revision: "source-1",
        size: content.length,
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
        entryType: "file",
        textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
      });
      await vault.write("source.html", new TextEncoder().encode(content));
      const sending = deferred<never>();
      const remote = {
        createFile: () => sending.promise,
        createDirectory: () => sending.promise,
        duplicateEntry: () => sending.promise,
        uploadFiles: () => sending.promise,
        trashEntry: () => sending.promise,
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      const audit = {
        operationId: "stalled-mutation",
        actor: "user",
        client: "slate-web",
      };
      const result =
        kind === "file"
          ? await api.createFile({ ...audit, path: "new.html" })
          : kind === "directory"
            ? await api.createDirectory({ ...audit, path: "new-folder" })
            : kind === "copy"
              ? await api.duplicateEntry({
                  ...audit,
                  sourcePath: "source.html",
                  destinationPath: "copy.html",
                })
              : await api.trashEntry({
                  ...audit,
                  path: "source.html",
                  baseRevision: "source-1",
                });
      expect(result).toMatchObject({
        operationId: "stalled-mutation",
        queued: true,
      });
      expect(
        await database.get("pendingOperations", "stalled-mutation"),
      ).toBeDefined();
      expect(new TextDecoder().decode(await vault.read("source.html"))).toBe(
        content,
      );
      sending.reject(new NetworkError(new TypeError("offline")));
      await engine.stop();
    },
    2_000,
  );

  test.each([
    { collision: false, external: false },
    { collision: true, external: false },
    { collision: false, external: true },
  ])(
    "reuses an offline upload's fixed path and ID through confirmation/reload/conflict: %j",
    async ({ collision, external }) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const bytes = Uint8Array.from([0, 255, 3]);
      const existing = Uint8Array.from([0, 128, 7]);
      const originalPath = "_assets/share.bin";
      const effectivePath = collision ? "_assets/share-2.bin" : originalPath;
      const server = new Map<string, Uint8Array>(
        collision ? [[originalPath, existing]] : [],
      );
      await database.put("replica", {
        path: "_assets",
        kind: "metadata",
        entryType: "directory",
        revision: "directory",
        size: 0,
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
      });
      if (collision) {
        await database.put("replica", {
          path: originalPath,
          kind: "binary",
          entryType: "file",
          revision: await sha256Digest(existing),
          size: existing.length,
          synced: true,
          onlineOnly: false,
          lastAccessed: 1,
        });
        await vault.write(originalPath, existing);
      }
      const upload = vi.fn<NonNullable<BrowserApi["uploadFile"]>>(
        async (request) => {
          expect(request.operationId).toBe("retained-offline-share");
          expect(request.path).toBe(effectivePath);
          expect(request.exactPath).toBe("true");
          const content = new Uint8Array(await request.content.arrayBuffer());
          expect(content).toEqual(bytes);
          if (server.has(request.path))
            throw new ApiError(409, "destination_exists");
          server.set(request.path, content);
          return {
            operationId: request.operationId,
            kind: "upload",
            path: request.path,
            revision: await sha256Digest(content),
            replayed: false,
            warnings: [],
          };
        },
      );
      const remote = {
        uploadFile: upload,
        getTree: async () => ({
          entries: [
            { path: "_assets", type: "directory", hidden: false },
            ...(await Promise.all(
              [...server].map(async ([path, content]) => ({
                path,
                type: "file",
                revision: await sha256Digest(content),
                size: content.length,
                hidden: false,
              })),
            )),
          ],
        }),
        readFile: async (path: string) => ({
          kind: "binary",
          revision: await sha256Digest(server.get(path) as Uint8Array),
          size: server.get(path)?.length ?? 0,
          mediaType: "application/octet-stream",
        }),
        readFileBytes: async (path: string) => server.get(path),
      } as unknown as BrowserApi;
      const makeEngine = () =>
        new SyncEngine({
          database: database as SlateDatabase,
          vault,
          transport: new BrowserSyncTransport(remote),
        });
      let engine = makeEngine();
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      const request = {
        operationId: "retained-offline-share",
        actor: "user",
        client: "slate-web",
        path: originalPath,
        deduplicate: "true" as const,
        attachment: true as const,
        content: new Blob([bytes], { type: "application/octet-stream" }),
      };
      vi.stubGlobal("navigator", { onLine: false });
      try {
        await expect(api.uploadFile?.(request)).resolves.toMatchObject({
          queued: true,
          path: effectivePath,
        });
        const pending = await database.get(
          "pendingOperations",
          request.operationId,
        );
        await expect(api.uploadFile?.(request)).resolves.toMatchObject({
          queued: true,
          path: effectivePath,
        });
        expect(
          await database.get("pendingOperations", request.operationId),
        ).toEqual(pending);
        expect(upload).not.toHaveBeenCalled();
        await expect(
          api.uploadFile?.({ ...request, deduplicate: "false" }),
        ).rejects.toThrow("operation_id_reused");
        await expect(
          api.uploadFile?.({ ...request, content: new Blob(["changed"]) }),
        ).rejects.toThrow("operation_id_reused");
        vi.stubGlobal("navigator", { onLine: true });
        if (external) {
          server.set(effectivePath, existing);
          await engine.synchronize();
          const conflict = await storedConflict(database, request.operationId);
          expect(conflict).toMatchObject({
            upload: {
              offlineRequest: {
                operationId: request.operationId,
                path: originalPath,
              },
              content: bytes,
            },
            serverBytes: existing,
          });
          await expect(api.uploadFile?.(request)).rejects.toMatchObject({
            status: 409,
            code: "upload_conflict",
          });
          await expect(
            api.uploadFile?.({ ...request, deduplicate: "false" }),
          ).rejects.toThrow("operation_id_reused");
          await expect(
            api.uploadFile?.({ ...request, content: new Blob(["changed"]) }),
          ).rejects.toThrow("operation_id_reused");
          expect(await storedConflict(database, request.operationId)).toEqual(
            conflict,
          );
          expect(await database.count("pendingOperations")).toBe(0);
          expect(upload).toHaveBeenCalledOnce();
          await engine.stop();
          database.close();
          database = await openSlateDatabase(databaseName);
          engine = makeEngine();
          await engine.initializeLocal();
          api = createOfflineApi(
            remote,
            database,
            vault,
            engine,
            new DraftQueue({ database }),
          );
          vi.stubGlobal("navigator", { onLine: false });
          await expect(api.uploadFile?.(request)).rejects.toMatchObject({
            status: 409,
            code: "upload_conflict",
          });
          expect(await storedConflict(database, request.operationId)).toEqual(
            conflict,
          );
          expect(upload).toHaveBeenCalledOnce();
          await engine.resolveConflict(request.operationId, "server");
          expect(await database.count("conflicts")).toBe(0);
          expect(await vault.read(effectivePath)).toEqual(existing);
          return;
        }
        await expect(api.uploadFile?.(request)).resolves.toMatchObject({
          queued: false,
          path: effectivePath,
        });
        await engine.synchronize();
        expect(await database.count("pendingOperations")).toBe(0);
        expect(upload).toHaveBeenCalledOnce();
        await engine.stop();
        database.close();
        database = await openSlateDatabase(databaseName);
        engine = makeEngine();
        await engine.initializeLocal();
        api = createOfflineApi(
          remote,
          database,
          vault,
          engine,
          new DraftQueue({ database }),
        );
        vi.stubGlobal("navigator", { onLine: false });
        await expect(api.uploadFile?.(request)).resolves.toMatchObject({
          queued: false,
          path: effectivePath,
        });
        await expect(
          api.uploadFile?.({ ...request, path: "_assets/other.bin" }),
        ).rejects.toThrow("operation_id_reused");
        expect(await database.count("pendingOperations")).toBe(0);
        expect(upload).toHaveBeenCalledOnce();
        expect(await vault.read(effectivePath)).toEqual(bytes);
        if (collision) expect(await vault.read(originalPath)).toEqual(existing);
      } finally {
        await engine.stop();
      }
    },
  );

  test("replays an offline upload confirmed before the v7 migration without uploading it again", async () => {
    const bytes = Uint8Array.from([0, 255, 3]);
    const offlineRequest = {
      operationId: "v6-offline-upload",
      actor: "user",
      client: "slate-web",
      path: "_assets/share.bin",
    };
    // The row v6 queued offline, then deleted when it wrote the receipt.
    const sent: HydratedPendingOperation = {
      operationId: offlineRequest.operationId,
      path: offlineRequest.path,
      baseRevision: `local-upload:${offlineRequest.operationId}`,
      content: "",
      createdAt: 1,
      upload: {
        actor: offlineRequest.actor,
        client: offlineRequest.client,
        content: bytes,
        mediaType: "application/octet-stream",
        offlineRequest,
      },
    };
    await createV6Database({
      settings: [
        {
          key: `syncOperationOutcome:${offlineRequest.operationId}`,
          value: JSON.stringify({
            operationId: offlineRequest.operationId,
            path: sent.path,
            revision: "server-1",
            operationFingerprint: await legacyOperationFingerprint(sent),
            contentDigest: createHash("sha256").update(bytes).digest("hex"),
            offlineUpload: {
              request: offlineRequest,
              mediaType: "application/octet-stream",
            },
          }),
        },
      ],
    });
    await upgradeSlateDatabase(databaseName);
    database = await openSlateDatabase(databaseName);
    const upload = vi.fn<NonNullable<BrowserApi["uploadFile"]>>();
    const remote = { uploadFile: upload } as unknown as BrowserApi;
    const vault = new MemoryVault();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    try {
      await expect(
        api.uploadFile?.({
          ...offlineRequest,
          content: new Blob([bytes], { type: "application/octet-stream" }),
        }),
      ).resolves.toEqual({
        operationId: "v6-offline-upload",
        kind: "upload",
        path: "_assets/share.bin",
        revision: "server-1",
        replayed: true,
        warnings: [],
        queued: false,
      });
      expect(upload).not.toHaveBeenCalled();
    } finally {
      await engine.stop();
    }
  });

  test("returns an upload confirmed before the v7 migration by its v6 fingerprint without uploading it again", async () => {
    const bytes = Uint8Array.from([0, 255, 3]);
    const request = {
      operationId: "v6-upload",
      actor: "user",
      client: "slate-web",
      path: "photo.bin",
    };
    // The row v6 sent online, then deleted when it wrote the receipt.
    const sent: HydratedPendingOperation = {
      operationId: request.operationId,
      path: request.path,
      baseRevision: `local-upload:${request.operationId}`,
      content: "",
      createdAt: 1,
      upload: {
        actor: request.actor,
        client: request.client,
        content: bytes,
        mediaType: "application/octet-stream",
        request: { kind: "upload", path: request.path },
      },
    };
    const confirmed = {
      operationId: "v6-upload",
      kind: "upload",
      path: "photo.bin",
      revision: "server-1",
      replayed: false,
      warnings: [],
    };
    await createV6Database({
      settings: [
        {
          key: `syncOperationOutcome:${request.operationId}`,
          value: JSON.stringify({
            operationId: request.operationId,
            path: sent.path,
            revision: "server-1",
            // A resend matches this receipt only when its fingerprint is equal.
            operationFingerprint: await legacyOperationFingerprint(sent),
            contentDigest: createHash("sha256").update(bytes).digest("hex"),
            createdAt: sent.createdAt,
            result: confirmed,
          }),
        },
      ],
    });
    await upgradeSlateDatabase(databaseName);
    database = await openSlateDatabase(databaseName);
    const upload = vi.fn<NonNullable<BrowserApi["uploadFile"]>>();
    const remote = { uploadFile: upload } as unknown as BrowserApi;
    const vault = new MemoryVault();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    try {
      await expect(
        api.uploadFile?.({
          ...request,
          content: new Blob([bytes], { type: "application/octet-stream" }),
        }),
      ).resolves.toEqual({ ...confirmed, queued: false });
      expect(upload).not.toHaveBeenCalled();
    } finally {
      await engine.stop();
    }
  });

  test("retains an upload's original request while its canonical path is unknown", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const original = Uint8Array.from([0, 10, 255]);
    const incoming = Uint8Array.from([0, 20, 255]);
    await database.put("replica", {
      path: "image.png",
      kind: "binary",
      revision: "original-1",
      size: 3,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
      entryType: "file",
    });
    await vault.write("image.png", original);
    const sending = deferred<never>();
    const remote = {
      uploadFile: () => sending.promise,
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const result = await api.uploadFile?.({
      operationId: "stalled-upload",
      actor: "user",
      client: "slate-web",
      path: "image.png",
      deduplicate: "true",
      content: new Blob([incoming], { type: "image/png" }),
    });
    expect(result).toMatchObject({ queued: true, canonicalPending: true });
    expect(await vault.read("image.png")).toEqual(original);
    expect(await storedPending(database, "stalled-upload")).toMatchObject({
      upload: {
        content: incoming,
        request: { path: "image.png", deduplicate: "true" },
      },
    });
    await expect(
      api.readEditingFile?.("image.png", false),
    ).resolves.toMatchObject({ kind: "binary", revision: "original-1" });
    try {
      await expect(
        api.trashEntry({
          operationId: "trash-original",
          actor: "user",
          client: "slate-web",
          path: "image.png",
          baseRevision: "original-1",
        }),
      ).rejects.toThrow("trash_blocked_by_unsynced_work");
    } finally {
      sending.reject(new NetworkError(new TypeError("offline")));
      await engine.stop();
    }
  }, 2_000);

  test.each(["rename", "dedup"])(
    "recovers an upload's %s result with its original request after reload",
    async (mode) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const old = new TextEncoder().encode("old asset");
      const incoming = new TextEncoder().encode("new upload");
      const oldRevision = createHash("sha256").update(old).digest("hex");
      const revision = createHash("sha256").update(incoming).digest("hex");
      const canonical = mode === "rename" ? "original-2.html" : "reused.html";
      for (const path of [
        "original.html",
        ...(mode === "dedup" ? [canonical] : []),
      ]) {
        await database.put("replica", {
          path,
          kind: "html",
          revision: oldRevision,
          size: old.length,
          synced: true,
          onlineOnly: false,
          lastAccessed: 1,
          entryType: "file",
          textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
        });
        await vault.write(path, old);
      }
      if (mode === "dedup")
        await database.put("drafts", {
          path: canonical,
          revision: 1,
          baseRevision: oldRevision,
          content: "unsynced local edit",
          updatedAt: 1,
        });
      const lost = deferred<never>();
      const requests: string[] = [];
      const response = {
        operationId: "same-upload",
        kind: "upload" as const,
        path: canonical,
        revision,
        replayed: true,
        warnings: [],
      };
      const remote = {
        uploadFile: async (
          request: Parameters<NonNullable<BrowserApi["uploadFile"]>>[0],
        ) => {
          const serialized = JSON.stringify([
            request.operationId,
            request.path,
            request.deduplicate,
            request.exactPath,
            [...new Uint8Array(await request.content.arrayBuffer())],
          ]);
          requests.push(serialized);
          if (requests.length === 1) return lost.promise;
          if (serialized !== requests[0])
            throw new ApiError(409, "operation_id_reused");
          return response;
        },
      } as unknown as BrowserApi;
      let engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await expect(
        api.uploadFile?.({
          operationId: "same-upload",
          actor: "user",
          client: "slate-web",
          path: "original.html",
          deduplicate: "true",
          attachment: true,
          content: new Blob([incoming], { type: "text/html" }),
        }),
      ).resolves.toMatchObject({ canonicalPending: true });
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      lost.reject(new NetworkError(new TypeError("response lost")));
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await engine.initializeLocal();
      await engine.synchronize();
      expect(
        await database.get("pendingOperations", "same-upload"),
      ).toBeUndefined();
      expect((await engine.operationOutcome("same-upload"))?.status).toBe(
        "saved",
      );
      expect(engine.state.uploadRequests).toContainEqual(
        expect.objectContaining({
          operationId: "same-upload",
          paths: [canonical],
          pending: false,
          attachment: true,
        }),
      );
      expect(await vault.read("original.html")).toEqual(old);
      if (mode === "rename") {
        expect(await vault.read(canonical)).toEqual(incoming);
        await expect(
          api.readEditingFile?.(canonical, false),
        ).resolves.toMatchObject({ content: "new upload", revision });
      } else {
        expect(new TextDecoder().decode(await vault.read(canonical))).toBe(
          "unsynced local edit",
        );
        expect(await database.get("replica", canonical)).toMatchObject({
          revision: oldRevision,
        });
      }
      expect(requests).toHaveLength(2);
      expect(requests[1]).toBe(requests[0]);
      const pendingBeforeResume = await database.count("pendingOperations");
      const stateBeforeResume = engine.state.pendingCount;
      vi.stubGlobal("navigator", { onLine: false });
      const resumed = await api.uploadFile?.({
        operationId: "same-upload",
        actor: "user",
        client: "slate-web",
        path: "original.html",
        deduplicate: "true",
        attachment: true,
        content: new Blob([incoming], { type: "text/html" }),
      });
      const confirmation = resumed?.canonicalPending
        ? resumed.completion
        : resumed;
      await expect(
        Promise.race([
          confirmation,
          new Promise((resolve) => setTimeout(() => resolve("blocked"), 900)),
        ]),
      ).resolves.toMatchObject({ path: canonical });
      expect(
        await database.get("pendingOperations", "same-upload"),
      ).toBeUndefined();
      expect(await database.count("pendingOperations")).toBe(
        pendingBeforeResume,
      );
      expect(engine.state.pendingCount).toBe(stateBeforeResume);
      expect(requests).toHaveLength(2);
      await expect(
        api.uploadFile?.({
          operationId: "same-upload",
          actor: "user",
          client: "slate-web",
          path: "original.html",
          deduplicate: "true",
          attachment: true,
          content: new Blob(["changed"], { type: "text/html" }),
        }),
      ).rejects.toThrow("operation_id_reused");
      await engine.stop();
    },
  );

  test.each(["move", "undo"])(
    "keeps cached files usable while a stalled %s recovery remains pending",
    async (kind) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      await database.put("replica", {
        path: "cached.md",
        kind: "text",
        revision: "cached-1",
        size: 6,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
      });
      await vault.write("cached.md", new TextEncoder().encode("cached"));
      if (kind === "move") {
        await database.put("moveIntents", {
          operationId: "recovering",
          actor: "user",
          client: "slate-web",
          sourcePath: "cached.md",
          destinationPath: "renamed.md",
          baseRevision: "cached-1",
          createdAt: 1,
          status: "moving",
          mappings: [],
        });
      } else {
        await database.put("undoIntents", {
          operationId: "recovering",
          actor: "user",
          client: "slate-web",
          targetOperationId: "previous-move",
          createdAt: 1,
        });
      }
      const started = deferred<void>();
      vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => {
        started.resolve();
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        });
      });
      const gate = new TestMutationGateCoordinator().client();
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(browserApi),
        mutationGate: gate,
      });
      const api = createOfflineApi(
        browserApi,
        database,
        vault,
        engine,
        new DraftQueue({ database, mutationGate: gate }),
        gate,
      );
      const recovering = api.getTree().catch(() => undefined);
      await started.promise;

      await expect(
        api.readEditingFile?.("cached.md", false),
      ).resolves.toMatchObject({ content: "cached", revision: "cached-1" });
      await recovering;
      expect(
        await database.get(
          kind === "move" ? "moveIntents" : "undoIntents",
          "recovering",
        ),
      ).toBeDefined();
      expect(new TextDecoder().decode(await vault.read("cached.md"))).toBe(
        "cached",
      );
    },
    2_000,
  );

  test("opens a previously synchronized empty tree without waiting for the server", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let available = true;
    const remote = {
      getTree: () =>
        available ? Promise.resolve({ entries: [] }) : new Promise(() => {}),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    await api.getTree();
    available = false;
    await expect(api.getCachedTree?.()).resolves.toEqual({ entries: [] });
  }, 2_000);

  test.each(["tree", "editing file"])(
    "opens the cached %s without waiting for the server",
    async (kind) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      await database.put("replica", {
        path: "cached.md",
        kind: "text",
        revision: "cached-revision",
        size: 12,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
        hidden: false,
      });
      await vault.write("cached.md", new TextEncoder().encode("cached value"));
      const remote = {
        getTree: () => new Promise(() => {}),
        readFile: () => new Promise(() => {}),
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );

      if (kind === "tree") {
        await expect(api.getCachedTree?.()).resolves.toMatchObject({
          entries: [{ path: "cached.md", type: "file" }],
        });
      } else {
        await expect(api.readEditingFile?.("cached.md")).resolves.toMatchObject(
          {
            kind: "text",
            content: "cached value",
            revision: "cached-revision",
          },
        );
      }
    },
    2_000,
  );

  test.each(["editing", "read-only"])(
    "opens uncached text for %s while the first Vault import is still reading",
    async (mode) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const backgroundStarted = deferred<void>();
      const releaseBackground = deferred<void>();
      const selectedStarted = deferred<void>();
      const releaseSelected = deferred<void>();
      const response = {
        kind: "text",
        content: "First download",
        size: 14,
        revision: "server-revision",
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      };
      const path = "first.md";
      const entries = [{ path, type: "file", hidden: false, size: 14 }];
      vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
        if (input === "/api/v1/tree") return Response.json({ entries });
        if (input !== "/api/v1/files?path=first.md")
          throw new Error(`Unexpected request: ${input}`);
        if (init?.priority === "low") {
          backgroundStarted.resolve();
          await releaseBackground.promise;
        } else {
          selectedStarted.resolve();
          init?.signal?.addEventListener(
            "abort",
            () => releaseSelected.reject(init.signal?.reason),
            { once: true },
          );
          await releaseSelected.promise;
        }
        return Response.json(response);
      });
      const transport = new BrowserSyncTransport(browserApi);
      const engine = new SyncEngine({ database, vault, transport });
      const api = createOfflineApi(
        browserApi,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await expect(api.getCachedTree?.()).resolves.toMatchObject({ entries });
      expect(await vault.read(path)).toBeUndefined();
      const listing = transport.listEntries();
      try {
        await backgroundStarted.promise;
        vi.useFakeTimers({
          toFake: ["setTimeout", "clearTimeout", "performance"],
        });
        const { signal } = new AbortController();
        const opened =
          mode === "editing"
            ? api.readEditingFile?.(path, true, signal)
            : api.readCachedFile?.(path, "high", signal);
        await selectedStarted.promise;
        await vi.advanceTimersByTimeAsync(1_750);
        releaseSelected.resolve();
        await expect(opened).resolves.toMatchObject({
          content: "First download",
          revision: "server-revision",
        });
        expect(new TextDecoder().decode(await vault.read(path))).toBe(
          "First download",
        );
      } finally {
        vi.useRealTimers();
        releaseBackground.resolve();
        await listing;
      }
    },
  );

  test.each([
    ["editing", "first.md", 2_000],
    ["read-only", "first.md", 2_000],
    ["editing", "video.mp4", 30_000],
    ["read-only", "video.mp4", 30_000],
  ] as const)(
    "shares the selected %s deadline for %s across stale responses",
    async (mode, path, deadline) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const transport = new BrowserSyncTransport(browserApi);
      const engine = new SyncEngine({ database, vault, transport });
      const api = createOfflineApi(
        browserApi,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      const onlineOnly = path === "video.mp4";
      const file = onlineOnly
        ? {
            kind: "binary" as const,
            revision: "rev-1",
            size: 314_572_800,
            mediaType: "video/mp4",
          }
        : {
            kind: "text" as const,
            revision: "rev-1",
            size: 3,
            content: "old",
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          };
      await database.put("replica", {
        path,
        kind: onlineOnly ? "binary" : "metadata",
        revision: onlineOnly ? file.revision : "metadata",
        size: file.size,
        synced: true,
        lastAccessed: 1,
        onlineOnly: true,
        entryType: "file",
        ...(onlineOnly ? { cacheExclusion: "quota" as const } : {}),
      });
      const first = deferred<Response>();
      const started = deferred<void>();
      const retried = deferred<AbortSignal>();
      let requests = 0;
      vi.stubGlobal("fetch", (_input: string, init: RequestInit) => {
        if (++requests === 1) {
          started.resolve();
          return first.promise;
        }
        const signal = init.signal;
        if (!signal) throw new Error("missing selection signal");
        retried.resolve(signal);
        return new Promise<Response>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        );
      });
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "performance"],
      });
      try {
        const { signal } = new AbortController();
        const opened =
          mode === "editing"
            ? api.readEditingFile?.(path, true, signal)
            : api.readCachedFile?.(path, "high", signal);
        await started.promise;
        await database.put("settings", { key: "mutationEpoch", value: 1 });
        await vi.advanceTimersByTimeAsync(1_750);
        first.resolve(Response.json(file));
        const retry = await retried.promise;
        const unavailable = expect(opened).rejects.toThrow(
          "offline_file_unavailable",
        );
        await vi.advanceTimersByTimeAsync(deadline - 1_750 - 1);
        const abortedEarly = retry.aborted;
        await vi.advanceTimersByTimeAsync(1);
        await unavailable;
        expect(abortedEarly).toBe(false);
        expect(retry.aborted).toBe(true);
        expect(requests).toBe(2);
        expect(await vault.read(path)).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test("draft recovery can finish while opening a file waits for the mutation lock", async () => {
    const transport = new BrowserSyncTransport(browserApi);
    vi.stubGlobal("fetch", async () => new Response("original"));
    const release = deferred<void>();
    const opening = transport.withForegroundDownload(() => release.promise);
    try {
      const recovery = transport.readEntry(
        { path: "old.md", kind: "text", revision: "base", size: 8 },
        "draft-recovery",
      );
      expect(
        await Promise.race([
          recovery,
          new Promise((resolve) => setImmediate(() => resolve("blocked"))),
        ]),
      ).toEqual(new TextEncoder().encode("original"));
    } finally {
      release.resolve();
      await opening;
    }
  });

  test.each(["success", "failure", "close"])(
    "resumes background metadata and bytes after foreground download %s",
    async (outcome) => {
      const bytes = new Uint8Array([0, 128, 255]);
      const revision = createHash("sha256").update(bytes).digest("hex");
      const firstRead = deferred<void>();
      const releaseFirstBatch = deferred<void>();
      const releaseDownload = deferred<void>();
      let pauseExpected = false;
      const readsDuringPause: string[] = [];
      const paths = Array.from(
        { length: 33 },
        (_, index) => `raw-${index}.bin`,
      );
      const remote = {
        getTree: async () => ({
          entries: paths.map((path) => ({ path, type: "file", hidden: false })),
        }),
        readFile: async (path: string) => {
          if (pauseExpected) readsDuringPause.push(path);
          firstRead.resolve();
          if (path !== "raw-32.bin") await releaseFirstBatch.promise;
          return { kind: "binary", revision, size: bytes.length };
        },
      } as unknown as BrowserApi;
      vi.stubGlobal("fetch", async (input: string) => {
        if (pauseExpected) readsDuringPause.push(input);
        return new Response(bytes);
      });
      const transport = new BrowserSyncTransport(remote);
      let listed = false;
      const listing = transport.listEntries().then((entries) => {
        listed = true;
        return entries;
      });
      let download: Promise<unknown> | undefined;
      let reading: Promise<string | Uint8Array> | undefined;
      try {
        await firstRead.promise;
        pauseExpected = true;
        download = transport
          .withForegroundDownload(async () => {
            await releaseDownload.promise;
            if (outcome === "failure") throw new Error("ZIP failed");
            return "downloaded";
          })
          .catch((error: Error) => error.message);
        reading = transport.readEntry({
          path: "raw.bin",
          kind: "binary",
          revision,
          size: bytes.length,
        });
        releaseFirstBatch.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(listed).toBe(false);
        expect(readsDuringPause).toEqual([]);
        pauseExpected = false;
        if (outcome === "close") transport.resumeBackgroundReads();
        else releaseDownload.resolve();
        expect(
          (await listing).map((entry) => [entry.path, entry.revision]),
        ).toEqual(paths.map((path) => [path, revision]));
        expect(await reading).toEqual(bytes);
        releaseDownload.resolve();
        expect(await download).toBe(
          outcome === "failure" ? "ZIP failed" : "downloaded",
        );
      } finally {
        pauseExpected = false;
        releaseFirstBatch.resolve();
        releaseDownload.resolve();
        await Promise.allSettled([listing, download, reading]);
      }
    },
  );

  test("deprioritizes background file requests while preserving foreground requests and bytes", async () => {
    const bytes = new Uint8Array([0, 128, 255]);
    const revision = createHash("sha256").update(bytes).digest("hex");
    const file = {
      kind: "binary",
      revision,
      size: bytes.length,
      mediaType: "application/octet-stream",
    };
    const requests: Array<{ path: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      requests.push({ path: input, init });
      if (input === "/api/v1/tree") {
        return Response.json({
          entries: [
            {
              path: "raw.bin",
              type: "file",
              hidden: false,
              size: bytes.length,
            },
          ],
        });
      }
      if (input.startsWith("/api/v1/files?")) return Response.json(file);
      if (input.startsWith("/api/v1/content?")) return new Response(bytes);
      throw new Error(`unexpected request: ${input}`);
    });

    const transport = new BrowserSyncTransport(browserApi);
    const entries = await transport.listEntries();
    expect(entries).toEqual([
      expect.objectContaining({ path: "raw.bin", revision, kind: "binary" }),
    ]);
    for (const entry of entries) {
      expect(await transport.readEntry(entry)).toEqual(bytes);
    }
    expect(await browserApi.readFile("raw.bin")).toEqual(file);
    expect(await browserApi.readFileBytes?.("raw.bin")).toEqual(bytes);
    expect(
      requests
        .filter(({ path }) => path !== "/api/v1/tree")
        .map(({ path, init }) => ({
          path,
          priority: init?.priority,
          credentials: init?.credentials,
          serverContent: new Headers(init?.headers).get(
            "X-Slate-Server-Content",
          ),
        })),
    ).toEqual([
      {
        path: "/api/v1/files?path=raw.bin",
        priority: "low",
        credentials: "same-origin",
        serverContent: null,
      },
      {
        path: "/api/v1/content?path=raw.bin",
        priority: "low",
        credentials: "same-origin",
        serverContent: "true",
      },
      {
        path: "/api/v1/files?path=raw.bin",
        priority: undefined,
        credentials: "same-origin",
        serverContent: null,
      },
      {
        path: "/api/v1/content?path=raw.bin",
        priority: undefined,
        credentials: "same-origin",
        serverContent: "true",
      },
    ]);
  });

  test("marks editing reads that return this browser's unsynced text", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    await vault.write("note.md", new TextEncoder().encode("server text"));
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      entryType: "file",
      revision: "server-1",
      size: 11,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });
    const remote = {} as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const replica = await api.readEditingFile?.("note.md", false);
    expect(replica).toMatchObject({
      content: "server text",
      revision: "server-1",
    });
    expect(replica?.localEdit).toBeUndefined();

    await database.put("pendingOperations", {
      operationId: "queued",
      path: "note.md",
      baseRevision: "server-1",
      content: "queued text",
      createdAt: 2,
    });
    expect(await api.readEditingFile?.("note.md", false)).toMatchObject({
      content: "queued text",
      queuedOperationId: "queued",
      localEdit: true,
    });

    await database.put("drafts", {
      path: "note.md",
      revision: 1,
      baseRevision: "server-1",
      content: "draft text",
      updatedAt: 3,
    });
    expect(await api.readEditingFile?.("note.md", false)).toMatchObject({
      content: "draft text",
      localEdit: true,
    });
    await engine.stop();
  });

  test.each(["local", "server"] as const)(
    "keeps the latest conflicting text visible until explicit %s resolution",
    async (choice) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      await vault.write("note.md", new TextEncoder().encode("server text"));
      await database.put("replica", {
        path: "note.md",
        kind: "text",
        entryType: "file",
        revision: "server-2",
        size: 11,
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
      });
      const original = {
        path: "note.md",
        baseRevision: "server-1",
        serverRevision: "server-2",
        serverValue: "server text",
      };
      await database.put("conflicts", {
        ...original,
        operationId: "a-older",
        localValue: "older local",
        createdAt: 1,
      });
      await database.put("conflicts", {
        ...original,
        operationId: "z-latest",
        localValue: "latest local",
        createdAt: 2,
      });
      await database.put("conflicts", {
        ...original,
        operationId: "other-file",
        path: "other.md",
        localValue: "other local",
        createdAt: 1,
      });
      const remote = {
        readFile: async () => {
          throw new NetworkError(new TypeError("offline"));
        },
        saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => ({
          operationId: request.operationId,
          kind: "save" as const,
          path: request.path,
          replayed: false,
          warnings: [],
          revision: "server-3",
          content: request.content,
        }),
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      expect(await api.readEditingFile?.("note.md", false)).toMatchObject({
        content: "latest local",
      });
      expect(await api.readFile("note.md")).toMatchObject({
        content: "latest local",
      });
      expect(await database.getAll("conflicts")).toHaveLength(3);

      await engine.resolveConflict("z-latest", choice, "latest local");
      if (choice === "local") await engine.synchronize();

      expect(await api.readEditingFile?.("note.md", false)).toMatchObject({
        content: choice === "local" ? "latest local" : "server text",
      });
      expect(
        (await database.getAll("conflicts")).map((entry) => entry.operationId),
      ).toEqual(["other-file"]);
    },
  );

  test("preserves newer and different-base conflicts during explicit text resolution", async () => {
    database = await openSlateDatabase(databaseName);
    const selected = {
      operationId: "selected",
      path: "note.md",
      baseRevision: "base",
      serverRevision: "server",
      localValue: "selected local",
      serverValue: "server text",
      createdAt: 2,
    };
    const newer = {
      ...selected,
      operationId: "newer",
      localValue: "newer local",
      createdAt: 3,
    };
    const differentBase = {
      ...selected,
      operationId: "different-base",
      baseRevision: "other-base",
      createdAt: 1,
    };
    for (const conflict of [selected, newer, differentBase])
      await database.put("conflicts", conflict);
    const engine = new SyncEngine({
      database,
      vault: new MemoryVault(),
      transport: new BrowserSyncTransport({} as BrowserApi),
    });

    const replacement = await engine.resolveConflict(
      "selected",
      "local",
      "selected local",
    );

    expect(replacement?.content).toBe("selected local");
    expect(await database.get("conflicts", "newer")).toEqual(newer);
    expect(await database.get("conflicts", "different-base")).toEqual(
      differentBase,
    );
    expect(await database.get("conflicts", "selected")).toBeUndefined();
  });

  test.each([
    [false, false, "local"],
    [true, false, "local"],
    [true, true, "local"],
    [true, true, "server"],
  ] as const)(
    "keeps consecutive offline edits after restart and reconnect: conflict %s, later input %s, choice %s",
    async (remoteConflict, laterInput, choice) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      let online = false;
      let revision = "server-1";
      let content = "initial";
      let saves = 0;
      const remote = {
        readFile: async () => ({
          kind: "text",
          content,
          revision,
          size: content.length,
        }),
        saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          if (request.baseRevision !== revision)
            throw new ApiError(409, "revision_conflict");
          content = request.content;
          revision = `server-${++saves + 1}`;
          return {
            operationId: request.operationId,
            kind: "save" as const,
            path: request.path,
            replayed: false,
            warnings: [],
            revision,
            content,
          };
        },
      } as unknown as BrowserApi;
      const makeEngine = () =>
        new SyncEngine({
          database: database as SlateDatabase,
          vault,
          transport: new BrowserSyncTransport(remote),
          readPersistence: async () => true,
        });
      let engine = makeEngine();
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      let baseRevision = revision;
      for (const [index, value] of [
        "first edit",
        "second edit",
        "latest edit",
        ...(laterInput ? ["input after selection"] : []),
      ].entries()) {
        const saved = await api.saveText({
          operationId: `offline-edit-${index}`,
          actor: "user",
          client: "slate-web",
          path: "note.md",
          baseRevision,
          content: value,
          autoMerge: index === 0,
          ...(index > 0
            ? { precedingOperationId: `offline-edit-${index - 1}` }
            : {}),
        });
        expect(saved.queued).toBe(true);
        baseRevision = saved.revision as string;
      }
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      engine = makeEngine();
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      expect(await api.readEditingFile?.("note.md", false)).toMatchObject({
        content: laterInput ? "input after selection" : "latest edit",
      });

      if (remoteConflict) {
        content = "remote edit";
        revision = "remote-revision";
      }
      online = true;
      await engine.synchronize();
      if (remoteConflict) {
        expect(await database.get("conflicts", "offline-edit-0")).toMatchObject(
          { localValue: "first edit" },
        );
        if (laterInput) {
          const before = await database.getAll("pendingOperations");
          const conflicts = await database.getAll("conflicts");
          const bytes = await vault.read("note.md");
          await expect(
            engine.resolveConflict("offline-edit-0", choice, "latest edit"),
          ).rejects.toThrow("conflict_selection_changed");
          expect(await database.getAll("pendingOperations")).toEqual(before);
          expect(await database.getAll("conflicts")).toEqual(conflicts);
          expect(await vault.read("note.md")).toEqual(bytes);
        }
        await engine.resolveConflict(
          "offline-edit-0",
          choice,
          laterInput ? "input after selection" : "latest edit",
        );
        await engine.synchronize();
      }

      const selected =
        choice === "local"
          ? laterInput
            ? "input after selection"
            : "latest edit"
          : "remote edit";
      expect(content).toBe(selected);
      expect(new TextDecoder().decode(await vault.read("note.md"))).toBe(
        selected,
      );
      expect(await api.readEditingFile?.("note.md", false)).toMatchObject({
        content: selected,
      });
      expect(await database.getAll("pendingOperations")).toEqual([]);
      expect(await database.getAll("conflicts")).toEqual([]);
    },
  );

  test.each([false, true])(
    "keeps verified binary bytes after metadata reads only for the same revision (changed: %s)",
    async (changed) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const content = new Uint8Array([0, 128, 255]);
      const revision = createHash("sha256").update(content).digest("hex");
      await vault.write("audio.wav", content);
      await database.put("replica", {
        path: "audio.wav",
        kind: "binary",
        entryType: "file",
        revision,
        size: content.length,
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
        updatedAt: "2026-08-31T00:00:00.000Z",
        mediaType: "audio/wav",
      });
      let online = true;
      const remote = {
        readFile: async () => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          return {
            kind: "binary",
            revision: changed ? "new-revision" : revision,
            size: content.length,
            mediaType: "audio/wav",
            updatedAt: "2026-08-31T00:00:00.000Z",
          };
        },
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await api.readFile("audio.wav");
      expect(await database.get("replica", "audio.wav")).toMatchObject({
        onlineOnly: changed,
      });
      expect(await vault.read("audio.wav")).toEqual(content);
      online = false;
      if (changed)
        await expect(api.readFile("audio.wav")).rejects.toThrow(
          "offline_file_unavailable",
        );
      else
        await expect(api.readFile("audio.wav")).resolves.toMatchObject({
          kind: "binary",
          revision,
          updatedAt: "2026-08-31T00:00:00.000Z",
        });
      await engine.stop();
    },
  );

  test("previews 324 cached Markdown files and rechecks work at confirmation", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    await database.put("settings", { key: "autoUpdateLinks", value: true });
    await database.put("replica", {
      path: "folder",
      entryType: "directory",
      kind: "metadata",
      revision: "directory",
      size: 0,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });
    for (let index = 0; index < 324; index++) {
      const path = index ? `reference-${index}.md` : "folder/note.md";
      const content = index ? "[note](folder/note.md)\n" : "original\n";
      await vault.write(path, new TextEncoder().encode(content));
      await database.put("replica", {
        path,
        entryType: "file",
        kind: "text",
        revision: path,
        size: content.length,
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
        textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
      });
    }
    const delayedDatabase = new Proxy(database, {
      get(target, property) {
        if (property === "getAll")
          return async (...args: Parameters<SlateDatabase["getAll"]>) => {
            if (args[0] === "settings")
              await new Promise((resolve) => setTimeout(resolve, 8));
            return target.getAll(...args);
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const moves = new OfflineMoves(
      {} as BrowserApi,
      delayedDatabase,
      vault,
      new TestMutationGateCoordinator().client(),
      () => {},
    );
    const started = performance.now();
    const preview = await moves.preview(
      "user",
      "web",
      [{ sourcePath: "folder", destinationPath: "moved" }],
      false,
    );
    reportTiming("preview cached files", performance.now() - started, 2_000);
    expect(preview.files).toHaveLength(323);
    await database.put("drafts", {
      path: "reference-1.md",
      content: "new draft",
      baseRevision: "reference-1.md",
      revision: 1,
      updatedAt: 1,
    });
    await expect(
      moves.confirm({
        operationId: "confirm",
        actor: "user",
        client: "web",
        sourcePath: "folder",
        destinationPath: "moved",
        confirmationId: preview.confirmationId,
      }),
    ).rejects.toThrow("move_blocked_by_unsynced_work");
    expect(await vault.read("folder/note.md")).toEqual(
      new TextEncoder().encode("original\n"),
    );
    expect(await vault.read("moved/note.md")).toBeUndefined();
  }, 15_000);

  test("confirms HTTP saves without secure-context crypto APIs and recovers draft IDs", async () => {
    vi.stubGlobal("crypto", {
      getRandomValues: crypto.getRandomValues.bind(crypto),
    });
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const content = "HTTP 保存本文\n".repeat(15);
    const remote = {
      saveText: vi.fn(async (request) => ({
        operationId: request.operationId,
        kind: "save",
        path: request.path,
        revision: "v2",
        content: request.content,
        replayed: false,
        warnings: [],
      })),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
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
        actor: "user",
        client: "slate-web",
        operationId: "http-save",
        path: "note.txt",
        baseRevision: "v1",
        content,
      }),
    ).resolves.toMatchObject({ revision: "v2", content });
    expect(await database.getAll("pendingOperations")).toEqual([]);
    expect(await sha256Digest(new TextEncoder().encode(content))).toBe(
      createHash("sha256").update(content).digest("hex"),
    );
    await database.put("drafts", {
      path: "note.txt",
      revision: 1,
      baseRevision: "v2",
      content: "recovered",
      updatedAt: Date.now(),
    });
    await engine.initializeLocal();
    expect(await database.getAll("pendingOperations")).toEqual([
      expect.objectContaining({
        path: "note.txt",
        content: "recovered",
        operationId: expect.stringMatching(
          /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u,
        ),
      }),
    ]);
    await engine.stop();
  });

  test("restores uploaded text bytes and editing sizes without trusting stored BOM metadata", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {} as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const cases = [
      {
        encoding: "utf-8",
        bom: false,
        bytes: [0xc3, 0xa9, 13, 10],
        text: "é\r\n",
      },
      {
        encoding: "utf-8",
        bom: false,
        bytes: [0xef, 0xbb, 0xbf, 97],
        text: "a",
      },
      { encoding: "utf-8", bom: true, bytes: [97], text: "a" },
      {
        encoding: "utf-8",
        bom: true,
        bytes: [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 97],
        text: "\uFEFFa",
      },
      { encoding: "utf-8", bom: false, bytes: [0xc3, 0x28], text: "\uFFFD(" },
      {
        encoding: "utf-16le",
        bom: true,
        bytes: [0xff, 0xfe, 0xe9, 0, 13, 0, 10, 0],
        text: "é\r\n",
      },
      {
        encoding: "utf-16be",
        bom: false,
        bytes: [0xfe, 0xff, 0, 0xe9, 0, 13, 0, 10],
        text: "é\r\n",
      },
    ] as const;
    const files = cases.map((item, index) => ({
      path: `${index}.txt`,
      content: Uint8Array.from(item.bytes),
      mediaType: "text/plain",
      textFormat: {
        encoding: item.encoding,
        bom: item.bom,
        newline: "crlf" as const,
      },
    }));
    const operation = {
      operationId: "restored-text-formats",
      path: files[0].path,
      content: "",
      baseRevision: "local-upload:restored-text-formats",
      createdAt: 10,
      upload: {
        actor: "user",
        client: "slate-web",
        content: files[0].content,
        mediaType: "text/plain",
        files,
      },
    };
    await putPendingOperation(database, operation);
    await engine.initializeLocal();
    for (const [index, item] of cases.entries()) {
      const path = files[index].path;
      const bytes = new TextEncoder().encode(item.text);
      expect(await vault.read(path)).toEqual(bytes);
      expect(await api.readEditingFile?.(path, false)).toMatchObject({
        kind: "text",
        content: item.text,
        baselineValue: item.text,
        size: bytes.byteLength,
      });
      await database.put("drafts", {
        path,
        revision: 1,
        baseRevision: "newer-draft-base",
        content: "newer 日本語\r\n",
        updatedAt: 11,
      });
      expect(await api.readEditingFile?.(path, false)).toMatchObject({
        content: "newer 日本語\r\n",
        baselineValue: item.text,
        revision: "newer-draft-base",
        size: new TextEncoder().encode("newer 日本語\r\n").byteLength,
      });
    }
    expect(await storedPending(database, operation.operationId)).toEqual(
      operation,
    );
    await engine.stop();
  });

  test("searches all offline-uploaded Markdown bodies and tags with local and remote search", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {
      uploadFile: vi.fn(),
      uploadFiles: vi.fn(),
      search: vi.fn(async () => {
        throw new NetworkError(new TypeError("offline"));
      }),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    await api.uploadFiles?.({
      operationId: "upload-search",
      actor: "user",
      client: "slate-web",
      parentPath: "",
      files: [
        new File(["firstkeyword #firsttag"], "first.md"),
        new File(
          [
            Uint8Array.from(
              encodeEditableText("secondkeyword #secondtag", {
                encoding: "utf-16le",
                bom: true,
                newline: "lf",
              }),
            ),
          ],
          "second.md",
        ),
      ],
    });
    for (const online of [false, true]) {
      if (online && remote.search)
        vi.mocked(remote.search).mockResolvedValue({
          results: [],
          scope: "vault",
          unavailablePaths: [],
        });
      expect((await api.search?.("firstkeyword"))?.results).toEqual([
        expect.objectContaining({ path: "first.md" }),
      ]);
      expect((await api.search?.("secondkeyword"))?.results).toEqual([
        expect.objectContaining({ path: "second.md" }),
      ]);
      expect(await api.listTags?.()).toEqual(
        expect.arrayContaining(["firsttag", "secondtag"]),
      );
    }
    await engine.stop();
  });

  test.each(["save", "trash"])(
    "retains the actual server text format after %s conflict selection for offline copy and download",
    async (operationKind) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const format = {
        encoding: "utf-16le" as const,
        bom: true,
        newline: "crlf" as const,
      };
      const content = "server choice\r\n";
      const remote = {
        saveText: async () => {
          throw new ApiError(409, "conflict");
        },
        trashEntry: async () => {
          throw new ApiError(409, "revision_conflict");
        },
        readFile: async () => ({
          kind: "text",
          content,
          revision: "v2",
          size: 32,
          ...format,
        }),
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await database.put("replica", {
        path: "note.txt",
        kind: "text",
        entryType: "file",
        revision: "v1",
        size: 4,
        synced: true,
        lastAccessed: 0,
        onlineOnly: false,
        textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
      });
      await vault.write("note.txt", new TextEncoder().encode("local"));
      if (operationKind === "trash") {
        vi.stubGlobal("navigator", { onLine: false });
        await api.trashEntry({
          operationId: "format-conflict",
          actor: "user",
          client: "slate-web",
          path: "note.txt",
          baseRevision: "v1",
        });
        vi.unstubAllGlobals();
      } else
        await engine.enqueue({
          operationId: "format-conflict",
          path: "note.txt",
          baseRevision: "v1",
          content: "local",
        });
      await engine.synchronize();
      await engine.resolveConflict(
        engine.state.conflicts[0].operationId,
        "server",
      );
      expect((await database.get("replica", "note.txt"))?.textFormat).toEqual(
        format,
      );
      vi.stubGlobal("navigator", { onLine: false });
      await expect(
        api.duplicateEntry({
          operationId: "format-copy",
          actor: "user",
          client: "slate-web",
          sourcePath: "note.txt",
          destinationPath: "copy.txt",
        }),
      ).resolves.toMatchObject({ queued: true });
      const copied = await storedPending(database, "format-copy");
      expect(
        copied?.serverRequest ? undefined : copied?.upload?.content,
      ).toEqual(encodeEditableText(content, format));
      await engine.stop();
    },
  );

  test.each(["draft", "pending", "resolved", "resolved-draft"] as const)(
    "reads the retained %s through the normal cache entry without editing locks",
    async (kind) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      await vault.write("note.md", new TextEncoder().encode("old text"));
      await database.put("replica", {
        path: "note.md",
        kind: "text",
        revision: "v1",
        size: 8,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
      });
      if (kind === "draft" || kind === "resolved-draft")
        await database.put("drafts", {
          path: "note.md",
          content: "retained draft",
          revision: 1,
          baseRevision: "v1",
          updatedAt: 2,
        });
      if (kind !== "draft")
        await database.put("pendingOperations", {
          operationId: "pending-save",
          path: "note.md",
          content: "retained pending",
          baseRevision: "v1",
          createdAt: 2,
          ...(kind.startsWith("resolved")
            ? {
                resolvedContent: "retained resolved",
                resolvedBaseRevision: "v2",
              }
            : {}),
        });
      vi.stubGlobal("navigator", { onLine: false });
      const remote = {} as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );

      await expect(api.readCachedFile?.("note.md")).resolves.toMatchObject({
        content: `retained ${kind === "resolved-draft" ? "draft" : kind}`,
        revision: "v1",
        ...(kind.startsWith("resolved")
          ? {
              baselineValue: "retained pending",
              queuedOperationId: "pending-save",
            }
          : {}),
      });
      expect(
        (await database.get("pendingOperations", "pending-save"))
          ?.confirmationRequired,
      ).toBeUndefined();
      expect(new TextDecoder().decode(await vault.read("note.md"))).toBe(
        "old text",
      );
    },
  );

  test("keeps directory scope for online drafts, offline files and unavailable paths", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    for (const path of [
      "context/ruby.md",
      "context/nested/ruby.md",
      "context-other/ruby.md",
    ]) {
      await vault.write(path, new TextEncoder().encode("Ruby cached"));
      await database.put("replica", {
        path,
        kind: "text",
        revision: "v1",
        size: 11,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
      });
    }
    for (const path of ["context/missing.md", "context-other/missing.md"]) {
      await database.put("replica", {
        path,
        kind: "text",
        revision: "v1",
        size: 11,
        synced: true,
        lastAccessed: 1,
        onlineOnly: true,
        entryType: "file",
      });
    }
    await database.put("drafts", {
      path: "context/ruby.md",
      content: "Ruby edited",
      revision: 1,
      baseRevision: "v1",
      updatedAt: 2,
    });
    const remote = {
      search: vi.fn(async () => ({
        results: [],
        scope: "vault",
        unavailablePaths: [],
      })),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const online = await api.search?.("edited", { path: "context/" });
    expect(online?.results.map((hit) => hit.path)).toEqual(["context/ruby.md"]);
    expect(online?.results[0]).toMatchObject({
      snippet: "Ruby edited",
      local: "draft",
    });
    vi.mocked(
      remote.search as NonNullable<BrowserApi["search"]>,
    ).mockRejectedValue(new NetworkError(new TypeError("offline")));
    for (const mode of ["text", "regex"] as const) {
      const offline = await api.search?.("Ruby", { path: "context/", mode });
      expect(offline?.scope).toBe("local");
      expect(offline?.results.map((hit) => hit.path).sort()).toEqual([
        "context/nested/ruby.md",
        "context/ruby.md",
      ]);
      expect(offline?.unavailablePaths).toEqual(["context/missing.md"]);
    }
    expect(
      (await api.search?.("Ruby", { path: "context/ruby.md" }))?.results.map(
        (hit) => hit.path,
      ),
    ).toEqual(["context/ruby.md"]);
  });

  test("reads only local edits for online search and includes cached files offline", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    for (const path of ["cached.md", "draft.md"]) {
      await vault.write(path, new TextEncoder().encode("old keyword"));
      await database.put("replica", {
        path,
        kind: "text",
        revision: "v1",
        size: 11,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
      });
    }
    const draft: DraftSnapshot = {
      path: "draft.md",
      content: "new keyword",
      revision: 1,
      baseRevision: "v1",
      updatedAt: 2,
    };
    await database.put("drafts", draft);
    const remote = {
      search: vi.fn(async () => {
        // A completed sync can clear the draft while an older search is in flight.
        await database?.delete("drafts", "draft.md");
        return {
          results: [
            {
              path: "cached.md",
              score: 100,
              snippet: "old keyword",
              highlightStart: 4,
              highlightEnd: 11,
            },
          ],
          scope: "vault",
          unavailablePaths: [],
        };
      }),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const read = vi.spyOn(vault, "read");
    const online = await api.search?.("keyword");
    expect(online?.results.map((result) => result.path)).toEqual([
      "cached.md",
      "draft.md",
    ]);
    expect(
      online?.results.find((result) => result.path === "draft.md"),
    ).toMatchObject({ snippet: "new keyword", local: "draft" });
    expect(read).not.toHaveBeenCalled();
    await database.put("drafts", draft);
    vi.mocked(
      remote.search as NonNullable<BrowserApi["search"]>,
    ).mockRejectedValue(new NetworkError(new TypeError("offline")));
    const offline = await api.search?.("keyword");
    expect(offline?.scope).toBe("local");
    expect(offline?.results.map((result) => result.path)).toEqual([
      "cached.md",
      "draft.md",
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith("cached.md");
  });

  test.each(["metadata", "content"])(
    "continues real-Vault-style per-file failures, keeps cached bytes, and recovers on retry (%s)",
    async (failureStage) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      let unavailable = true;
      const failedPath =
        failureStage === "metadata" ? "unavailable.md" : "attachment.png";
      const remote = {
        getTree: async () => ({
          entries: ["before.md", failedPath, "after.md"].map((path) => ({
            path,
            type: "file",
            hidden: path.startsWith("."),
          })),
        }),
        readFile: async (path: string) => {
          if (path === failedPath && failureStage === "metadata" && unavailable)
            throw new ApiError(503, "vault_unavailable");
          return path === failedPath && failureStage === "content"
            ? {
                kind: "binary",
                revision: "new",
                size: 3,
                mediaType: "image/png",
              }
            : {
                kind: "text",
                content: path,
                revision: "new",
                size: path.length,
              };
        },
      } as unknown as BrowserApi;
      vi.stubGlobal("fetch", async () =>
        unavailable
          ? Response.json({ code: "vault_unavailable" }, { status: 503 })
          : new Response(new Uint8Array([1, 2, 3])),
      );
      await vault.write(failedPath, new Uint8Array([9, 8, 7]));
      await database.put("replica", {
        path: failedPath,
        kind: "binary",
        revision: "cached",
        size: 3,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
      });
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      await engine.initialize();
      expect(new TextDecoder().decode(await vault.read("before.md"))).toBe(
        "before.md",
      );
      expect(new TextDecoder().decode(await vault.read("after.md"))).toBe(
        "after.md",
      );
      expect(await vault.read(failedPath)).toEqual(new Uint8Array([9, 8, 7]));
      expect(engine.state).toMatchObject({
        status: "partial",
        unavailablePaths: [failedPath],
      });
      unavailable = false;
      await engine.refresh();
      expect(engine.state).toMatchObject({
        status: "synced",
        unavailablePaths: [],
      });
      expect(await database.get("replica", failedPath)).toMatchObject({
        revision: "new",
      });
      await engine.stop();
    },
  );

  test.each([false, true])(
    "does not restore a file deleted during initial downloads (queued: %s)",
    async (queued) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const blocked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let exists = true;
      const remote = {
        getTree: async () => ({
          entries: (exists ? ["note.md", "slow.md"] : ["slow.md"]).map(
            (path) => ({ path, type: "file", hidden: false }),
          ),
        }),
        readFile: async (path: string) => {
          if (path === "slow.md") {
            blocked.resolve();
            await release.promise;
          }
          return { kind: "text", content: "content", revision: "v1", size: 7 };
        },
        trashEntry: async (request: { operationId: string; path: string }) => {
          exists = false;
          return {
            ...request,
            kind: "trash",
            revision: "v1",
            trashId: "deleted-note",
            replayed: false,
            warnings: [],
          };
        },
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await engine.initializeLocal();
      const refreshing = engine.refresh();
      await blocked.promise;
      await api.getTree();
      await api.readEditingFile?.("note.md");
      vi.stubGlobal("navigator", { onLine: !queued });
      await api.trashEntry({
        operationId: "delete-during-startup",
        actor: "user",
        client: "slate-web",
        path: "note.md",
        baseRevision: "v1",
      });
      if (queued) {
        vi.stubGlobal("navigator", { onLine: true });
        await engine.synchronize();
      } else await api.getTree();
      expect(await database.get("replica", "note.md")).toBeUndefined();
      release.resolve();
      await refreshing;
      expect(await database.get("replica", "note.md")).toBeUndefined();
      expect(await vault.read("note.md")).toBeUndefined();
      expect(new TextDecoder().decode(await vault.read("slow.md"))).toBe(
        "content",
      );
      await engine.stop();
    },
  );

  test.each([false, true])(
    "saves the next edit against the replayed revision when reload recovery is still in flight (draft flush waits: %s)",
    async (delayFlush) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const replayStarted = deferred<void>();
      const releaseReplay = deferred<void>();
      const first =
        "---\ncreated_at: 2026-10-10T07:07:10.926Z\nupdated_at: 2026-10-10T07:07:10.926Z\n---\n\n# edit 0\n";
      const canonical = first.replace(
        "updated_at: 2026-10-10T07:07:10.926Z",
        "updated_at: 2026-10-10T07:07:12.306Z",
      );
      const next = canonical.replace("# edit 0", "# edit 1");
      await database.put("pendingOperations", {
        operationId: "replayed",
        path: "note.md",
        baseRevision: "original",
        content: first,
        createdAt: 1,
        autoMerge: true,
      });
      const saveText = vi.fn(
        async (request: Parameters<BrowserApi["saveText"]>[0]) => {
          if (request.operationId === "replayed") {
            replayStarted.resolve();
            await releaseReplay.promise;
          } else if (request.baseRevision !== "confirmed") {
            throw new ApiError(409, "revision_conflict");
          }
          return {
            operationId: request.operationId,
            path: request.path,
            kind: "save" as const,
            revision: request.operationId === "replayed" ? "confirmed" : "next",
            content:
              request.operationId === "replayed" ? canonical : request.content,
            replayed: request.operationId === "replayed",
            warnings: [],
          };
        },
      );
      const remote = { saveText } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      const queue = new DraftQueue({ database });
      const api = createOfflineApi(remote, database, vault, engine, queue);
      expect(await api.readEditingFile?.("note.md")).toMatchObject({
        queuedOperationId: "replayed",
        revision: "original",
      });
      const replay = engine.synchronize();
      await replayStarted.promise;
      const flushStarted = deferred<void>();
      const releaseFlush = deferred<void>();
      if (delayFlush)
        vi.spyOn(queue, "flush").mockImplementation(async () => {
          flushStarted.resolve();
          await releaseFlush.promise;
        });
      const saving = api.saveText({
        operationId: "next-edit",
        actor: "user",
        client: "slate-web",
        path: "note.md",
        baseRevision: "original",
        content: next,
        autoMerge: false,
        precedingOperationId: "replayed",
      });
      if (delayFlush) await flushStarted.promise;
      else
        await vi.waitFor(async () =>
          expect(
            await database?.get("pendingOperations", "next-edit"),
          ).toBeDefined(),
        );
      releaseReplay.resolve();
      await replay;
      releaseFlush.resolve();
      await expect(saving).resolves.toMatchObject({
        revision: "next",
        content: next,
      });
      expect(saveText.mock.calls[1]?.[0]).toMatchObject({
        baseRevision: "confirmed",
        content: next,
      });
      expect(await database.getAll("conflicts")).toEqual([]);
      await engine.stop();
    },
  );

  test("returns an offline 11 MiB cached text without a server warning and retains shared size settings", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const bytes = new Uint8Array(11 * 1024 * 1024).fill(97);
    await vault.write("large.md", bytes);
    await database.put("replica", {
      path: "large.md",
      kind: "text",
      entryType: "file",
      revision: "cached-large",
      size: bytes.length,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });
    await database.put("settings", { key: "assetDirectory", value: "_assets" });
    await database.put("settings", { key: "textWarningMiB", value: 10 });
    await database.put("settings", { key: "textMaxMiB", value: 50 });
    const remote = {
      readFile: async () => {
        throw new NetworkError(new TypeError("offline"));
      },
      getSettings: async () => {
        throw new NetworkError(new TypeError("offline"));
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const file = await api.readFile("large.md");
    expect(file.kind).toBe("text");
    expect(file.size).toBe(bytes.length);
    expect(file.content?.length).toBe(bytes.length);
    expect(file.warning).toBeUndefined();
    expect(await api.getSettings?.()).toMatchObject({
      textWarningMiB: 10,
      textMaxMiB: 50,
    });
  });

  test.each(["get", "update"])(
    "retains asset directory history offline after settings %s",
    async (operation) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const settings = {
        assetDirectory: "media/images",
        assetDirectories: ["_assets", "media/images"],
      };
      let online = true;
      const remote = {
        getSettings: async () => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          return settings;
        },
        updateSettings: async () => settings,
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      if (operation === "get") await api.getSettings?.();
      else
        await api.updateSettings?.({ assetDirectory: settings.assetDirectory });
      online = false;
      expect(await api.getSettings?.()).toMatchObject(settings);
    },
  );

  test("offers tags from cached Markdown and its latest draft while offline", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    await database.put("replica", {
      path: "cached.md",
      kind: "text",
      entryType: "file",
      revision: "cached",
      size: 30,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });
    await vault.write(
      "cached.md",
      new TextEncoder().encode(
        "---\ntags: [project/設計]\n---\n#cached-tag `#code-tag`",
      ),
    );
    await database.put("drafts", {
      path: "draft.md",
      revision: 1,
      content: "---\ntags: [private]\n---\n#計画/設計",
      updatedAt: 2,
    });
    const remote = {} as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    expect(await api.listTags?.()).toEqual([
      "cached-tag",
      "private",
      "project/設計",
      "計画/設計",
    ]);
    await engine.stop();
  });

  test("retains edits and a binary replacement through reload until explicit adoption", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const format = {
      encoding: "utf-16le",
      bom: true,
      newline: "crlf",
    } as const;
    const content = "<p>unsent edit</p>\r\n";
    const serverBytes = new Uint8Array([128, 0, 255]);
    const revision = createHash("sha256").update(serverBytes).digest("hex");
    await database.put("replica", {
      path: "replaced.html",
      kind: "html",
      entryType: "file",
      revision: "original",
      size: 20,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
      textFormat: format,
    });
    await vault.write(
      "replaced.html",
      new TextEncoder().encode("<p>original</p>\r\n"),
    );
    const save = vi.fn(async () => {
      throw new ApiError(400, "unsupported_encoding");
    });
    const remote = {
      getTree: async () => {
        throw new NetworkError(new TypeError("offline"));
      },
      saveText: save,
      readFile: async () => ({
        kind: "binary",
        revision,
        size: serverBytes.byteLength,
        mediaType: "text/html",
      }),
      readFileBytes: async () => serverBytes,
    } as unknown as BrowserApi;
    const makeEngine = () =>
      new SyncEngine({
        database: database as SlateDatabase,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
    let engine = makeEngine();
    await engine.enqueue({
      operationId: "binary-replacement",
      path: "replaced.html",
      baseRevision: "original",
      content,
      createdAt: 1,
    });
    await engine.synchronize();
    expect(engine.state.status).toBe("conflict");
    const conflict = await storedConflict(database, "binary-replacement");
    expect(conflict).toMatchObject({
      localValue: content,
      localBytes: encodeEditableText(content, format),
      serverBytes,
      serverRevision: revision,
    });
    await engine.stop();
    database.close();
    database = await openSlateDatabase(databaseName);
    engine = makeEngine();
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    await engine.initialize();
    expect(
      await Promise.all(
        engine.state.conflicts.map((listed) =>
          storedConflict(database as SlateDatabase, listed.operationId),
        ),
      ),
    ).toEqual([conflict]);
    expect(await api.readFile("replaced.html")).toMatchObject({
      kind: "text",
      content,
      ...format,
    });
    expect(await api.readEditingFile?.("replaced.html")).toMatchObject({
      kind: "text",
      content,
      ...format,
    });
    await expect(
      engine.resolveConflict("binary-replacement", "local"),
    ).rejects.toThrow("binary_conflict_requires_copy");
    await engine.resolveConflict("binary-replacement", "server");
    expect(await vault.read("replaced.html")).toEqual(serverBytes);
    expect(await database.get("replica", "replaced.html")).toMatchObject({
      kind: "binary",
      revision,
      mediaType: "text/html",
    });
    expect(await database.count("conflicts")).toBe(0);
    expect(save).toHaveBeenCalledTimes(1);
    await engine.stop();
  });
  test.each([
    { kind: "save", failed: false, single: false },
    { kind: "create", failed: false, single: false },
    { kind: "upload", failed: false, single: false },
    { kind: "upload", failed: false, single: true },
    { kind: "save", failed: true, single: false },
    { kind: "draft", failed: false, single: false },
    { kind: "draft", failed: true, single: false },
    { kind: "draft-after-save", failed: false, single: false },
    { kind: "draft-after-save-conflict", failed: false, single: false },
  ] as const)(
    "moves after pending work through restart: %j",
    async ({ kind, failed, single }) => {
      const rebaseConflict = kind === "draft-after-save-conflict";
      const blocked = failed || rebaseConflict;
      vi.stubGlobal("navigator", { onLine: false });
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const textPath =
        kind === "upload" ? "folder/note.html" : "folder/note.md";
      const fileMove = kind === "upload" && single;
      const destinationPath = fileMove
        ? "moved-note.html"
        : textPath.replace("folder/", "moved/");
      const sourceRoot = fileMove ? textPath : "folder";
      const destinationRoot = fileMove ? destinationPath : "moved";
      const format = {
        encoding: kind === "upload" ? "utf-16le" : "utf-8",
        bom: kind === "upload",
        newline: kind === "create" ? "lf" : "crlf",
      } as const;
      const body = kind.startsWith("draft-after-save")
        ? "---\r\nupdated_at: 2026-10-03T00:00:00Z\r\n---\r\npending note\r\n"
        : kind === "upload"
          ? "<p>pending\r\n</p>\r\n"
          : kind === "create"
            ? "pending note\n"
            : "pending note\r\n";
      const canonical = kind.startsWith("draft-after-save")
        ? body.replace("2026-10-03", "2026-10-04")
        : kind === "upload"
          ? body
          : `---\nupdated_at: 2026-10-04T00:00:00Z\n---\n${body}`.replace(
              /(?<!\r)\n/g,
              format.newline === "crlf" ? "\r\n" : "\n",
            );
      const binary = new Uint8Array([0, 255, 128]);
      let online = false;
      let created = false;
      let interruptDraft = kind === "draft-after-save";
      let sourceRevision = "original";
      const calls: string[] = [];
      const serverDirectories = new Set<string>();
      const network = () => {
        if (!online) throw new NetworkError(new TypeError("offline"));
      };
      const remote = {
        getTree: async () => {
          throw new NetworkError(new TypeError("offline"));
        },
        getSettings: async () => ({
          assetDirectory: "assets",
          autoUpdateLinks: false,
        }),
        createDirectory: async (
          request: Parameters<BrowserApi["createDirectory"]>[0],
        ) => {
          network();
          calls.push(`create:${request.path}`);
          serverDirectories.add(request.path);
          return {
            operationId: request.operationId,
            kind: "create_directory",
            path: request.path,
            revision: "directory",
            replayed: false,
            warnings: [],
          };
        },
        createFile: async (
          request: Parameters<BrowserApi["createFile"]>[0],
        ) => {
          network();
          calls.push(`create:${request.path}`);
          created = true;
          sourceRevision = "created";
          return {
            operationId: request.operationId,
            kind: "create_file",
            path: request.path,
            revision: sourceRevision,
            content: canonical,
            replayed: false,
            warnings: [],
          };
        },
        uploadFile: async (
          request: Parameters<NonNullable<BrowserApi["uploadFile"]>>[0],
        ) => {
          network();
          calls.push("upload");
          if (!serverDirectories.has("folder"))
            throw new ApiError(404, "vault_path_not_found");
          created = true;
          sourceRevision = "uploaded-text";
          expect(new Uint8Array(await request.content.arrayBuffer())).toEqual(
            encodeEditableText(body, format),
          );
          return {
            operationId: request.operationId,
            kind: "upload",
            path: textPath,
            revision: sourceRevision,
            replayed: false,
            warnings: [],
          };
        },
        uploadFiles: async (
          request: Parameters<NonNullable<BrowserApi["uploadFiles"]>>[0],
        ) => {
          network();
          calls.push("upload");
          created = true;
          sourceRevision = "uploaded-text";
          expect(new Uint8Array(await request.files[0].arrayBuffer())).toEqual(
            encodeEditableText(body, format),
          );
          return {
            operationId: request.operationId,
            kind: "batch_upload",
            path: textPath,
            uploadedEntries: [
              { path: textPath, revision: sourceRevision },
              { path: "folder/data.bin", revision: "uploaded-binary" },
            ],
            replayed: false,
            warnings: [],
          };
        },
        readFile: async () => ({
          kind: "text",
          content: "external",
          revision: "external",
          size: 8,
          ...format,
        }),
        saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
          network();
          calls.push(`save:${request.path}`);
          if (request.path === textPath) {
            if (failed) throw new ApiError(409, "revision_conflict");
            if (kind.startsWith("draft-after-save")) {
              expect(request.baseRevision).toBe(
                request.operationId === "earlier-save"
                  ? "original"
                  : "earlier-version",
              );
              if (request.operationId !== "earlier-save")
                expect(request.content).toBe(canonical);
              if (request.operationId !== "earlier-save" && interruptDraft) {
                interruptDraft = false;
                throw new NetworkError(
                  new TypeError("lost draft save response"),
                );
              }
            }
            if (request.operationId === "earlier-save")
              return {
                operationId: request.operationId,
                kind: "save",
                path: request.path,
                revision: "earlier-version",
                content: canonical.replace(
                  "pending note",
                  rebaseConflict ? "server draft" : "earlier draft",
                ),
                merged: true,
                replayed: false,
                warnings: [],
              };
            sourceRevision = "prior-save";
            return {
              operationId: request.operationId,
              kind: "save",
              path: request.path,
              revision: sourceRevision,
              content: canonical,
              replayed: false,
              warnings: [],
            };
          }
          expect(request.path).toBe(destinationPath);
          expect(request.baseRevision).toBe(sourceRevision);
          return {
            operationId: request.operationId,
            kind: "save",
            path: request.path,
            revision: "after-move",
            content: request.content,
            replayed: false,
            warnings: [],
          };
        },
        previewMove: async (
          request: Parameters<BrowserApi["previewMove"]>[0],
        ) => {
          network();
          expect(kind === "save" || kind.startsWith("draft") || created).toBe(
            true,
          );
          expect(request.referenceRevisions).toEqual({});
          expect(request.autoUpdateLinks).toBe(false);
          if (fileMove) expect(request.baseRevision).toBe(sourceRevision);
          else expect(request.baseRevision).toMatch(/^tree-v1:/);
          const children =
            kind === "upload" && !single
              ? [
                  ["data.bin", "file", "uploaded-binary"],
                  ["empty", "directory"],
                  ["note.html", "file", sourceRevision],
                ]
              : [
                  ["empty", "directory"],
                  [
                    kind === "upload" ? "note.html" : "note.md",
                    "file",
                    sourceRevision,
                  ],
                ];
          if (!fileMove)
            expect(request.baseRevision).toBe(
              `tree-v1:${createHash("sha256").update(JSON.stringify(children)).digest("hex")}`,
            );
          return {
            confirmationId: "pending-move-confirmation",
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            sourcePath: request.sourcePath,
            destinationPath: request.destinationPath,
            files: [],
            totalOccurrences: 0,
          };
        },
        moveEntry: async (request: Parameters<BrowserApi["moveEntry"]>[0]) => {
          network();
          calls.push("move");
          return {
            operationId: request.operationId,
            kind: "move",
            path: "moved",
            replayed: false,
            warnings: [],
          };
        },
      } as unknown as BrowserApi;
      let engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await api.getSettings?.();
      if (kind === "save" || kind.startsWith("draft")) {
        for (const [path, entryType] of [
          ["folder", "directory"],
          ["folder/empty", "directory"],
          [textPath, "file"],
        ] as const)
          await database.put("replica", {
            path,
            entryType,
            kind: entryType === "file" ? "text" : "metadata",
            revision: "original",
            size: body.length,
            synced: true,
            onlineOnly: false,
            lastAccessed: 1,
            ...(entryType === "file" ? { textFormat: format } : {}),
          });
        await vault.write(textPath, new TextEncoder().encode("original"));
        if (kind.startsWith("draft-after-save")) {
          await api.saveText({
            operationId: "earlier-save",
            actor: "user",
            client: "web",
            path: textPath,
            baseRevision: "original",
            content: body.replace("pending note", "earlier draft"),
          });
        }
        if (kind.startsWith("draft")) {
          await database.put("drafts", {
            path: textPath,
            revision: 1,
            baseRevision: "original",
            content: body,
            updatedAt: Date.now(),
          });
        } else
          expect(
            await api.saveText({
              operationId: "prior-save",
              actor: "user",
              client: "web",
              path: textPath,
              baseRevision: "original",
              content: body,
            }),
          ).toMatchObject({ queued: true });
      } else {
        for (const path of ["folder", "folder/empty"])
          await api.createDirectory({
            operationId: `create:${path}`,
            actor: "user",
            client: "web",
            path,
          });
        if (kind === "create")
          await api.createFile({
            operationId: "create-note",
            actor: "user",
            client: "web",
            path: textPath,
            content: body,
          });
        else if (single)
          await api.uploadFile?.({
            operationId: "upload",
            actor: "user",
            client: "web",
            path: textPath,
            content: new Blob(
              [encodeEditableText(body, format).slice().buffer],
              { type: "text/html" },
            ),
          });
        else
          await api.uploadFiles?.({
            operationId: "upload",
            actor: "user",
            client: "web",
            parentPath: "folder",
            files: [
              new File(
                [encodeEditableText(body, format).slice().buffer],
                "note.html",
                { type: "text/html" },
              ),
              new File([binary.slice().buffer], "data.bin", {
                type: "application/octet-stream",
              }),
            ],
          });
      }
      const originalPending = kind.startsWith("draft-after-save")
        ? 2
        : kind === "draft"
          ? 1
          : await database.count("pendingOperations");
      const queueMove = async () => {
        const preview = await api.previewMove({
          actor: "user",
          client: "web",
          sourcePath: sourceRoot,
          destinationPath: destinationRoot,
        });
        expect(
          await api.moveEntry({
            operationId: "move-after-pending",
            actor: "user",
            client: "web",
            sourcePath: sourceRoot,
            destinationPath: destinationRoot,
            confirmationId: preview.confirmationId,
          }),
        ).toMatchObject({ queued: true });
      };
      await queueMove();
      await api.undoOperation({
        operationId: "cancel-before-send",
        actor: "user",
        client: "web",
        targetOperationId: "move-after-pending",
      });
      expect(await database.count("pendingOperations")).toBe(originalPending);
      expect(await vault.read(textPath)).toEqual(
        new TextEncoder().encode(body),
      );
      await queueMove();
      if (!blocked) {
        const file = await api.readEditingFile?.(destinationPath);
        if (file?.kind !== "text")
          throw new Error("missing moved pending text");
        expect(
          await api.saveText({
            operationId: "after-move",
            actor: "user",
            client: "web",
            path: destinationPath,
            baseRevision: file.revision,
            content: `${body}edited after move\r\n`,
          }),
        ).toMatchObject({ queued: true });
      }
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      vault.files.delete(destinationPath);
      engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await engine.initialize();
      expect(await vault.read(destinationPath)).toEqual(
        new TextEncoder().encode(
          blocked ? body : `${body}edited after move\r\n`,
        ),
      );
      expect(
        (await api.getTree()).entries.some((entry) => entry.path === textPath),
      ).toBe(false);
      online = true;
      await engine.synchronize();
      if (kind === "draft-after-save") {
        expect(engine.state.status).toBe("offline");
        expect(
          (await database.getAll("pendingOperations")).find(
            (operation) => operation.path === textPath,
          ),
        ).toMatchObject({
          resolvedBaseRevision: "earlier-version",
          resolvedContent: canonical,
        });
        await engine.stop();
        database.close();
        database = await openSlateDatabase(databaseName);
        engine = new SyncEngine({
          database,
          vault,
          transport: new BrowserSyncTransport(remote),
          readPersistence: async () => true,
        });
        api = createOfflineApi(
          remote,
          database,
          vault,
          engine,
          new DraftQueue({ database }),
        );
        await engine.initialize();
        await engine.synchronize();
      }
      if (blocked) {
        expect(calls).toEqual([`save:${textPath}`]);
        expect(engine.state.status).toBe("save_error");
        expect(await vault.read(destinationPath)).toEqual(
          new TextEncoder().encode(body),
        );
        await api.undoOperation({
          operationId: "cancel-failed-prior",
          actor: "user",
          client: "web",
          targetOperationId: "move-after-pending",
        });
        expect(await database.count("conflicts")).toBe(1);
        if (rebaseConflict)
          expect((await database.getAll("conflicts"))[0]).toMatchObject({
            localValue: body,
            serverValue: canonical.replace("pending note", "server draft"),
          });
        expect(await vault.read(textPath)).toEqual(
          new TextEncoder().encode(
            rebaseConflict
              ? canonical.replace("pending note", "server draft")
              : body,
          ),
        );
      } else {
        const expected =
          kind === "save" || kind.startsWith("draft")
            ? kind.startsWith("draft-after-save")
              ? [`save:${textPath}`, `save:${textPath}`, `save:${textPath}`]
              : [`save:${textPath}`]
            : [
                "create:folder",
                "create:folder/empty",
                ...(kind === "create" ? [`create:${textPath}`] : ["upload"]),
              ];
        expect(calls).toEqual([...expected, "move", `save:${destinationPath}`]);
        expect(await database.count("pendingOperations")).toBe(0);
        expect(await database.get("replica", destinationPath)).toMatchObject({
          textFormat: format,
          revision: "after-move",
        });
        if (kind === "upload" && !single)
          expect(await vault.read("moved/data.bin")).toEqual(binary);
      }
      expect(await database.count("moveIntents")).toBe(0);
    },
  );
  test.each([
    {
      batch: false,
      changed: false,
      edit: true,
      chain: false,
      trash: false,
      partial: false,
    },
    {
      batch: true,
      changed: false,
      edit: false,
      chain: false,
      trash: false,
      partial: false,
    },
    {
      batch: false,
      changed: true,
      edit: false,
      chain: false,
      trash: false,
      partial: false,
    },
    {
      batch: false,
      changed: false,
      edit: true,
      chain: true,
      trash: false,
      partial: false,
    },
    {
      batch: false,
      changed: true,
      edit: false,
      chain: true,
      trash: false,
      partial: false,
    },
    {
      batch: false,
      changed: false,
      edit: false,
      chain: true,
      trash: true,
      partial: false,
    },
    {
      batch: false,
      changed: true,
      edit: false,
      chain: true,
      trash: true,
      partial: false,
    },
    {
      batch: true,
      changed: false,
      edit: false,
      chain: false,
      trash: false,
      partial: true,
    },
    {
      batch: true,
      changed: false,
      edit: false,
      chain: false,
      trash: false,
      partial: "canonical" as const,
    },
  ])(
    "moves cached folders offline through reload: %j",
    async ({ batch, changed, edit, chain, trash, partial }) => {
      vi.stubGlobal("navigator", { onLine: false });
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const format = {
        encoding: "utf-16be",
        bom: true,
        newline: "crlf",
      } as const;
      const reference = "[note](folder/note.md)\r\n";
      const rewritten = "[note](moved/note.md)\r\n";
      const destination = chain ? "final" : "moved";
      const finalReference = `[note](${destination}/note.md)\r\n`;
      const revision = (text: string) =>
        createHash("sha256")
          .update(encodeEditableText(text, format))
          .digest("hex");
      for (const [path, type] of [
        ["folder", "directory"],
        ["folder/empty", "directory"],
        ["folder/note.md", "file"],
        ["folder/data.bin", "file"],
        ["folder/link", "symlink"],
        ["root-link", "symlink"],
        ["reference.md", "file"],
      ] as const) {
        const text = path === "reference.md" ? reference : "note\r\n";
        const binary = path.endsWith(".bin");
        await database.put("replica", {
          path,
          entryType: type,
          kind: type !== "file" ? "metadata" : binary ? "binary" : "text",
          revision:
            type === "file"
              ? binary
                ? "binary-version"
                : revision(text)
              : type === "symlink"
                ? "link-version"
                : "directory",
          size:
            type === "file"
              ? binary
                ? 3
                : encodeEditableText(text, format).length
              : 0,
          synced: true,
          lastAccessed: 1,
          onlineOnly: false,
          ...(type === "symlink"
            ? {
                linkTarget: "../../outside",
                linkTargetBytes: new Uint8Array([128, 47, 120]),
              }
            : {}),
          ...(type === "file" && !binary ? { textFormat: format } : {}),
        });
        if (type === "file")
          await vault.write(
            path,
            binary
              ? new Uint8Array([0, 255, 12])
              : new TextEncoder().encode(text),
          );
      }
      let online = false;
      let moved = false;
      let interruptMove = edit;
      let successfulMoves = 0;
      let autoUpdateLinks = false;
      let remoteRoot = "folder";
      const structuralCalls: string[] = [];
      const restored = new Map<
        string,
        {
          type: "file" | "directory" | "symlink";
          content?: Uint8Array;
          linkTarget?: string;
        }
      >();
      const recoveryRequests = new Map<string, string>();
      let loseRecoveryResponse = partial;
      const recordRecovery = (
        operationId: string,
        path: string,
        content?: Uint8Array,
      ) => {
        const fingerprint = JSON.stringify([
          path,
          content ? [...content] : null,
        ]);
        if (recoveryRequests.has(operationId))
          expect(recoveryRequests.get(operationId)).toBe(fingerprint);
        recoveryRequests.set(operationId, fingerprint);
      };
      if (partial)
        vi.stubGlobal("fetch", async (input: string) => {
          const path =
            new URL(input, "http://slate.test").searchParams.get("path") ?? "";
          return new Response(
            (
              restored.get(path)?.content ?? new Uint8Array([0, 255, 12])
            ).slice().buffer,
          );
        });
      const preview = vi.fn(
        async (request: Parameters<BrowserApi["previewMoveEntries"]>[0]) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          expect(request.referenceRevisions).toEqual({
            [`${remoteRoot}/note.md`]: revision("note\r\n"),
            "reference.md": revision(`[note](${remoteRoot}/note.md)\r\n`),
          });
          expect(request.moves[0].baseRevision).toMatch(/^tree-v1:/);
          expect(request.autoUpdateLinks).toBe(true);
          if (changed) throw new ApiError(409, "confirmation_stale");
          return {
            confirmationId: "server-preview",
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            moves: request.moves,
            files: [
              {
                path: "reference.md",
                movedPath: "reference.md",
                rewrites: [
                  {
                    kind: "markdown" as const,
                    oldTarget: `${request.moves[0].sourcePath}/note.md`,
                    newTarget: `${request.moves[0].destinationPath}/note.md`,
                    occurrences: 1,
                  },
                ],
              },
            ],
            totalOccurrences: 1,
          };
        },
      );
      const move = vi.fn(
        async (request: Parameters<BrowserApi["moveEntries"]>[0]) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          expect(request.confirmationId).toBe("server-preview");
          if (interruptMove) {
            interruptMove = false;
            throw new NetworkError(new TypeError("lost move response"));
          }
          moved = true;
          remoteRoot = request.moves[0].destinationPath;
          successfulMoves += 1;
          if (partial === true) throw new ApiError(409, "batch_move_partial");
          return {
            operationId: request.operationId,
            kind: batch ? "batch_move" : "move",
            path: remoteRoot,
            updatedLinks: [
              {
                path: "reference.md",
                revision: revision(`[note](${remoteRoot}/note.md)\r\n`),
              },
            ],
            warnings: [],
            replayed: false,
          } as const;
        },
      );
      const save = vi.fn(
        async (request: Parameters<BrowserApi["saveText"]>[0]) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          expect(moved).toBe(true);
          expect(request.baseRevision).toBe(
            revision(
              request.path === "reference.md" ? finalReference : "note\r\n",
            ),
          );
          return {
            operationId: request.operationId,
            kind: "save",
            path: request.path,
            revision: revision(request.content),
            content: request.content,
            warnings: [],
            replayed: false,
          } as const;
        },
      );
      const trashRemote = vi.fn(
        async (request: Parameters<BrowserApi["trashEntry"]>[0]) => {
          expect(remoteRoot).toBe(destination);
          expect(request.path).toBe(destination);
          expect(request.baseRevision).toMatch(/^tree-v1:/);
          return {
            operationId: request.operationId,
            kind: "trash" as const,
            path: request.path,
            revision: request.baseRevision,
            trashId: "trashed-moved-folder",
            warnings: [],
            replayed: false,
          };
        },
      );
      const remote = {
        createDirectory: async (
          request: Parameters<BrowserApi["createDirectory"]>[0],
        ) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          if (partial) {
            recordRecovery(request.operationId, request.path);
            restored.set(request.path, { type: "directory" });
            return {
              operationId: request.operationId,
              path: request.path,
              kind: "create_directory",
              revision: "directory",
              replayed: false,
              warnings: [],
            };
          }
          expect(successfulMoves).toBe(2);
          structuralCalls.push("directory");
          return {
            operationId: request.operationId,
            path: request.path,
            kind: "create_directory",
            revision: "directory",
            replayed: false,
            warnings: [],
          };
        },
        createFile: async (
          request: Parameters<BrowserApi["createFile"]>[0],
        ) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          expect(successfulMoves).toBe(2);
          structuralCalls.push("file");
          return {
            operationId: request.operationId,
            path: request.path,
            kind: "create_file",
            revision: "created-followup",
            content: request.content,
            replayed: false,
            warnings: [],
          };
        },
        uploadFile: async (
          request: Parameters<NonNullable<BrowserApi["uploadFile"]>>[0],
        ) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          if (partial) {
            const content = new Uint8Array(await request.content.arrayBuffer());
            recordRecovery(request.operationId, request.path, content);
            restored.set(request.path, { type: "file", content });
            if (loseRecoveryResponse) {
              loseRecoveryResponse = false;
              throw new NetworkError(new TypeError("lost recovery response"));
            }
            return {
              operationId: request.operationId,
              path: request.path,
              kind: "upload",
              revision: createHash("sha256").update(content).digest("hex"),
              replayed: false,
              warnings: [],
            };
          }
          expect(successfulMoves).toBe(2);
          structuralCalls.push("upload");
          expect(new Uint8Array(await request.content.arrayBuffer())).toEqual(
            new Uint8Array([255, 0, 128]),
          );
          return {
            operationId: request.operationId,
            path: request.path,
            kind: "upload",
            revision: "uploaded-followup",
            replayed: false,
            warnings: [],
          };
        },
        uploadFiles: async (
          request: Parameters<NonNullable<BrowserApi["uploadFiles"]>>[0],
        ) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          expect(successfulMoves).toBe(2);
          structuralCalls.push("copy");
          expect(request.parentPath).toBe(destination);
          const uploadedEntries = await Promise.all(
            request.files.map(async (file) => ({
              path: `${request.parentPath}/${file.name}`,
              revision: createHash("sha256")
                .update(Buffer.from(await file.arrayBuffer()))
                .digest("hex"),
            })),
          );
          return {
            operationId: request.operationId,
            path: uploadedEntries[0].path,
            kind: "batch_upload",
            uploadedEntries,
            replayed: false,
            warnings: [],
          };
        },
        duplicateEntry: async (
          request: Parameters<BrowserApi["duplicateEntry"]>[0],
        ) => {
          const snapshot = request.snapshot?.[0];
          if (snapshot?.kind !== "symlink")
            throw new Error("missing recovery link");
          const content = Uint8Array.from(
            Buffer.from(snapshot.targetBase64 ?? "", "base64"),
          );
          recordRecovery(request.operationId, request.destinationPath, content);
          restored.set(request.destinationPath, {
            type: "symlink",
            content,
            linkTarget: snapshot.target,
          });
          return {
            operationId: request.operationId,
            path: request.destinationPath,
            kind: "duplicate",
            revision: createHash("sha256")
              .update(Buffer.concat([Buffer.from("symlink\0"), content]))
              .digest("hex"),
            replayed: false,
            warnings: [],
          };
        },
        getSettings: async () => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          return {
            assetDirectory: "assets",
            autoUpdateLinks,
            textWarningMiB: 20,
            textMaxMiB: 80,
          };
        },
        getTree: async () => {
          if (partial && online)
            return {
              entries: [
                { path: "moved", type: "directory", hidden: false },
                {
                  path: "reference.md",
                  type: "file",
                  hidden: false,
                  revision: revision(
                    partial === "canonical"
                      ? "externally changed\r\n"
                      : rewritten,
                  ),
                },
                ...[...restored].map(([path, entry]) => ({
                  path,
                  type: entry.type,
                  hidden: false,
                  size: entry.content?.byteLength ?? 0,
                  revision: entry.content
                    ? createHash("sha256").update(entry.content).digest("hex")
                    : "directory",
                  linkTarget: entry.linkTarget,
                  linkTargetBase64:
                    entry.type === "symlink"
                      ? Buffer.from(entry.content ?? []).toString("base64")
                      : undefined,
                })),
              ],
            };
          throw new NetworkError(new TypeError("offline"));
        },
        readFile: async (path: string) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          const recovered = restored.get(path);
          if (recovered?.type === "file" && recovered.content) {
            const decoded = decodeEditableText(recovered.content);
            const hash = createHash("sha256")
              .update(recovered.content)
              .digest("hex");
            return /\.(md|html)$/.test(path) && decoded.editable
              ? {
                  kind: "text",
                  content: decoded.text,
                  revision: hash,
                  size: recovered.content.byteLength,
                  encoding: decoded.encoding,
                  bom: decoded.bom,
                  newline: decoded.newline,
                }
              : {
                  kind: "binary",
                  revision: hash,
                  size: recovered.content.byteLength,
                  mediaType: "application/octet-stream",
                };
          }
          if (path !== "reference.md")
            throw new ApiError(404, "entry_not_found");
          return {
            kind: "text",
            content:
              partial === "canonical"
                ? "externally changed\r\n"
                : `[note](${remoteRoot}/note.md)\r\n`,
            revision: revision(
              partial === "canonical"
                ? "externally changed\r\n"
                : `[note](${remoteRoot}/note.md)\r\n`,
            ),
            size: encodeEditableText(
              `[note](${remoteRoot}/note.md)\r\n`,
              format,
            ).length,
            ...format,
          } as const;
        },
        previewMoveEntries: preview,
        previewMove: async (
          request: Parameters<BrowserApi["previewMove"]>[0],
        ) => ({
          ...(await preview({ ...request, moves: [request] })),
          sourcePath: request.sourcePath,
          destinationPath: request.destinationPath,
        }),
        moveEntries: move,
        moveEntry: async (request: Parameters<BrowserApi["moveEntry"]>[0]) =>
          move({ ...request, moves: [request] }),
        saveText: save,
        trashEntry: trashRemote,
      } as unknown as BrowserApi;
      let engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      online = true;
      await api.getSettings?.();
      online = false;
      expect(await api.getSettings?.()).toMatchObject({
        autoUpdateLinks: false,
        textWarningMiB: 20,
        textMaxMiB: 80,
      });
      online = true;
      autoUpdateLinks = true;
      await api.getSettings?.();
      online = false;
      expect(await api.getSettings?.()).toMatchObject({
        autoUpdateLinks: true,
      });
      const moves = [
        { sourcePath: "folder", destinationPath: "moved" },
        ...(batch
          ? [{ sourcePath: "root-link", destinationPath: "moved-link" }]
          : []),
      ];
      const queueMove = async () => {
        const request = { actor: "user", client: "web", ...moves[0] };
        const local = batch
          ? await api.previewMoveEntries({
              actor: "user",
              client: "web",
              moves,
            })
          : await api.previewMove(request);
        return batch
          ? api.moveEntries({
              operationId: "offline-move",
              actor: "user",
              client: "web",
              moves,
              confirmationId: local.confirmationId,
            })
          : api.moveEntry({
              ...request,
              operationId: "offline-move",
              confirmationId: local.confirmationId,
            });
      };
      expect(await queueMove()).toMatchObject({ queued: true });
      expect(await api.readFile("reference.md")).toMatchObject({
        content: rewritten,
        ...format,
      });
      await api.undoOperation({
        operationId: "cancel-first",
        actor: "user",
        client: "web",
        targetOperationId: "offline-move",
      });
      expect(await vault.read("reference.md")).toEqual(
        new TextEncoder().encode(reference),
      );
      expect(await database.get("replica", "folder/empty")).toBeDefined();
      await queueMove();
      if (chain) {
        const queueSecond = async () => {
          const request = {
            actor: "user",
            client: "web",
            sourcePath: "moved",
            destinationPath: "final",
          };
          const preview = await api.previewMove(request);
          return api.moveEntry({
            ...request,
            operationId: "second-move",
            confirmationId: preview.confirmationId,
          });
        };
        await queueSecond();
        await expect(
          api.undoOperation({
            operationId: "cancel-parent-too-early",
            actor: "user",
            client: "web",
            targetOperationId: "offline-move",
          }),
        ).rejects.toThrow("move_reconciliation_pending");
        await api.undoOperation({
          operationId: "cancel-second",
          actor: "user",
          client: "web",
          targetOperationId: "second-move",
        });
        expect(engine.state.pendingMove?.operationId).toBe("offline-move");
        expect(await vault.read("reference.md")).toEqual(
          new TextEncoder().encode(rewritten),
        );
        expect(await database.get("replica", "moved/note.md")).toBeDefined();
        await queueSecond();
      }
      if (trash) {
        if (!changed) {
          const audit = { actor: "user", client: "web" };
          await api.createDirectory({
            ...audit,
            operationId: "followup-dir",
            path: `${destination}/created`,
          });
          await api.createFile({
            ...audit,
            operationId: "followup-file",
            path: `${destination}/created/note.html`,
            content: "<p>created</p>",
          });
          await api.uploadFile?.({
            ...audit,
            operationId: "followup-upload",
            path: `${destination}/uploaded.bin`,
            content: new Blob([new Uint8Array([255, 0, 128]).buffer]),
          });
          await api.duplicateEntry({
            ...audit,
            operationId: "followup-copy",
            sourcePath: `${destination}/note.md`,
            destinationPath: `${destination}/copied.md`,
          });
        }
        const queueTrash = () =>
          api.trashEntry({
            operationId: "after-move-trash",
            actor: "user",
            client: "web",
            path: destination,
          });
        expect(await queueTrash()).toMatchObject({ queued: true });
        expect(
          (await api.getTree()).entries.some(
            (entry) => entry.path === `${destination}/note.md`,
          ),
        ).toBe(false);
        expect(await engine.cancelTrash("after-move-trash")).toBe(true);
        expect(
          (await api.getTree()).entries.some(
            (entry) => entry.path === `${destination}/note.md`,
          ),
        ).toBe(true);
        await queueTrash();
      }
      if (edit) {
        online = true;
        await engine.synchronize();
        expect(await database.get("moveIntents", "offline-move")).toMatchObject(
          { status: "moving" },
        );
        online = false;
        const delayedDrafts = new DraftQueue({ database });
        await delayedDrafts.enqueue({
          path: "folder/note.md",
          revision: 1,
          baseRevision: revision("note\r\n"),
          content: "delayed draft\r\n",
          updatedAt: Date.now(),
        });
        await delayedDrafts.flush();
        expect(
          await database.get("drafts", `${destination}/note.md`),
        ).toMatchObject({
          content: "delayed draft\r\n",
        });
        const file = await api.readEditingFile?.("reference.md");
        if (file?.kind !== "text") throw new Error("missing local reference");
        expect(
          await api.saveText({
            operationId: "edit-reference",
            actor: "user",
            client: "web",
            path: "reference.md",
            baseRevision: file.revision,
            content: `${finalReference}offline edit\r\n`,
          }),
        ).toMatchObject({ queued: true });
        expect(
          await api.saveText({
            operationId: "edit-moved-note",
            actor: "user",
            client: "web",
            path: "folder/note.md",
            baseRevision: revision("note\r\n"),
            content: "moved note edit\r\n",
          }),
        ).toMatchObject({ queued: true, path: `${destination}/note.md` });
      }
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      vault.files.delete(`${destination}/data.bin`);
      vault.files.delete(`${destination}/note.md`);
      engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await engine.initialize();
      expect(await vault.read(`${destination}/data.bin`)).toEqual(
        new Uint8Array([0, 255, 12]),
      );
      expect(
        await database.get("replica", `${destination}/empty`),
      ).toBeDefined();
      expect(
        await database.get("replica", `${destination}/link`),
      ).toMatchObject({
        linkTargetBytes: new Uint8Array([128, 47, 120]),
      });
      expect(
        (await api.getTree()).entries.some(
          (entry) => entry.path === `${destination}/note.md`,
        ),
      ).toBe(!trash);
      if (chain) expect(await vault.read("moved/note.md")).toBeUndefined();
      online = true;
      await engine.synchronize();
      if (partial) {
        expect(engine.state.status).toBe("save_error");
        expect(await database.get("moveIntents", "offline-move")).toMatchObject(
          { status: "conflict" },
        );
        await expect(
          api.undoOperation({
            operationId: "unsafe-cancel",
            actor: "user",
            client: "web",
            targetOperationId: "offline-move",
          }),
        ).rejects.toThrow("move_reconciliation_pending");
        expect(api.recoverOfflineMoves).toBeTypeOf("function");
        await expect(
          api.recoverOfflineMoves?.("recovery-copy"),
        ).rejects.toBeInstanceOf(NetworkError);
        expect(await database.get("moveIntents", "offline-move")).toMatchObject(
          { offline: { recovery: { destinationPath: "recovery-copy" } } },
        );
        await api.saveText({
          operationId: "late-recovery-input",
          actor: "user",
          client: "web",
          path: "moved/note.md",
          baseRevision: revision("note\r\n"),
          content: "late input\n",
        });
        await engine.stop();
        database.close();
        database = await openSlateDatabase(databaseName);
        engine = new SyncEngine({
          database,
          vault,
          transport: new BrowserSyncTransport(remote),
          readPersistence: async () => true,
        });
        api = createOfflineApi(
          remote,
          database,
          vault,
          engine,
          new DraftQueue({ database }),
        );
        await engine.initialize();
        expect(await api.recoverOfflineMoves?.("recovery-copy")).toEqual({
          path: "recovery-copy",
        });
        expect(
          restored.get("recovery-copy/before/1/folder/note.md")?.content,
        ).toEqual(encodeEditableText("note\r\n", format));
        expect(
          restored.get("recovery-copy/before/1/reference.md")?.content,
        ).toEqual(encodeEditableText(reference, format));
        expect(
          restored.get("recovery-copy/local/reference.md")?.content,
        ).toEqual(encodeEditableText(rewritten, format));
        expect(
          restored.get("recovery-copy/local/moved/data.bin")?.content,
        ).toEqual(new Uint8Array([0, 255, 12]));
        expect(restored.get("recovery-copy/local/moved/link")?.content).toEqual(
          new Uint8Array([128, 47, 120]),
        );
        expect(
          restored.get("recovery-copy/pending/1/operations/1/moved/note.md")
            ?.content,
        ).toEqual(encodeEditableText("late input\r\n", format));
        expect(await database.count("moveIntents")).toBe(0);
        expect(await database.count("pendingOperations")).toBe(0);
        expect(
          (await api.getTree()).entries.some((entry) =>
            entry.path.startsWith("recovery-copy/"),
          ),
        ).toBe(true);
        return;
      }
      if (changed) {
        expect(move).not.toHaveBeenCalled();
        expect(trashRemote).not.toHaveBeenCalled();
        expect(engine.state.status).toBe("save_error");
        expect(await api.readFile("reference.md")).toMatchObject({
          content: finalReference,
        });
        if (trash)
          expect(await engine.cancelTrash("after-move-trash")).toBe(true);
        if (chain)
          await api.undoOperation({
            operationId: "cancel-rejected-child",
            actor: "user",
            client: "web",
            targetOperationId: "second-move",
          });
        await api.undoOperation({
          operationId: "cancel-rejected",
          actor: "user",
          client: "web",
          targetOperationId: "offline-move",
        });
        expect(await vault.read("reference.md")).toEqual(
          new TextEncoder().encode(reference),
        );
        expect(await database.get("replica", "moved")).toBeUndefined();
      } else {
        expect(successfulMoves).toBe(chain ? 2 : 1);
        if (trash) expect(engine.state.status).toBe("synced");
        expect(trashRemote).toHaveBeenCalledTimes(trash ? 1 : 0);
        if (trash)
          expect(structuralCalls).toEqual([
            "directory",
            "upload",
            "copy",
            "file",
          ]);
        expect(await database.count("pendingOperations")).toBe(0);
        expect(await vault.read("reference.md")).toEqual(
          new TextEncoder().encode(
            edit ? `${finalReference}offline edit\r\n` : finalReference,
          ),
        );
        expect(save).toHaveBeenCalledTimes(edit ? 2 : 0);
        if (edit)
          expect(await vault.read(`${destination}/note.md`)).toEqual(
            new TextEncoder().encode("moved note edit\r\n"),
          );
      }
      expect(await database.count("moveIntents")).toBe(0);
      if (trash && !changed) {
        expect(
          await database.get("replica", `${destination}/note.md`),
        ).toBeUndefined();
        expect(engine.state.confirmedTrash?.operationId).toBe(
          "after-move-trash",
        );
      }
    },
  );
  test.each([false, true])(
    "copies offline folders with files and links through reload, collision=%s",
    async (collision) => {
      vi.stubGlobal("navigator", { onLine: false });
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const content = new Uint8Array([0, 255, 12]);
      for (const [path, entryType] of [
        ["folder", "directory"],
        ["folder/empty", "directory"],
        ["folder/data.bin", "file"],
        ["folder/link.md", "symlink"],
      ] as const)
        await database.put("replica", {
          path,
          entryType,
          kind: entryType === "file" ? "binary" : "metadata",
          revision:
            entryType === "symlink"
              ? createHash("sha256")
                  .update("symlink\0../../outside.md")
                  .digest("hex")
              : "source-revision",
          synced: true,
          size: entryType === "file" ? content.length : 0,
          lastAccessed: 1,
          onlineOnly: false,
          ...(entryType === "symlink"
            ? { linkTarget: "../../outside.md" }
            : {}),
        });
      await vault.write("folder/data.bin", content);
      const textFormat = {
        encoding: "utf-16le",
        bom: true,
        newline: "crlf",
      } as const;
      const text = "<p>snapshot\r\ncontent</p>\r\n";
      const raw = encodeEditableText(text, textFormat);
      await database.put("replica", {
        path: "folder/z.html",
        kind: "html",
        entryType: "file",
        revision: "source-text",
        size: raw.length,
        textFormat,
        lastAccessed: 1,
        synced: true,
        onlineOnly: false,
      });
      await vault.write("folder/z.html", new TextEncoder().encode(text));
      let online = false;
      const duplicateEntry = vi.fn(
        async (request: Parameters<BrowserApi["duplicateEntry"]>[0]) => {
          expect(request.snapshot).toEqual([
            { path: "", kind: "directory" },
            {
              path: "data.bin",
              kind: "file",
              contentBase64: Buffer.from(content).toString("base64"),
            },
            { path: "empty", kind: "directory" },
            { path: "link.md", kind: "symlink", target: "../../outside.md" },
            {
              path: "z.html",
              kind: "file",
              contentBase64: Buffer.from(raw).toString("base64"),
            },
          ]);
          if (!online) throw new NetworkError(new TypeError("offline"));
          if (collision) throw new ApiError(409, "destination_exists");
          return {
            operationId: request.operationId,
            kind: "duplicate" as const,
            path: request.destinationPath,
            revision: "copied-tree",
            warnings: [],
            replayed: false,
          };
        },
      );
      const saveText = vi.fn(
        async (request: Parameters<BrowserApi["saveText"]>[0]) => {
          expect(request.baseRevision).toBe(
            createHash("sha256").update(raw).digest("hex"),
          );
          return {
            operationId: request.operationId,
            kind: "save" as const,
            path: request.path,
            revision: "edited-revision",
            content: request.content,
            warnings: [],
            replayed: false,
          };
        },
      );
      const remote = { duplicateEntry, saveText } as unknown as BrowserApi;
      let engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      expect(
        await api.duplicateEntry({
          operationId: "folder-copy",
          actor: "user",
          client: "web",
          sourcePath: "folder",
          destinationPath: "folder copy",
        }),
      ).toMatchObject({ kind: "duplicate", queued: true });
      expect(await vault.read("folder copy/data.bin")).toEqual(content);
      expect(await api.readFile("folder copy/link.md")).toMatchObject({
        kind: "symlink",
        linkTarget: "../../outside.md",
      });
      if (!collision) {
        const editing = await api.readEditingFile?.("folder copy/z.html");
        if (editing?.kind !== "text")
          throw new Error("copied text is not editable");
        await api.saveText({
          operationId: "edit-copy",
          actor: "user",
          client: "web",
          path: "folder copy/z.html",
          baseRevision: editing.revision,
          content: "<p>edited before reconnect</p>\r\n",
        });
      }
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      vault.files.delete("folder copy/data.bin");
      vault.files.delete("folder copy/z.html");
      engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      await engine.initialize();
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      expect(await vault.read("folder copy/data.bin")).toEqual(content);
      expect(await database.get("replica", "folder copy/empty")).toMatchObject({
        entryType: "directory",
      });
      duplicateEntry.mockClear();
      online = true;
      await engine.synchronize();
      expect(duplicateEntry).toHaveBeenCalledOnce();
      if (collision) {
        expect(engine.state.status).toBe("save_error");
        expect(await database.count("pendingOperations")).toBe(1);
        expect(
          await api.undoOperation({
            operationId: "cancel-copy",
            actor: "user",
            client: "web",
            targetOperationId: "folder-copy",
          }),
        ).toMatchObject({ kind: "undo" });
        expect(await database.get("replica", "folder copy")).toBeUndefined();
        expect(await vault.read("folder copy/data.bin")).toBeUndefined();
        expect(await vault.read("folder/data.bin")).toEqual(content);
      } else {
        expect(await database.count("pendingOperations")).toBe(0);
        expect(saveText).toHaveBeenCalledOnce();
        expect(await vault.read("folder copy/z.html")).toEqual(
          new TextEncoder().encode("<p>edited before reconnect</p>\r\n"),
        );
        expect(
          await database.get("replica", "folder copy/z.html"),
        ).toMatchObject({ textFormat, revision: "edited-revision" });
        expect(engine.state.confirmedUploadBatch).toMatchObject({
          operationId: "folder-copy",
          paths: ["folder copy"],
          copy: "single",
        });
        expect(
          await database.get("replica", "folder copy/link.md"),
        ).toMatchObject({ entryType: "symlink", synced: true });
      }
    },
  );
  test.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const)(
    "queues unsynced Trash with directory=%s and freezes versions through restart on external change=%s",
    async (directory, changed) => {
      vi.stubGlobal("navigator", { onLine: false });
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const notePath = directory ? "new-folder/new.html" : "new.html";
      const rootPath = directory ? "new-folder" : notePath;
      const rootRevision = directory
        ? `tree-v1:${createHash("sha256")
            .update(
              JSON.stringify([
                ["empty", "directory"],
                ["new.html", "file", "saved"],
              ]),
            )
            .digest("hex")}`
        : "saved";
      let online = false;
      let interruptTrash = true;
      const server = new Map<
        string,
        { content: Uint8Array; revision: string; text?: string }
      >();
      const calls: string[] = [];
      const binary = new Uint8Array([0, 255, 128]);
      const text = "<p>latest offline edit</p>";
      const canonical = `${text}\n<p>merged server content</p>`;
      const remote = {
        createDirectory: async (
          request: Parameters<BrowserApi["createDirectory"]>[0],
        ) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          calls.push(`directory:${request.path}`);
          return {
            ...request,
            kind: "create_directory",
            revision: "directory",
            replayed: false,
            warnings: [],
          };
        },
        getTree: async () => {
          throw new NetworkError(new TypeError("offline"));
        },
        createFile: async (
          request: Parameters<BrowserApi["createFile"]>[0],
        ) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          calls.push("create");
          server.set(request.path, {
            revision: "created",
            content: new TextEncoder().encode(request.content),
            text: request.content,
          });
          return {
            ...request,
            kind: "create_file",
            revision: "created",
            replayed: false,
            warnings: [],
          };
        },
        saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          calls.push("save");
          expect(request.baseRevision).toBe("created");
          server.set(request.path, {
            revision: "saved",
            content: new TextEncoder().encode(canonical),
            text: canonical,
          });
          return {
            ...request,
            kind: "save",
            revision: "saved",
            content: canonical,
            merged: true,
            replayed: false,
            warnings: [],
          };
        },
        uploadFiles: async (
          request: Parameters<NonNullable<BrowserApi["uploadFiles"]>>[0],
        ) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          calls.push("upload");
          for (const file of request.files)
            server.set(file.name, {
              revision: `uploaded:${file.name}`,
              content: new Uint8Array(await file.arrayBuffer()),
            });
          return {
            operationId: request.operationId,
            path: request.files[0].name,
            kind: "batch_upload",
            uploadedEntries: request.files.map((file) => ({
              path: file.name,
              revision: `uploaded:${file.name}`,
            })),
            replayed: false,
            warnings: [],
          };
        },
        trashEntries: async (
          request: Parameters<BrowserApi["trashEntries"]>[0],
        ) => {
          calls.push("trash");
          expect(request.items).toEqual([
            { path: rootPath, baseRevision: rootRevision },
            { path: "new.bin", baseRevision: "uploaded:new.bin" },
          ]);
          if (interruptTrash) {
            interruptTrash = false;
            throw new NetworkError(
              new TypeError("connection lost after saves"),
            );
          }
          if (changed) throw new ApiError(409, "revision_conflict");
          for (const item of request.items)
            for (const path of server.keys())
              if (path === item.path || path.startsWith(`${item.path}/`))
                server.delete(path);
          return {
            operationId: request.operationId,
            kind: "batch_trash",
            path: rootPath,
            trashedEntries: request.items.map((item) => ({
              originalPath: item.path,
              revision: item.baseRevision,
            })),
            replayed: false,
            warnings: [],
          };
        },
        readFile: async (path: string) => {
          const file = server.get(path);
          if (!file) throw new ApiError(404, "vault_path_not_found");
          return file.text !== undefined
            ? {
                kind: "text",
                content: file.text,
                revision: file.revision,
                size: file.content.length,
                encoding: "utf-8",
                bom: false,
                newline: "lf",
              }
            : {
                kind: "binary",
                revision: file.revision,
                size: file.content.length,
                mediaType: "application/octet-stream",
              };
        },
        readFileBytes: async (path: string) => server.get(path)?.content,
      } as unknown as BrowserApi;
      const makeEngine = () =>
        new SyncEngine({
          database: database as SlateDatabase,
          vault,
          transport: new BrowserSyncTransport(remote),
          readPersistence: async () => true,
        });
      let engine = makeEngine();
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      const audit = { actor: "user", client: "slate-web" };
      if (directory) {
        await api.createDirectory({
          ...audit,
          operationId: "create-parent",
          path: "new-folder",
        });
        await api.createDirectory({
          ...audit,
          operationId: "create-child",
          path: "new-folder/empty",
        });
      }
      const created = await api.createFile({
        ...audit,
        operationId: "create-new",
        path: notePath,
        content: "initial",
      });
      await api.saveText({
        ...audit,
        operationId: "edit-new",
        path: notePath,
        baseRevision: created.revision as string,
        content: text,
      });
      await api.uploadFiles?.({
        ...audit,
        operationId: "upload-new",
        parentPath: "",
        files: [new File([binary], "new.bin"), new File([binary], "keep.bin")],
      });
      expect(
        await api.trashEntry({
          ...audit,
          operationId: "cancelled-trash",
          path: rootPath,
        }),
      ).toMatchObject({ queued: true });
      expect(await engine.cancelTrash("cancelled-trash")).toBe(true);
      expect(await database.count("pendingOperations")).toBe(directory ? 5 : 3);
      expect((await api.getTree()).entries).toContainEqual(
        expect.objectContaining({ path: notePath }),
      );
      await api.trashEntries({
        ...audit,
        operationId: "trash-new",
        items: [{ path: rootPath }, { path: "new.bin" }],
      });
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      vault.files.clear();
      engine = makeEngine();
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await engine.initialize();
      expect((await api.getTree()).entries.map((entry) => entry.path)).toEqual([
        "keep.bin",
      ]);
      online = true;
      await engine.synchronize();
      const expectedCalls = [
        ...(directory
          ? ["directory:new-folder", "directory:new-folder/empty"]
          : []),
        "upload",
        "create",
        "save",
        "trash",
      ];
      expect(calls).toEqual(expectedCalls);
      expect(await database.count("pendingOperations")).toBe(1);
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      vault.files.clear();
      engine = makeEngine();
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      await engine.initialize();
      expect(new TextDecoder().decode(await vault.read(notePath))).toBe(
        canonical,
      );
      if (changed)
        server.set("new.bin", {
          content: new Uint8Array([9, 8, 7]),
          revision: "external",
        });
      await engine.synchronize();
      expect(calls).toEqual([...expectedCalls, "trash"]);
      expect(await database.count("pendingOperations")).toBe(0);
      expect(server.get("keep.bin")?.content).toEqual(binary);
      if (changed) {
        const conflicts = await database.getAll("conflicts");
        expect(conflicts.map((entry) => entry.path)).toEqual(["new.bin"]);
        expect(engine.state.rejectedTrash).toMatchObject({
          paths: [rootPath, "new.bin"],
          conflict: true,
        });
        expect(new TextDecoder().decode(await vault.read(notePath))).toBe(
          canonical,
        );
        expect(
          await storedConflict(database, conflicts[0]?.operationId ?? ""),
        ).toMatchObject({
          localBytes: binary,
          serverBytes: new Uint8Array([9, 8, 7]),
        });
      } else {
        expect(server.has(notePath)).toBe(false);
        expect(server.has("new.bin")).toBe(false);
        expect(engine.state.confirmedTrash?.paths).toEqual([
          rootPath,
          "new.bin",
        ]);
      }
    },
  );

  test.each([false, true])(
    "copies the latest text offline with its format and retains later edits on collision=%s",
    async (collision) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      let online = true;
      const files = [
        {
          path: "source.md",
          destination: "source copy.md",
          content:
            "---\r\ncreated_at: old\r\nupdated_at: old\r\n---\r\n# original\r\n",
          encoding: "utf-16le" as const,
          bom: true,
          newline: "crlf" as const,
        },
        {
          path: "source.html",
          destination: "source copy.html",
          content: "<p>original</p>\r\n",
          encoding: "utf-8" as const,
          bom: true,
          newline: "crlf" as const,
        },
      ];
      const uploaded = new Map<string, Uint8Array>();
      const saves = vi.fn<BrowserApi["saveText"]>(async (request) => {
        if (!online) throw new NetworkError(new TypeError("offline"));
        expect(request.baseRevision).toBe(
          request.path === "source.md"
            ? "original"
            : `uploaded:${request.path}`,
        );
        return {
          operationId: request.operationId,
          path: request.path,
          kind: "save",
          revision: `edited:${request.path}`,
          content: request.content,
          replayed: false,
          warnings: [],
        };
      });
      const remote = {
        getTree: async () => {
          throw new NetworkError(new TypeError("offline"));
        },
        readFile: async (path: string) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          const file = files.find((file) => file.path === path);
          if (file)
            return { ...file, kind: "text", revision: "original", size: 100 };
          return {
            kind: "text",
            content: "server version",
            revision: "server-version",
            size: 14,
            encoding: "utf-8",
            bom: false,
            newline: "lf",
          };
        },
        readFileBytes: async () => new TextEncoder().encode("server version"),
        uploadFiles: async (
          request: Parameters<NonNullable<BrowserApi["uploadFiles"]>>[0],
        ) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          if (collision) throw new ApiError(409, "vault_path_already_exists");
          for (const file of request.files)
            uploaded.set(file.name, new Uint8Array(await file.arrayBuffer()));
          return {
            operationId: request.operationId,
            kind: "batch_upload",
            path: request.files[0].name,
            uploadedEntries: request.files.map((file) => ({
              path: file.name,
              revision: `uploaded:${file.name}`,
            })),
            replayed: false,
            warnings: [],
          };
        },
        saveText: saves,
      } as unknown as BrowserApi;
      const makeEngine = () =>
        new SyncEngine({
          database: database as SlateDatabase,
          vault,
          transport: new BrowserSyncTransport(remote),
          readPersistence: async () => true,
        });
      let engine = makeEngine();
      let queue = new DraftQueue({ database });
      let api = createOfflineApi(remote, database, vault, engine, queue);
      for (const file of files) await api.readFile(file.path);
      online = false;
      vi.stubGlobal("navigator", { onLine: false });
      await queue.enqueue({
        path: files[0].path,
        baseRevision: "original",
        content: files[0].content.replace("original", "latest draft"),
        revision: 1,
        updatedAt: Date.now(),
      });
      await api.duplicateEntries({
        operationId: "text-copy",
        actor: "user",
        client: "slate-web",
        items: files.map((file) => ({
          sourcePath: file.path,
          destinationPath: file.destination,
        })),
      });
      const snapshots = new Map<string, string>();
      const edits = new Map<string, string>();
      for (const file of files) {
        const copied = await api.readEditingFile?.(file.destination);
        expect(copied).toMatchObject({
          kind: "text",
          encoding: file.encoding,
          bom: true,
        });
        if (copied?.kind !== "text" || copied.content === undefined)
          throw new Error("copy must be editable");
        if (file.path.endsWith(".md")) {
          expect(copied.content).toContain("# latest draft\r\n");
          expect(copied.content).not.toContain("created_at: old");
          expect(copied.content).not.toContain("updated_at: old");
        } else expect(copied.content).toBe(file.content);
        snapshots.set(file.destination, copied.content);
        const content = `${copied.content}edited offline\r\n`;
        edits.set(file.destination, content);
        expect(
          await api.saveText({
            operationId: `edit:${file.destination}`,
            actor: "user",
            client: "slate-web",
            path: file.destination,
            baseRevision: copied.revision,
            content,
          }),
        ).toMatchObject({ queued: true });
      }
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      vault.files.clear();
      engine = makeEngine();
      queue = new DraftQueue({ database });
      api = createOfflineApi(remote, database, vault, engine, queue);
      await engine.initialize();
      for (const file of files)
        expect(await api.readEditingFile?.(file.destination)).toMatchObject({
          kind: "text",
          content: edits.get(file.destination),
          encoding: file.encoding,
          bom: true,
        });
      online = true;
      await engine.synchronize();
      if (collision) {
        expect(
          saves.mock.calls.filter(([request]) => request.path !== "source.md"),
        ).toHaveLength(0);
        for (const file of files) {
          const stored = (await database.getAll("conflicts")).find(
            (entry) => entry.path === file.destination,
          );
          const conflict =
            stored && (await storedConflict(database, stored.operationId));
          expect(conflict?.upload?.content).toEqual(
            encodeEditableText(edits.get(file.destination) as string, file),
          );
          expect(conflict?.serverBytes).toEqual(
            new TextEncoder().encode("server version"),
          );
        }
      } else {
        expect(
          saves.mock.calls.filter(([request]) => request.path !== "source.md"),
        ).toHaveLength(2);
        for (const file of files) {
          expect(uploaded.get(file.destination)).toEqual(
            encodeEditableText(snapshots.get(file.destination) as string, file),
          );
          expect(
            decodeEditableText(uploaded.get(file.destination) as Uint8Array),
          ).toMatchObject({
            editable: true,
            encoding: file.encoding,
            bom: true,
          });
        }
      }
      expect(await database.count("pendingOperations")).toBe(0);
    },
  );

  test.each(["single", "batch"] as const)(
    "copies cached binary files offline and preserves the %s copy through reload",
    async (copy) => {
      vi.stubGlobal("navigator", { onLine: false });
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const files = [
        {
          sourcePath: "first.bin",
          destinationPath: "first copy.bin",
          content: new Uint8Array([0, 255, 1]),
        },
        {
          sourcePath: "second.bin",
          destinationPath: "second copy.bin",
          content: new Uint8Array([254, 2, 128]),
        },
      ].slice(0, copy === "single" ? 1 : 2);
      for (const file of files) {
        await vault.write(file.sourcePath, file.content);
        await database.put("replica", {
          path: file.sourcePath,
          kind: "binary",
          entryType: "file",
          revision: "source-revision",
          size: file.content.length,
          mediaType: "application/octet-stream",
          synced: true,
          onlineOnly: false,
          lastAccessed: 0,
        });
      }
      const duplicateEntry = vi.fn(async () => {
        throw new NetworkError(new TypeError("offline"));
      });
      const duplicateEntries = vi.fn(async () => {
        throw new NetworkError(new TypeError("offline"));
      });
      const uploadFiles = vi.fn(
        async (
          request: Parameters<NonNullable<BrowserApi["uploadFiles"]>>[0],
        ) => {
          expect(request).toMatchObject({
            operationId: "offline-copy",
            parentPath: "",
            exactPath: true,
          });
          expect(
            await Promise.all(
              request.files.map(async (file) => [
                file.name,
                [...new Uint8Array(await file.arrayBuffer())],
              ]),
            ),
          ).toEqual(
            files.map((file) => [file.destinationPath, [...file.content]]),
          );
          return {
            operationId: request.operationId,
            kind: "batch_upload",
            path: files[0].destinationPath,
            replayed: false,
            warnings: [],
            uploadedEntries: files.map((file) => ({
              path: file.destinationPath,
              revision: "copied-revision",
            })),
          };
        },
      );
      const remote = {
        getTree: async () => {
          throw new NetworkError(new TypeError("offline"));
        },
        duplicateEntry,
        duplicateEntries,
        uploadFiles,
      } as unknown as BrowserApi;
      let engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      const audit = {
        operationId: "offline-copy",
        actor: "user",
        client: "slate-web",
      };
      const items = files.map(({ sourcePath, destinationPath }) => ({
        sourcePath,
        destinationPath,
      }));
      const result =
        copy === "single"
          ? await api.duplicateEntry({ ...audit, ...items[0] })
          : await api.duplicateEntries({ ...audit, items });
      expect(result).toMatchObject({
        queued: true,
        path: files[0].destinationPath,
      });
      expect(duplicateEntry).not.toHaveBeenCalled();
      expect(duplicateEntries).not.toHaveBeenCalled();
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      vault.files.clear();
      engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      await engine.initialize();
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      for (const file of files) {
        expect((await api.getTree()).entries).toContainEqual(
          expect.objectContaining({ path: file.destinationPath }),
        );
        expect(await vault.read(file.destinationPath)).toEqual(file.content);
      }
      await engine.synchronize();
      expect(uploadFiles).toHaveBeenCalledOnce();
      expect(engine.state.confirmedUploadBatch).toMatchObject({
        copy,
        paths: files.map((file) => file.destinationPath),
      });
      expect(await database.count("pendingOperations")).toBe(0);
    },
  );

  test("keeps the original view of an offline move interrupted by quota until recovery completes", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "autoUpdateLinks", value: true });
    const vault = new MemoryVault();
    const originalReference = "[file](source.bin)";
    const source = new Uint8Array([0, 7, 255]);
    for (const [path, content] of [
      ["000-ref.md", new TextEncoder().encode(originalReference)],
      ["source.bin", source],
      ["note.md", new TextEncoder().encode("unrelated")],
    ] as const) {
      await vault.write(path, content);
      await database.put("replica", {
        path,
        kind: path.endsWith("md") ? "text" : "binary",
        entryType: "file",
        revision: createHash("sha256").update(content).digest("hex"),
        size: content.length,
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
        ...(path.endsWith("md")
          ? {
              textFormat: {
                encoding: "utf-8" as const,
                bom: false,
                newline: "lf" as const,
              },
            }
          : {}),
      });
    }
    const remote = {
      previewMove: async () => {
        throw new NetworkError(new TypeError("offline"));
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const request = {
      actor: "user",
      client: "web",
      sourcePath: "source.bin",
      destinationPath: "destination.bin",
    };
    const preview = await api.previewMove(request);
    const write = vault.write.bind(vault);
    const failing = vi
      .spyOn(vault, "write")
      .mockImplementation(async (path, content) => {
        if (path === "destination.bin")
          throw new DOMException("full", "QuotaExceededError");
        await write(path, content);
      });
    await expect(
      api.moveEntry({
        ...request,
        operationId: "quota-move",
        confirmationId: preview.confirmationId,
      }),
    ).rejects.toMatchObject({ name: "QuotaExceededError" });
    expect(new TextDecoder().decode(await vault.read("000-ref.md"))).toContain(
      "destination.bin",
    );

    await engine.initializeLocal();

    expect(engine.state.status).toBe("quota_error");
    for (const read of [api.readCachedFile, api.readFile, api.readEditingFile])
      await expect(read?.("000-ref.md")).resolves.toMatchObject({
        content: originalReference,
      });
    expect(
      (await api.search?.("source.bin", { path: "000-ref.md" }))?.results,
    ).toHaveLength(1);
    await expect(
      api.duplicateEntry({
        operationId: "copy-partial",
        actor: "user",
        client: "web",
        sourcePath: "000-ref.md",
        destinationPath: "copy.md",
      }),
    ).rejects.toThrow("move_reconciliation_pending");
    await expect(
      api.trashEntry({
        operationId: "trash-partial",
        actor: "user",
        client: "web",
        path: "000-ref.md",
      }),
    ).rejects.toThrow("move_reconciliation_pending");
    expect(await database.get("replica", "destination.bin")).toBeUndefined();
    expect(await database.count("pendingOperations")).toBe(0);
    expect(await vault.read("source.bin")).toEqual(source);
    await expect(
      api.saveText({
        operationId: "unrelated-save",
        actor: "user",
        client: "web",
        path: "note.md",
        baseRevision: createHash("sha256").update("unrelated").digest("hex"),
        content: "new independent edit",
      }),
    ).resolves.toMatchObject({ queued: true });
    expect(await api.readCachedFile?.("note.md")).toMatchObject({
      content: "new independent edit",
    });
    failing.mockRestore();
    await engine.initializeLocal();
    expect(await api.readCachedFile?.("000-ref.md")).toMatchObject({
      content: "[file](destination.bin)",
    });
    expect(await vault.read("destination.bin")).toEqual(source);
    expect(await database.get("replica", "source.bin")).toBeUndefined();
  });

  test("copies, trashes and moves a cached file larger than 50 MiB through restart and reconnect", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    await upgradeSlateDatabase(databaseName);
    database = await openSlateDatabase(databaseName);
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    const vault = new MemoryVault();
    const bytes = new Uint8Array(50 * 1024 * 1024 + 1);
    bytes[bytes.length - 1] = 255;
    const hash = createHash("sha256").update(bytes).digest("hex");
    const server = new Map([["source.bin", bytes]]);
    await vault.write("source.bin", bytes);
    await database.put("replica", {
      path: "source.bin",
      kind: "binary",
      entryType: "file",
      revision: hash,
      size: bytes.length,
      mediaType: "application/octet-stream",
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });
    let online = false;
    const connected = () => {
      if (!online) throw new NetworkError(new TypeError("offline"));
    };
    const audit = { actor: "user", client: "web" };
    const remote = {
      getTree: async () => {
        connected();
        return {
          entries: [...server].map(([path, content]) => ({
            path,
            name: path,
            type: "file",
            size: content.length,
            hidden: false,
          })),
        };
      },
      readFile: async (path: string) => {
        connected();
        const content = server.get(path);
        if (!content) throw new ApiError(404, "entry_not_found");
        return {
          kind: "binary",
          revision: hash,
          size: content.length,
          mediaType: "application/octet-stream",
        };
      },
      duplicateEntry: async () => {
        throw new NetworkError(new TypeError("offline"));
      },
      uploadFiles: vi.fn(
        async (
          request: Parameters<NonNullable<BrowserApi["uploadFiles"]>>[0],
        ) => {
          connected();
          for (const file of request.files)
            server.set(file.name, new Uint8Array(await file.arrayBuffer()));
          return {
            operationId: request.operationId,
            kind: "batch_upload",
            path: "copy.bin",
            uploadedEntries: [{ path: "copy.bin", revision: hash }],
            replayed: false,
            warnings: [],
          };
        },
      ),
      trashEntry: vi.fn(
        async (request: Parameters<BrowserApi["trashEntry"]>[0]) => {
          connected();
          expect(request.baseRevision).toBe(hash);
          server.delete(request.path);
          return {
            operationId: request.operationId,
            kind: "trash",
            path: request.path,
            revision: hash,
            trashId: "large-trash-item",
            replayed: false,
            warnings: [],
          };
        },
      ),
      previewMove: async (
        request: Parameters<BrowserApi["previewMove"]>[0],
      ) => {
        connected();
        return {
          confirmationId: "remote-move",
          expiresAt: new Date(Date.now() + 300000).toISOString(),
          sourcePath: request.sourcePath,
          destinationPath: request.destinationPath,
          files: [],
          totalOccurrences: 0,
        };
      },
      moveEntry: vi.fn(
        async (request: Parameters<BrowserApi["moveEntry"]>[0]) => {
          connected();
          const source = server.get(request.sourcePath);
          if (!source) throw new ApiError(404, "entry_not_found");
          server.set(request.destinationPath, source);
          server.delete(request.sourcePath);
          return {
            operationId: request.operationId,
            kind: "move",
            path: request.destinationPath,
            revision: hash,
            replayed: false,
            warnings: [],
          };
        },
      ),
    } as unknown as BrowserApi;
    const makeEngine = () =>
      new SyncEngine({
        database: database as SlateDatabase,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
    let engine = makeEngine();
    let api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    expect(
      await api.duplicateEntry({
        ...audit,
        operationId: "large-copy",
        sourcePath: "source.bin",
        destinationPath: "copy.bin",
      }),
    ).toMatchObject({ queued: true });
    expect(
      await api.trashEntry({
        ...audit,
        operationId: "large-trash",
        path: "copy.bin",
      }),
    ).toMatchObject({ queued: true });
    const preview = await api.previewMove({
      ...audit,
      sourcePath: "source.bin",
      destinationPath: "moved.bin",
    });
    expect(
      await api.moveEntry({
        ...audit,
        operationId: "large-move",
        sourcePath: "source.bin",
        destinationPath: "moved.bin",
        confirmationId: preview.confirmationId,
      }),
    ).toMatchObject({ queued: true });
    await engine.stop();
    database.close();
    database = await openSlateDatabase(databaseName);
    engine = makeEngine();
    api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    await engine.initialize();
    const trashed = await storedPending(database, "large-trash");
    expect(
      trashed?.serverRequest
        ? undefined
        : trashed?.trash?.items[0]?.content.at(-1),
    ).toBe(255);
    expect(
      (await database.get("moveIntents", "large-move"))?.offline?.entries[0]
        ?.content?.byteLength,
    ).toBe(bytes.length);
    online = true;
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(bytes)),
    );
    await engine.synchronize();
    expect(remote.uploadFiles).toHaveBeenCalledOnce();
    expect(remote.trashEntry).toHaveBeenCalledOnce();
    expect(remote.moveEntry).toHaveBeenCalledOnce();
    expect(
      (await database.getAll("pendingOperations")).map((operation) => ({
        operationId: operation.operationId,
        path: operation.path,
        baseRevision: operation.baseRevision,
      })),
    ).toEqual([]);
    expect(server.has("copy.bin")).toBe(false);
    expect(server.has("source.bin")).toBe(false);
    expect(server.get("moved.bin")?.length).toBe(bytes.length);
    expect(vault.files.get("moved.bin")?.at(-1)).toBe(255);
    await engine.stop();
  }, 20_000);

  test("reads attachments and checks once while their destination settings are pending", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {
      serverAnswers: vi.fn(async () => false),
      uploadFile: vi.fn(),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const batch = api.attachmentBatch?.();
    if (!batch) throw new Error("attachment uploader unavailable");
    const settings = Promise.withResolvers<string>();
    const files = ["first.bin", "second.bin"].map(
      (name) => new File([name], name),
    );
    const reads = files.map((file) => vi.spyOn(file, "arrayBuffer"));
    const started = files.map((file) =>
      batch.upload(
        {
          operationId: file.name,
          actor: "user",
          client: "slate-web",
          content: file,
          attachment: true,
        },
        async () => (await settings.promise) + file.name,
      ),
    );
    await vi.waitFor(() => {
      expect(remote.serverAnswers).toHaveBeenCalledOnce();
      for (const read of reads) expect(read).toHaveBeenCalledOnce();
    });
    expect(await database.count("pendingOperations")).toBe(0);
    const synchronize = vi.spyOn(engine, "synchronizeOperation");
    const directory = await batch.createDirectory({
      actor: "user",
      client: "slate-web",
      operationId: "mkdir",
      path: "assets",
    });
    expect(directory.queued).toBe(true);
    expect(synchronize).not.toHaveBeenCalled();
    settings.resolve("assets/");
    expect((await Promise.all(started)).map((result) => result.path)).toEqual([
      "assets/first.bin",
      "assets/second.bin",
    ]);
    expect(remote.serverAnswers).toHaveBeenCalledOnce();
    for (const read of reads) expect(read).toHaveBeenCalledOnce();
    await engine.stop();
  });

  test("prepares Explorer bytes before a held server answers and only publishes the owned file", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    database = await openSlateDatabase(databaseName);
    const db = database;
    const status = Promise.withResolvers<boolean>();
    const vault = new MemoryVault();
    const ownersAtPublication = vi.fn();
    const publish = vi.fn(async (path: string) => {
      ownersAtPublication(
        await db.get("pendingOperations", "held"),
        await db.get("replica", path),
      );
    });
    const discard = vi.fn(async () => {});
    const storage = Object.assign(vault, {
      prepareWrite: vi.fn(async (_content: Uint8Array | Blob) => {
        return { publish, discard };
      }),
    });
    const remote = {
      serverAnswers: () => status.promise,
      uploadFiles: vi.fn(),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault: storage,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      storage,
      engine,
      new DraftQueue({ database }),
    );
    const request = api.uploadFiles?.({
      operationId: "held",
      actor: "user",
      client: "web",
      parentPath: "",
      files: [new File([new Uint8Array([255, 0, 1])], "held.bin")],
    });
    try {
      await vi.waitFor(() =>
        expect(storage.prepareWrite).toHaveBeenCalledOnce(),
      );
      expect(await db.count("pendingOperations")).toBe(0);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      status.resolve(false);
      await request;
      await engine.stop();
    }
    expect(publish).toHaveBeenCalledExactlyOnceWith("held.bin");
    expect(ownersAtPublication).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "held" }),
      expect.objectContaining({ path: "held.bin" }),
    );
    expect(discard).not.toHaveBeenCalled();
    expect(storage.prepareWrite).toHaveBeenCalledOnce();
  });

  test.each([
    "UTF-16 note",
    "rejected path",
    "failed move",
    "capacity for one copy",
  ])("releases the staged bytes for a %s", async (scenario) => {
    vi.stubGlobal("navigator", { onLine: true });
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const status = Promise.withResolvers<boolean>();
    const started = Promise.withResolvers<void>();
    const discard = vi.fn(async () => {});
    const publish = vi.fn(async () => {
      throw new Error("move unavailable");
    });
    const storage = Object.assign(vault, {
      prepareWrite: async () => {
        started.resolve();
        return { publish, discard };
      },
    });
    const add = IDBObjectStore.prototype.add;
    const limit = vi
      .spyOn(IDBObjectStore.prototype, "add")
      .mockImplementation(function (
        this: IDBObjectStore,
        ...args: Parameters<typeof add>
      ) {
        if (
          scenario === "capacity for one copy" &&
          this.name === "fileContents" &&
          !discard.mock.calls.length
        )
          throw new DOMException(
            "temporary copy occupies available space",
            "QuotaExceededError",
          );
        return add.apply(this, args);
      });
    const remote = {
      serverAnswers: () => status.promise,
      uploadFile: vi.fn(),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault: storage,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      storage,
      engine,
      new DraftQueue({ database }),
    );
    const path =
      scenario === "UTF-16 note"
        ? "note.txt"
        : scenario === "rejected path"
          ? "missing/bad.bin"
          : "sample.bin";
    const source =
      scenario === "UTF-16 note"
        ? new Uint8Array([255, 254, 97, 0])
        : new Uint8Array([255, 0, 1]);
    const upload = api.uploadFile?.({
      actor: "user",
      client: "web",
      operationId: "staged",
      path,
      content: new File([source], "sample"),
    });
    await started.promise;
    status.resolve(false);
    try {
      if (scenario === "rejected path") {
        await expect(upload).rejects.toThrow("offline_parent_unavailable");
        expect(await database.count("pendingOperations")).toBe(0);
      } else {
        await upload;
        expect(await vault.read(path)).toEqual(
          scenario === "UTF-16 note" ? new Uint8Array([97]) : source,
        );
      }
      expect(publish).toHaveBeenCalledTimes(scenario === "failed move" ? 1 : 0);
      expect(discard).toHaveBeenCalledOnce();
    } finally {
      limit.mockRestore();
      await engine.stop();
    }
  });

  test("keeps attachments and Explorer uploads locally visible when the device reports online but Slate does not answer", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {
      serverAnswers: vi.fn(async () => false),
      uploadFile: vi.fn(),
      uploadFiles: vi.fn(),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const file = new File([new Uint8Array([0, 255])], "photo.bin");
    await api.uploadFile?.({
      operationId: "unreachable-attachment",
      actor: "user",
      client: "slate-web",
      path: "photo.bin",
      content: file,
      attachment: true,
    });
    await api.uploadFiles?.({
      operationId: "unreachable-batch",
      actor: "user",
      client: "slate-web",
      parentPath: "",
      files: [file],
    });
    expect(
      (await database.getAll("replica")).map((row) => row.path).sort(),
    ).toEqual(["photo-2.bin", "photo.bin"]);
    expect(await vault.read("photo-2.bin")).toEqual(new Uint8Array([0, 255]));
    expect(remote.uploadFiles).not.toHaveBeenCalled();
    expect(remote.uploadFile).not.toHaveBeenCalled();
    await engine.stop();
  });

  test.each(["single", "batch"] as const)(
    "keeps an unconfirmed %s upload on its original naming contract after loss of reachability",
    async (kind) => {
      vi.stubGlobal("navigator", { onLine: true });
      const db = await openSlateDatabase(databaseName);
      database = db;
      const vault = new MemoryVault();
      let connected = true;
      const lostResponse = vi.fn(async () => {
        throw new NetworkError(new TypeError("response lost"));
      });
      const remote = {
        serverAnswers: async () => connected,
        uploadFile: lostResponse,
        uploadFiles: lostResponse,
      } as unknown as BrowserApi;
      const start = () => {
        const engine = new SyncEngine({
          database: db,
          vault,
          transport: new BrowserSyncTransport(remote),
        });
        return {
          engine,
          api: createOfflineApi(
            remote,
            db,
            vault,
            engine,
            new DraftQueue({ database: db }),
          ),
        };
      };
      const audit = {
        operationId: "uncertain",
        actor: "user",
        client: "slate-web",
      };
      const file = new File([new Uint8Array([3, 6])], "old.bin", {
        type: "application/octet-stream",
      });
      const submit = (api: BrowserApi) =>
        kind === "single"
          ? api.uploadFile?.({ ...audit, path: file.name, content: file })
          : api.uploadFiles?.({ ...audit, parentPath: "", files: [file] });
      const first = start();
      await submit(first.api);
      const stored = await db.get("pendingOperations", audit.operationId);
      expect(lostResponse).toHaveBeenCalledOnce();
      expect(stored?.upload?.request?.kind).toBe(
        kind === "single" ? "upload" : "batch_upload",
      );
      await first.engine.stop();
      connected = false;
      const restarted = start();
      expect(await submit(restarted.api)).toMatchObject({
        operationId: audit.operationId,
        canonicalPending: true,
      });
      expect(await db.get("pendingOperations", audit.operationId)).toEqual(
        stored,
      );
      expect(await db.count("replica")).toBe(0);
      expect(lostResponse).toHaveBeenCalledOnce();
      await restarted.engine.stop();
    },
  );

  test("replays the first offline batch after collision renaming, reload, and synchronization", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const db = await openSlateDatabase(databaseName);
    database = db;
    const vault = new MemoryVault();
    const remote = {
      uploadFile: vi.fn(
        async (
          request: Parameters<NonNullable<BrowserApi["uploadFile"]>>[0],
        ) => ({
          operationId: request.operationId,
          kind: "upload",
          path: request.path,
          revision: await sha256Digest(
            new Uint8Array(await request.content.arrayBuffer()),
          ),
          replayed: false,
          warnings: [],
        }),
      ),
      uploadFiles: vi.fn(
        async (
          request: Parameters<NonNullable<BrowserApi["uploadFiles"]>>[0],
        ) => ({
          operationId: request.operationId,
          kind: "batch_upload",
          path: request.files[0].name,
          replayed: false,
          warnings: [],
          uploadedEntries: await Promise.all(
            request.files.map(async (file) => ({
              path: file.name,
              revision: await sha256Digest(
                new Uint8Array(await file.arrayBuffer()),
              ),
            })),
          ),
        }),
      ),
    } as unknown as BrowserApi;
    const start = () => {
      const engine = new SyncEngine({
        database: db,
        vault,
        transport: new BrowserSyncTransport(remote),
      });
      return {
        engine,
        api: createOfflineApi(
          remote,
          db,
          vault,
          engine,
          new DraftQueue({ database: db }),
        ),
      };
    };
    const first = start();
    const data = new Uint8Array([0, 255, 1]),
      file = new File([data], "photo.bin", {
        type: "application/octet-stream",
      });
    const audit = { actor: "user", client: "browser" };
    await first.api.uploadFile?.({
      ...audit,
      operationId: "first",
      path: "photo.bin",
      content: file,
    });
    const request = {
      ...audit,
      operationId: "same-batch",
      parentPath: "",
      files: [file],
    };
    const results = await Promise.all([
      first.api.uploadFiles?.(request),
      first.api.uploadFiles?.(request),
    ]);
    expect(results.map((r) => r?.path)).toEqual(["photo-2.bin", "photo-2.bin"]);
    expect(await db.getAllKeys("replica")).toEqual([
      "photo-2.bin",
      "photo.bin",
    ]);
    await first.engine.stop();
    const second = start();
    await expect(
      second.api.uploadFiles?.({
        ...request,
        files: [new File([data], "photo-2.bin", { type: file.type })],
      }),
    ).rejects.toThrow("operation_id_reused");
    await expect(
      second.api.uploadFiles?.({
        ...request,
        files: [new File(["changed"], file.name, { type: file.type })],
      }),
    ).rejects.toThrow("operation_id_reused");

    vi.stubGlobal("navigator", { onLine: true });
    await second.engine.synchronizeOperation("same-batch");
    expect(remote.uploadFiles).toHaveBeenCalledOnce();
    expect(await second.api.uploadFiles?.(request)).toMatchObject({
      path: "photo-2.bin",
      queued: false,
      replayed: true,
      uploadedEntries: [{ path: "photo-2.bin" }],
    });
    expect(remote.uploadFiles).toHaveBeenCalledOnce();
    await second.engine.stop();
  });

  test("infers media types for offline attachments without a browser MIME type", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {
      uploadFile: vi.fn(),
      uploadFiles: vi.fn(),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const bytes = new Uint8Array([0, 255, 1, 254]);
    await api.uploadFile?.({
      operationId: "photo",
      actor: "user",
      client: "slate-web",
      path: "photo.heic",
      content: new Blob([bytes]),
    });
    await api.uploadFiles?.({
      operationId: "video",
      actor: "user",
      client: "slate-web",
      parentPath: "",
      files: [new File([bytes], "video.mkv")],
    });
    expect(await api.readFile("photo.heic")).toMatchObject({
      kind: "binary",
      mediaType: "image/heic",
    });
    expect(await api.readFile("video.mkv")).toMatchObject({
      kind: "binary",
      mediaType: "video/x-matroska",
    });
    expect(
      (await database.get("pendingOperations", "photo"))?.upload?.mediaType,
    ).toBe("image/heic");
    expect(
      (await database.get("pendingOperations", "video"))?.upload?.files?.[0]
        ?.mediaType,
    ).toBe("video/x-matroska");
    await api.uploadFile?.({
      operationId: "source",
      actor: "user",
      client: "slate-web",
      path: "module.mts",
      content: new Blob(["export const value = 1;"], { type: "video/mp2t" }),
    });
    expect(await api.readFile("module.mts")).toMatchObject({
      kind: "text",
      content: "export const value = 1;",
    });
    await engine.stop();
  });

  test("persists offline uploads larger than 50 MiB and avoids Unicode-equivalent names", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const bytes = new Uint8Array(50 * 1024 * 1024 + 1);
    bytes[bytes.length - 1] = 255;
    const remote = {
      uploadFile: vi.fn(),
      uploadFiles: vi.fn(),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    expect(
      await api.uploadFile?.({
        operationId: "large-single",
        actor: "user",
        client: "slate-web",
        path: "café.bin",
        content: new Blob([bytes]),
      }),
    ).toMatchObject({ path: "café.bin", queued: true });
    expect(
      await api.uploadFiles?.({
        operationId: "large-batch",
        actor: "user",
        client: "slate-web",
        parentPath: "",
        files: [new File([bytes], "cafe\u0301.bin")],
      }),
    ).toMatchObject({ queued: true });
    await engine.stop();
    database.close();
    database = await openSlateDatabase(databaseName);
    const single = await database.get("pendingOperations", "large-single");
    const batch = await database.get("pendingOperations", "large-batch");
    const singleRef = single?.upload?.content;
    const batchRef = batch?.upload?.files?.[0]?.content;
    if (!singleRef || !batchRef) throw new Error("queued uploads missing");
    const singleBytes = await readByteSnapshot(database, singleRef);
    const batchBytes = await readByteSnapshot(database, batchRef);
    expect(singleBytes?.byteLength).toBe(bytes.byteLength);
    expect(singleBytes?.at(-1)).toBe(255);
    expect(batch?.upload?.files?.[0]?.path).toBe("cafe\u0301-2.bin");
    expect(batchBytes?.byteLength).toBe(bytes.byteLength);
    expect(batchBytes?.at(-1)).toBe(255);
    expect(vault.files.get("cafe\u0301-2.bin")?.at(-1)).toBe(255);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(bytes, {
            headers: { "Content-Length": String(bytes.byteLength) },
          }),
      ),
    );
    const downloaded = await browserApi.readFileBytes?.("café.bin");
    expect(downloaded?.byteLength).toBe(bytes.byteLength);
    expect(downloaded?.at(-1)).toBe(255);
  });

  test.each([false, true])(
    "keeps offline attachment bytes through reload and retains both versions on collision=%s",
    async (collision) => {
      vi.stubGlobal("navigator", { onLine: false });
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const localBytes = new Uint8Array([0, 255, 1, 254]);
      const serverBytes = new Uint8Array([3, 4, 5]);
      let online = false;
      const remote = {
        getTree: async () => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          return { entries: [] };
        },
        uploadFile: vi.fn(
          async (
            request: Parameters<NonNullable<BrowserApi["uploadFile"]>>[0],
          ) => {
            if (!online) throw new NetworkError(new TypeError("offline"));
            expect(request.exactPath).toBe("true");
            expect(new Uint8Array(await request.content.arrayBuffer())).toEqual(
              localBytes,
            );
            if (collision) throw new ApiError(409, "destination_exists");
            return {
              operationId: request.operationId,
              kind: "upload",
              path: request.path,
              revision: "uploaded-1",
              replayed: false,
              warnings: [],
            };
          },
        ),
        readFile: async () => ({
          kind: "binary",
          revision: "server-1",
          size: serverBytes.length,
          mediaType: "application/octet-stream",
        }),
        readFileBytes: async () => serverBytes,
      } as unknown as BrowserApi;
      let engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      expect(
        await api.uploadFile?.({
          operationId: "offline-upload",
          actor: "user",
          client: "slate-web",
          path: "offline.bin",
          content: new Blob([localBytes]),
        }),
      ).toMatchObject({ kind: "upload", path: "offline.bin", queued: true });
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      await engine.initialize();
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      expect(await api.readEditingFile?.("offline.bin")).toMatchObject({
        kind: "binary",
        size: localBytes.length,
      });
      expect(await vault.read("offline.bin")).toEqual(localBytes);
      online = true;
      await engine.synchronize();
      expect(await database.getAll("pendingOperations")).toEqual([]);
      if (collision) {
        expect(engine.state.conflicts).toHaveLength(1);
        const conflict = await storedConflict(
          database,
          engine.state.conflicts[0].operationId,
        );
        expect(conflict?.upload?.content).toEqual(localBytes);
        expect(conflict?.serverBytes).toEqual(serverBytes);
        await expect(
          engine.resolveConflict("offline-upload", "local"),
        ).rejects.toThrow("creation_conflict_requires_copy");
        await engine.resolveConflict("offline-upload", "server");
        expect(await vault.read("offline.bin")).toEqual(serverBytes);
      } else {
        expect(await database.get("replica", "offline.bin")).toMatchObject({
          kind: "binary",
          synced: true,
          revision: "uploaded-1",
        });
        expect(await vault.read("offline.bin")).toEqual(localBytes);
      }
    },
  );

  test.each([false, true])(
    "retains an offline Explorer upload batch through reload and conflict=%s",
    async (collision) => {
      vi.stubGlobal("navigator", { onLine: false });
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const first = new Uint8Array([0, 255, 1]);
      const second = new Uint8Array([254, 2, 128]);
      const server = new Uint8Array([7, 8, 9]);
      let online = false;
      const uploadFiles = vi.fn(
        async (
          request: Parameters<NonNullable<BrowserApi["uploadFiles"]>>[0],
        ) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          expect(request).toMatchObject({
            operationId: "offline-batch",
            exactPath: true,
            parentPath: "",
          });
          expect(
            await Promise.all(
              request.files.map(async (file) => [
                ...new Uint8Array(await file.arrayBuffer()),
              ]),
            ),
          ).toEqual([[...first], [...second]]);
          if (collision) throw new ApiError(409, "destination_exists");
          return {
            operationId: request.operationId,
            kind: "batch_upload",
            path: "batch-first.bin",
            replayed: false,
            warnings: [],
            uploadedEntries: [
              { path: "batch-first.bin", revision: "first-revision" },
              { path: "batch-second.bin", revision: "second-revision" },
            ],
          };
        },
      );
      const remote = {
        getTree: async () => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          return { entries: [] };
        },
        uploadFiles,
        readFile: async (path: string) => {
          if (path !== "batch-second.bin")
            throw new ApiError(404, "vault_path_not_found");
          return {
            kind: "binary",
            revision: "existing",
            size: server.length,
            mediaType: "application/octet-stream",
          };
        },
        readFileBytes: async () => server,
      } as unknown as BrowserApi;
      let engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      expect(
        await api.uploadFiles?.({
          operationId: "offline-batch",
          actor: "user",
          client: "slate-web",
          parentPath: "",
          files: [
            new File([first], "batch-first.bin"),
            new File([second], "batch-second.bin"),
          ],
        }),
      ).toMatchObject({ kind: "batch_upload", queued: true });
      expect(await database.count("pendingOperations")).toBe(1);
      expect(uploadFiles).not.toHaveBeenCalled();
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      vault.files.clear();
      engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      await engine.initialize();
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      for (const [path, bytes] of [
        ["batch-first.bin", first],
        ["batch-second.bin", second],
      ] as const) {
        expect((await api.getTree()).entries).toContainEqual(
          expect.objectContaining({ path }),
        );
        expect(await api.readEditingFile?.(path)).toMatchObject({
          kind: "binary",
          size: bytes.length,
        });
        expect(await vault.read(path)).toEqual(bytes);
      }
      online = true;
      await engine.synchronize();
      expect(uploadFiles).toHaveBeenCalledOnce();
      expect(await database.count("pendingOperations")).toBe(0);
      if (collision) {
        expect(engine.state.conflicts).toHaveLength(2);
        const missing = engine.state.conflicts.find(
          (conflict) => conflict.path === "batch-first.bin",
        );
        const existing = engine.state.conflicts.find(
          (conflict) => conflict.path === "batch-second.bin",
        );
        expect(
          missing && (await storedConflict(database, missing.operationId)),
        ).toMatchObject({
          serverDeleted: true,
          upload: { content: first },
        });
        expect(
          existing && (await storedConflict(database, existing.operationId)),
        ).toMatchObject({
          serverBytes: server,
          upload: { content: second },
        });
        await engine.resolveConflict("offline-batch:upload:1", "server");
        expect(await vault.read("batch-second.bin")).toEqual(server);
        expect(await vault.read("batch-first.bin")).toEqual(first);
      } else {
        expect(await database.get("replica", "batch-first.bin")).toMatchObject({
          synced: true,
          revision: "first-revision",
        });
        expect(await database.get("replica", "batch-second.bin")).toMatchObject(
          { synced: true, revision: "second-revision" },
        );
      }
    },
  );

  test.each([
    ["binary", false],
    ["binary", true],
    ["symlink", false],
    ["symlink", true],
    ["directory", false],
    ["directory", true],
    ["folder", false],
    ["folder", true],
  ] as const)(
    "retains offline Trash %s through reload and server changes=%s",
    async (kind, changed) => {
      vi.stubGlobal("navigator", { onLine: false });
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const local = new Uint8Array([0, 255, 1]);
      const server = new Uint8Array([7, 8, 128]);
      const contentPath =
        kind === "folder" ? "trash-offline.bin/é.bin" : "trash-offline.bin";
      const binary = kind === "binary" || kind === "folder";
      if (binary) await vault.write(contentPath, local);
      await database.put("replica", {
        path: "trash-offline.bin",
        kind: kind === "binary" ? "binary" : "metadata",
        revision:
          kind === "directory" || kind === "folder"
            ? "directory"
            : "original-revision",
        size: local.length,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType:
          kind === "binary" ? "file" : kind === "folder" ? "directory" : kind,
        ...(kind === "symlink" ? { linkTarget: "note.md" } : {}),
        mediaType: "application/octet-stream",
      });
      if (kind === "folder") {
        await database.put("replica", {
          path: contentPath,
          kind: "binary",
          revision: "original-revision",
          size: local.length,
          synced: true,
          lastAccessed: 1,
          onlineOnly: false,
          entryType: "file",
          mediaType: "application/octet-stream",
        });
        await database.put("replica", {
          path: "trash-offline.bin/empty",
          kind: "metadata",
          revision: "directory",
          size: 0,
          synced: true,
          lastAccessed: 1,
          onlineOnly: false,
          entryType: "directory",
        });
        await database.put("replica", {
          path: "trash-offline.bin/outside.md",
          kind: "metadata",
          revision: "original-link",
          linkTarget: "../../outside.md",
          size: 16,
          synced: true,
          lastAccessed: 1,
          onlineOnly: false,
          entryType: "symlink",
        });
      }
      let online = false;
      const trashEntry = vi.fn(
        async (request: Parameters<BrowserApi["trashEntry"]>[0]) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          expect(request.baseRevision).toBe(
            kind === "folder"
              ? `tree-v1:${createHash("sha256")
                  .update(
                    JSON.stringify([
                      ["empty", "directory"],
                      ["outside.md", "symlink", "original-link"],
                      ["é.bin", "file", "original-revision"],
                    ]),
                  )
                  .digest("hex")}`
              : kind === "directory"
                ? createHash("sha256").update("[]").digest("hex")
                : "original-revision",
          );
          if (changed) throw new ApiError(409, "revision_conflict");
          return {
            operationId: request.operationId,
            kind: "trash",
            path: request.path,
            originalPath: request.path,
            trashId: "server-trash",
            revision: request.baseRevision,
            replayed: false,
            warnings: [],
          };
        },
      );
      const remote = {
        getTree: async () => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          return { entries: [] };
        },
        trashEntry,
        readFile: async (path: string) =>
          kind === "symlink" || path.endsWith("/outside.md")
            ? {
                kind: "symlink",
                linkTarget: "new.md",
                revision: "server-revision",
                size: 6,
              }
            : {
                kind: "binary",
                revision: "server-revision",
                size: server.length,
                mediaType: "application/octet-stream",
              },
        readFileBytes: vi.fn(async () => server),
      } as unknown as BrowserApi;
      let engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      if (!changed) {
        await api.trashEntry({
          operationId: "cancel-offline-trash",
          actor: "user",
          client: "slate-web",
          path: "trash-offline.bin",
        });
        expect(
          await api.undoOperation({
            operationId: "cancel-trash-undo",
            actor: "user",
            client: "slate-web",
            targetOperationId: "cancel-offline-trash",
          }),
        ).toMatchObject({ kind: "undo" });
        expect((await api.getTree()).entries).toContainEqual(
          expect.objectContaining({ path: "trash-offline.bin" }),
        );
        expect(await vault.read(contentPath)).toEqual(
          binary ? local : undefined,
        );
      }
      expect(
        await api.trashEntry({
          operationId: "offline-trash",
          actor: "user",
          client: "slate-web",
          path: "trash-offline.bin",
        }),
      ).toMatchObject({ kind: "trash", queued: true });
      expect((await api.getTree()).entries).toEqual([]);
      expect(trashEntry).not.toHaveBeenCalled();
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      vault.files.clear();
      engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      await engine.initialize();
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      expect((await api.getTree()).entries).toEqual([]);
      expect(await vault.read(contentPath)).toEqual(binary ? local : undefined);
      online = true;
      await engine.synchronize();
      expect(trashEntry).toHaveBeenCalledOnce();
      if (kind === "directory" && changed) {
        expect(engine.state.rejectedTrash).toEqual({
          operationId: "offline-trash",
          paths: ["trash-offline.bin"],
          conflict: false,
        });
        expect(await database.count("pendingOperations")).toBe(0);
        expect(await vault.list()).toEqual([]);
        return;
      }
      expect(await database.count("pendingOperations")).toBe(0);
      if (changed) {
        if (kind === "folder") {
          await engine.stop();
          database.close();
          database = await openSlateDatabase(databaseName);
          engine = new SyncEngine({
            database,
            vault,
            transport: new BrowserSyncTransport(remote),
            readPersistence: async () => true,
          });
          await engine.initialize();
          api = createOfflineApi(
            remote,
            database,
            vault,
            engine,
            new DraftQueue({ database }),
          );
        }
        const listed = engine.state.conflicts.find(
          (entry) => entry.path === contentPath,
        );
        if (!listed) throw new Error("Trash content conflict is missing");
        const conflict = await storedConflict(database, listed.operationId);
        expect(conflict).toMatchObject({
          path: contentPath,
          ...(binary
            ? { localBytes: local, serverBytes: server }
            : {
                localValue: "note.md",
                serverValue: "new.md",
                serverLinkTarget: "new.md",
              }),
        });
        expect((await api.getTree()).entries).toContainEqual(
          expect.objectContaining({ path: "trash-offline.bin" }),
        );
        if (kind === "folder")
          expect((await api.getTree()).entries).toContainEqual(
            expect.objectContaining({
              path: "trash-offline.bin/empty",
              type: "directory",
            }),
          );
        if (kind === "symlink") {
          expect(
            await api.readEditingFile?.("trash-offline.bin"),
          ).toMatchObject({ kind: "symlink", linkTarget: "note.md" });
          expect(await api.readFile("trash-offline.bin")).toMatchObject({
            kind: "symlink",
            linkTarget: "note.md",
          });
        }
        await engine.resolveConflict(listed.operationId, "server");
        if (kind === "folder") {
          const link = engine.state.conflicts.find((entry) =>
            entry.path.endsWith("/outside.md"),
          );
          expect(link).toMatchObject({
            localValue: "../../outside.md",
            serverLinkTarget: "new.md",
          });
          await engine.resolveConflict(link?.operationId ?? "", "server");
          expect(
            await database.get("replica", "trash-offline.bin/outside.md"),
          ).toMatchObject({ entryType: "symlink", linkTarget: "new.md" });
        }
        expect(await vault.read(contentPath)).toEqual(
          binary ? server : undefined,
        );
        if (kind === "symlink")
          expect(
            await database.get("replica", "trash-offline.bin"),
          ).toMatchObject({
            kind: "metadata",
            entryType: "symlink",
            linkTarget: "new.md",
            revision: "server-revision",
          });
      } else {
        expect(await vault.read("trash-offline.bin")).toBeUndefined();
        expect(
          await database.get("replica", "trash-offline.bin"),
        ).toBeUndefined();
        if (kind === "folder")
          expect(await database.get("replica", contentPath)).toBeUndefined();
        if (kind === "folder")
          expect(
            await database.get("replica", "trash-offline.bin/outside.md"),
          ).toBeUndefined();
      }
      if (kind === "symlink")
        expect(remote.readFileBytes).not.toHaveBeenCalled();
      if (kind === "folder")
        expect(remote.readFileBytes).not.toHaveBeenCalledWith(
          "trash-offline.bin/outside.md",
        );
    },
  );

  test("recovers interrupted offline creation claims into visible file and directory entries", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const audit = { actor: "user", client: "slate-web" };
    await registerPendingMutationClaim(database, {
      operationId: "interrupted-directory",
      path: "recovered",
      baseRevision: "local-directory:interrupted-directory",
      content: "",
      createdAt: 1,
      createDirectory: audit,
    });
    await registerPendingMutationClaim(database, {
      operationId: "interrupted-note",
      path: "recovered/note.md",
      baseRevision: "local-create:interrupted-note",
      content: "recovered content",
      createdAt: 2,
      createFile: audit,
    });
    const remote = {
      getTree: async () => {
        throw new NetworkError(new TypeError("offline"));
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    await engine.initialize();
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    expect((await api.getTree()).entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "recovered", type: "directory" }),
        expect.objectContaining({ path: "recovered/note.md", type: "file" }),
      ]),
    );
    expect(vault.files.has("recovered")).toBe(false);
    expect(
      new TextDecoder().decode(await vault.read("recovered/note.md")),
    ).toBe("recovered content");
  });

  test("creates offline directories before their children after reload and never stores directory bytes", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let online = false;
    const createdPaths: string[] = [];
    const remote = {
      getTree: async () => {
        if (!online) throw new NetworkError(new TypeError("offline"));
        return { entries: [] };
      },
      createDirectory: async (
        request: Parameters<BrowserApi["createDirectory"]>[0],
      ) => {
        if (!online) throw new NetworkError(new TypeError("offline"));
        if (request.path.includes("/"))
          expect(createdPaths).toContain("offline-folder");
        createdPaths.push(request.path);
        return {
          operationId: request.operationId,
          kind: "create_directory",
          path: request.path,
          revision: "directory-1",
          replayed: false,
          warnings: [],
        };
      },
      createFile: async (request: Parameters<BrowserApi["createFile"]>[0]) => {
        if (!online) throw new NetworkError(new TypeError("offline"));
        expect(createdPaths).toEqual([
          "offline-folder",
          "offline-folder/nested",
        ]);
        createdPaths.push(request.path);
        return {
          operationId: request.operationId,
          kind: "create_file",
          path: request.path,
          revision: "file-1",
          content: request.content ?? "",
          replayed: false,
          warnings: [],
        };
      },
    } as unknown as BrowserApi;
    let engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    let api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    await expect(
      api.createDirectory({
        operationId: "offline-dir",
        actor: "user",
        client: "slate-web",
        path: "offline-folder",
      }),
    ).resolves.toMatchObject({ queued: true });
    await api.createDirectory({
      operationId: "offline-nested",
      actor: "user",
      client: "slate-web",
      path: "offline-folder/nested",
    });
    await api.createFile({
      operationId: "offline-child",
      actor: "user",
      client: "slate-web",
      path: "offline-folder/nested/note.md",
      content: "child note",
    });
    expect((await api.getTree()).entries).toContainEqual(
      expect.objectContaining({ path: "offline-folder", type: "directory" }),
    );
    await engine.stop();
    database.close();
    database = await openSlateDatabase(databaseName);
    engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    await engine.initialize();
    expect(vault.files.has("offline-folder")).toBe(false);
    expect(vault.files.has("offline-folder/nested")).toBe(false);
    expect((await api.getTree()).entries).toHaveLength(3);
    online = true;
    await engine.synchronize();
    expect(createdPaths).toEqual([
      "offline-folder",
      "offline-folder/nested",
      "offline-folder/nested/note.md",
    ]);
    expect(await database.getAll("pendingOperations")).toEqual([]);
    expect(await database.get("replica", "offline-folder")).toMatchObject({
      kind: "metadata",
      entryType: "directory",
      synced: true,
    });
    expect(vault.files.has("offline-folder")).toBe(false);
    expect(vault.files.has("offline-folder/nested")).toBe(false);
  });

  test.each([false, true])(
    "keeps a new offline file and its edits through reload, then creates before saving on reconnect with explicit predecessor %s",
    async (explicitPredecessor) => {
      vi.spyOn(Date, "now").mockReturnValue(1);
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      let online = false;
      const requests: string[] = [];
      let serverContent = "";
      let revision = "";
      const remote = {
        getTree: async () => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          return { entries: [] };
        },
        createFile: vi.fn<BrowserApi["createFile"]>(async (request) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          requests.push("create");
          serverContent = request.content ?? "";
          revision = "created-1";
          return {
            operationId: request.operationId,
            kind: "create_file",
            path: request.path,
            replayed: false,
            warnings: [],
            revision,
            content: serverContent,
          };
        }),
        saveText: vi.fn<BrowserApi["saveText"]>(async (request) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          requests.push("save");
          expect(request.baseRevision).toBe(revision);
          serverContent = request.content;
          revision = `saved-${requests.length}`;
          return {
            operationId: request.operationId,
            kind: "save",
            path: request.path,
            replayed: false,
            warnings: [],
            revision,
            content: serverContent,
          };
        }),
      } as unknown as BrowserApi;
      const makeEngine = () =>
        new SyncEngine({
          database: database as SlateDatabase,
          vault,
          transport: new BrowserSyncTransport(remote),
          readPersistence: async () => true,
        });
      let engine = makeEngine();
      let api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      const created = await api.createFile({
        operationId: "offline-create",
        actor: "user",
        client: "slate-web",
        path: "new.md",
        content: "initial",
      });
      expect(created).toMatchObject({ kind: "create_file", queued: true });
      expect(await api.readEditingFile?.("new.md")).toMatchObject({
        queuedOperationId: "offline-create",
        revision: created.revision,
      });
      await api.saveText({
        operationId: "offline-edit-1",
        actor: "user",
        client: "slate-web",
        path: "new.md",
        baseRevision: created.revision as string,
        content: "edited once",
        autoMerge: false,
        ...(explicitPredecessor
          ? { precedingOperationId: "offline-create" }
          : {}),
      });
      await api.saveText({
        operationId: "offline-edit-2",
        actor: "user",
        client: "slate-web",
        path: "new.md",
        baseRevision: created.revision as string,
        content: "edited twice",
        autoMerge: false,
        ...(explicitPredecessor
          ? { precedingOperationId: "offline-edit-1" }
          : {}),
      });
      await engine.stop();
      database.close();
      database = await openSlateDatabase(databaseName);
      engine = makeEngine();
      api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      expect((await api.getTree()).entries).toContainEqual(
        expect.objectContaining({ path: "new.md", type: "file" }),
      );
      expect(await api.readEditingFile?.("new.md")).toMatchObject({
        content: "edited twice",
      });
      online = true;
      expect((await api.getTree()).entries).toContainEqual(
        expect.objectContaining({ path: "new.md" }),
      );
      await engine.synchronize();
      expect(requests).toEqual(["create", "save", "save"]);
      expect(serverContent).toBe("edited twice");
      expect(await database.getAll("pendingOperations")).toEqual([]);
      expect(new TextDecoder().decode(await vault.read("new.md"))).toBe(
        "edited twice",
      );
    },
  );

  test("preserves the latest offline creation edits when an existing server name conflicts", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let online = false;
    const frontmatterSource =
      "---\ncreated_at: original\nupdated_at: original\n---\n";
    const latestContent = `${frontmatterSource.slice(4)}local latest`;
    const authoredAt = "2026-10-23T12:00:00+09:00";
    const saveText = vi.fn<BrowserApi["saveText"]>(async () => {
      throw new Error("must not overwrite");
    });
    const remote = {
      createFile: async () => {
        if (!online) throw new NetworkError(new TypeError("offline"));
        throw new ApiError(409, "vault_path_already_exists");
      },
      readFile: async () => ({
        kind: "text",
        content: "server original",
        revision: "existing-1",
      }),
      saveText,
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const queue = new DraftQueue({ database });
    const api = createOfflineApi(remote, database, vault, engine, queue);
    const created = await api.createFile({
      operationId: "create-collision",
      actor: "user",
      client: "slate-web",
      path: "collision.md",
      content: `${frontmatterSource}initial`,
    });
    await engine.enqueue({
      operationId: "edit-collision",
      path: "collision.md",
      baseRevision: created.revision as string,
      content: `${frontmatterSource}queued edit`,
    });
    await queue.enqueue({
      path: "collision.md",
      revision: 1,
      baseRevision: created.revision,
      content: latestContent,
      frontmatterSource,
      authoredAt,
      updatedAt: Date.now() + 1,
    });
    online = true;
    await engine.synchronize();
    expect(saveText).not.toHaveBeenCalled();
    expect(await database.getAll("pendingOperations")).toEqual([]);
    expect(engine.state.conflicts).toHaveLength(1);
    expect(engine.state.conflicts[0]).toMatchObject({
      createFile: { actor: "user", client: "slate-web" },
      localValue: latestContent,
      frontmatterSource,
      authoredAt,
      serverValue: "server original",
    });
    expect(await api.readEditingFile?.("collision.md")).toMatchObject({
      content: latestContent,
      frontmatterSource,
    });
    await expect(
      engine.resolveConflict("create-collision", "local"),
    ).rejects.toThrow("creation_conflict_requires_copy");
  });

  test("replicates symlinks as metadata and reads them offline without requesting target bytes", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let online = true;
    const entry = {
      path: "alias.md",
      type: "symlink" as const,
      hidden: false,
      linkTarget: "../outside.md",
      revision: "link-revision",
      size: 13,
    };
    const readFile = vi.fn<BrowserApi["readFile"]>(async () => {
      throw new Error("network_request_failed");
    });
    const remote = {
      getTree: async () => {
        if (!online) throw new Error("network_request_failed");
        return { entries: [entry] };
      },
      readFile,
    } as unknown as BrowserApi;
    const transport = new BrowserSyncTransport(remote);
    const readEntry = vi.spyOn(transport, "readEntry");
    const engine = new SyncEngine({
      database,
      vault,
      transport,
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    await engine.initialize();
    expect(readEntry).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(vault.files.size).toBe(0);
    online = false;
    expect((await api.getTree()).entries).toEqual([entry]);
    expect(await api.readFile(entry.path)).toMatchObject({
      kind: "symlink",
      revision: "link-revision",
      linkTarget: "../outside.md",
    });
    expect(await api.readEditingFile?.(entry.path)).toMatchObject({
      kind: "symlink",
      linkTarget: "../outside.md",
    });
    expect(vault.files.size).toBe(0);
    const local = "unsynced original file";
    await database.put("replica", {
      path: entry.path,
      kind: "text",
      revision: "old-file",
      size: local.length,
      synced: false,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
    });
    await vault.write(entry.path, new TextEncoder().encode(local));
    await database.put("pendingOperations", {
      operationId: "old-file-edit",
      path: entry.path,
      content: local,
      baseRevision: "old-file",
      createdAt: 1,
    });
    online = true;
    await api.getTree();
    readFile.mockResolvedValueOnce({
      kind: "symlink",
      linkTarget: entry.linkTarget,
      revision: entry.revision,
      size: entry.size,
    });
    await api.readFile(entry.path);
    expect(new TextDecoder().decode(await vault.read(entry.path))).toBe(local);
    expect(await api.readEditingFile?.(entry.path)).toMatchObject({
      kind: "text",
      content: local,
    });
  });
  test("does not cache a late remote read after the local database is closed and erased", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const started = deferred<void>();
    const response = deferred<Awaited<ReturnType<BrowserApi["readFile"]>>>();
    const remote = {
      readFile: async () => {
        started.resolve();
        return response.promise;
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const reading = api.readFile("late.md");
    await started.promise;
    database.close();
    await deleteSlateDatabase(databaseName);
    const rejection = expect(reading).rejects.toThrow();
    response.resolve({
      kind: "text",
      content: "private remote text",
      revision: "1",
      size: 19,
      encoding: "utf-8",
      bom: false,
      newline: "lf",
    });
    await rejection;
    expect(vault.files.size).toBe(0);
    expect(
      (await indexedDB.databases()).some(({ name }) => name === databaseName),
    ).toBe(false);
  });
  test("acquires durable pending content and newer drafts before online server content", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const queue = new DraftQueue({ database });
    const readFile = vi.fn(async () => ({
      kind: "text",
      content: "old server",
      revision: "server",
      size: 10,
      encoding: "utf-8",
      bom: false,
      newline: "lf",
    }));
    const remote = {
      readFile,
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => ({
        operationId: request.operationId,
        path: request.path,
        revision: "confirmed",
        content: "canonical saved",
        kind: "save",
        replayed: false,
        warnings: [],
      }),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(remote, database, vault, engine, queue);
    await database.put("pendingOperations", {
      operationId: "pending",
      path: "note.md",
      content: "local saved",
      baseRevision: "base",
      createdAt: 1,
    });
    expect(await api.readEditingFile?.("note.md")).toMatchObject({
      content: "local saved",
      revision: "base",
      baselineValue: "local saved",
      queuedOperationId: "pending",
    });
    await database.put("drafts", {
      path: "note.md",
      content: "latest unsaved",
      baseRevision: "base",
      revision: 2,
      updatedAt: 2,
    });
    expect(await api.readEditingFile?.("note.md")).toMatchObject({
      content: "latest unsaved",
      revision: "base",
      baselineValue: "local saved",
      queuedOperationId: "pending",
    });
    expect(readFile).not.toHaveBeenCalled();
    expect(engine.state).toMatchObject({ pendingCount: 1, status: "offline" });
    const oldOwner = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const oldApi = createOfflineApi(remote, database, vault, oldOwner, queue);
    await oldApi.readEditingFile?.("note.md");
    oldApi.releaseEditingFile?.("note.md");
    await oldOwner.synchronize();
    await engine.synchronize();
    expect(engine.state.confirmedSave).toMatchObject({
      operationId: "pending",
      baseRevision: "base",
      savedValue: "local saved",
      revision: "confirmed",
      content: "canonical saved",
    });
    expect(
      await database.get("settings", "syncOperationOutcome:pending"),
    ).toBeUndefined();
    expect(await api.readEditingFile?.("note.md")).toMatchObject({
      content: "latest unsaved",
      revision: "base",
      baselineValue: "canonical saved",
    });
  });

  test("protects drafts during timestamp repair and caches the confirmed canonical values", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const queue = new DraftQueue({ database });
    let content = "# original\n";
    let revision = "before";
    const repaired =
      "---\ncreated_at: 2020-01-01T00:00:00.000Z\nupdated_at: 2020-01-01T00:00:00.000Z\n---\n# original\n";
    const preview = vi.fn(async () => ({
      path: "note.md",
      baseRevision: "before",
      confirmationId: "token",
      expiresAt: "2030-01-01T00:00:00.000Z",
      content: repaired,
      estimates: [],
    }));
    const repair = vi.fn(async () => {
      content = repaired;
      revision = "after";
      return {
        operationId: "repair",
        kind: "save",
        path: "note.md",
        revision,
        content,
        warnings: [],
        replayed: false,
      };
    });
    const remote = {
      previewTimestampRepair: preview,
      repairTimestamps: repair,
      readFile: async () => ({
        kind: "text",
        content,
        revision,
        size: content.length,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      }),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(remote, database, vault, engine, queue);
    const request = {
      path: "note.md",
      baseRevision: "before",
      actor: "user",
      client: "slate-web",
    };
    await queue.enqueue({
      path: "note.md",
      content: "unsaved",
      baseRevision: "before",
      revision: 1,
      updatedAt: 1,
    });
    await expect(api.previewTimestampRepair?.(request)).rejects.toThrow(
      "history_pending_edits",
    );
    await expect(
      api.repairTimestamps?.({
        ...request,
        operationId: "repair",
        confirmationId: "token",
      }),
    ).rejects.toThrow("history_pending_edits");
    expect(preview).not.toHaveBeenCalled();
    expect(repair).not.toHaveBeenCalled();
    await database.delete("drafts", "note.md");
    await api.previewTimestampRepair?.(request);
    await api.repairTimestamps?.({
      ...request,
      operationId: "repair",
      confirmationId: "token",
    });
    expect(new TextDecoder().decode(await vault.read("note.md"))).toBe(
      repaired,
    );
    expect(await database.get("replica", "note.md")).toMatchObject({
      revision: "after",
      synced: true,
    });
  });
  test.each([
    "after background confirmation",
    "behind an offline pending save",
  ])(
    "preserves an Undo snapshot %s instead of treating its old baseline as untouched text",
    async (timing) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      let online = false;
      let content = "abc";
      let revision = "server-0";
      const remote = {
        saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
          let canonical = request.content;
          const merged = request.baseRevision !== revision;
          if (merged) {
            if (request.autoMerge !== true)
              throw new ApiError(409, "revision_conflict");
            const result = mergeText("abc", request.content, content);
            if (result === null) throw new ApiError(409, "revision_conflict");
            canonical = result;
          }
          content = canonical;
          revision = `${revision}-saved`;
          return {
            operationId: request.operationId,
            kind: "save",
            path: request.path,
            replayed: false,
            warnings: [],
            revision,
            content,
            ...(merged ? { merged: true } : {}),
          };
        },
        readFile: async () => ({
          kind: "text",
          content,
          revision,
          size: content.length,
        }),
      } as unknown as BrowserApi;
      await database.put("replica", {
        path: "note.txt",
        kind: "text",
        revision,
        size: 3,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
      });
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      const request = {
        actor: "user",
        client: "slate-web",
        path: "note.txt",
        baseRevision: "server-0",
        autoMerge: true,
      };
      const accepted = await api.saveText({
        ...request,
        operationId: "offline-first",
        content: "abcY",
      });
      expect(accepted).toMatchObject({ queued: true });
      if (timing === "after background confirmation") {
        online = true;
        await engine.synchronize();
        await expect(
          api.saveText({
            ...request,
            autoMerge: false,
            operationId: "offline-undo",
            content: "abc",
          }),
        ).rejects.toMatchObject({ status: 409 });
      } else {
        await expect(
          api.saveText({
            ...request,
            operationId: "offline-undo",
            content: "abc",
          }),
        ).resolves.toMatchObject({ queued: true });
        expect(
          await database.get("pendingOperations", "offline-undo"),
        ).toMatchObject({ content: "abc" });
        online = true;
        await engine.synchronize();
      }
      expect(content).toBe("abcY");
      expect(await database.get("conflicts", "offline-undo")).toMatchObject({
        localValue: "abc",
        serverValue: "abcY",
      });
    },
  );

  test("persists normal merge intent and returns the live merged canonical result", async () => {
    database = await openSlateDatabase(databaseName);
    await database.put("replica", {
      path: "note.md",
      kind: "text",
      revision: "refreshed-server-2",
      size: 6,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
    });
    const vault = new MemoryVault();
    const started = deferred<Parameters<BrowserApi["saveText"]>[0]>();
    const release = deferred<void>();
    const registered = deferred<void>();
    const releaseClaim = deferred<void>();
    let firstMutation = true;
    const remote = {
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
        started.resolve(request);
        await release.promise;
        return {
          operationId: request.operationId,
          kind: "save",
          path: request.path,
          replayed: false,
          warnings: [],
          revision: "server-2",
          content: "remote and local",
          merged: true,
        };
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
      mutationGate: {
        runExclusive: async <T>(operation: () => Promise<T>) => {
          if (firstMutation) {
            firstMutation = false;
            registered.resolve();
            await releaseClaim.promise;
          }
          return operation();
        },
      },
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const saving = api.saveText({
      operationId: "merge-intent",
      actor: "user",
      client: "slate-web",
      path: "note.md",
      baseRevision: "server-1",
      content: "local",
      autoMerge: true,
    });
    await registered.promise;
    const claim = await database.get(
      "settings",
      "mutationClaim:pending:merge-intent",
    );
    releaseClaim.resolve();
    const request = await started.promise;
    const pending = await database.get("pendingOperations", "merge-intent");
    release.resolve();
    const result = await saving;
    expect(request).toMatchObject({ autoMerge: true });
    expect(pending).toMatchObject({ autoMerge: true });
    expect(claim?.value).toMatchObject({ payload: { autoMerge: true } });
    expect(result).toMatchObject({ content: "remote and local", merged: true });
  });

  test("keeps legacy lost-response replays and explicit conflict replacements strict", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const requests: Parameters<BrowserApi["saveText"]>[0][] = [];
    const remote = {
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
        requests.push(request);
        if (requests.length === 1)
          throw new NetworkError(new TypeError("response lost"));
        return {
          operationId: request.operationId,
          kind: "save",
          path: request.path,
          replayed: true,
          warnings: [],
          revision: "server-2",
          content: request.content,
        };
      },
    } as unknown as BrowserApi;
    await database.put("pendingOperations", {
      operationId: "legacy-merge",
      path: "note.md",
      baseRevision: "server-1",
      content: "legacy",
      createdAt: 1,
    });
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    await engine.synchronize();
    await engine.synchronize();
    await database.put("conflicts", {
      operationId: "conflicting-merge",
      path: "note.md",
      baseRevision: "server-1",
      localValue: "local choice",
      serverValue: "remote choice",
      serverRevision: "server-2",
      createdAt: 2,
      autoMerge: true,
    });
    const replacement = await engine.resolveConflict(
      "conflicting-merge",
      "local",
    );
    await engine.synchronize();
    expect(requests).toHaveLength(3);
    for (const request of requests)
      expect(request).not.toHaveProperty("autoMerge");
    expect(replacement).not.toHaveProperty("autoMerge");
  });

  test("recovers merged metadata from the durable verified canonical receipt", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => ({
        operationId: request.operationId,
        kind: "save",
        path: request.path,
        replayed: false,
        warnings: [],
        revision: "server-2",
        content: "merged durable",
        merged: true,
      }),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    await engine.enqueue({
      operationId: "merged-receipt",
      path: "note.md",
      baseRevision: "server-1",
      content: "local",
      confirmationRequired: true,
      autoMerge: true,
    });
    await engine.synchronizeOperation("merged-receipt");
    const persisted = await database.get(
      "settings",
      "syncOperationOutcome:merged-receipt",
    );
    const recreated = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport({
        saveText: async () => {
          throw new Error("must not resave");
        },
      } as unknown as BrowserApi),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      recreated,
      new DraftQueue({ database }),
    );
    const result = await api.saveText({
      operationId: "merged-receipt",
      actor: "user",
      client: "slate-web",
      path: "note.md",
      baseRevision: "server-1",
      content: "local",
      autoMerge: true,
    });
    expect(JSON.parse(persisted?.value as string)).toMatchObject({
      merged: true,
      operationFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      contentDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(result).toMatchObject({
      revision: "server-2",
      content: "merged durable",
      merged: true,
    });
  });

  test("persists completed document references for an offline reload", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const references = {
      path: "note.md",
      status: "complete" as const,
      analysisComplete: true,
      outgoing: [
        {
          kind: "wiki" as const,
          sourcePath: "note.md",
          rawTarget: "target",
          targetPath: "target.md",
          occurrences: 1,
        },
      ],
      backlinks: [],
      broken: [],
    };
    const unopenedReferences = {
      ...references,
      path: "unopened.md",
      outgoing: [],
      backlinks: references.outgoing,
    };
    const getReferenceIndex = vi.fn(async () => ({
      status: "complete" as const,
      analysisComplete: true,
      documents:
        getReferenceIndex.mock.calls.length === 1
          ? [references, unopenedReferences]
          : [references],
    }));
    const onlineRemote = {
      getReferences: async () => references,
      getScanStatus: async () => ({ status: "complete" as const }),
      getReferenceIndex,
      startScan: async () => ({ status: "running" as const }),
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(onlineRemote),
      readPersistence: async () => true,
    });
    const onlineApi = createOfflineApi(
      onlineRemote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    await expect(onlineApi.getReferences("note.md")).resolves.toEqual(
      references,
    );
    await onlineApi.getScanStatus();
    await onlineApi.getScanStatus();
    expect(getReferenceIndex).toHaveBeenCalledOnce();

    const offlineRemote = {
      getReferences: async () => {
        throw new NetworkError(new TypeError("offline"));
      },
    } as unknown as BrowserApi;
    const reloadedOfflineApi = createOfflineApi(
      offlineRemote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );

    await expect(reloadedOfflineApi.getReferences("note.md")).resolves.toEqual(
      references,
    );
    await expect(
      reloadedOfflineApi.getReferences("unopened.md"),
    ).resolves.toEqual(unopenedReferences);

    await onlineApi.startScan();
    await onlineApi.getScanStatus();
    expect(getReferenceIndex).toHaveBeenCalledTimes(2);
    await expect(
      reloadedOfflineApi.getReferences("unopened.md"),
    ).rejects.toThrow("network_request_failed");
    await expect(reloadedOfflineApi.getReferences("note.md")).resolves.toEqual(
      references,
    );
    await expect(
      reloadedOfflineApi.getReferences("uncached.md"),
    ).rejects.toThrow("network_request_failed");

    const rejectedRemote = {
      getReferences: async () => {
        throw new ApiError(500, "reference_scan_failed");
      },
    } as unknown as BrowserApi;
    const rejectedApi = createOfflineApi(
      rejectedRemote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    await expect(rejectedApi.getReferences("note.md")).rejects.toMatchObject({
      status: 500,
      code: "reference_scan_failed",
    });
  });

  test("does not let an old same-ID save retire a replacement queued while remote work is in flight", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const saveStarted = deferred<Parameters<BrowserApi["saveText"]>[0]>();
    const releaseSave = deferred<void>();
    const remote = {
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
        saveStarted.resolve(request);
        await releaseSave.promise;
        return {
          operationId: request.operationId,
          kind: "save" as const,
          path: request.path,
          replayed: false,
          warnings: [],
          revision: "server-2",
          content: "canonical old literal",
        };
      },
    } as unknown as BrowserApi;
    const existingReplica = {
      path: "note.md",
      kind: "text" as const,
      revision: "server-1",
      size: 14,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file" as const,
      hidden: false,
    };
    await database.put("replica", existingReplica);
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const oldSave = api.saveText({
      operationId: "same-id-offline-race",
      actor: "user",
      client: "slate-web",
      path: "note.md",
      baseRevision: "server-1",
      content: "old local literal",
    });
    await saveStarted.promise;
    const replacement = await engine.enqueue({
      operationId: "same-id-offline-race",
      path: "note.md",
      baseRevision: "replacement-1",
      content: "replacement local literal",
      createdAt: Date.now() + 1,
      confirmationRequired: true,
    });

    releaseSave.resolve();

    await expect(oldSave).rejects.toThrow("sync_save_failed");
    expect(
      await database.get("pendingOperations", replacement.operationId),
    ).toEqual(replacement);
    expect(new TextDecoder().decode(await vault.read(replacement.path))).toBe(
      replacement.content,
    );
    expect(await database.get("replica", replacement.path)).toEqual(
      existingReplica,
    );
    expect(
      await database.get(
        "settings",
        "syncOperationOutcome:same-id-offline-race",
      ),
    ).toBeUndefined();
  });

  test.each([
    ["missing", undefined],
    ["non-string", { managed: "frontmatter" }],
  ])(
    "rejects %s canonical content in a successful remote save response",
    async (_name, content) => {
      const remote = {
        saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => ({
          operationId: request.operationId,
          kind: "save" as const,
          path: request.path,
          replayed: false,
          warnings: [],
          revision: "server-2",
          content: content as string | undefined,
        }),
      } as unknown as BrowserApi;
      const syncTransport = new BrowserSyncTransport(remote);

      await expect(
        syncTransport.save({
          operationId: "canonical-protocol-save",
          path: "note.md",
          baseRevision: "server-1",
          content: "local literal",
          createdAt: 1,
        }),
      ).resolves.toEqual({ status: "failed", kind: "protocol" });
    },
  );

  test("returns canonical content after an online offline-API save", async () => {
    database = await openSlateDatabase(databaseName);
    const canonical =
      "---\ncreated_at: 2026-08-29T00:00:00.000Z\nupdated_at: 2026-08-29T00:00:00.000Z\n---\nbody 🐈";
    const updatedAt = "2026-08-30T08:15:00.000Z";
    const remote = {
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => ({
        operationId: request.operationId,
        kind: "save" as const,
        path: request.path,
        replayed: false,
        warnings: [],
        revision: "server-2",
        updatedAt,
        content: canonical,
      }),
    } as unknown as BrowserApi;
    const vault = new MemoryVault();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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
        operationId: "canonical-offline-api-save",
        actor: "user",
        client: "slate-web",
        path: "note.md",
        baseRevision: "server-1",
        content: "body",
      }),
    ).resolves.toMatchObject({
      revision: "server-2",
      content: canonical,
    });
    expect(new TextDecoder().decode(await vault.read("note.md"))).toBe(
      canonical,
    );
    expect(await database.get("replica", "note.md")).toMatchObject({
      revision: "server-2",
      size: new TextEncoder().encode(canonical).byteLength,
      updatedAt,
    });
  });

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
      readPersistence: async () => true,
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

  test("refuses a move when an earlier writer has registered a durable claim before acquiring the gate", async () => {
    database = await openSlateDatabase(databaseName);
    secondDatabase = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const gateCoordinator = new TestMutationGateCoordinator();
    let moveCalls = 0;
    const remote = {
      moveEntry: async () => {
        moveCalls += 1;
        return {
          operationId: "must-be-blocked",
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
    const moveGate = gateCoordinator.client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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
    const claim = await registerDraftMutationClaim(secondDatabase, {
      path: "note.md",
      revision: 2,
      baseRevision: "revision-1",
      content: "registered before move",
      updatedAt: 2,
    });

    await expect(
      api.moveEntry({
        operationId: "must-be-blocked",
        actor: "user",
        client: "slate-web",
        sourcePath: "note.md",
        destinationPath: "renamed.md",
        baseRevision: "revision-1",
      }),
    ).rejects.toThrow("move_blocked_by_unsynced_work");
    expect(moveCalls).toBe(0);
    expect(
      await secondDatabase.get("settings", `mutationClaim:${claim.claimId}`),
    ).toMatchObject({
      value: { payload: { content: "registered before move" } },
    });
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
      readPersistence: async () => true,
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
      readPersistence: async () => true,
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
      readPersistence: async () => true,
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

  test("hands multiple directory descendants to the destination without matching a sibling prefix", async () => {
    database = await openSlateDatabase(databaseName);
    secondDatabase = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const moveStarted = deferred<void>();
    const finishMove = deferred<void>();
    const remote = {
      moveEntry: async () => {
        moveStarted.resolve();
        await finishMove.promise;
        return {
          operationId: "directory-handoff",
          kind: "move" as const,
          path: "notes",
          destinationPath: "archive",
          replayed: false,
          warnings: [],
        };
      },
    } as unknown as BrowserApi;
    for (const replica of [
      {
        path: "notes",
        kind: "metadata" as const,
        revision: "directory",
        size: 0,
        entryType: "directory" as const,
      },
      {
        path: "notes/a.md",
        kind: "text" as const,
        revision: "revision-a",
        size: 1,
        entryType: "file" as const,
      },
      {
        path: "notes/deep/b.md",
        kind: "text" as const,
        revision: "revision-b",
        size: 1,
        entryType: "file" as const,
      },
      {
        path: "notes-old/sibling.md",
        kind: "text" as const,
        revision: "revision-sibling",
        size: 1,
        entryType: "file" as const,
      },
    ]) {
      await database.put("replica", {
        ...replica,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        hidden: false,
      });
    }
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    const move = api.moveEntry({
      operationId: "directory-handoff",
      actor: "user",
      client: "slate-web",
      sourcePath: "notes",
      destinationPath: "archive",
    });
    await moveStarted.promise;
    const claims = await Promise.all([
      registerDraftMutationClaim(secondDatabase, {
        path: "notes/a.md",
        revision: 2,
        baseRevision: "revision-a",
        content: "literal a",
        updatedAt: 2,
      }),
      registerDraftMutationClaim(secondDatabase, {
        path: "notes/deep/b.md",
        revision: 3,
        baseRevision: "revision-b",
        content: "literal b",
        updatedAt: 3,
      }),
      registerDraftMutationClaim(secondDatabase, {
        path: "notes-old/sibling.md",
        revision: 4,
        baseRevision: "revision-sibling",
        content: "literal sibling",
        updatedAt: 4,
      }),
    ]);

    expect(claims.map((claim) => claim.effectivePath)).toEqual([
      "archive/a.md",
      "archive/deep/b.md",
      "notes-old/sibling.md",
    ]);
    finishMove.resolve();
    await move;

    database.close();
    secondDatabase.close();
    database = undefined;
    secondDatabase = await openSlateDatabase(databaseName);
    const recreated = new SyncEngine({
      database: secondDatabase,
      vault,
      transport: {
        listEntries: async () => [],
        readEntry: async () => "",
        save: async () => ({ status: "saved", revision: "unused" }),
      },
      readPersistence: async () => true,
    });
    await recreated.initialize();

    expect(
      (await secondDatabase.getAll("pendingOperations"))
        .map((operation) => operation.path)
        .sort(),
    ).toEqual(["archive/a.md", "archive/deep/b.md", "notes-old/sibling.md"]);
    expect(
      (await secondDatabase.getAll("settings")).filter((record) =>
        record.key.startsWith("mutationClaim:"),
      ),
    ).toEqual([]);
  });

  test("refreshes every server-rewritten link in the offline cache after a move", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {
      moveEntry: async () => ({
        operationId: "move-with-rewritten-cache",
        kind: "move" as const,
        path: "renamed.md",
        destinationPath: "renamed.md",
        originalPath: "target.md",
        replayed: false,
        warnings: [],
        updatedLinks: [{ path: "index.md", revision: "revision-new" }],
      }),
      readFile: async (path: string) => {
        expect(path).toBe("index.md");
        return {
          kind: "text" as const,
          content: "[Target](renamed.md)\n",
          revision: "revision-new",
          size: 21,
          encoding: "utf-8" as const,
          bom: false,
          newline: "lf" as const,
        };
      },
    } as unknown as BrowserApi;
    for (const [path, revision] of [
      ["target.md", "revision-target"],
      ["index.md", "revision-old"],
    ] as const) {
      await database.put("replica", {
        path,
        kind: "text",
        revision,
        size: 20,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
        hidden: false,
      });
    }
    await vault.write("target.md", new TextEncoder().encode("target\n"));
    await vault.write(
      "index.md",
      new TextEncoder().encode("[Target](target.md)\n"),
    );
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    await api.moveEntry({
      operationId: "move-with-rewritten-cache",
      actor: "user",
      client: "slate-web",
      sourcePath: "target.md",
      destinationPath: "renamed.md",
      baseRevision: "revision-target",
      confirmationId: "00000000-0000-4000-8000-000000000001",
    });

    expect(await database.get("replica", "index.md")).toMatchObject({
      revision: "revision-new",
      onlineOnly: false,
    });
    expect(new TextDecoder().decode(await vault.read("index.md"))).toBe(
      "[Target](renamed.md)\n",
    );
  });

  test("moves the cached source back and refreshes rewritten links after Undo", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {
      undoOperation: async () => ({
        operationId: "undo-rewritten-cache",
        kind: "undo" as const,
        path: "target.md",
        destinationPath: "target.md",
        originalPath: "renamed.md",
        replayed: false,
        warnings: [],
        updatedLinks: [{ path: "index.md", revision: "revision-before" }],
      }),
      readFile: async (path: string) => {
        expect(path).toBe("index.md");
        return {
          kind: "text" as const,
          content: "[Target](target.md)\n",
          revision: "revision-before",
          size: 20,
          encoding: "utf-8" as const,
          bom: false,
          newline: "lf" as const,
        };
      },
    } as unknown as BrowserApi;
    for (const [path, revision] of [
      ["renamed.md", "revision-target"],
      ["index.md", "revision-after"],
    ] as const) {
      await database.put("replica", {
        path,
        kind: "text",
        revision,
        size: 20,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
        hidden: false,
      });
    }
    await vault.write("renamed.md", new TextEncoder().encode("target\n"));
    await vault.write(
      "index.md",
      new TextEncoder().encode("[Target](renamed.md)\n"),
    );
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    await api.undoOperation({
      operationId: "undo-rewritten-cache",
      actor: "user",
      client: "slate-web",
      targetOperationId: "move-before-undo",
    });

    expect(await database.get("replica", "renamed.md")).toBeUndefined();
    expect(await database.get("replica", "target.md")).toMatchObject({
      revision: "revision-target",
    });
    expect(new TextDecoder().decode(await vault.read("target.md"))).toBe(
      "target\n",
    );
    expect(await database.get("replica", "index.md")).toMatchObject({
      revision: "revision-before",
      onlineOnly: false,
    });
    expect(new TextDecoder().decode(await vault.read("index.md"))).toBe(
      "[Target](target.md)\n",
    );
  });

  test("removes a created entry from the offline replica after Undo", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const getTree = vi.fn(async () => ({ entries: [] }));
    const remote = {
      undoOperation: async () => ({
        operationId: "undo-created-entry",
        kind: "undo" as const,
        path: "created.md",
        undoneOperationId: "create-entry",
        trashId: "trash-created-entry",
        replayed: false,
        warnings: [],
      }),
      getTree,
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "created.md",
      kind: "text",
      revision: "created-revision",
      size: 8,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await vault.write("created.md", new TextEncoder().encode("created\n"));
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    await api.undoOperation({
      operationId: "undo-created-entry",
      actor: "user",
      client: "slate-web",
      targetOperationId: "create-entry",
    });

    expect(getTree).toHaveBeenCalledOnce();
    expect(await database.get("replica", "created.md")).toBeUndefined();
    expect(await vault.read("created.md")).toBeUndefined();
  });

  test("adds a restored entry to the offline replica after Trash Undo", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const getTree = vi.fn(async () => ({
      entries: [
        {
          path: "restored.md",
          type: "file" as const,
          hidden: false,
          size: 9,
        },
      ],
    }));
    const remote = {
      undoOperation: async () => ({
        operationId: "undo-trash-entry",
        kind: "undo" as const,
        path: "restored.md",
        destinationPath: "restored.md",
        undoneOperationId: "trash-entry",
        revision: "restored-revision",
        replayed: false,
        warnings: [],
      }),
      getTree,
    } as unknown as BrowserApi;
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    await api.undoOperation({
      operationId: "undo-trash-entry",
      actor: "user",
      client: "slate-web",
      targetOperationId: "trash-entry",
    });

    expect(getTree).toHaveBeenCalledOnce();
    expect(await database.get("replica", "restored.md")).toMatchObject({
      path: "restored.md",
      kind: "metadata",
      revision: "metadata",
      onlineOnly: true,
      entryType: "file",
    });
  });

  test("discards a file response started before Undo removed its path", async () => {
    database = await openSlateDatabase(databaseName);
    secondDatabase = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const gates = new TestMutationGateCoordinator();
    const staleFileStarted = deferred<void>();
    const releaseStaleFile = deferred<void>();
    let firstFile = true;
    let fileExists = true;
    const remote = {
      getTree: async () => ({
        entries: fileExists
          ? [
              {
                path: "created.md",
                type: "file" as const,
                hidden: false,
                size: 14,
              },
            ]
          : [],
      }),
      readFile: async () => {
        if (!firstFile) throw new Error("not_found");
        firstFile = false;
        staleFileStarted.resolve();
        await releaseStaleFile.promise;
        return {
          kind: "text" as const,
          content: "stale response",
          revision: "created-revision",
          size: 14,
          encoding: "utf-8" as const,
          bom: false,
          newline: "lf" as const,
        };
      },
      undoOperation: async (request: { operationId: string }) => {
        fileExists = false;
        return {
          operationId: request.operationId,
          kind: "undo" as const,
          path: "created.md",
          undoneOperationId: "create-entry",
          trashId: "trash-created-entry",
          replayed: false,
          warnings: [],
        };
      },
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "created.md",
      kind: "text",
      revision: "created-revision",
      size: 14,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await vault.write("created.md", new TextEncoder().encode("server value\n"));
    const readerGate = gates.client();
    const undoGate = gates.client();
    const readerEngine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
      mutationGate: readerGate,
    });
    const undoEngine = new SyncEngine({
      database: secondDatabase,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
      mutationGate: undoGate,
    });
    const reader = createOfflineApi(
      remote,
      database,
      vault,
      readerEngine,
      new DraftQueue({ database, mutationGate: readerGate }),
      readerGate,
    );
    const undoer = createOfflineApi(
      remote,
      secondDatabase,
      vault,
      undoEngine,
      new DraftQueue({ database: secondDatabase, mutationGate: undoGate }),
      undoGate,
    );

    const staleRead = reader.readFile("created.md");
    await staleFileStarted.promise;
    await undoer.undoOperation({
      operationId: "undo-created-entry",
      actor: "user",
      client: "slate-web",
      targetOperationId: "create-entry",
    });
    releaseStaleFile.resolve();

    await expect(staleRead).rejects.toThrow("offline_file_unavailable");
    expect(await database.get("replica", "created.md")).toBeUndefined();
    expect(await vault.read("created.md")).toBeUndefined();
  });

  test("replays an ambiguously completed Undo with the same operation ID after reconnecting", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let undoCalls = 0;
    const undoIds: string[] = [];
    let saveCalls = 0;
    let moveCalls = 0;
    let trashCalls = 0;
    let online = false;
    const remote = {
      undoOperation: async (request: { operationId: string }) => {
        undoCalls += 1;
        undoIds.push(request.operationId);
        if (!online) {
          throw new NetworkError(new TypeError("response lost"));
        }
        return {
          operationId: request.operationId,
          kind: "undo" as const,
          path: "target.md",
          originalPath: "renamed.md",
          destinationPath: "target.md",
          replayed: true,
          warnings: [],
          updatedLinks: [],
        };
      },
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
        saveCalls += 1;
        return {
          operationId: request.operationId,
          kind: "save" as const,
          path: request.path,
          replayed: false,
          warnings: [],
          revision: "stale-save-revision",
          content: request.content,
        };
      },
      moveEntry: async (request: Parameters<BrowserApi["moveEntry"]>[0]) => {
        moveCalls += 1;
        return {
          operationId: request.operationId,
          kind: "move" as const,
          path: request.sourcePath,
          destinationPath: request.destinationPath,
          replayed: false,
          warnings: [],
        };
      },
      trashEntry: async (request: Parameters<BrowserApi["trashEntry"]>[0]) => {
        trashCalls += 1;
        return {
          operationId: request.operationId,
          kind: "trash" as const,
          path: request.path,
          replayed: false,
          warnings: [],
        };
      },
      getTree: async () => ({
        entries: [
          {
            path: "target.md",
            type: "file" as const,
            hidden: false,
            size: 7,
          },
        ],
      }),
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "renamed.md",
      kind: "text",
      revision: "revision-target",
      size: 7,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await vault.write("renamed.md", new TextEncoder().encode("target\n"));
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    await expect(
      api.undoOperation({
        operationId: "ambiguous-undo",
        actor: "user",
        client: "slate-web",
        targetOperationId: "completed-move",
      }),
    ).rejects.toThrow("network_request_failed");
    expect(await database.get("undoIntents", "ambiguous-undo")).toBeDefined();

    await expect(
      api.saveText({
        operationId: "stale-save-after-undo",
        actor: "user",
        client: "slate-web",
        path: "renamed.md",
        baseRevision: "revision-target",
        content: "must not be sent",
      }),
    ).rejects.toThrow("stale_mutation_path");
    expect(saveCalls).toBe(0);
    expect(
      await readMutationClaim(database, "stale-save-after-undo", "pending"),
    ).toMatchObject({
      errorCode: "stale_mutation_path",
      payload: { content: "must not be sent" },
    });

    await expect(
      api.moveEntry({
        operationId: "stale-move-after-undo",
        actor: "user",
        client: "slate-web",
        sourcePath: "renamed.md",
        destinationPath: "other.md",
        baseRevision: "revision-target",
      }),
    ).rejects.toThrow("network_request_failed");
    expect(moveCalls).toBe(0);

    await expect(
      api.trashEntry({
        operationId: "stale-trash-after-undo",
        actor: "user",
        client: "slate-web",
        path: "renamed.md",
        baseRevision: "revision-target",
      }),
    ).rejects.toThrow("network_request_failed");
    expect(trashCalls).toBe(0);

    online = true;
    await expect(api.getTree()).resolves.toMatchObject({
      entries: [expect.objectContaining({ path: "target.md" })],
    });
    expect(undoCalls).toBeGreaterThan(1);
    expect([...new Set(undoIds)]).toEqual(["ambiguous-undo"]);
    expect(await database.get("undoIntents", "ambiguous-undo")).toBeUndefined();
    expect(await database.get("replica", "renamed.md")).toBeUndefined();
    expect(new TextDecoder().decode(await vault.read("target.md"))).toBe(
      "target\n",
    );
  });

  test("releases the cross-tab gate and removes a redirect intent when the server rejects the move", async () => {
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
        throw new ApiError(409, "destination_exists");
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
      readPersistence: async () => true,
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
    await expect(move).rejects.toThrow("destination_exists");
    await draftWrite;

    expect(await secondDatabase.get("drafts", "note.md")).toMatchObject({
      content: "keep after failure",
    });
    expect(await secondDatabase.get("drafts", "renamed.md")).toBeUndefined();
  });

  test("keeps the move intent when a server failure leaves completion ambiguous", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {
      moveEntry: async () => {
        throw new ApiError(500, "internal_error");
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
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    await expect(
      api.moveEntry({
        operationId: "ambiguous-server-move",
        actor: "user",
        client: "slate-web",
        sourcePath: "note.md",
        destinationPath: "renamed.md",
        baseRevision: "revision-1",
      }),
    ).rejects.toThrow("internal_error");
    expect(
      await database.get("moveIntents", "ambiguous-server-move"),
    ).toMatchObject({ status: "moving" });
  });

  test("replays an ambiguous batch move with its durable operation and confirmation", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const requests: Parameters<BrowserApi["moveEntries"]>[0][] = [];
    const completedResult = {
      operationId: "ambiguous-batch-move",
      kind: "batch_move" as const,
      path: "archive/a.md",
      replayed: true,
      warnings: [],
      updatedLinks: [],
      movedEntries: [
        { sourcePath: "a.md", destinationPath: "archive/a.md" },
        { sourcePath: "b.md", destinationPath: "archive/b.md" },
      ],
    };
    const remote = {
      moveEntries: async (
        request: Parameters<BrowserApi["moveEntries"]>[0],
      ) => {
        requests.push(request);
        if (requests.length === 1) {
          throw new NetworkError(new TypeError("response lost"));
        }
        if (requests.length === 2) return completedResult;
        throw new Error("unexpected_new_batch");
      },
    } as unknown as BrowserApi;
    for (const path of ["a.md", "b.md"]) {
      await database.put("replica", {
        path,
        kind: "text",
        revision: `${path}-revision`,
        size: 1,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
        hidden: false,
      });
      await vault.write(path, new TextEncoder().encode(path[0]));
    }
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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
    const request = {
      operationId: "ambiguous-batch-move",
      actor: "user",
      client: "slate-web",
      moves: [
        {
          sourcePath: "a.md",
          destinationPath: "archive/a.md",
          baseRevision: "a.md-revision",
        },
        {
          sourcePath: "b.md",
          destinationPath: "archive/b.md",
          baseRevision: "b.md-revision",
        },
      ],
      confirmationId: "00000000-0000-4000-8000-000000000020",
    };

    await expect(api.moveEntries(request)).rejects.toThrow(
      "network_request_failed",
    );
    expect(
      await database.get("moveIntents", "ambiguous-batch-move"),
    ).toMatchObject({
      status: "moving",
      moves: request.moves,
      confirmationId: request.confirmationId,
    });

    await expect(
      api.moveEntries({ ...request, operationId: "retry-batch-move" }),
    ).resolves.toEqual(completedResult);

    expect(requests).toEqual([request, request]);
    expect(
      await database.get("moveIntents", "ambiguous-batch-move"),
    ).toBeUndefined();
    expect(await database.get("replica", "a.md")).toBeUndefined();
    expect(await database.get("replica", "b.md")).toBeUndefined();
    expect(await database.get("replica", "archive/a.md")).toMatchObject({
      revision: "a.md-revision",
    });
    expect(await database.get("replica", "archive/b.md")).toMatchObject({
      revision: "b.md-revision",
    });
    expect(new TextDecoder().decode(await vault.read("archive/a.md"))).toBe(
      "a",
    );
    expect(new TextDecoder().decode(await vault.read("archive/b.md"))).toBe(
      "b",
    );
  });

  test("does not return a reconciled batch result for a single move", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let singleMoveCalls = 0;
    const moves = [
      { sourcePath: "a.md", destinationPath: "archive/a.md" },
      { sourcePath: "b.md", destinationPath: "archive/b.md" },
    ];
    const remote = {
      moveEntries: async () => ({
        operationId: "interrupted-batch",
        kind: "batch_move" as const,
        path: "archive/a.md",
        replayed: true,
        warnings: [],
        movedEntries: moves,
      }),
      moveEntry: async () => {
        singleMoveCalls += 1;
        throw new ApiError(404, "vault_path_not_found");
      },
    } as unknown as BrowserApi;
    for (const path of ["a.md", "b.md"]) {
      await database.put("replica", {
        path,
        kind: "text",
        revision: `${path}-revision`,
        size: 1,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
        hidden: false,
      });
    }
    await database.put("moveIntents", {
      operationId: "interrupted-batch",
      actor: "user",
      client: "slate-web",
      sourcePath: moves[0]?.sourcePath ?? "",
      destinationPath: moves[0]?.destinationPath ?? "",
      moves,
      confirmationId: "00000000-0000-4000-8000-000000000021",
      createdAt: 1,
      status: "moving",
      mappings: [],
    });
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    await expect(
      api.moveEntry({
        operationId: "stale-single-move",
        actor: "user",
        client: "slate-web",
        sourcePath: "a.md",
        destinationPath: "archive/a.md",
      }),
    ).rejects.toThrow("vault_path_not_found");
    expect(singleMoveCalls).toBe(1);
  });

  test("keeps a partial batch move conflicted until an authoritative tree refresh", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let batchCalls = 0;
    const remote = {
      moveEntries: async () => {
        batchCalls += 1;
        throw new ApiError(409, "batch_move_partial");
      },
      getTree: async () => ({
        entries: [
          {
            path: "archive",
            type: "directory" as const,
            hidden: false,
          },
          {
            path: "archive/a.md",
            type: "file" as const,
            hidden: false,
            size: 1,
          },
          { path: "b.md", type: "file" as const, hidden: false, size: 1 },
          {
            path: "index.md",
            type: "file" as const,
            hidden: false,
            size: 7,
          },
        ],
      }),
    } as unknown as BrowserApi;
    for (const path of ["a.md", "b.md"]) {
      await database.put("replica", {
        path,
        kind: "text",
        revision: `${path}-revision`,
        size: 1,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
        hidden: false,
      });
      await vault.write(path, new TextEncoder().encode(path[0]));
    }
    await database.put("replica", {
      path: "index.md",
      kind: "text",
      revision: "stale-index-revision",
      size: 5,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await vault.write("index.md", new TextEncoder().encode("stale"));
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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
    const request = {
      operationId: "partial-batch",
      actor: "user",
      client: "slate-web",
      moves: [
        { sourcePath: "a.md", destinationPath: "archive/a.md" },
        { sourcePath: "b.md", destinationPath: "archive/b.md" },
      ],
      confirmationId: "00000000-0000-4000-8000-000000000022",
    };

    await expect(api.moveEntries(request)).rejects.toThrow(
      "batch_move_partial",
    );
    expect(await database.get("moveIntents", "partial-batch")).toMatchObject({
      status: "conflict",
      moves: request.moves,
    });

    await expect(api.getTree()).resolves.toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({ path: "archive/a.md" }),
        expect.objectContaining({ path: "b.md" }),
      ]),
    });
    expect(batchCalls).toBe(1);
    expect(await database.get("moveIntents", "partial-batch")).toBeUndefined();
    expect(await database.get("replica", "a.md")).toBeUndefined();
    expect(await database.get("replica", "archive/a.md")).toBeDefined();
    expect(await database.get("replica", "b.md")).toBeDefined();
    expect(await vault.read("index.md")).toBeUndefined();
    expect(await database.get("replica", "index.md")).toMatchObject({
      kind: "metadata",
      revision: "metadata",
      onlineOnly: true,
    });
  });

  test("does not fall back to a cached tree while a partial batch move is unresolved", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    await database.put("replica", {
      path: "a.md",
      kind: "text",
      revision: "stale-revision",
      size: 1,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await database.put("moveIntents", {
      operationId: "unresolved-partial-batch",
      actor: "user",
      client: "slate-web",
      sourcePath: "a.md",
      destinationPath: "archive/a.md",
      moves: [{ sourcePath: "a.md", destinationPath: "archive/a.md" }],
      confirmationId: "00000000-0000-4000-8000-000000000023",
      createdAt: 1,
      status: "conflict",
      mappings: [],
    });
    const remote = {
      getTree: async () => {
        throw new NetworkError(new TypeError("offline"));
      },
    } as unknown as BrowserApi;
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    await expect(api.getTree()).rejects.toThrow("network_request_failed");
    expect(
      await database.get("moveIntents", "unresolved-partial-batch"),
    ).toMatchObject({ status: "conflict" });
  });

  test("invalidates stale files when a partial batch move races an in-flight tree read", async () => {
    database = await openSlateDatabase(databaseName);
    secondDatabase = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const gates = new TestMutationGateCoordinator();
    const staleTreeStarted = deferred<void>();
    const releaseStaleTree = deferred<void>();
    let firstTree = true;
    const authoritativeEntries = [
      { path: "archive", type: "directory" as const, hidden: false },
      {
        path: "archive/a.md",
        type: "file" as const,
        hidden: false,
        size: 1,
      },
      { path: "b.md", type: "file" as const, hidden: false, size: 1 },
      { path: "index.md", type: "file" as const, hidden: false, size: 7 },
    ];
    const remote = {
      getTree: async () => {
        if (firstTree) {
          firstTree = false;
          staleTreeStarted.resolve();
          await releaseStaleTree.promise;
          return {
            entries: [
              { path: "a.md", type: "file" as const, hidden: false, size: 1 },
              { path: "b.md", type: "file" as const, hidden: false, size: 1 },
              {
                path: "index.md",
                type: "file" as const,
                hidden: false,
                size: 5,
              },
            ],
          };
        }
        return { entries: authoritativeEntries };
      },
      moveEntries: async () => {
        throw new ApiError(409, "batch_move_partial");
      },
    } as unknown as BrowserApi;
    for (const path of ["a.md", "b.md", "index.md"]) {
      await database.put("replica", {
        path,
        kind: "text",
        revision: `stale-${path}`,
        size: 5,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
        hidden: false,
      });
      await vault.write(path, new TextEncoder().encode("stale"));
    }
    const readerGate = gates.client();
    const moverGate = gates.client();
    const readerEngine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
      mutationGate: readerGate,
    });
    const moverEngine = new SyncEngine({
      database: secondDatabase,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
      mutationGate: moverGate,
    });
    const reader = createOfflineApi(
      remote,
      database,
      vault,
      readerEngine,
      new DraftQueue({ database, mutationGate: readerGate }),
      readerGate,
    );
    const mover = createOfflineApi(
      remote,
      secondDatabase,
      vault,
      moverEngine,
      new DraftQueue({ database: secondDatabase, mutationGate: moverGate }),
      moverGate,
    );

    const staleRead = reader.getTree();
    await staleTreeStarted.promise;
    await expect(
      mover.moveEntries({
        operationId: "racing-partial-batch",
        actor: "user",
        client: "slate-web",
        moves: [
          { sourcePath: "a.md", destinationPath: "archive/a.md" },
          { sourcePath: "b.md", destinationPath: "archive/b.md" },
        ],
        confirmationId: "00000000-0000-4000-8000-000000000024",
      }),
    ).rejects.toThrow("batch_move_partial");
    releaseStaleTree.resolve();

    await expect(staleRead).resolves.toEqual({ entries: authoritativeEntries });
    expect(
      await database.get("moveIntents", "racing-partial-batch"),
    ).toBeUndefined();
    expect(await vault.read("index.md")).toBeUndefined();
    expect(await database.get("replica", "index.md")).toMatchObject({
      kind: "metadata",
      revision: "metadata",
      onlineOnly: true,
    });
  });

  test("refreshes the authoritative tree and invalidates stale files after a partial batch Undo", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let treeCalls = 0;
    const remote = {
      undoOperation: async () => {
        throw new ApiError(409, "batch_undo_partial");
      },
      getTree: async () => {
        treeCalls += 1;
        return {
          entries: [
            { path: "a.md", type: "file" as const, hidden: false, size: 1 },
            {
              path: "index.md",
              type: "file" as const,
              hidden: false,
              size: 7,
            },
          ],
        };
      },
    } as unknown as BrowserApi;
    for (const path of ["archive/a.md", "index.md"]) {
      await database.put("replica", {
        path,
        kind: "text",
        revision: `stale-${path}`,
        size: 5,
        synced: true,
        lastAccessed: 1,
        onlineOnly: false,
        entryType: "file",
        hidden: false,
      });
      await vault.write(path, new TextEncoder().encode("stale"));
    }
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    await expect(
      api.undoOperation({
        operationId: "partial-batch-undo",
        targetOperationId: "batch-before-partial-undo",
        actor: "user",
        client: "slate-web",
      }),
    ).rejects.toThrow("batch_undo_partial");

    expect(treeCalls).toBe(1);
    expect(
      await database.get("undoIntents", "partial-batch-undo"),
    ).toBeUndefined();
    expect(await database.get("replica", "archive/a.md")).toBeUndefined();
    expect(await database.get("replica", "a.md")).toMatchObject({
      kind: "metadata",
      onlineOnly: true,
    });
    expect(await vault.read("index.md")).toBeUndefined();
    expect(await database.get("replica", "index.md")).toMatchObject({
      kind: "metadata",
      revision: "metadata",
      onlineOnly: true,
    });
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
    const savePaths: string[] = [];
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
      previewMove: async () => ({
        confirmationId: "00000000-0000-4000-8000-000000000003",
        expiresAt: "2026-08-31T01:05:00.000Z",
        sourcePath: "note.md",
        destinationPath: "renamed.md",
        files: [],
        totalOccurrences: 0,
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
      saveText: async (request: { path: string }) => {
        savePaths.push(request.path);
        throw { status: 409 };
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
      readPersistence: async () => true,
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
      baseRevision: "stale-revision",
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

    await expect(
      api.moveEntry({
        operationId: "retry-after-ambiguous-move",
        actor: "user",
        client: "slate-web",
        sourcePath: "note.md",
        destinationPath: "renamed.md",
        baseRevision: "revision-1",
      }),
    ).resolves.toMatchObject({
      operationId: "ambiguous-move",
      replayed: true,
    });
    expect(moveCalls).toBe(2);
    expect(
      await secondDatabase.get("moveIntents", "ambiguous-move"),
    ).toBeUndefined();

    database.close();
    secondDatabase.close();
    database = undefined;
    secondDatabase = await openSlateDatabase(databaseName);
    const recreated = new SyncEngine({
      database: secondDatabase,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
      mutationGate: gateCoordinator.client(),
    });
    await recreated.initialize();

    expect(await secondDatabase.get("drafts", "renamed.md")).toBeUndefined();
    expect(await secondDatabase.getAll("pendingOperations")).toEqual([
      expect.objectContaining({
        path: "renamed.md",
        baseRevision: "stale-revision",
        content: "literal during disconnect",
      }),
    ]);
    expect(new TextDecoder().decode(await vault.read("renamed.md"))).toBe(
      "literal during disconnect",
    );
    expect(
      (await secondDatabase.getAll("settings")).filter((record) =>
        record.key.startsWith("mutationClaim:"),
      ),
    ).toEqual([]);

    await recreated.synchronize();

    expect(savePaths).toEqual(["renamed.md"]);
    expect(recreated.state.conflicts).toEqual([
      expect.objectContaining({
        path: "renamed.md",
        baseRevision: "stale-revision",
        localValue: "literal during disconnect",
        serverRevision: "revision-1",
      }),
    ]);
  });

  test("consumes a completed Move intent result only for the first matching retry", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let remoteCalls = 0;
    const remote = {
      moveEntry: async (request: Parameters<BrowserApi["moveEntry"]>[0]) => {
        remoteCalls += 1;
        return {
          operationId: request.operationId,
          kind: "move" as const,
          path: request.destinationPath,
          originalPath: request.sourcePath,
          destinationPath: request.destinationPath,
          replayed: false,
          warnings: [],
          updatedLinks: [],
        };
      },
    } as unknown as BrowserApi;
    const completedResult = {
      operationId: "completed-before-crash",
      kind: "move" as const,
      path: "renamed.md",
      originalPath: "note.md",
      destinationPath: "renamed.md",
      replayed: false,
      warnings: [],
      updatedLinks: [],
    };
    await database.put("replica", {
      path: "renamed.md",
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
      operationId: completedResult.operationId,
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
      result: completedResult,
    });
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    await expect(
      api.moveEntry({
        operationId: "first-retry",
        actor: "user",
        client: "slate-web",
        sourcePath: "note.md",
        destinationPath: "renamed.md",
        baseRevision: "revision-1",
      }),
    ).resolves.toEqual(completedResult);
    expect(remoteCalls).toBe(0);
    expect(
      await database.get("moveIntents", completedResult.operationId),
    ).toBeUndefined();

    const replica = await database.get("replica", "renamed.md");
    if (!replica) throw new Error("expected the completed move replica");
    await database.delete("replica", "renamed.md");
    await database.put("replica", { ...replica, path: "note.md" });

    await expect(
      api.moveEntry({
        operationId: "later-legitimate-move",
        actor: "user",
        client: "slate-web",
        sourcePath: "note.md",
        destinationPath: "renamed.md",
        baseRevision: "revision-1",
      }),
    ).resolves.toMatchObject({ operationId: "later-legitimate-move" });
    expect(remoteCalls).toBe(1);
  });

  test("replays a source-only moving intent with its original confirmation", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let remotePath = "note.md";
    const moveRequests: Array<{
      operationId: string;
      sourcePath: string;
      confirmationId?: string;
    }> = [];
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
      previewMove: async () => {
        throw new Error("reconciliation must not approve a new preview");
      },
      moveEntry: async (request: {
        operationId: string;
        sourcePath: string;
        destinationPath: string;
        confirmationId?: string;
      }) => {
        moveRequests.push({
          operationId: request.operationId,
          sourcePath: request.sourcePath,
          confirmationId: request.confirmationId,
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
      confirmationId: "00000000-0000-4000-8000-000000000002",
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
      readPersistence: async () => true,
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
      {
        operationId: "interrupted-move",
        sourcePath: "note.md",
        confirmationId: "00000000-0000-4000-8000-000000000002",
      },
    ]);
    expect(
      await database.get("moveIntents", "interrupted-move"),
    ).toBeUndefined();
    expect(await database.get("replica", "note.md")).toBeUndefined();
    expect(await database.get("replica", "renamed.md")).toMatchObject({
      revision: "revision-1",
    });
  });

  test("releases a source-only intent when its original confirmation expired", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let moveCalls = 0;
    const remote = {
      getTree: async () => ({
        entries: [
          {
            path: "note.md",
            type: "file" as const,
            hidden: false,
            size: 12,
          },
        ],
      }),
      moveEntry: async () => {
        moveCalls += 1;
        throw { status: 409, code: "confirmation_expired" };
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
    await database.put("moveIntents", {
      operationId: "expired-interrupted-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "note.md",
      destinationPath: "renamed.md",
      baseRevision: "revision-1",
      confirmationId: "00000000-0000-4000-8000-000000000004",
      createdAt: 1,
      status: "moving",
      mappings: [],
    });
    const gate = new TestMutationGateCoordinator().client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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

    await expect(api.getTree()).resolves.toMatchObject({
      entries: [expect.objectContaining({ path: "note.md" })],
    });
    expect(
      await database.get("moveIntents", "expired-interrupted-move"),
    ).toBeUndefined();
    await expect(api.getTree()).resolves.toMatchObject({
      entries: [expect.objectContaining({ path: "note.md" })],
    });
    expect(moveCalls).toBe(1);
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
        return {
          operationId: "cache-interrupted",
          kind: "move" as const,
          path: "renamed.md",
          destinationPath: "renamed.md",
          originalPath: "note.md",
          replayed: true,
          warnings: [],
          updatedLinks: [],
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
      readPersistence: async () => true,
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

    expect(moveCalls).toBe(1);
    expect(
      await database.get("moveIntents", "cache-interrupted"),
    ).toBeUndefined();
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
    "releases a $state-path server-rejected move without blocking later synchronization",
    async ({ entries }) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const remote = {
        getTree: async () => ({ entries }),
        moveEntry: async () => {
          throw new ApiError(409, "destination_exists");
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
        readPersistence: async () => true,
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

      await expect(api.getTree()).resolves.toEqual({ entries });
      expect(
        await database.get("moveIntents", "ambiguous-move"),
      ).toBeUndefined();
      await expect(api.getTree()).resolves.toEqual({ entries });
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
      readPersistence: async () => true,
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
      readPersistence: async () => true,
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
      readPersistence: async () => true,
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
    let file: Awaited<ReturnType<BrowserApi["readFile"]>> = {
      kind: "binary",
      revision: "excluded-1",
      size: 6,
    };
    await database.put("replica", {
      path: "excluded.png",
      kind: "binary",
      revision: "excluded-1",
      size: 6,
      synced: true,
      lastAccessed: 1,
      onlineOnly: true,
      entryType: "file",
      cacheExclusion: "lru",
    });
    const remote = {
      readFile: async () => file,
      getTree: async () => ({
        entries: [
          {
            path: "excluded.png",
            type: "file" as const,
            hidden: false,
            size: 6,
          },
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
      readPersistence: async () => true,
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
    expect(await database.get("replica", "excluded.png")).toMatchObject({
      cacheExclusion: "lru",
    });
    await api.readFile("excluded.png");
    expect(await database.get("replica", "excluded.png")).toMatchObject({
      onlineOnly: true,
      cacheExclusion: "lru",
    });
    file = { ...file, revision: "excluded-2" };
    await api.readFile("excluded.png");
    expect(await database.get("replica", "excluded.png")).not.toHaveProperty(
      "cacheExclusion",
    );
    const excluded = await database.get("replica", "excluded.png");
    if (!excluded) throw new Error("excluded replica missing");
    await database.put("replica", {
      ...excluded,
      cacheExclusion: "quota",
    });
    file = {
      kind: "text",
      revision: "excluded-2",
      size: 6,
      content: "cached",
    };
    await api.readFile("excluded.png");
    expect(await database.get("replica", "excluded.png")).toMatchObject({
      onlineOnly: false,
    });
    expect(await database.get("replica", "excluded.png")).not.toHaveProperty(
      "cacheExclusion",
    );
  });

  test("keeps a renamed cached file available offline and removes the old path", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let online = true;
    let remotePath = "journey.md";
    const content = "# Journey\n\nrenamed offline";
    const updatedAt = "2026-08-30T09:15:00.000Z";
    const remote = {
      getTree: async () => {
        if (!online) throw new TypeError("offline");
        return {
          entries: [
            {
              path: remotePath,
              type: "file" as const,
              hidden: false,
              updatedAt,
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
      readPersistence: async () => true,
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
          updatedAt,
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

  test("bounds repeated stale tree refetches and returns the current cache", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let remoteAttempts = 0;
    const remote = {
      getTree: async () => {
        remoteAttempts += 1;
        if (remoteAttempts > 3) throw new Error("unbounded tree refetch");
        await database?.put("settings", {
          key: "mutationEpoch",
          value: remoteAttempts,
        });
        return {
          entries: [
            {
              path: `stale-${remoteAttempts}.md`,
              type: "file" as const,
              hidden: false,
              size: 5,
            },
          ],
        };
      },
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "cached.md",
      kind: "text",
      revision: "cached-revision",
      size: 12,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await vault.write("cached.md", new TextEncoder().encode("cached value"));
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );

    await expect(api.getTree()).resolves.toEqual({
      entries: [
        {
          path: "cached.md",
          type: "file",
          hidden: false,
          size: 12,
        },
      ],
    });

    expect(remoteAttempts).toBe(3);
    expect(await database.get("replica", "cached.md")).toBeDefined();
    expect(await database.getAll("replica")).toHaveLength(1);
    expect(new TextDecoder().decode(await vault.read("cached.md"))).toBe(
      "cached value",
    );
  });

  test("waits for a local mutation before falling back from a failed remote file read", async () => {
    database = await openSlateDatabase(databaseName);
    const localDatabase = database;
    const vault = new MemoryVault();
    const gates = new TestMutationGateCoordinator();
    const remoteStarted = deferred<void>();
    const remoteFailed = deferred<void>();
    const mutationStarted = deferred<void>();
    const releaseMutation = deferred<void>();
    const cachedRead = deferred<void>();
    const remote = {
      readFile: async () => {
        remoteStarted.resolve();
        await remoteFailed.promise;
        throw new NetworkError(new TypeError("offline"));
      },
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "cached.md",
      kind: "text",
      revision: "cached-revision",
      size: 12,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
    });
    await vault.write("cached.md", new TextEncoder().encode("cached value"));
    const gate = gates.client();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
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
    const reading = api.readFile("cached.md");
    await remoteStarted.promise;
    const latest = {
      operationId: "latest-local",
      path: "cached.md",
      baseRevision: "cached-revision",
      content: "latest retained text",
      createdAt: 2,
    };
    const writing = gates.client().runExclusive(async () => {
      mutationStarted.resolve();
      await releaseMutation.promise;
      await localDatabase.put("pendingOperations", latest);
      await vault.write(latest.path, new TextEncoder().encode(latest.content));
    });
    await mutationStarted.promise;
    const read = vault.read.bind(vault);
    vi.spyOn(vault, "read").mockImplementation(async (path) => {
      const value = await read(path);
      cachedRead.resolve();
      return value;
    });
    try {
      remoteFailed.resolve();
      await Promise.race([gates.waitForQueued(1), cachedRead.promise]);
    } finally {
      releaseMutation.resolve();
    }
    await writing;
    await expect(reading).resolves.toMatchObject({
      content: latest.content,
      revision: latest.baseRevision,
      queuedOperationId: latest.operationId,
    });
    expect(await database.get("pendingOperations", latest.operationId)).toEqual(
      latest,
    );
  });

  test("bounds repeated stale file refetches and returns the current cached file", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    let remoteAttempts = 0;
    const remote = {
      readFile: async () => {
        remoteAttempts += 1;
        if (remoteAttempts > 3) throw new Error("unbounded file refetch");
        await database?.put("settings", {
          key: "mutationEpoch",
          value: remoteAttempts,
        });
        return {
          kind: "text" as const,
          content: `stale value ${remoteAttempts}`,
          revision: `stale-revision-${remoteAttempts}`,
          size: 13,
          encoding: "utf-8" as const,
          bom: false,
          newline: "lf" as const,
        };
      },
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "cached.md",
      kind: "text",
      revision: "cached-revision",
      size: 12,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await vault.write("cached.md", new TextEncoder().encode("cached value"));
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );

    await expect(api.readFile("cached.md")).resolves.toMatchObject({
      content: "cached value",
      revision: "cached-revision",
    });

    expect(remoteAttempts).toBe(3);
    expect(await database.get("replica", "cached.md")).toMatchObject({
      revision: "cached-revision",
      size: 12,
    });
    expect(new TextDecoder().decode(await vault.read("cached.md"))).toBe(
      "cached value",
    );
  });

  test("refetches a tree response that became stale while another tab moved its path", async () => {
    database = await openSlateDatabase(databaseName);
    secondDatabase = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const gates = new TestMutationGateCoordinator();
    const staleTreeStarted = deferred<void>();
    const releaseStaleTree = deferred<void>();
    let remotePath = "note.md";
    let firstTree = true;
    const remote = {
      getTree: async () => {
        if (firstTree) {
          firstTree = false;
          staleTreeStarted.resolve();
          await releaseStaleTree.promise;
          return {
            entries: [
              {
                path: "note.md",
                type: "file" as const,
                hidden: false,
                size: 12,
              },
            ],
          };
        }
        return {
          entries: [
            {
              path: remotePath,
              type: "file" as const,
              hidden: false,
              size: 12,
            },
          ],
        };
      },
      moveEntry: async (request: { destinationPath: string }) => {
        remotePath = request.destinationPath;
        return {
          operationId: "tree-race-move",
          kind: "move" as const,
          path: "note.md",
          destinationPath: remotePath,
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
    const readerGate = gates.client();
    const moverGate = gates.client();
    const readerEngine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
      mutationGate: readerGate,
    });
    const moverEngine = new SyncEngine({
      database: secondDatabase,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
      mutationGate: moverGate,
    });
    const reader = createOfflineApi(
      remote,
      database,
      vault,
      readerEngine,
      new DraftQueue({ database, mutationGate: readerGate }),
      readerGate,
    );
    const mover = createOfflineApi(
      remote,
      secondDatabase,
      vault,
      moverEngine,
      new DraftQueue({ database: secondDatabase, mutationGate: moverGate }),
      moverGate,
    );

    const staleRead = reader.getTree();
    await staleTreeStarted.promise;
    await mover.moveEntry({
      operationId: "tree-race-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "note.md",
      destinationPath: "renamed.md",
      baseRevision: "revision-1",
    });
    releaseStaleTree.resolve();

    await expect(staleRead).resolves.toEqual({
      entries: [
        {
          path: "renamed.md",
          type: "file",
          hidden: false,
          size: 12,
        },
      ],
    });
    expect(await database.get("replica", "note.md")).toBeUndefined();
    expect(await database.get("replica", "renamed.md")).toBeDefined();
    expect(await vault.read("note.md")).toBeUndefined();
    expect(await vault.read("renamed.md")).toBeDefined();
  });

  test("discards a stale file response instead of resurrecting a moved source path", async () => {
    database = await openSlateDatabase(databaseName);
    secondDatabase = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const gates = new TestMutationGateCoordinator();
    const staleFileStarted = deferred<void>();
    const releaseStaleFile = deferred<void>();
    let remotePath = "note.md";
    let firstFile = true;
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
      readFile: async (path: string) => {
        if (firstFile) {
          firstFile = false;
          staleFileStarted.resolve();
          await releaseStaleFile.promise;
          return {
            kind: "text" as const,
            content: "stale response",
            revision: "revision-1",
            size: 14,
            encoding: "utf-8" as const,
            bom: false,
            newline: "lf" as const,
          };
        }
        if (path !== remotePath) throw new Error("not_found");
        throw new Error("second response not needed");
      },
      moveEntry: async (request: { destinationPath: string }) => {
        remotePath = request.destinationPath;
        return {
          operationId: "file-race-move",
          kind: "move" as const,
          path: "note.md",
          destinationPath: remotePath,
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
    const readerGate = gates.client();
    const moverGate = gates.client();
    const readerEngine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
      mutationGate: readerGate,
    });
    const moverEngine = new SyncEngine({
      database: secondDatabase,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
      mutationGate: moverGate,
    });
    const reader = createOfflineApi(
      remote,
      database,
      vault,
      readerEngine,
      new DraftQueue({ database, mutationGate: readerGate }),
      readerGate,
    );
    const mover = createOfflineApi(
      remote,
      secondDatabase,
      vault,
      moverEngine,
      new DraftQueue({ database: secondDatabase, mutationGate: moverGate }),
      moverGate,
    );

    const staleRead = reader.readFile("note.md");
    await staleFileStarted.promise;
    await mover.moveEntry({
      operationId: "file-race-move",
      actor: "user",
      client: "slate-web",
      sourcePath: "note.md",
      destinationPath: "renamed.md",
      baseRevision: "revision-1",
    });
    releaseStaleFile.resolve();

    await expect(staleRead).rejects.toThrow("offline_file_unavailable");
    expect(await database.get("replica", "note.md")).toBeUndefined();
    expect(await database.get("replica", "renamed.md")).toBeDefined();
    expect(await vault.read("note.md")).toBeUndefined();
    expect(await vault.read("renamed.md")).toBeDefined();
  });

  test("cleans up and reports the effective destination after saving through a completed move redirect", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const savedPaths: string[] = [];
    const remote = {
      getTree: async () => ({
        entries: [
          {
            path: "renamed.md",
            type: "file" as const,
            hidden: false,
            size: 15,
          },
        ],
      }),
      readFile: async () => ({
        kind: "text" as const,
        content: "edited literal",
        revision: "revision-2",
        size: 15,
        encoding: "utf-8" as const,
        bom: false,
        newline: "lf" as const,
      }),
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
        savedPaths.push(request.path);
        return {
          operationId: request.operationId,
          kind: "save" as const,
          path: request.path,
          replayed: false,
          warnings: [],
          revision: "revision-2",
          content: request.content,
        };
      },
    } as unknown as BrowserApi;
    await database.put("replica", {
      path: "renamed.md",
      kind: "text",
      revision: "revision-1",
      size: 12,
      synced: true,
      lastAccessed: 1,
      onlineOnly: false,
      entryType: "file",
      hidden: false,
    });
    await database.put("drafts", {
      path: "renamed.md",
      revision: 2,
      baseRevision: "revision-1",
      content: "edited literal",
      updatedAt: 2,
    });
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
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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
        operationId: "save-after-move",
        actor: "user",
        client: "slate-web",
        path: "note.md",
        baseRevision: "revision-1",
        content: "edited literal",
      }),
    ).resolves.toMatchObject({
      path: "renamed.md",
      revision: "revision-2",
    });
    expect(savedPaths).toEqual(["renamed.md"]);
    expect(await database.get("drafts", "note.md")).toBeUndefined();
    expect(await database.get("drafts", "renamed.md")).toBeUndefined();
    expect(await database.get("moveIntents", "completed-move")).toBeUndefined();

    database.close();
    database = await openSlateDatabase(databaseName);
    const recreated = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    await recreated.initialize();

    expect(recreated.state.pendingCount).toBe(0);
    expect(await database.getAll("pendingOperations")).toEqual([]);
  });

  test("treats a gateway answer while reading a replica as a lost connection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("Bad gateway", { status: 502 })),
    );
    const transport = new BrowserSyncTransport({} as BrowserApi);

    await expect(
      transport.readEntry({
        path: "image.png",
        kind: "binary",
        revision: "server-1",
        size: 4,
        entryType: "file",
      }),
    ).rejects.toMatchObject({ name: "NetworkError" });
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
      readPersistence: async () => true,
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

  test("queues a save that a running synchronization took over", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const remote = {} as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    // An interrupted synchronization defers the save to the one that replaced it.
    vi.spyOn(engine, "synchronizeOperation").mockImplementation(
      async (operationId) => ({
        status: "retryable",
        operationId,
        kind: "deferred",
      }),
    );
    vi.spyOn(engine, "state", "get").mockReturnValue({
      status: "syncing",
      persistentStorage: true,
      pendingCount: 1,
      conflicts: [],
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
        operationId: "taken-over",
        actor: "user",
        client: "slate-web",
        path: "note.md",
        baseRevision: "server-1",
        content: "local literal",
      }),
    ).resolves.toMatchObject({ queued: true, revision: "server-1" });
    expect(await database.get("pendingOperations", "taken-over")).toMatchObject(
      { baseRevision: "server-1", content: "local literal" },
    );
  });

  test("returns a completed save while a following file is still synchronizing", async () => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const followingStarted = deferred<void>();
    const releaseFollowing = deferred<void>();
    const remote = {
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
        if (request.path === "first.md") {
          firstStarted.resolve();
          await releaseFirst.promise;
        } else {
          followingStarted.resolve();
          await releaseFollowing.promise;
        }
        return {
          operationId: request.operationId,
          kind: "save" as const,
          path: request.path,
          replayed: false,
          warnings: [],
          revision: "saved",
          content: request.content,
        };
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    try {
      const first = api.saveText({
        operationId: "first-save",
        actor: "user",
        client: "slate-web",
        path: "first.md",
        baseRevision: "base",
        content: "first edit",
      });
      await firstStarted.promise;
      await engine.enqueue({
        operationId: "following-save",
        path: "following.md",
        baseRevision: "base",
        content: "following edit",
      });
      void engine.synchronize();
      releaseFirst.resolve();
      await followingStarted.promise;
      await expect(first).resolves.toMatchObject({
        path: "first.md",
        revision: "saved",
        content: "first edit",
      });
      expect(
        await database.get("pendingOperations", "following-save"),
      ).toBeDefined();
    } finally {
      releaseFirst.resolve();
      releaseFollowing.resolve();
      await engine.synchronize();
    }
  }, 2_000);

  test.each(["pending", "confirmed"])(
    "accepts a stalled durable save and rebases newer input after the preceding operation is %s",
    async (preceding) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      const release = deferred<void>();
      const requests: Array<Parameters<BrowserApi["saveText"]>[0]> = [];
      const remote = {
        saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
          requests.push(request);
          if (request.operationId === "slow-save") await release.promise;
          else
            expect(request).toMatchObject({
              baseRevision: "server-2",
              content: "remote head\nmiddle newer\nremote tail",
            });
          return {
            operationId: request.operationId,
            kind: "save" as const,
            path: request.path,
            replayed: false,
            warnings: [],
            revision:
              request.operationId === "slow-save" ? "server-2" : "server-3",
            content:
              request.operationId === "slow-save"
                ? "remote head\nmiddle local\nremote tail"
                : request.content,
            ...(request.operationId === "slow-save" ? { merged: true } : {}),
          };
        },
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      try {
        const result = await api.saveText({
          operationId: "slow-save",
          actor: "user",
          client: "slate-web",
          path: "note.md",
          baseRevision: "server-1",
          content: "head\nmiddle local\ntail",
        });
        expect(result).toMatchObject({
          queued: true,
          operationId: "slow-save",
          revision: "server-1",
        });
        expect(
          await database.get("pendingOperations", "slow-save"),
        ).toMatchObject({ content: "head\nmiddle local\ntail" });
        expect(
          await database.get("pendingOperations", "slow-save"),
        ).not.toHaveProperty("confirmationRequired");
        if (preceding === "confirmed") {
          release.resolve();
          await engine.synchronize();
        }
        const newer = api.saveText({
          operationId: "newer-save",
          actor: "user",
          client: "slate-web",
          path: "note.md",
          baseRevision: "server-1",
          content: "head\nmiddle newer\ntail",
          autoMerge: false,
          precedingOperationId: "slow-save",
        });
        if (preceding === "pending") {
          await expect(newer).resolves.toMatchObject({ queued: true });
          release.resolve();
        } else
          await expect(newer).resolves.toMatchObject({ revision: "server-3" });
        await engine.synchronize();
        expect(await database.getAll("pendingOperations")).toEqual([]);
        expect(requests).toHaveLength(2);
        expect(requests[1]).toMatchObject({
          baseRevision: "server-2",
          content: "remote head\nmiddle newer\nremote tail",
        });
      } finally {
        release.resolve();
        await engine.synchronize();
      }
    },
    3_000,
  );

  test.each([false, true])(
    "accepts a durably queued offline save with a preceding operation: %s",
    async (preceding) => {
      database = await openSlateDatabase(databaseName);
      const vault = new MemoryVault();
      let online = false;
      const remote = {
        saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
          if (!online) throw new NetworkError(new TypeError("offline"));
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
      } as unknown as BrowserApi;
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
      });
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );

      if (preceding) {
        await engine.enqueue({
          operationId: "preceding-offline-operation",
          path: "other.md",
          baseRevision: "server-1",
          content: "preceding offline edit",
        });
      }

      await expect(
        api.saveText({
          operationId: "durable-offline-operation",
          actor: "user",
          client: "slate-web",
          path: "note.md",
          baseRevision: "server-1",
          content: "offline literal",
        }),
      ).resolves.toMatchObject({
        operationId: "durable-offline-operation",
        path: "note.md",
        revision: "server-1",
        queued: true,
      });
      expect(engine.state).toMatchObject({
        status: "offline",
        pendingCount: preceding ? 2 : 1,
      });
      const pending = await database.get(
        "pendingOperations",
        "durable-offline-operation",
      );
      expect(pending).toMatchObject({ content: "offline literal" });
      expect(pending).not.toHaveProperty("confirmationRequired");

      online = true;
      await engine.synchronize();

      expect(await database.getAll("pendingOperations")).toEqual([]);
      expect(
        await database.get(
          "settings",
          "syncOperationOutcome:durable-offline-operation",
        ),
      ).toBeUndefined();
    },
  );

  test("does not create a receipt from a stale confirmation snapshot after another engine accepts the operation locally", async () => {
    vi.stubGlobal("navigator", {});
    database = await openSlateDatabase(databaseName);
    secondDatabase = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const gateCoordinator = new TestMutationGateCoordinator();
    const firstSaveStarted = deferred<void>();
    const releaseFirstSave = deferred<void>();
    const secondSaveStarted = deferred<void>();
    const releaseSecondSave = deferred<void>();
    const firstGate = gateCoordinator.client();
    const secondCommitGate = gateCoordinator.client();
    let secondGateCalls = 0;
    const secondGate = {
      runExclusive: async <T>(operation: () => Promise<T>): Promise<T> => {
        secondGateCalls += 1;
        if (secondGateCalls === 1) return operation();
        return secondCommitGate.runExclusive(operation);
      },
    };
    const firstRemote = {
      saveText: async () => {
        firstSaveStarted.resolve();
        await releaseFirstSave.promise;
        throw new NetworkError(new TypeError("offline"));
      },
    } as unknown as BrowserApi;
    const firstEngine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(firstRemote),
      readPersistence: async () => true,
      mutationGate: firstGate,
    });
    const secondEngine = new SyncEngine({
      database: secondDatabase,
      vault,
      transport: {
        listEntries: async () => [],
        readEntry: async () => "",
        save: async () => {
          secondSaveStarted.resolve();
          await releaseSecondSave.promise;
          return { status: "saved", revision: "server-2" };
        },
      },
      readPersistence: async () => true,
      mutationGate: secondGate,
    });
    const firstApi = createOfflineApi(
      firstRemote,
      database,
      vault,
      firstEngine,
      new DraftQueue({ database, mutationGate: firstGate }),
      firstGate,
    );

    const localAccept = firstApi.saveText({
      operationId: "cross-engine-confirmation",
      actor: "user",
      client: "slate-web",
      path: "note.md",
      baseRevision: "server-1",
      content: "local literal",
    });
    await firstSaveStarted.promise;
    const blockerStarted = deferred<void>();
    const releaseBlocker = deferred<void>();
    const blocker = gateCoordinator.client().runExclusive(async () => {
      blockerStarted.resolve();
      await releaseBlocker.promise;
    });
    await blockerStarted.promise;
    const remoteConfirmation = secondEngine.synchronize();
    releaseFirstSave.resolve();
    await secondSaveStarted.promise;

    releaseBlocker.resolve();
    await blocker;
    await expect(localAccept).resolves.toMatchObject({
      operationId: "cross-engine-confirmation",
      revision: "server-1",
    });
    expect(
      await secondDatabase.get(
        "pendingOperations",
        "cross-engine-confirmation",
      ),
    ).not.toHaveProperty("confirmationRequired");

    releaseSecondSave.resolve();
    await remoteConfirmation;

    expect(
      await secondDatabase.get(
        "settings",
        "syncOperationOutcome:cross-engine-confirmation",
      ),
    ).toBeUndefined();
    expect(await secondDatabase.get("replica", "note.md")).toMatchObject({
      revision: "server-2",
      synced: true,
    });
    expect(
      await secondDatabase.get(
        "pendingOperations",
        "cross-engine-confirmation",
      ),
    ).toBeUndefined();
  });

  test("resumes a crash-persisted save receipt without recreating its pending operation", async () => {
    database = await openSlateDatabase(databaseName);
    await database.put("settings", {
      key: "syncOperationOutcome:crash-confirmed-operation",
      value: JSON.stringify({
        operationId: "crash-confirmed-operation",
        path: "renamed.md",
        revision: "server-confirmed",
        contentDigest:
          "443e8de15408db1ff2e2d7a93d1ba03ebbafcef47c7cd77a1f42a5e79c89bc5c",
      }),
    });
    const saveText = vi.fn(async () => {
      throw new Error("confirmed operation must not be saved twice");
    });
    const remote = { saveText } as unknown as BrowserApi;
    const vault = new MemoryVault();
    await vault.write(
      "renamed.md",
      new TextEncoder().encode("canonical persisted literal"),
    );
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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
        operationId: "crash-confirmed-operation",
        actor: "user",
        client: "slate-web",
        path: "note.md",
        baseRevision: "server-1",
        content: "confirmed literal",
      }),
    ).resolves.toMatchObject({
      operationId: "crash-confirmed-operation",
      path: "renamed.md",
      revision: "server-confirmed",
      content: "canonical persisted literal",
    });
    expect(saveText).not.toHaveBeenCalled();
    expect(await database.getAll("pendingOperations")).toEqual([]);
    expect(
      await database.get(
        "settings",
        "syncOperationOutcome:crash-confirmed-operation",
      ),
    ).toBeUndefined();
  });

  test.each([
    {
      name: "legacy receipt without a content digest",
      receiptIdentity: {},
      vaultContent: "canonical persisted literal",
    },
    {
      name: "receipt with a malformed content digest",
      receiptIdentity: { contentDigest: "not-a-sha-256-digest" },
      vaultContent: "canonical persisted literal",
    },
    {
      name: "LocalVault content changed after the receipt was written",
      receiptIdentity: {
        contentDigest:
          "443e8de15408db1ff2e2d7a93d1ba03ebbafcef47c7cd77a1f42a5e79c89bc5c",
      },
      vaultContent: "later edited literal",
    },
  ])(
    "keeps a crash-persisted $name instead of combining stale revision and content",
    async ({ receiptIdentity, vaultContent }) => {
      database = await openSlateDatabase(databaseName);
      const receipt = {
        key: "syncOperationOutcome:unverified-canonical-operation" as const,
        value: JSON.stringify({
          operationId: "unverified-canonical-operation",
          path: "renamed.md",
          revision: "server-confirmed",
          ...receiptIdentity,
        }),
      };
      await database.put("settings", receipt);
      const saveText = vi.fn(async () => {
        throw new Error("confirmed operation must not be saved twice");
      });
      const remote = { saveText } as unknown as BrowserApi;
      const vault = new MemoryVault();
      await vault.write("renamed.md", new TextEncoder().encode(vaultContent));
      const engine = new SyncEngine({
        database,
        vault,
        transport: new BrowserSyncTransport(remote),
        readPersistence: async () => true,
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
          operationId: "unverified-canonical-operation",
          actor: "user",
          client: "slate-web",
          path: "note.md",
          baseRevision: "server-1",
          content: "request literal is not canonical",
        }),
      ).rejects.toThrow("canonical_content_unverified");
      expect(saveText).not.toHaveBeenCalled();
      expect(
        await database.get(
          "settings",
          "syncOperationOutcome:unverified-canonical-operation",
        ),
      ).toEqual(receipt);
    },
  );

  test("keeps a crash-persisted receipt when canonical LocalVault content is unavailable", async () => {
    database = await openSlateDatabase(databaseName);
    const receipt = {
      key: "syncOperationOutcome:missing-canonical-operation" as const,
      value: JSON.stringify({
        operationId: "missing-canonical-operation",
        path: "renamed.md",
        revision: "server-confirmed",
        contentDigest:
          "443e8de15408db1ff2e2d7a93d1ba03ebbafcef47c7cd77a1f42a5e79c89bc5c",
      }),
    };
    await database.put("settings", receipt);
    const saveText = vi.fn(async () => {
      throw new Error("confirmed operation must not be saved twice");
    });
    const remote = { saveText } as unknown as BrowserApi;
    const vault = new MemoryVault();
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
      readPersistence: async () => true,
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
        operationId: "missing-canonical-operation",
        actor: "user",
        client: "slate-web",
        path: "note.md",
        baseRevision: "server-1",
        content: "request literal is not canonical",
      }),
    ).rejects.toThrow("canonical_content_unavailable");
    expect(saveText).not.toHaveBeenCalled();
    expect(
      await database.get(
        "settings",
        "syncOperationOutcome:missing-canonical-operation",
      ),
    ).toEqual(receipt);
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
      readPersistence: async () => true,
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

test.each([false, true])(
  "retains incomplete frontmatter through durable draft, offline save, restart and synchronized replica (new file: %s)",
  async (newFile) => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const header =
      "---\ncreated_at: 2025-01-01T00:00:00.000+09:00\ntitle: Hello\n---\n";
    const content = `${header.slice(4)}BodyX`;
    let offline = true;
    let serverContent = `${header}Body`;
    let serverFrame: string | undefined;
    const remote = {
      readFile: async () => {
        if (offline) throw new NetworkError(new Error("offline"));
        return {
          kind: "text",
          content: serverContent,
          revision: "saved",
          size: serverContent.length,
          frontmatterSource: serverFrame,
        };
      },
      createFile: async (request: Parameters<BrowserApi["createFile"]>[0]) => {
        if (offline) throw new NetworkError(new Error("offline"));
        serverContent = request.content ?? "";
        serverFrame = request.frontmatterSource;
        return {
          operationId: request.operationId,
          kind: "create_file",
          path: request.path,
          content: serverContent,
          frontmatterSource: serverFrame,
          revision: "created",
          warnings: [],
          replayed: false,
        };
      },
      saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
        if (offline) throw new NetworkError(new Error("offline"));
        serverContent = request.content;
        serverFrame = request.frontmatterSource;
        return {
          operationId: request.operationId,
          kind: "save",
          path: request.path,
          content: serverContent,
          frontmatterSource: serverFrame,
          revision: "saved",
          warnings: [],
          replayed: false,
        };
      },
    } as unknown as BrowserApi;
    if (!newFile)
      await database.put("replica", {
        path: "note.md",
        kind: "text",
        revision: "base",
        size: header.length + 4,
        synced: true,
        onlineOnly: false,
        lastAccessed: 1,
      });
    if (!newFile)
      await vault.write("note.md", new TextEncoder().encode(`${header}Body`));
    let engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    let queue = new DraftQueue({ database });
    let api = createOfflineApi(remote, database, vault, engine, queue);
    const baseRevision = newFile
      ? (
          await api.createFile({
            operationId: "new-note",
            actor: "user",
            client: "slate-web",
            path: "note.md",
            content: `${header}Body`,
          })
        ).revision
      : "base";
    if (baseRevision === undefined) throw new Error("missing created revision");
    await queue.enqueue({
      path: "note.md",
      revision: 1,
      baseRevision,
      content,
      frontmatterSource: header,
      updatedAt: Date.now() + 1,
    });
    expect(await api.readFile("note.md")).toMatchObject({
      content,
      frontmatterSource: header,
    });
    const request = {
      operationId: "incomplete",
      actor: "user",
      client: "slate-web",
      path: "note.md",
      baseRevision,
      content,
      frontmatterSource: header,
    };
    expect(await api.saveText(request)).toMatchObject({
      content,
      frontmatterSource: header,
      queued: true,
    });
    await engine.stop();
    engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    queue = new DraftQueue({ database });
    api = createOfflineApi(remote, database, vault, engine, queue);
    expect(await api.readFile("note.md")).toMatchObject({
      content,
      frontmatterSource: header,
    });
    offline = false;
    await engine.synchronize();
    expect(serverContent).toBe(content);
    expect(serverFrame).toBe(header);
    offline = true;
    expect(await api.readFile("note.md")).toMatchObject({
      content,
      frontmatterSource: header,
    });
    offline = false;
    const repaired = `${header}BodyX`;
    expect(
      await api.saveText({
        ...request,
        operationId: "repaired",
        baseRevision: "saved",
        content: repaired,
        frontmatterSource: undefined,
      }),
    ).toMatchObject({ content: repaired, frontmatterSource: undefined });
    offline = true;
    const reloaded = await api.readFile("note.md");
    expect(reloaded.content).toBe(repaired);
    expect(reloaded.frontmatterSource).toBeUndefined();
    await engine.stop();
  },
);

test("copies incomplete frontmatter offline without rewriting its bytes and sends the duplicated source", async () => {
  database = await openSlateDatabase(databaseName);
  const vault = new MemoryVault();
  const source =
    "---\r\ncreated_at: original\r\nupdated_at: original\r\ntitle: Hello\r\n---\r\n";
  const content = `${source.slice(5)}Body\r\n`;
  const authoredAt = "2026-10-23T12:00:00+09:00";
  let offline = true;
  let snapshot: unknown;
  const remote = {
    duplicateEntry: async (
      request: Parameters<BrowserApi["duplicateEntry"]>[0],
    ) => {
      if (offline) throw new NetworkError(new Error("offline"));
      snapshot = request.snapshot;
      return {
        operationId: request.operationId,
        kind: "duplicate",
        path: request.destinationPath,
        revision: "copied",
        duplicatedEntries: [
          {
            sourcePath: request.sourcePath,
            destinationPath: request.destinationPath,
            revision: "copied",
          },
        ],
        warnings: [],
        replayed: false,
      };
    },
  } as unknown as BrowserApi;
  const engine = new SyncEngine({
    database,
    vault,
    transport: new BrowserSyncTransport(remote),
  });
  const api = createOfflineApi(
    remote,
    database,
    vault,
    engine,
    new DraftQueue({ database }),
  );
  await database.put("replica", {
    path: "note.md",
    kind: "text",
    entryType: "file",
    revision: "base",
    size: content.length,
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
    frontmatterSource: source,
    textFormat: { encoding: "utf-8", bom: true, newline: "crlf" },
  });
  await vault.write("note.md", new TextEncoder().encode(content));
  vi.stubGlobal("navigator", { onLine: false });
  await api.duplicateEntry({
    operationId: "copy-incomplete",
    actor: "user",
    client: "slate-web",
    sourcePath: "note.md",
    destinationPath: "copy.md",
    authoredAt,
  });
  const expectedFrame = source.replaceAll("original", authoredAt);
  const copied = await api.readFile("copy.md");
  expect(copied.content).toBe(content);
  expect(copied.frontmatterSource).toBe(expectedFrame);
  offline = false;
  await engine.synchronize();
  expect(snapshot).toEqual([
    {
      path: "",
      kind: "file",
      contentBase64: btoa(
        String.fromCharCode(
          ...encodeEditableText(content, {
            encoding: "utf-8",
            bom: true,
            newline: "crlf",
          }),
        ),
      ),
      frontmatterSource: expectedFrame,
    },
  ]);
  await engine.stop();
});

test("keeps the server's incomplete frontmatter source when accepting a text conflict", async () => {
  database = await openSlateDatabase(databaseName);
  const vault = new MemoryVault();
  const frontmatterSource = "---\ncreated_at: server-original\n---\n";
  const content = `${frontmatterSource.slice(4)}Server body`;
  const remote = {
    saveText: async () => {
      throw new ApiError(409, "conflict");
    },
    readFile: async () => ({
      kind: "text",
      content,
      frontmatterSource,
      revision: "server",
      size: content.length,
      encoding: "utf-8",
      bom: false,
      newline: "lf",
    }),
  } as unknown as BrowserApi;
  const engine = new SyncEngine({
    database,
    vault,
    transport: new BrowserSyncTransport(remote),
  });
  const api = createOfflineApi(
    remote,
    database,
    vault,
    engine,
    new DraftQueue({ database }),
  );
  await database.put("replica", {
    path: "note.md",
    kind: "text",
    entryType: "file",
    revision: "base",
    size: 5,
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
  });
  await vault.write("note.md", new TextEncoder().encode("local"));
  await engine.enqueue({
    operationId: "text-conflict",
    path: "note.md",
    baseRevision: "base",
    content: "local",
  });
  await engine.synchronize();
  await engine.resolveConflict("text-conflict", "server");
  expect(await api.readCachedFile?.("note.md")).toMatchObject({
    content,
    frontmatterSource,
  });
  await engine.stop();
});

test.each([false, true])(
  "does not turn an online preview timeout into an offline move (batch: %s)",
  async (batch) => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    await database.put("settings", { key: "autoUpdateLinks", value: false });
    await database.put("replica", {
      path: "travel",
      kind: "metadata",
      entryType: "directory",
      revision: "directory",
      size: 0,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });
    await database.put("replica", {
      path: "travel/_evidence",
      kind: "metadata",
      entryType: "directory",
      revision: "directory",
      size: 0,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });
    const timeout = new RequestTimeoutError();
    const remote = {
      previewMove: async () => {
        throw timeout;
      },
      previewMoveEntries: async () => {
        throw timeout;
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    const audit = { actor: "user", client: "slate-web" };
    const move = {
      sourcePath: "travel/_evidence",
      destinationPath: "travel/_documents",
    };
    try {
      await expect(
        batch
          ? api.previewMoveEntries({ ...audit, moves: [move] })
          : api.previewMove({ ...audit, ...move }),
      ).rejects.toBe(timeout);
      expect(await database.getAll("moveIntents")).toEqual([]);
      expect(await database.get("replica", "travel/_evidence")).toMatchObject({
        synced: true,
      });
      expect(
        await database.get("replica", "travel/_documents"),
      ).toBeUndefined();
    } finally {
      await engine.stop();
    }
  },
);

test("a remote file read cannot replace a save confirmed while it was in flight", async () => {
  database = await openSlateDatabase(databaseName);
  const vault = new MemoryVault();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let version = "original";
  const remote = {
    readFile: async () => {
      const content = version;
      started.resolve();
      await resume.promise;
      return {
        kind: "text",
        content,
        revision: content,
        size: content.length,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      };
    },
    saveText: async (request: Parameters<BrowserApi["saveText"]>[0]) => {
      version = request.content;
      return {
        operationId: request.operationId,
        kind: "save",
        path: request.path,
        replayed: false,
        warnings: [],
        content: version,
        revision: version,
      };
    },
  } as unknown as BrowserApi;
  const engine = new SyncEngine({
    database,
    vault,
    transport: new BrowserSyncTransport(remote),
  });
  const api = createOfflineApi(
    remote,
    database,
    vault,
    engine,
    new DraftQueue({ database }),
  );
  const reading = api.readFile("note.md");
  await started.promise;
  try {
    await api.saveText({
      actor: "user",
      client: "slate-web",
      operationId: "save",
      path: "note.md",
      baseRevision: "original",
      content: "confirmed",
    });
  } finally {
    resume.resolve();
  }
  expect((await reading).content).toBe("confirmed");
  expect(new TextDecoder().decode(await vault.read("note.md"))).toBe(
    "confirmed",
  );
});

test.each(["later draft", "saved text"])(
  "replaying an earlier save keeps the subsequent draft %s",
  async (content) => {
    database = await openSlateDatabase(databaseName);
    const vault = new MemoryVault();
    const path = "note.md";
    const engine = new SyncEngine({
      database,
      vault,
      transport: {
        listEntries: async () => [],
        readEntry: async () => "",
        save: async () => ({ status: "saved", revision: "saved" }),
      },
    });
    const queue = new DraftQueue({ database });
    const api = createOfflineApi(
      {} as BrowserApi,
      database,
      vault,
      engine,
      queue,
    );
    const request = {
      actor: "user",
      client: "slate-web",
      operationId: "saved",
      path,
      baseRevision: "original",
      content: "saved text",
    };
    await engine.enqueue({ ...request, confirmationRequired: true });
    await engine.synchronize();
    const draft = {
      path,
      revision: 2,
      baseRevision: "original",
      updatedAt: Date.now(),
      content,
    };
    await queue.enqueue(draft);
    await expect(api.saveText(request)).resolves.toMatchObject({
      content: "saved text",
    });
    expect(await database.get("drafts", path)).toEqual(draft);
  },
);

test("a save consumes only the draft that existed when its operation was registered", async () => {
  database = await openSlateDatabase(databaseName);
  const path = "note.md";
  const vault = new MemoryVault();
  const queue = new DraftQueue({ database });
  const checked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const engine = new SyncEngine({
    database,
    vault,
    mutationGate: {
      runExclusive: async (work) => {
        checked.resolve();
        await release.promise;
        return work();
      },
    },
    transport: {
      listEntries: async () => [],
      readEntry: async () => "",
      save: async () => ({ status: "saved", revision: "next" }),
    },
  });
  const api = createOfflineApi(
    {} as BrowserApi,
    database,
    vault,
    engine,
    queue,
  );
  const first = {
    path,
    revision: 1,
    updatedAt: 1,
    baseRevision: "base",
    content: "same text",
  };
  await queue.enqueue(first);
  const saving = api.saveText({
    actor: "user",
    client: "slate-web",
    operationId: "first",
    path,
    baseRevision: "base",
    content: "same text",
  });
  const later = { ...first, revision: 2, updatedAt: 2 };
  try {
    await checked.promise;
    await queue.enqueue(later);
  } finally {
    release.resolve();
  }
  await saving;
  expect(await database.get("drafts", path)).toEqual(later);
});

test.each([false, true])(
  "recovers a submitted edit without consuming later typing (new draft: %s)",
  async (later) => {
    database = await openSlateDatabase(databaseName);
    const path = "note.txt";
    const queue = new DraftQueue({ database });
    const draft = {
      path,
      revision: 1,
      updatedAt: 1,
      baseRevision: "r1",
      content: "typed",
      draftId: "submitted",
    };
    await queue.enqueue(draft);
    const vault = new MemoryVault();
    const options = {
      database,
      vault,
      transport: {
        listEntries: async () => [],
        readEntry: async () => "",
        save: async () => ({ status: "saved" as const, revision: "r3" }),
      },
    };
    const closed = new SyncEngine({
      ...options,
      mutationGate: {
        runExclusive: async () => {
          throw new Error("closed after registration");
        },
      },
    });
    const request = {
      operationId: "save",
      path,
      baseRevision: "r2",
      content: "rebased typed",
      submittedDraftId: "submitted",
    };
    await expect(closed.enqueue(request)).rejects.toThrow(
      "closed after registration",
    );
    const next = { ...draft, draftId: "next" };
    if (later) await queue.enqueue(next);
    const recovered = new SyncEngine(options);
    await recovered.initializeLocal();
    expect(await database.get("drafts", path)).toEqual(
      later ? next : undefined,
    );
    expect(await database.get("pendingOperations", "save")).toMatchObject({
      baseRevision: "r2",
      content: "rebased typed",
    });
  },
);

test("settling a submitted 20 MiB document does not reread its cached body", async () => {
  database = await openSlateDatabase(databaseName);
  const path = "large.txt";
  const content = "x".repeat(20 * 1024 * 1024);
  const vault = new MemoryVault();
  const queue = new DraftQueue({ database });
  const engine = new SyncEngine({
    database,
    vault,
    transport: {
      listEntries: async () => [],
      readEntry: async () => "",
      save: async () => ({ status: "saved", revision: "confirmed" }),
    },
  });
  const api = createOfflineApi(
    {} as BrowserApi,
    database,
    vault,
    engine,
    queue,
  );
  await queue.enqueue({
    path,
    revision: 1,
    updatedAt: 1,
    content,
    draftId: "submitted",
    baseRevision: "r1",
  });
  await engine.enqueue({
    operationId: "text-save",
    path,
    baseRevision: "r1",
    content,
    submittedDraftId: "submitted",
  });
  await engine.synchronize();
  expect(await database.get("drafts", path)).toBeUndefined();
  const read = vi.spyOn(vault, "read");
  await api.retireDraft?.(path, "submitted", content);
  expect(read).not.toHaveBeenCalled();
});

test.each([false, true])(
  "restarts an edit based on a save confirmed after the edit (interrupted draft write: %s)",
  async (interrupted) => {
    database = await openSlateDatabase(databaseName);
    const db = database;
    const path = "draft.txt";
    const vault = new MemoryVault();
    const save = vi.fn<BrowserApi["saveText"]>(async (request) => {
      if (request.operationId === "before")
        return {
          operationId: "before",
          kind: "save",
          path,
          replayed: false,
          warnings: [],
          revision: "r2",
          content: "header\na\nb\n",
          merged: true,
        };
      if (request.baseRevision !== "r2")
        throw new ApiError(409, "revision_conflict");
      return {
        operationId: request.operationId,
        kind: "save",
        path,
        replayed: false,
        warnings: [],
        revision: "r3",
        content: request.content,
      };
    });
    const remote = { ...browserApi, saveText: save };
    const options = {
      database: db,
      vault,
      transport: new BrowserSyncTransport(remote),
    };
    const engine = new SyncEngine(options);
    await engine.enqueue({
      operationId: "before",
      path,
      content: "a\nb\n",
      baseRevision: "r1",
    });
    const draft = {
      path,
      revision: 7,
      updatedAt: 77,
      content: "a\nafter\n",
      baseRevision: "r1",
      draftId: "after",
      precedingOperationId: "before",
    };
    if (interrupted) await registerDraftMutationClaim(db, draft);
    else await new DraftQueue({ database: db }).enqueue(draft);
    await engine.synchronize();
    const restarted = new SyncEngine(options);
    await restarted.initializeLocal();
    await restarted.synchronize();
    expect(
      save.mock.calls.map(([request]) => [
        request.baseRevision,
        request.content,
      ]),
    ).toEqual([
      ["r1", "a\nb\n"],
      ["r2", "header\na\nafter\n"],
    ]);
    expect(new TextDecoder().decode(await vault.read(path))).toBe(
      "header\na\nafter\n",
    );
    expect(await db.count("conflicts")).toBe(0);
  },
);
