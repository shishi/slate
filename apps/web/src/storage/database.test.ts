// @vitest-environment node

import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { openDB } from "idb";
import { afterEach, describe, expect, test, vi } from "vitest";
import { isSamePendingOperation } from "./browser-mutation";
import {
  type ByteSnapshotRef,
  hydrateBytes,
  hydrateConflict,
  hydratePendingOperation,
  mapMoveIntentBytes,
  mapPendingBytes,
  putPendingOperation,
  readByteSnapshot,
  readByteSnapshots,
} from "./byte-snapshots";
import { readStoredBytes } from "./bytes";
import {
  DatabaseMigrationRequiredError,
  DatabaseUpgradeBlockedError,
  deleteSlateDatabase,
  openSlateDatabase,
  readPendingTrashOperations,
  upgradeSlateDatabase,
} from "./database";

const databaseNames = new Set<string>();

/** Creates the stores an earlier Slate version had and fills them with its records. */
async function createLegacyDatabase(
  name: string,
  version: number,
  records: Record<string, unknown[]> = {},
) {
  databaseNames.add(name);
  const legacy = await openDB(name, version, {
    upgrade(database, _oldVersion, _newVersion, transaction) {
      database.createObjectStore("drafts", { keyPath: "path" });
      if (version >= 2) {
        database.createObjectStore("replica", { keyPath: "path" });
        database.createObjectStore("pendingOperations", {
          keyPath: "operationId",
        });
        database.createObjectStore("conflicts", { keyPath: "operationId" });
        database.createObjectStore("settings", { keyPath: "key" });
      }
      if (version >= 3)
        database.createObjectStore("moveIntents", { keyPath: "operationId" });
      if (version >= 4)
        database.createObjectStore("undoIntents", { keyPath: "operationId" });
      if (version >= 7)
        database.createObjectStore("byteSnapshots", { keyPath: "id" });
      if (version >= 6)
        transaction
          .objectStore("pendingOperations")
          .createIndex("trashActor", "trash.actor", { unique: false });
    },
  });
  for (const [store, values] of Object.entries(records))
    for (const value of values) await legacy.put(store, value);
  return legacy;
}

async function storedVersion(name: string): Promise<number> {
  const database = await openDB(name);
  const { version } = database;
  database.close();
  return version;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const name of databaseNames) await deleteSlateDatabase(name);
  databaseNames.clear();
});

const actor = { actor: "user", client: "slate-web" };
const binary = "application/octet-stream";

/** Counts byte arrays outside replica metadata, which keeps small link targets inline. */
function inlineByteCount(value: unknown): number {
  if (ArrayBuffer.isView(value)) return 1;
  if (!value || typeof value !== "object") return 0;
  return Object.entries(value).reduce<number>(
    (count, [key, entry]) =>
      key === "linkTargetBytes" ? count : count + inlineByteCount(entry),
    0,
  );
}

/** Records an earlier version wrote with their bytes inline. */
function legacyUploads() {
  const single = new Uint8Array([1, 2, 3]);
  const batchFirst = new Uint8Array([4, 5]);
  const batchSecond = new Uint8Array([6]);
  const singleOperation = {
    operationId: "single",
    path: "single.bin",
    baseRevision: "local-create:single",
    content: "",
    createdAt: 1,
    upload: { ...actor, content: single, mediaType: binary },
  };
  const batchOperation = {
    operationId: "batch",
    path: "a.bin",
    baseRevision: "local-create:batch",
    content: "",
    createdAt: 2,
    upload: {
      ...actor,
      content: batchFirst,
      mediaType: binary,
      files: [
        { path: "a.bin", content: batchFirst, mediaType: binary },
        { path: "b.bin", content: batchSecond, mediaType: binary },
      ],
    },
  };
  const conflictUpload = {
    operationId: "conflicted:upload:0",
    path: "conflict.bin",
    baseRevision: "local-create:conflicted",
    createdAt: 3,
    localValue: "",
    serverValue: "",
    serverRevision: "server-1",
    upload: { ...actor, content: new Uint8Array([7, 7, 7]), mediaType: binary },
  };
  const retained = {
    operationId: "rejected",
    path: "rejected.bin",
    baseRevision: "local-upload:rejected",
    content: "",
    createdAt: 4,
    upload: {
      ...actor,
      content: new Uint8Array([8]),
      mediaType: binary,
      request: { kind: "upload" as const, path: "rejected.bin" },
    },
  };
  const replica = (path: string) => ({
    path,
    kind: "binary" as const,
    revision: `${path}-base`,
    size: 2,
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
  });
  const trashOperation = {
    operationId: "trashed",
    path: "trashed.bin",
    baseRevision: "trashed.bin-base",
    content: "",
    createdAt: 6,
    trash: {
      ...actor,
      items: [
        {
          path: "trashed.bin",
          baseRevision: "trashed.bin-base",
          pendingOperationId: "edited",
          content: new Uint8Array([10, 10]),
          confirmed: { revision: "trashed-2", content: new Uint8Array([11]) },
          replica: {
            ...replica("trashed.bin"),
            linkTargetBytes: new Uint8Array([12]),
          },
        },
      ],
    },
  };
  const binaryConflict = {
    operationId: "binary-conflict",
    path: "binary.bin",
    baseRevision: "binary.bin-base",
    createdAt: 7,
    localValue: "",
    serverValue: "",
    serverRevision: "binary-server",
    serverBytes: new Uint8Array([13, 13, 13]),
    localBytes: new Uint8Array([14]),
  };
  const recoveryConflict = {
    ...conflictUpload,
    operationId: "moved:upload:0",
    upload: { ...actor, content: new Uint8Array([9, 9]), mediaType: binary },
  };
  const claim = (
    operation: typeof singleOperation | typeof batchOperation,
  ) => ({
    claimId: operation.operationId,
    kind: "pending",
    requestedPath: operation.path,
    effectivePath: operation.path,
    baseRevision: operation.baseRevision,
    // A claim and its pending operation were stored as separate copies.
    payload: structuredClone(operation),
  });
  return {
    singleOperation,
    batchOperation,
    conflictUpload,
    retained,
    recoveryConflict,
    trashOperation,
    binaryConflict,
    distinctBytes: 12,
    records: {
      pendingOperations: [singleOperation, batchOperation, trashOperation],
      conflicts: [conflictUpload, binaryConflict],
      settings: [
        { key: "mutationClaim:pending:single", value: claim(singleOperation) },
        { key: "mutationClaim:batch", value: claim(batchOperation) },
        {
          key: "syncOperationOutcome:rejected",
          value: {
            operationId: "rejected",
            operationFingerprint: "f".repeat(64),
            retainedUpload: retained,
            rejection: { status: 413, code: "upload_too_large" },
          },
        },
        { key: "persistentStorage", value: true },
      ],
      moveIntents: [
        {
          operationId: "moved",
          ...actor,
          sourcePath: "folder",
          destinationPath: "renamed",
          status: "conflict",
          createdAt: 5,
          mappings: [],
          offline: {
            autoUpdateLinks: false,
            referenceRevisions: {},
            previewFiles: [],
            entries: [
              {
                replica: replica("folder/moved.bin"),
                destinationPath: "renamed/moved.bin",
                content: new Uint8Array([15, 15]),
              },
            ],
            recovery: {
              operationId: "recovery",
              destinationPath: "recovered",
              entries: [
                { path: "recovered", entryType: "directory" },
                {
                  path: "recovered/moved.bin",
                  entryType: "file",
                  content: new Uint8Array([16]),
                },
              ],
              moveOperationIds: ["moved"],
              pendingOperationIds: [],
              drafts: [],
              conflicts: [recoveryConflict],
              replicaPaths: [],
              generation: 1,
            },
          },
        },
      ],
    },
  };
}

