import {
  type DBSchema,
  deleteDB,
  type IDBPDatabase,
  type IDBPTransaction,
  openDB,
  type StoreNames,
  unwrap,
} from "idb";
import type { TextFormat } from "../../../../shared/text-codec";
import type {
  BatchDuplicateRequest,
  BatchSaveTextRequest,
  BatchTrashRequest,
  CreateDirectoryRequest,
  CreateFileRequest,
  DuplicateEntryRequest,
  LinkRepairRequest,
  MovePreviewResponse,
  OperationResult,
  PostApiV1OperationsUploadParams,
  PurgeTrashRequest,
  RestoreRevisionRequest,
  RestoreTrashRequest,
  SaveTextRequest,
  TimestampRepairRequest,
  TrashEntryRequest,
} from "../api/generated";
import { sha256Digest } from "../ui/browser-crypto";
import {
  type ByteSnapshotId,
  ByteSnapshotMissingError,
  type ByteSnapshotRef,
  commitAtomically,
  isByteSnapshotRef,
  mapConflictBytes,
  mapMoveIntentBytes,
  mapOperationBytes,
  mapPendingBytes,
} from "./byte-snapshots";
import { readStoredBytes } from "./bytes";
import type { PositionedDeviceWrite } from "./device-write-order";
import type { DraftSnapshot } from "./draft-queue";
import { prepareFileContentFormat } from "./file-content-format";
import { ensureFileContent, type FileContentRecord } from "./file-contents";

export type ReplicaRecord = {
  frontmatterSource?: string;
  path: string;
  kind: "metadata" | "text" | "html" | "binary" | "other";
  revision: string;
  size: number;
  synced: boolean;
  lastAccessed: number;
  onlineOnly: boolean;
  cacheExclusion?: "lru" | "quota";
  entryType?: "directory" | "file" | "symlink";
  linkTarget?: string;
  linkTargetBytes?: Uint8Array;
  hidden?: boolean;
  updatedAt?: string;
  mediaType?: string;
  textFormat?: TextFormat;
  uploadOperationId?: string;
  /** Size and modification time the server listed when this content was read; only the listing refresh sets them, so any other writer forces a reread. */
  listedAs?: { size: number; updatedAt: string };
};

type ServerMutationRequests = {
  replaceText: SaveTextRequest;
  replaceTexts: BatchSaveTextRequest;
  restoreRevision: RestoreRevisionRequest;
  repairTimestamps: TimestampRepairRequest;
  repairLinks: LinkRepairRequest;
  restoreTrash: RestoreTrashRequest;
  purgeTrash: PurgeTrashRequest;
  duplicateEntry: DuplicateEntryRequest;
  duplicateEntries: BatchDuplicateRequest;
  trashEntry: TrashEntryRequest;
  trashEntries: BatchTrashRequest;
  createFile: CreateFileRequest;
  createDirectory: CreateDirectoryRequest;
};

export type ServerMutationRequest = {
  [K in keyof ServerMutationRequests]: {
    kind: K;
    request: ServerMutationRequests[K];
    paths: string[];
  };
}[keyof ServerMutationRequests];

export type OfflineUploadRequest = PostApiV1OperationsUploadParams & {
  attachment?: true;
};
export type OfflineUploadConfirmation = {
  request: OfflineUploadRequest;
  mediaType: string;
};

export type PendingUploadFile<Bytes = ByteSnapshotRef> = {
  frontmatterSource?: string;
  path: string;
  content: Bytes;
  mediaType: string;
  textFormat?: TextFormat;
  entryType?: "directory" | "file" | "symlink";
  linkTarget?: string;
};

export type PendingUpload<Bytes = ByteSnapshotRef> = {
  actor: string;
  client: string;
  attachment?: true;
  offlineRequest?: OfflineUploadRequest;
  offlineRequestDigest?: string;
  request?:
    | ({ kind: "upload" } & Omit<
        PostApiV1OperationsUploadParams,
        "operationId" | "actor" | "client"
      >)
    | {
        kind: "batch_upload";
        parentPath: string;
        names: string[];
        exactPath?: boolean;
      };
  copy?: "single" | "batch";
  copyItems?: Array<{ sourcePath: string; destinationPath: string }>;
  started?: true;
  content: Bytes;
  mediaType: string;
  textFormat?: TextFormat;
  files?: PendingUploadFile<Bytes>[];
};