describe("byte snapshot migration", () => {
  test("reuses a v7 UUID upload and its retained bytes for a new upload", async () => {
    const name = "slate-migrate-v7";
    const original = legacyUploads().singleOperation;
    const bytes = original.upload.content;
    const id = "f7000000-0000-4000-8000-000000000001";
    const content = { byteSnapshotId: id, byteLength: bytes.byteLength };
    const oldUpload = { ...original, upload: { ...original.upload, content } };
    (
      await createLegacyDatabase(name, 7, {
        byteSnapshots: [{ id, bytes }],
        pendingOperations: [oldUpload],
        settings: [
          {
            key: "syncOperationOutcome:single",
            value: {
              operationId: "single",
              retainedUpload: oldUpload,
              rejection: { status: 409, code: "rejected" },
            },
          },
        ],
      })
    ).close();
    await upgradeSlateDatabase(name);
    const db = await openSlateDatabase(name);
    try {
      await putPendingOperation(db, { ...original, operationId: "another" });
      expect(await db.count("byteSnapshots")).toBe(1);
      const kept = await db.get("pendingOperations", original.operationId);
      const receipt = (await db.get("settings", "syncOperationOutcome:single"))
        ?.value;
      if (
        !kept?.upload ||
        typeof receipt !== "object" ||
        !("retainedUpload" in receipt) ||
        !receipt.retainedUpload
      )
        throw new Error("missing v7 owners");
      expect(receipt.retainedUpload.upload?.content).toEqual(
        kept.upload.content,
      );
      expect(
        (
          await hydratePendingOperation(
            db.transaction("fileContents").store,
            kept,
          )
        ).upload?.content,
      ).toEqual(bytes);
    } finally {
      db.close();
    }
  });

  test.each([5, 6])(
    "moves every inline byte sequence of v%s into one snapshot per distinct value",
    async (version) => {
      const name = `slate-byte-migration-${version}`;
      const fixture = legacyUploads();
      (await createLegacyDatabase(name, version, fixture.records)).close();

      await upgradeSlateDatabase(name);

      const database = await openSlateDatabase(name);
      try {
        expect(database.version).toBe(9);
        const transaction = database.transaction(
          [
            "pendingOperations",
            "conflicts",
            "settings",
            "moveIntents",
            "fileContents",
          ],
          "readonly",
        );
        const snapshots = transaction.objectStore("fileContents");
        const single = await transaction
          .objectStore("pendingOperations")
          .get("single");
        const batch = await transaction
          .objectStore("pendingOperations")
          .get("batch");
        const conflict = await transaction
          .objectStore("conflicts")
          .get("conflicted:upload:0");
        const settings = transaction.objectStore("settings");
        const singleClaim = (await settings.get("mutationClaim:pending:single"))
          ?.value;
        const batchClaim = (await settings.get("mutationClaim:batch"))?.value;
        const receipt = (await settings.get("syncOperationOutcome:rejected"))
          ?.value;
        const move = await transaction.objectStore("moveIntents").get("moved");
        if (!single || !batch || !conflict || !move?.offline?.recovery)
          throw new Error("migrated records missing");
        if (
          typeof singleClaim !== "object" ||
          !("kind" in singleClaim) ||
          singleClaim.kind !== "pending" ||
          typeof batchClaim !== "object" ||
          !("kind" in batchClaim) ||
          batchClaim.kind !== "pending" ||
          typeof receipt !== "object" ||
          !("retainedUpload" in receipt) ||
          !receipt.retainedUpload
        )
          throw new Error("migrated settings missing");

        expect(await hydratePendingOperation(snapshots, single)).toEqual(
          fixture.singleOperation,
        );
        expect(await hydratePendingOperation(snapshots, batch)).toEqual(
          fixture.batchOperation,
        );
        expect(await hydrateConflict(snapshots, conflict)).toEqual(
          fixture.conflictUpload,
        );
        expect(
          await hydratePendingOperation(snapshots, receipt.retainedUpload),
        ).toEqual(fixture.retained);
        const trashed = await transaction
          .objectStore("pendingOperations")
          .get("trashed");
        const binaryConflict = await transaction
          .objectStore("conflicts")
          .get("binary-conflict");
        if (!trashed || !binaryConflict)
          throw new Error("migrated trash or conflict missing");
        expect(await hydratePendingOperation(snapshots, trashed)).toEqual(
          fixture.trashOperation,
        );
        expect(await hydrateConflict(snapshots, binaryConflict)).toEqual(
          fixture.binaryConflict,
        );
        const moveRefs: ByteSnapshotRef[] = [];
        mapMoveIntentBytes(move, (ref) => {
          moveRefs.push(ref);
          return ref;
        });
        const moveBytes = hydrateBytes(
          await readByteSnapshots(snapshots, moveRefs),
        );
        expect(
          move.offline.entries.map(
            (entry) => entry.content && moveBytes(entry.content),
          ),
        ).toEqual([new Uint8Array([15, 15])]);
        expect(
          move.offline.recovery.entries.map(
            (entry) => entry.content && moveBytes(entry.content),
          ),
        ).toEqual([undefined, new Uint8Array([16])]);
        const [recoveryConflict] = move.offline.recovery.conflicts;
        if (!recoveryConflict) throw new Error("recovery conflict missing");
        expect(await hydrateConflict(snapshots, recoveryConflict)).toEqual(
          fixture.recoveryConflict,
        );
        // Claims written beside their pending operation still identify it.
        expect(isSamePendingOperation(singleClaim.payload, single)).toBe(true);
        expect(isSamePendingOperation(batchClaim.payload, batch)).toBe(true);
        expect(
          inlineByteCount([
            await transaction.objectStore("pendingOperations").getAll(),
            await transaction.objectStore("conflicts").getAll(),
            await settings.getAll(),
            await transaction.objectStore("moveIntents").getAll(),
          ]),
        ).toBe(0);
        expect(await snapshots.count()).toBe(fixture.distinctBytes);
      } finally {
        database.close();
      }
    },
  );

  test("reads at most one snapshot back per row when many rows share one byte length", async () => {
    const name = "slate-byte-migration-same-length";
    const operations = Array.from({ length: 32 }, (_, index) => ({
      operationId: `upload-${index}`,
      path: `upload-${index}.bin`,
      baseRevision: `local-create:upload-${index}`,
      content: "",
      createdAt: index,
      upload: {
        ...actor,
        content: new Uint8Array(16_384).fill(index),
        mediaType: binary,
      },
    }));
    const claims = operations.map((operation) => ({
      key: `mutationClaim:${operation.operationId}`,
      value: {
        claimId: operation.operationId,
        kind: "pending",
        requestedPath: operation.path,
        effectivePath: operation.path,
        baseRevision: operation.baseRevision,
        payload: structuredClone(operation),
      },
    }));
    (
      await createLegacyDatabase(name, 6, {
        pendingOperations: operations,
        settings: claims,
      })
    ).close();
    let snapshotReads = 0;
    const get = IDBObjectStore.prototype.get;
    vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      if (this.name === "fileContents") snapshotReads += 1;
      return get.apply(this, args);
    });

    await upgradeSlateDatabase(name);

    // 32 pending operations plus the 32 claims that copy their bytes.
    expect(snapshotReads).toBeLessThanOrEqual(64);
    const database = await openSlateDatabase(name);
    try {
      expect(await database.count("byteSnapshots")).toBe(32);
      for (const { operationId } of operations) {
        const migrated = await database.get("pendingOperations", operationId);
        const claim = (
          await database.get("settings", `mutationClaim:${operationId}`)
        )?.value;
        if (
          !migrated ||
          typeof claim !== "object" ||
          !("kind" in claim) ||
          claim.kind !== "pending"
        )
          throw new Error(`migrated ${operationId} missing`);
        expect(isSamePendingOperation(claim.payload, migrated)).toBe(true);
      }
    } finally {
      database.close();
    }
  });

  test("keeps distinct bytes of one length in separate snapshots", async () => {
    const name = "slate-byte-migration-hash-match";
    const first = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]);
    const second = new Uint8Array([1, 0, 0, 0, 147, 4, 0, 1]);
    const upload = (operationId: string, content: Uint8Array) => ({
      operationId,
      path: `${operationId}.bin`,
      baseRevision: `local-create:${operationId}`,
      content: "",
      createdAt: 1,
      upload: { ...actor, content, mediaType: binary },
    });
    (
      await createLegacyDatabase(name, 6, {
        pendingOperations: [upload("first", first), upload("second", second)],
      })
    ).close();

    await upgradeSlateDatabase(name);

    const database = await openSlateDatabase(name);
    try {
      const transaction = database.transaction(
        ["pendingOperations", "fileContents"],
        "readonly",
      );
      const snapshots = transaction.objectStore("fileContents");
      const operations = transaction.objectStore("pendingOperations");
      expect(await snapshots.count()).toBe(2);
      for (const [operationId, content] of [
        ["first", new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0])],
        ["second", new Uint8Array([1, 0, 0, 0, 147, 4, 0, 1])],
      ] as const) {
        const migrated = await operations.get(operationId);
        if (!migrated) throw new Error(`migrated ${operationId} missing`);
        expect(
          (await hydratePendingOperation(snapshots, migrated)).upload?.content,
        ).toEqual(content);
      }
    } finally {
      database.close();
    }
  });

  test("stores one byte sequence per transaction while converting an earlier layout", async () => {
    const name = "slate-byte-migration-bounded";
    const fixture = legacyUploads();
    (await createLegacyDatabase(name, 6, fixture.records)).close();
    const sequencesWritten = new Map<IDBTransaction, number>();
    const count = (transaction: IDBTransaction, value: unknown) =>
      sequencesWritten.set(
        transaction,
        (sequencesWritten.get(transaction) ?? 0) + inlineByteCount(value),
      );
    for (const method of ["add", "put"] as const) {
      const write = IDBObjectStore.prototype[method];
      vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (
        this: IDBObjectStore,
        ...args
      ) {
        count(this.transaction, args[0]);
        return write.apply(this, args);
      });
    }
    const update = IDBCursor.prototype.update;
    vi.spyOn(IDBCursor.prototype, "update").mockImplementation(function (
      this: IDBCursor,
      value,
    ) {
      count((this.source as IDBObjectStore).transaction, value);
      return update.call(this, value);
    });

    await upgradeSlateDatabase(name);

    expect(Math.max(...sequencesWritten.values())).toBe(1);
    const database = await openSlateDatabase(name);
    try {
      expect(await database.count("byteSnapshots")).toBe(fixture.distinctBytes);
    } finally {
      database.close();
    }
  });

  test.each(["QuotaExceededError", "UnknownError"])(
    "keeps every record readable and finishes on the next attempt when %s interrupts the conversion",
    async (nameOfError) => {
      const name = `slate-byte-migration-failed-${nameOfError}`;
      const fixture = legacyUploads();
      (await createLegacyDatabase(name, 6, fixture.records)).close();
      const failure = new DOMException("no space", nameOfError);
      const add = IDBObjectStore.prototype.add;
      let adds = 0;
      // Fails partway: some records are converted, and one has part of its bytes stored.
      vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
        this: IDBObjectStore,
        ...args
      ) {
        adds += 1;
        if (adds === 5) throw failure;
        return add.apply(this, args);
      });
      const operationsInKeyOrder = [
        fixture.batchOperation,
        fixture.singleOperation,
        fixture.trashOperation,
      ];

      await expect(upgradeSlateDatabase(name)).rejects.toBe(failure);

      await expect(openSlateDatabase(name)).rejects.toBeInstanceOf(
        DatabaseMigrationRequiredError,
      );
      const interrupted = await openDB(name);
      try {
        const stored = new Map<string, Uint8Array>(
          (await interrupted.getAll("fileContents")).map((snapshot) => [
            snapshot.id,
            snapshot.bytes,
          ]),
        );
        const bytesOf = (value: Uint8Array | ByteSnapshotRef) =>
          ArrayBuffer.isView(value) ? value : stored.get(value.byteSnapshotId);
        expect(
          (await interrupted.getAll("pendingOperations")).map((operation) =>
            mapPendingBytes(operation, bytesOf),
          ),
        ).toEqual(operationsInKeyOrder);
      } finally {
        interrupted.close();
      }

      await upgradeSlateDatabase(name);

      const database = await openSlateDatabase(name);
      try {
        const operations = await database.getAll("pendingOperations");
        const settings = await database.getAll("settings");
        expect(
          inlineByteCount([
            operations,
            await database.getAll("conflicts"),
            settings,
            await database.getAll("moveIntents"),
          ]),
        ).toBe(0);
        const snapshots = database.transaction("fileContents").store;
        expect(
          await Promise.all(
            operations.map((operation) =>
              hydratePendingOperation(snapshots, operation),
            ),
          ),
        ).toEqual(operationsInKeyOrder);
        // Bytes stored before the interruption are used again, not stored twice.
        expect(await database.count("byteSnapshots")).toBe(
          fixture.distinctBytes,
        );
        // A claim converted after the interruption still identifies the
        // operation converted before it.
        const claim = settings.find(
          (setting) => setting.key === "mutationClaim:pending:single",
        )?.value;
        if (typeof claim !== "object" || !("kind" in claim))
          throw new Error("migrated claim missing");
        expect(
          claim.kind === "pending" &&
            isSamePendingOperation(
              claim.payload,
              operations.find(
                (operation) => operation.operationId === "single",
              ),
            ),
        ).toBe(true);
      } finally {
        database.close();
      }
    },
  );

  test("stops converting when cancelled and finishes on the next attempt", async () => {
    const name = "slate-byte-migration-cancelled";
    const fixture = legacyUploads();
    (await createLegacyDatabase(name, 6, fixture.records)).close();
    const controller = new AbortController();
    const add = IDBObjectStore.prototype.add;
    let adds = 0;
    vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      adds += 1;
      controller.abort();
      return add.apply(this, args);
    });

    await expect(
      upgradeSlateDatabase(name, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(adds).toBe(1);
    await expect(openSlateDatabase(name)).rejects.toBeInstanceOf(
      DatabaseMigrationRequiredError,
    );
    await upgradeSlateDatabase(name);
    const database = await openSlateDatabase(name);
    try {
      expect(await database.count("byteSnapshots")).toBe(fixture.distinctBytes);
    } finally {
      database.close();
    }
  });

  test("refuses to open an earlier layout without migrating it", async () => {
    const name = "slate-migration-required";
    const fixture = legacyUploads();
    (await createLegacyDatabase(name, 6, fixture.records)).close();

    await expect(openSlateDatabase(name)).rejects.toBeInstanceOf(
      DatabaseMigrationRequiredError,
    );

    expect(await storedVersion(name)).toBe(6);
    const legacy = await openDB(name);
    try {
      expect(await legacy.get("pendingOperations", "batch")).toEqual(
        fixture.batchOperation,
      );
    } finally {
      legacy.close();
    }
  });
});