/** Byte fields hold a reference into `byteSnapshots`; `<Uint8Array>` is the same record with its bytes read. */
export type LocalPendingOperationRecord<Bytes = ByteSnapshotRef> = {
  authoredAt?: string;
  frontmatterSource?: string;
  operationId: string;
  path: string;
  baseRevision: string;
  content: string;
  createdAt: number;
  /**
   * Where this operation's change to the device's files falls among queued writes
   * and offline moves. Absent on a record stored before positions were kept, and
   * on one that does not change the device's files.
   */
  deviceWriteOrder?: number;
  autoMerge?: boolean;
  confirmationRequired?: boolean;
  serverRequest?: never;
  createFile?: { actor: string; client: string; contentOmitted?: true };
  createDirectory?: { actor: string; client: string };
  upload?: PendingUpload<Bytes>;
  trash?: {
    actor: string;
    client: string;
    batch?: true;
    started?: true;
    roots?: Array<{ path: string; baseRevision: string }>;
    items: Array<{
      path: string;
      baseRevision: string;
      pendingOperationId?: string;
      /** Published atomically with the preceding create, upload, save or move. */
      confirmed?: { revision: string; content: Bytes };
      content: Bytes;
      replica: ReplicaRecord;
    }>;
  };
  /** Frozen server revision for a save based on an offline-created file. */
  resolvedBaseRevision?: string;
  /** Draft rebased onto a preceding queued save's confirmed content. */
  resolvedContent?: string;
};

/** A queued change to the device's files as this version stores it. */
export type QueuedDeviceWrite<Bytes = ByteSnapshotRef> =
  LocalPendingOperationRecord<Bytes> & PositionedDeviceWrite;

export type ServerPendingOperationRecord = {
  operationId: string;
  createdAt: number;
  serverRequest: ServerMutationRequest;
} & Partial<
  Record<
    Exclude<
      keyof LocalPendingOperationRecord,
      "operationId" | "createdAt" | "serverRequest"
    >,
    never
  >
>;

export type PendingOperationRecord<Bytes = ByteSnapshotRef> =
  | LocalPendingOperationRecord<Bytes>
  | ServerPendingOperationRecord;

export type HydratedPendingOperation = PendingOperationRecord<Uint8Array>;

type MutationReceiptResult =
  | { result: OperationResult; rejection?: never; partial?: never }
  | {
      result?: never;
      rejection: { status: number; code: string };
      partial?: true;
    };

export type SyncOperationReceipt = {
  operationId: string;
  operationFingerprint?: string;
  /** The same identity with byte snapshots named by ID, so it still matches after they are collected. */
  referenceFingerprint?: string;
} & (
  | {
      path: string;
      revision: string;
      contentDigest?: string;
      frontmatterSource?: string;
      merged?: boolean;
      createdAt?: number;
      offlineUpload?: OfflineUploadConfirmation;
      offlineRequestDigest?: string;
      offlineConflict?: true;
      result?: OperationResult;
      attachment?: true;
      serverRequest?: never;
      retainedUpload?: never;
      rejection?: never;
      partial?: never;
    }
  | (MutationReceiptResult & {
      serverRequest: ServerMutationRequest;
      createdAt: number;
      retainedUpload?: never;
      path?: never;
      revision?: never;
      contentDigest?: never;
      merged?: never;
      attachment?: never;
    })
  | (MutationReceiptResult & {
      retainedUpload: LocalPendingOperationRecord;
      serverRequest?: never;
      path?: never;
      revision?: never;
      contentDigest?: never;
      merged?: never;
      attachment?: never;
    })
);

export type ConflictRecord<Bytes = ByteSnapshotRef> = Omit<
  LocalPendingOperationRecord<Bytes>,
  "content" | "deviceWriteOrder"
> & {
  localValue: string;
  serverValue: string;
  serverRevision: string;
  serverUpdatedAt?: string;
  serverTextFormat?: TextFormat;
  serverFrontmatterSource?: string;
  serverDeleted?: true;
  serverBytes?: Bytes;
  localBytes?: Bytes;
  serverMediaType?: string;
  serverLinkTarget?: string;
};

export type DraftMutationClaim = {
  claimId: string;
  kind: "draft";
  /** Absent only on claims written by schema versions before generations. */
  generation?: number;
  requestedPath: string;
  effectivePath: string;
  baseRevision?: string;
  moveIntentId?: string;
  errorCode?:
    | "move_reconciliation_pending"
    | "move_reconciliation_conflict"
    | "stale_mutation_path";
  payload: DraftSnapshot;
};

export type PendingMutationClaim = {
  submittedDraft?:
    | { draftId: string }
    | Pick<DraftSnapshot, "revision" | "updatedAt">;
  claimId: string;
  kind: "pending";
  requestedPath: string;
  effectivePath: string;
  baseRevision: string;
  moveIntentId?: string;
  errorCode?:
    | "move_reconciliation_pending"
    | "move_reconciliation_conflict"
    | "stale_mutation_path";
  payload: LocalPendingOperationRecord;
};

export type MutationClaim = DraftMutationClaim | PendingMutationClaim;

export type SettingRecord =
  | { key: `createdRevision:${string}`; value: string }
  | { key: "runOrigin"; value: string }
  | { key: "propertyTypes"; value: string }
  | { key: "assetDirectory"; value: string }
  | { key: "assetDirectories"; value: string }
  | { key: "autoUpdateLinks"; value: boolean }
  | { key: "treeCached"; value: boolean }
  | { key: "textWarningMiB" | "textMaxMiB"; value: number }
  | {
      key: "persistentStorage";
      value: boolean;
    }
  | {
      key: `mutationClaim:${string}`;
      value: MutationClaim;
    }
  | {
      key: `mutationClaimGeneration:${string}`;
      value: number;
    }
  | {
      key: `syncOperationOutcome:${string}`;
      value: string | SyncOperationReceipt;
    }
  | {
      key: "mutationEpoch";
      value: number;
    }
  | {
      /** The last position handed out by `nextDeviceWriteOrder`. */
      key: "deviceWriteOrder";
      value: number;
    }
  | {
      key: `documentReferences:${string}`;
      value: string;
    }
  | {
      /** Present while records of an earlier layout may still embed their bytes. */
      key: "embeddedBytesPending" | "localFilesMigrationPending";
      value: true;
    }
  | {
      /** Where this device keeps file contents. Fixed at the first start. */
      key: "fileStorage";
      value: "opfs" | "indexeddb";
    };

export type MoveRedirectMapping = {
  sourcePath: string;
  destinationPath: string;
  baseRevision: string;
};

export type MoveIntentMove = {
  sourcePath: string;
  destinationPath: string;
  baseRevision?: string;
};

export type MoveIntentRecord<Bytes = ByteSnapshotRef> = {
  operationId: string;
  actor: string;
  client: string;
  sourcePath: string;
  destinationPath: string;
  baseRevision?: string;
  moves?: MoveIntentMove[];
  confirmationId?: string;
  createdAt: number;
  /**
   * Where an offline move's change to the device's files falls among queued
   * writes and offline moves. Absent on a record stored before positions were
   * kept, and on a move the server carries out.
   */
  deviceWriteOrder?: number;
  status: "queued" | "moving" | "completed" | "conflict";
  offline?: {
    applied?: true;
    rejected?: true;
    autoUpdateLinks: boolean;
    referenceRevisions: Record<string, string>;
    previewFiles: MovePreviewResponse["files"];
    dependencies?: Array<{ operationId: string; paths: string[] }>;
    completedDependencies?: string[];
    dependenciesReady?: true;
    recovery?: {
      operationId: string;
      destinationPath: string;
      entries: Array<{
        path: string;
        entryType: "file" | "directory" | "symlink";
        content?: Bytes;
        linkTarget?: string;
      }>;
      moveOperationIds: string[];
      pendingOperationIds: string[];
      drafts: DraftSnapshot[];
      conflicts: ConflictRecord<Bytes>[];
      replicaPaths: string[];
      generation: number;
    };
    entries: Array<{
      replica: ReplicaRecord;
      destinationPath: string;
      content?: Bytes;
      rewrittenContent?: string;
    }>;
  };
  mappings: MoveRedirectMapping[];
  result?: OperationResult;
};