describe("database migration", () => {
  test("does not retain a settled opening when abort arrives before public cleanup", async () => {
    const name = "slate-abort-after-open-success";
    databaseNames.add(name);
    await upgradeSlateDatabase(name);
    const controller = new AbortController();
    const open = indexedDB.open.bind(indexedDB);
    vi.spyOn(indexedDB, "open").mockImplementation((databaseName, version) => {
      const request = open(databaseName, version);
      if (databaseName === name && version === 9)
        request.addEventListener(
          "success",
          () => {
            queueMicrotask(() => queueMicrotask(() => controller.abort()));
          },
          { once: true },
        );
      return request;
    });
    await upgradeSlateDatabase(name, controller.signal).catch((error) => {
      expect(error).toMatchObject({ name: "AbortError" });
    });
    expect(controller.signal.aborted).toBe(true);
    const reopened = await openSlateDatabase(name);
    expect(reopened.version).toBe(9);
    reopened.close();
  });

  test.each([1, 2, 3, 4, 5, 6])(
    "preserves stores and payloads while upgrading v%s",
    async (version) => {
      const name = `slate-upgrade-${version}`;
      const fixtures = {
        drafts: {
          path: "kept.md",
          revision: 2,
          baseRevision: "base",
          content: "draft",
          updatedAt: 3,
        },
        replica: {
          path: "kept.bin",
          kind: "binary",
          revision: "base",
          size: 3,
          synced: false,
          onlineOnly: false,
          lastAccessed: 1,
        },
        pendingOperations: {
          operationId: "kept-upload",
          path: "kept.bin",
          baseRevision: "base",
          content: "",
          createdAt: 4,
          upload: {
            ...actor,
            content: new Uint8Array([0, 128, 255]),
            mediaType: binary,
          },
        },
        conflicts: {
          operationId: "kept-conflict",
          path: "other.md",
          baseRevision: "base",
          localValue: "local",
          serverValue: "server",
          serverRevision: "server-2",
          createdAt: 4,
        },
        settings: { key: "persistentStorage", value: true },
        moveIntents: {
          operationId: "kept-move",
          ...actor,
          sourcePath: "source.md",
          destinationPath: "destination.md",
          status: "queued",
          mappings: [],
          createdAt: 4,
        },
        undoIntents: {
          operationId: "kept-undo",
          ...actor,
          targetOperationId: "kept-move",
          createdAt: 5,
        },
      };
      const legacy = await createLegacyDatabase(name, version);
      const records = [...legacy.objectStoreNames].map((store) => ({
        store: store as keyof typeof fixtures,
        value: fixtures[store as keyof typeof fixtures],
      }));
      for (const { store, value } of records) await legacy.put(store, value);
      legacy.close();
      await upgradeSlateDatabase(name);
      const current = await openSlateDatabase(name);
      try {
        expect(current.version).toBe(9);
        expect([...current.objectStoreNames]).toEqual([
          "byteSnapshots",
          "conflicts",
          "drafts",
          "fileContents",
          "localFiles",
          "moveIntents",
          "pendingOperations",
          "replica",
          "settings",
          "undoIntents",
        ]);
        expect(
          current
            .transaction("pendingOperations")
            .store.indexNames.contains("trashActor"),
        ).toBe(true);
        for (const { store, value } of records) {
          if (store !== "pendingOperations") {
            expect(await current.getAll(store)).toEqual([value]);
            continue;
          }
          const transaction = current.transaction(
            ["pendingOperations", "fileContents"],
            "readonly",
          );
          const [stored] = await transaction
            .objectStore("pendingOperations")
            .getAll();
          if (!stored) throw new Error("pending operation missing");
          expect(
            await hydratePendingOperation(
              transaction.objectStore("fileContents"),
              stored,
            ),
          ).toEqual(value);
        }
      } finally {
        current.close();
      }
    },
  );

  test("finds every pending trash after same-ID replacement", async () => {
    const name = "slate-trash-query";
    databaseNames.add(name);
    const database = await openSlateDatabase(name);
    try {
      const base = {
        operationId: "same-id",
        path: "file.bin",
        baseRevision: "base",
        content: "",
        createdAt: 7,
      };
      await putPendingOperation(database, {
        ...base,
        upload: {
          ...actor,
          content: new Uint8Array([0, 255]),
          mediaType: binary,
        },
      });
      expect(await readPendingTrashOperations(database)).toEqual([]);
      const records = ["", "user", "user", "other"].map(
        (trashActor, index) => ({
          ...base,
          operationId: index ? `trash-${index}` : base.operationId,
          trash: {
            actor: trashActor,
            client: "slate-web",
            items: [
              {
                path: `${index}.bin`,
                baseRevision: "base",
                content: new Uint8Array([index, 255]),
                replica: {
                  path: `${index}.bin`,
                  kind: "binary" as const,
                  revision: "base",
                  size: 2,
                  synced: true,
                  onlineOnly: false,
                  lastAccessed: 1,
                },
              },
            ],
          },
        }),
      );
      const stored = [];
      for (const record of records)
        stored.push(await putPendingOperation(database, record));
      expect(
        (await readPendingTrashOperations(database)).sort((a, b) =>
          a.operationId.localeCompare(b.operationId),
        ),
      ).toEqual(stored);
      await database.delete("pendingOperations", base.operationId);
      expect(
        (await readPendingTrashOperations(database)).sort((a, b) =>
          a.operationId.localeCompare(b.operationId),
        ),
      ).toEqual(stored.slice(1));
    } finally {
      database.close();
    }
  });

  test("rejects retries until a blocked raw migration settles without altering v6", async () => {
    const name = "slate-migration-blocked";
    const legacy = await createLegacyDatabase(name, 6);
    let retry: Promise<void> | undefined;
    try {
      await expect(upgradeSlateDatabase(name)).rejects.toBeInstanceOf(
        DatabaseUpgradeBlockedError,
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      retry = upgradeSlateDatabase(name);
      const result = Promise.race([
        retry.catch((error) => error),
        new Promise((resolve) =>
          setTimeout(() => resolve("still queued"), 2000),
        ),
      ]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await result).toBeInstanceOf(DatabaseUpgradeBlockedError);
    } finally {
      legacy.close();
      vi.useRealTimers();
      await retry?.catch(() => undefined);
    }
    expect(await storedVersion(name)).toBe(6);
    await upgradeSlateDatabase(name);
    const retried = await openSlateDatabase(name);
    expect(retried.version).toBe(9);
    retried.close();
  });

  test.each(["timeout", "abort"])(
    "rejects an unstarted open from another module after %s and keeps retries finite",
    async (mode) => {
      const name = `slate-queued-other-module-${mode}`;
      const legacy = await createLegacyDatabase(name, 6);
      let opening: Promise<void> | undefined;
      let retry: Promise<unknown> | undefined;
      try {
        await expect(upgradeSlateDatabase(name)).rejects.toBeInstanceOf(
          DatabaseUpgradeBlockedError,
        );
        vi.resetModules();
        const other = await import("./database");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const controller = new AbortController();
        opening = other.upgradeSlateDatabase(name, controller.signal);
        const first = Promise.race([
          opening.catch((error) => error),
          new Promise((resolve) =>
            setTimeout(() => resolve("still queued"), 2001),
          ),
        ]);
        if (mode === "abort") controller.abort();
        await vi.advanceTimersByTimeAsync(2001);
        expect(await first).toMatchObject(
          mode === "abort"
            ? { name: "AbortError" }
            : { message: "database_open_start_timeout" },
        );
        retry = other.openSlateDatabase(name).then((database) => {
          database.close();
        });
        const second = Promise.race([
          retry.catch((error) => error),
          new Promise((resolve) =>
            setTimeout(() => resolve("still queued"), 2001),
          ),
        ]);
        await vi.advanceTimersByTimeAsync(2001);
        expect(await second).toBeInstanceOf(other.DatabaseUpgradeBlockedError);
      } finally {
        legacy.close();
        vi.useRealTimers();
        await Promise.allSettled([opening, retry]);
      }
      expect(await storedVersion(name)).toBe(6);
    },
  );

  test("does not apply the open-start deadline after migration begins", async () => {
    const name = "slate-started-upgrade";
    (await createLegacyDatabase(name, 5)).close();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const createIndex = IDBObjectStore.prototype.createIndex;
    vi.spyOn(IDBObjectStore.prototype, "createIndex").mockImplementationOnce(
      function (this: IDBObjectStore, ...args) {
        vi.advanceTimersByTime(2001);
        return createIndex.apply(this, args);
      },
    );
    await upgradeSlateDatabase(name);
    const current = await openSlateDatabase(name);
    expect(current.version).toBe(9);
    current.close();
    await vi.advanceTimersByTimeAsync(2001);
    (await openSlateDatabase(name)).close();
  });

  test.each(["QuotaExceededError", "UnknownError", "NotAllowedError"])(
    "waits for aborted migration and preserves its %s cause",
    async (nameOfError) => {
      const name = `slate-index-failed-${nameOfError}`;
      (await createLegacyDatabase(name, 5)).close();
      let aborted = false;
      const failure = new DOMException("index unavailable", nameOfError);
      vi.spyOn(IDBObjectStore.prototype, "createIndex").mockImplementationOnce(
        function (this: IDBObjectStore) {
          this.transaction.addEventListener("abort", () => {
            aborted = true;
          });
          throw failure;
        },
      );
      await expect(upgradeSlateDatabase(name)).rejects.toBe(failure);
      expect(aborted).toBe(true);
      expect(await storedVersion(name)).toBe(5);
    },
  );

  test("waits for transaction abort when cancelled during index creation", async () => {
    const name = "slate-index-aborted";
    (await createLegacyDatabase(name, 5)).close();
    const controller = new AbortController();
    let aborted = false;
    const createIndex = IDBObjectStore.prototype.createIndex;
    vi.spyOn(IDBObjectStore.prototype, "createIndex").mockImplementationOnce(
      function (this: IDBObjectStore, ...args) {
        this.transaction.addEventListener("abort", () => {
          aborted = true;
        });
        const index = createIndex.apply(this, args);
        controller.abort();
        return index;
      },
    );
    await expect(
      upgradeSlateDatabase(name, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(aborted).toBe(true);
    expect(await storedVersion(name)).toBe(5);
  });
});

describe("openSlateDatabase", () => {
  test("creates the current layout for a new device", async () => {
    const name = "slate-new-device";
    databaseNames.add(name);
    const database = await openSlateDatabase(name);
    try {
      expect(database.version).toBe(9);
      expect(database.objectStoreNames).toContain("byteSnapshots");
    } finally {
      database.close();
    }
  });

  test("reopens v9 without changing its version or durable payloads", async () => {
    const name = "slate-reopen-current";
    databaseNames.add(name);
    const initial = await openSlateDatabase(name);
    const draft = {
      path: "kept.md",
      revision: 2,
      baseRevision: "base",
      content: "draft",
      updatedAt: 3,
    };
    const pending = await putPendingOperation(initial, {
      operationId: "kept-upload",
      path: "kept.bin",
      baseRevision: "base",
      content: "",
      createdAt: 4,
      confirmationRequired: true,
      upload: {
        ...actor,
        content: new Uint8Array([0, 128, 255]),
        mediaType: binary,
      },
    });
    await initial.put("drafts", draft);
    initial.close();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reopened = await openSlateDatabase(name);
      try {
        expect(reopened.version).toBe(9);
        expect(await reopened.get("drafts", draft.path)).toEqual(draft);
        expect(
          await reopened.get("pendingOperations", pending.operationId),
        ).toEqual(pending);
        const upload = pending.serverRequest ? undefined : pending.upload;
        expect(
          upload && (await readByteSnapshot(reopened, upload.content)),
        ).toEqual(new Uint8Array([0, 128, 255]));
      } finally {
        reopened.close();
      }
    }
  });

  test("links an earlier device file to its existing content without rereading any v8 snapshot", async () => {
    const name = "slate-v8-matching-fallback";
    const oldName = "slate-local-vault";
    const first = new Uint8Array([0, 255, 127]);
    const second = new Uint8Array([128, 0]);
    const key = (bytes: Uint8Array) =>
      createHash("sha256").update(bytes).digest("hex");
    const id = key(first);
    const held = { byteSnapshotId: id, byteLength: first.byteLength };
    const pending = {
      operationId: "waiting",
      path: "kept.bin",
      baseRevision: "local-upload:waiting",
      content: "",
      createdAt: 1,
      upload: { ...actor, content: held, mediaType: binary },
    };
    (
      await createLegacyDatabase(name, 8, {
        pendingOperations: [pending],
        byteSnapshots: [
          { id, bytes: first },
          { id: key(second), bytes: second },
        ],
      })
    ).close();
    databaseNames.add(oldName);
    const old = await openDB(oldName, 1, {
      upgrade(db) {
        db.createObjectStore("files", { keyPath: "path" });
      },
    });
    await old.put("files", { path: "kept.bin", content: first });
    old.close();
    const reads: unknown[] = [];
    const get = IDBObjectStore.prototype.get;
    const watching = vi
      .spyOn(IDBObjectStore.prototype, "get")
      .mockImplementation(function (this: IDBObjectStore, value) {
        if (this.name === "fileContents") reads.push(value);
        return get.call(this, value);
      });
    await upgradeSlateDatabase(name);
    expect(reads).toEqual([]);
    watching.mockRestore();
    const db = await openSlateDatabase(name);
    try {
      expect(await db.get("pendingOperations", "waiting")).toEqual(pending);
      expect(
        (await db.get("fileContents", id as ByteSnapshotRef["byteSnapshotId"]))
          ?.bytes,
      ).toEqual(first);
      expect(
        (
          await db.get(
            "fileContents",
            key(second) as ByteSnapshotRef["byteSnapshotId"],
          )
        )?.bytes,
      ).toEqual(second);
      const cached = await db.get("localFiles", "kept.bin");
      if (!cached) throw new Error("missing local file");
      expect(cached.contentId).toBe(id);
    } finally {
      db.close();
    }
  });

  test("resumes a v8 vault after the new file committed but before the old file was removed", async () => {
    const name = "slate-v8-interrupted-vault";
    const oldName = "slate-local-vault";
    const samples = [new Uint8Array([0, 255, 8]), new Uint8Array([23, 18])];
    (await createLegacyDatabase(name, 8)).close();
    databaseNames.add(oldName);
    const old = await openDB(oldName, 1, {
      upgrade(db) {
        db.createObjectStore("files", { keyPath: "path" });
      },
    });
    await old.put("files", { path: "a.bin", content: samples[0] });
    await old.put("files", { path: "b.bin", content: samples[1] });
    const controller = new AbortController();
    const add = IDBObjectStore.prototype.add;
    const interrupt = vi
      .spyOn(IDBObjectStore.prototype, "add")
      .mockImplementation(function (this: IDBObjectStore, ...args) {
        const result = Reflect.apply(add, this, args);
        if (this.name === "localFiles")
          result.addEventListener("success", () => controller.abort());
        return result;
      });
    try {
      await expect(
        upgradeSlateDatabase(name, controller.signal),
      ).rejects.toMatchObject({ name: "AbortError" });
      interrupt.mockRestore();
      expect(await old.getAllKeys("files")).toEqual(["a.bin", "b.bin"]);
      await expect(openSlateDatabase(name)).rejects.toBeInstanceOf(
        DatabaseMigrationRequiredError,
      );
      const oldReads: IDBValidKey[] = [];
      const get = IDBObjectStore.prototype.get;
      vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
        this: IDBObjectStore,
        key,
      ) {
        if (this.name === "files" && typeof key === "string")
          oldReads.push(key);
        return get.call(this, key);
      });
      await upgradeSlateDatabase(name);
      expect(oldReads).toEqual(["b.bin"]);
      expect(await old.count("files")).toBe(0);
      const db = await openSlateDatabase(name);
      try {
        const files = await db.getAll("localFiles");
        expect(
          await Promise.all(
            files.map(async (row) => {
              const content = await db.get("fileContents", row.contentId);
              if (!content) throw new Error("missing file content");
              return readStoredBytes(content.bytes);
            }),
          ),
        ).toEqual(samples);
      } finally {
        db.close();
      }
    } finally {
      old.close();
      interrupt.mockRestore();
    }
  });

  test("finishes interrupted v8 embedded-byte migration before opening v9", async () => {
    const name = "slate-v8-interrupted-inline";
    const fixture = legacyUploads();
    const records = {
      ...fixture.records,
      settings: [
        ...fixture.records.settings,
        { key: "embeddedBytesPending", value: true },
      ],
    };
    (await createLegacyDatabase(name, 8, records)).close();
    await upgradeSlateDatabase(name);
    const db = await openSlateDatabase(name);
    try {
      const pending = await db.get(
        "pendingOperations",
        fixture.batchOperation.operationId,
      );
      if (!pending || pending.serverRequest)
        throw new Error("missing migrated upload");
      expect(
        await hydratePendingOperation(
          db.transaction("fileContents").store,
          pending,
        ),
      ).toEqual(fixture.batchOperation);
      expect(await db.get("settings", "embeddedBytesPending")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("refuses a database version newer than v9", async () => {
    const name = "slate-future-version";
    databaseNames.add(name);
    const future = await openDB(name, 10);
    future.close();
    await expect(openSlateDatabase(name)).rejects.toMatchObject({
      name: "VersionError",
    });
  });

  test("keeps legacy work and closes v4 readers before new pending requests are enabled", async () => {
    const name = "slate-canonical-upload-version-test-4";
    const initial = await createLegacyDatabase(name, 2);
    initial.close();
    let closed = false;
    const legacy = await openDB(name, 4, {
      upgrade(database) {
        database.createObjectStore("moveIntents", { keyPath: "operationId" });
        database.createObjectStore("undoIntents", { keyPath: "operationId" });
      },
      blocking() {
        closed = true;
        legacy.close();
      },
    });
    await legacy.put("drafts", {
      path: "kept.md",
      revision: 1,
      content: "local draft",
      updatedAt: 1,
    });
    await legacy.put("pendingOperations", {
      operationId: "kept-operation",
      path: "kept.md",
      baseRevision: "base-1",
      content: "local pending",
      createdAt: 1,
    });
    await upgradeSlateDatabase(name);
    const current = await openSlateDatabase(name);
    try {
      expect(closed).toBe(true);
      expect(await current.get("drafts", "kept.md")).toMatchObject({
        content: "local draft",
      });
      expect(
        await current.get("pendingOperations", "kept-operation"),
      ).toMatchObject({ content: "local pending" });
      await expect(openDB(name, 4)).rejects.toMatchObject({
        name: "VersionError",
      });
    } finally {
      legacy.close();
      current.close();
    }
  });

  test("rejects a blocked v2 upgrade promptly and succeeds after the old connection closes", async () => {
    const name = "slate-database-blocked-test";
    const legacy = await createLegacyDatabase(name, 2);
    const opening = upgradeSlateDatabase(name);
    const outcome = await Promise.race([
      opening.catch((error) => error),
      new Promise((resolve) => setTimeout(() => resolve("timed_out"), 25)),
    ]);
    legacy.close();
    if (outcome === "timed_out") await opening;

    expect(outcome).toBeInstanceOf(DatabaseUpgradeBlockedError);

    (await openDB(name)).close();
    await upgradeSlateDatabase(name);
    const retry = await openSlateDatabase(name);
    expect(retry.objectStoreNames).toContain("moveIntents");
    expect(retry.objectStoreNames).toContain("undoIntents");
    expect(retry.objectStoreNames).toContain("byteSnapshots");
    retry.close();
  });

  test("closes an open Slate connection when a later version requests an upgrade", async () => {
    const name = "slate-database-versionchange-test";
    databaseNames.add(name);
    const database = await openSlateDatabase(name);

    const nextVersion = database.version + 1;
    const next = await openDB(name, nextVersion);

    expect(next.version).toBe(nextVersion);
    next.close();
    database.close();
  });
});