/** An offline move as this version stores it. */
export type OfflineMoveWrite<Bytes = ByteSnapshotRef> =
  MoveIntentRecord<Bytes> & PositionedDeviceWrite;

export function moveIntentMoves<Bytes>(
  intent: MoveIntentRecord<Bytes>,
): MoveIntentMove[] {
  return (
    intent.moves ?? [
      {
        sourcePath: intent.sourcePath,
        destinationPath: intent.destinationPath,
        baseRevision: intent.baseRevision,
      },
    ]
  );
}

export type UndoIntentRecord = {
  operationId: string;
  actor: string;
  client: string;
  targetOperationId: string;
  createdAt: number;
  paths?: string[];
};

export interface SlateDatabaseSchema extends DBSchema {
  drafts: {
    key: string;
    value: DraftSnapshot;
  };
  replica: {
    key: string;
    value: ReplicaRecord;
  };
  pendingOperations: {
    key: string;
    value: PendingOperationRecord;
    indexes: { trashActor: string };
  };
  conflicts: {
    key: string;
    value: ConflictRecord;
  };
  settings: {
    key: string;
    value: SettingRecord;
  };
  moveIntents: {
    key: string;
    value: MoveIntentRecord;
  };
  undoIntents: {
    key: string;
    value: UndoIntentRecord;
  };
  localFiles: {
    key: string;
    value: { path: string; contentId: ByteSnapshotId; replacesOpfs?: true };
    indexes: { contentId: ByteSnapshotId };
  };
  fileContents: { key: ByteSnapshotId; value: FileContentRecord };
  byteSnapshots: {
    key: ByteSnapshotId;
    value: { id: ByteSnapshotId };
  };
}

export type SlateDatabase = IDBPDatabase<SlateDatabaseSchema>;

export class DatabaseUpgradeBlockedError extends Error {
  constructor() {
    super("database_upgrade_blocked");
  }
}

/** The stored data predates the current layout and needs the exclusive local-data session to convert. */
export class DatabaseMigrationRequiredError extends Error {
  constructor() {
    super("database_migration_required");
  }
}

const DATABASE_VERSION = 9;
const EMBEDDED_BYTES_PENDING = "embeddedBytesPending";
const DATABASE_OPEN_START_TIMEOUT_MS = 2_000;
const DATABASE_DELETE_BLOCKED_TIMEOUT_MS = 2_000;
// Rejected open promises can still leave uncancellable requests in IndexedDB's queue.
const pendingRawOpenings = new Map<string, Set<Promise<SlateDatabase>>>();

type UpgradeTransaction = IDBPTransaction<
  SlateDatabaseSchema,
  StoreNames<SlateDatabaseSchema>[],
  "versionchange"
>;

type StoredBytes = Uint8Array | ByteSnapshotRef;

/** A readwrite transaction that reaches the disk before it completes, where the browser can promise that. */
export function durableTransaction<
  Stores extends ArrayLike<StoreNames<SlateDatabaseSchema>>,
>(
  database: SlateDatabase,
  stores: Stores,
): IDBPTransaction<SlateDatabaseSchema, Stores, "readwrite"> {
  try {
    return database.transaction(stores, "readwrite", { durability: "strict" });
  } catch {
    return database.transaction(stores, "readwrite");
  }
}

/**
 * Moves byte arrays that earlier versions embedded in records into `fileContents`.
 * Equal bytes get one snapshot, so records that earlier compared equal by content
 * (a claim and the pending operation it became) still compare equal by reference.
 * Version 7 UUID snapshots stay readable until all of their owners have moved.
 *
 * Each transaction stores one byte sequence. A browser keeps every large value of
 * a transaction in memory until it commits, and Chromium refuses more than 500 MiB
 * of them until it has finished starting. A record is rewritten only after all its
 * bytes are stored, so a run that stops partway leaves every record readable and
 * the next run continues it.
 */
async function moveEmbeddedBytes(
  database: SlateDatabase,
  signal?: AbortSignal,
): Promise<void> {
  const legacyIds = (await database.getAllKeys("byteSnapshots")).filter(
    (id) => !/^[0-9a-f]{64}$/.test(id),
  );
  const convertedIds = new Map<ByteSnapshotId, ByteSnapshotRef>();
  const write = async (
    store: StoreNames<SlateDatabaseSchema>,
    method: "add" | "put",
    value: unknown,
  ) => {
    signal?.throwIfAborted();
    const transaction = durableTransaction(database, [store]);
    void transaction.done.catch(() => undefined);
    await transaction.objectStore(store)[method](value as never);
    await transaction.done;
  };
  const snapshotFor = async (value: StoredBytes): Promise<ByteSnapshotRef> => {
    let bytes: Uint8Array;
    if (isByteSnapshotRef(value)) {
      if (/^[0-9a-f]{64}$/.test(value.byteSnapshotId)) return value;
      const converted = convertedIds.get(value.byteSnapshotId);
      if (converted) return converted;
      const snapshot = await database.get("fileContents", value.byteSnapshotId);
      if (!snapshot) throw new ByteSnapshotMissingError();
      bytes = await readStoredBytes(snapshot.bytes);
    } else bytes = value;
    const byteSnapshotId = (await sha256Digest(bytes)) as ByteSnapshotId;
    signal?.throwIfAborted();
    await commitAtomically(
      durableTransaction(database, ["byteSnapshots", "fileContents"]),
      async (tx) => {
        if (
          (await tx.objectStore("fileContents").getKey(byteSnapshotId)) ===
          undefined
        )
          await tx
            .objectStore("fileContents")
            .add({ id: byteSnapshotId, bytes });
        await tx.objectStore("byteSnapshots").put({ id: byteSnapshotId });
      },
    );
    const ref = { byteSnapshotId, byteLength: bytes.byteLength };
    if (isByteSnapshotRef(value)) convertedIds.set(value.byteSnapshotId, ref);
    return ref;
  };
  const referenceInline = async <Row>(
    row: Row,
    mapBytes: (row: Row, map: (bytes: StoredBytes) => StoredBytes) => unknown,
  ): Promise<unknown> => {
    const inputs = new Set<StoredBytes>();
    mapBytes(row, (value) => {
      if (
        !isByteSnapshotRef(value) ||
        !/^[0-9a-f]{64}$/.test(value.byteSnapshotId)
      )
        inputs.add(value);
      return value;
    });
    if (!inputs.size) return undefined;
    const refs = new Map<StoredBytes, ByteSnapshotRef>();
    for (const value of inputs) refs.set(value, await snapshotFor(value));
    return mapBytes(row, (value) => refs.get(value) ?? value);
  };
  const rewrite = async (
    store: Exclude<StoreNames<SlateDatabaseSchema>, "byteSnapshots">,
    convert: (value: unknown) => Promise<unknown>,
    range?: IDBKeyRange,
  ) => {
    for (const key of await database.getAllKeys(store, range)) {
      const converted = await convert(await database.get(store, key));
      if (converted !== undefined) await write(store, "put", converted);
    }
  };
  await rewrite("pendingOperations", (value) =>
    referenceInline(
      value as PendingOperationRecord<StoredBytes>,
      mapPendingBytes,
    ),
  );
  await rewrite("conflicts", (value) =>
    referenceInline(value as ConflictRecord<StoredBytes>, mapConflictBytes),
  );
  await rewrite("moveIntents", (value) =>
    referenceInline(value as MoveIntentRecord<StoredBytes>, mapMoveIntentBytes),
  );
  await rewrite(
    "settings",
    async (value) => {
      const record = value as {
        key: string;
        value: { kind?: unknown; payload?: unknown };
      };
      if (
        typeof record.value !== "object" ||
        record.value === null ||
        record.value.kind !== "pending"
      )
        return undefined;
      const payload = await referenceInline(
        record.value.payload as LocalPendingOperationRecord<StoredBytes>,
        mapOperationBytes,
      );
      return payload === undefined
        ? undefined
        : { ...record, value: { ...record.value, payload } };
    },
    IDBKeyRange.bound("mutationClaim:", "mutationClaim:\uffff"),
  );
  await rewrite(
    "settings",
    async (value) => {
      const record = value as {
        key: string;
        value: { retainedUpload?: unknown };
      };
      if (
        typeof record.value !== "object" ||
        record.value === null ||
        !record.value.retainedUpload
      )
        return undefined;
      const retainedUpload = await referenceInline(
        record.value.retainedUpload as LocalPendingOperationRecord<StoredBytes>,
        mapOperationBytes,
      );
      return retainedUpload === undefined
        ? undefined
        : { ...record, value: { ...record.value, retainedUpload } };
    },
    IDBKeyRange.bound("syncOperationOutcome:", "syncOperationOutcome:\uffff"),
  );
  signal?.throwIfAborted();
  const gc = durableTransaction(database, ["byteSnapshots", "fileContents"]);
  for (const id of legacyIds) {
    await gc.objectStore("byteSnapshots").delete(id);
    await gc.objectStore("fileContents").delete(id);
  }
  await gc.done;
}

function openSlateDatabaseVersion(
  name: string,
  options: { signal?: AbortSignal; migrate?: boolean } = {},
): Promise<SlateDatabase> {
  const { signal } = options;
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (pendingRawOpenings.get(name)?.size)
    return Promise.reject(new DatabaseUpgradeBlockedError());
  let cancelled = false;
  let rawSettled = false;
  let cancellation: unknown;
  let upgradeFailure: unknown;
  let upgradeTransaction: UpgradeTransaction | undefined;
  let rejectInterrupted!: (error: unknown) => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectInterrupted = reject;
  });
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  const rememberOpening = () => {
    const pending = pendingRawOpenings.get(name) ?? new Set();
    pending.add(opening);
    pendingRawOpenings.set(name, pending);
  };
  const abortUpgrade = () => {
    try {
      upgradeTransaction?.abort();
    } catch (error) {
      if (
        !(error instanceof DOMException) ||
        error.name !== "InvalidStateError"
      )
        upgradeFailure ??= error;
    }
  };
  const interrupt = (reason: unknown) => {
    if (rawSettled) return;
    clearTimeout(startTimer);
    cancelled = true;
    cancellation = reason;
    rememberOpening();
    if (!upgradeTransaction) rejectInterrupted(cancellation);
    else abortUpgrade();
  };
  const cancel = () => interrupt(signal?.reason);
  const opening = openDB<SlateDatabaseSchema>(name, DATABASE_VERSION, {
    upgrade(database, oldVersion, _newVersion, transaction) {
      clearTimeout(startTimer);
      upgradeTransaction = transaction;
      void transaction.done.catch(() => undefined);
      if (cancelled || signal?.aborted) {
        transaction.abort();
        return;
      }
      if (oldVersion > 0 && !options.migrate) {
        upgradeFailure = new DatabaseMigrationRequiredError();
        transaction.abort();
        return;
      }
      try {
        if (oldVersion < 1) {
          database.createObjectStore("drafts", { keyPath: "path" });
        }
        if (oldVersion < 2) {
          database.createObjectStore("replica", { keyPath: "path" });
          database.createObjectStore("pendingOperations", {
            keyPath: "operationId",
          });
          database.createObjectStore("conflicts", { keyPath: "operationId" });
          database.createObjectStore("settings", { keyPath: "key" });
        }
        if (oldVersion < 3) {
          database.createObjectStore("moveIntents", { keyPath: "operationId" });
        }
        if (oldVersion < 4) {
          database.createObjectStore("undoIntents", { keyPath: "operationId" });
        }
        if (oldVersion < 6) {
          transaction
            .objectStore("pendingOperations")
            .createIndex("trashActor", "trash.actor", { unique: false });
        }
        if (oldVersion < 9) {
          database
            .createObjectStore("localFiles", { keyPath: "path" })
            .createIndex("contentId", "contentId");
          if (oldVersion >= 7)
            unwrap(transaction.objectStore("byteSnapshots")).name =
              "fileContents";
          else database.createObjectStore("fileContents", { keyPath: "id" });
          const snapshots = database.createObjectStore("byteSnapshots", {
            keyPath: "id",
          });
          if (oldVersion >= 7)
            transaction
              .objectStore("fileContents")
              .getAllKeys()
              .then((ids) =>
                Promise.all(ids.map((id) => snapshots.add({ id }))),
              )
              .catch((error: unknown) => {
                upgradeFailure ??= error;
                abortUpgrade();
              });
          if (oldVersion > 0)
            transaction
              .objectStore("settings")
              .put({ key: "localFilesMigrationPending", value: true })
              .catch((error: unknown) => {
                upgradeFailure ??= error;
                abortUpgrade();
              });
        }
      } catch (error) {
        upgradeFailure = error;
        transaction.abort();
        return;
      }
      // Records of an earlier layout embed their bytes until `upgradeSlateDatabase` moves them.
      if (oldVersion > 0 && oldVersion < 8)
        transaction
          .objectStore("settings")
          .put({ key: EMBEDDED_BYTES_PENDING, value: true })
          .catch((error: unknown) => {
            upgradeFailure ??= error;
            abortUpgrade();
          });
    },
    blocked() {
      interrupt(new DatabaseUpgradeBlockedError());
    },
    blocking(_currentVersion, _blockedVersion, event) {
      (event.target as IDBDatabase | null)?.close();
    },
  });
  startTimer = setTimeout(
    () => interrupt(new Error("database_open_start_timeout")),
    DATABASE_OPEN_START_TIMEOUT_MS,
  );
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  const settled = opening.then(
    (database) => {
      clearTimeout(startTimer);
      if (cancelled) {
        database.close();
        throw cancellation;
      }
      return database;
    },
    async (error) => {
      clearTimeout(startTimer);
      await upgradeTransaction?.done.catch(() => undefined);
      throw (
        cancellation ?? upgradeFailure ?? upgradeTransaction?.error ?? error
      );
    },
  );
  const forgetOpening = () => {
    rawSettled = true;
    const pending = pendingRawOpenings.get(name);
    if (
      pending?.delete(opening) &&
      pending.size === 0 &&
      pendingRawOpenings.get(name) === pending
    )
      pendingRawOpenings.delete(name);
  };
  void opening.then(forgetOpening, forgetOpening);
  return Promise.race([settled, interrupted]).finally(() => {
    clearTimeout(startTimer);
    signal?.removeEventListener("abort", cancel);
  });
}

/** The stored version without requesting a newer one; 0 when nothing is stored. */
function storedDatabaseVersion(name: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onupgradeneeded = () => {
      request.transaction?.abort();
    };
    request.onsuccess = () => {
      const { version } = request.result;
      request.result.close();
      resolve(version);
    };
    request.onerror = (event) => {
      if (request.error?.name !== "AbortError") {
        reject(request.error);
        return;
      }
      event.preventDefault();
      resolve(0);
    };
  });
}

/**
 * Opens the current layout. Data written by an earlier layout needs
 * `upgradeSlateDatabase` first; this does not request the new version then,
 * because that would close the connection of a tab still running it.
 */
export async function openSlateDatabase(
  name = "slate",
): Promise<SlateDatabase> {
  if (pendingRawOpenings.get(name)?.size)
    throw new DatabaseUpgradeBlockedError();
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  // The probe waits behind a version change another connection blocks.
  const stored = await Promise.race([
    storedDatabaseVersion(name),
    new Promise<never>((_resolve, reject) => {
      startTimer = setTimeout(
        () => reject(new DatabaseUpgradeBlockedError()),
        DATABASE_OPEN_START_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(startTimer));
  if (stored > 0 && stored < DATABASE_VERSION)
    throw new DatabaseMigrationRequiredError();
  const database = await openSlateDatabaseVersion(name);
  // An interrupted conversion leaves records that embed their bytes, which only
  // `upgradeSlateDatabase` reads.
  try {
    const [embedded, legacyFiles] = await Promise.all([
      database.get("settings", EMBEDDED_BYTES_PENDING),
      database.get("settings", "localFilesMigrationPending"),
    ]);
    if (embedded || legacyFiles) throw new DatabaseMigrationRequiredError();
    await prepareFileContentFormat(unwrap(database));
  } catch (error) {
    database.close();
    throw error;
  }
  return database;
}

interface LegacyVaultSchema extends DBSchema {
  files: { key: string; value: { path: string; content: Uint8Array } };
}

async function moveLegacyVaultFiles(
  database: SlateDatabase,
  signal?: AbortSignal,
) {
  const name = "slate-local-vault";
  if (!(await storedDatabaseVersion(name))) return;
  const legacy = await openDB<LegacyVaultSchema>(name, 1);
  try {
    for (const path of await legacy.getAllKeys("files")) {
      signal?.throwIfAborted();
      if ((await database.getKey("localFiles", path)) === undefined) {
        const row = await legacy.get("files", path);
        if (!row) continue;
        const id = (await sha256Digest(row.content)) as ByteSnapshotId;
        signal?.throwIfAborted();
        const tx = durableTransaction(database, [
          "localFiles",
          "fileContents",
          "settings",
        ]);
        const migrated = await commitAtomically(tx, async (tx) => {
          if (
            !(await tx
              .objectStore("settings")
              .get("localFilesMigrationPending"))
          )
            return false;
          const files = tx.objectStore("localFiles");
          if ((await files.getKey(path)) === undefined) {
            await ensureFileContent(tx, id, row.content);
            await files.add({ path, contentId: id });
          }
          return true;
        });
        if (!migrated) return;
      }
      signal?.throwIfAborted();
      await legacy.delete("files", path);
    }
  } finally {
    legacy.close();
  }
}

// The caller holds the exclusive local-data session lock until this settles.
export async function upgradeSlateDatabase(
  name = "slate",
  signal?: AbortSignal,
): Promise<void> {
  const database = await openSlateDatabaseVersion(name, {
    migrate: true,
    signal,
  });
  try {
    await prepareFileContentFormat(unwrap(database));
    if (await database.get("settings", EMBEDDED_BYTES_PENDING)) {
      await moveEmbeddedBytes(database, signal);
      await database.delete("settings", EMBEDDED_BYTES_PENDING);
    }
    if (await database.get("settings", "localFilesMigrationPending")) {
      await moveLegacyVaultFiles(database, signal);
      await database.delete("settings", "localFilesMigrationPending");
    }
  } finally {
    database.close();
  }
}

export async function readPendingTrashOperations(
  database: SlateDatabase,
): Promise<LocalPendingOperationRecord[]> {
  const transaction = database.transaction("pendingOperations", "readonly");
  const store = transaction.store;
  const operations = await (store.indexNames.contains("trashActor")
    ? store.index("trashActor").getAll()
    : store.getAll());
  await transaction.done;
  return operations.filter(
    (operation): operation is LocalPendingOperationRecord =>
      Boolean(operation.trash),
  );
}

export async function deleteSlateDatabase(name = "slate"): Promise<void> {
  let blockedTimer: ReturnType<typeof setTimeout> | undefined;
  await new Promise<void>((resolve, reject) => {
    void deleteDB(name, {
      blocked() {
        // WebKit also reports a connection that has not finished closing.
        blockedTimer = setTimeout(
          () => reject(new Error("local_database_delete_blocked")),
          DATABASE_DELETE_BLOCKED_TIMEOUT_MS,
        );
      },
    }).then(resolve, reject);
  }).finally(() => clearTimeout(blockedTimer));
}

export async function writeDraft(
  database: SlateDatabase,
  snapshot: DraftSnapshot,
): Promise<void> {
  const transaction = durableTransaction(database, ["drafts"] as const);
  await transaction.store.put(snapshot);
  await transaction.done;
}
