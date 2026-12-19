import type { IDBPObjectStore, IDBPTransaction, StoreNames } from "idb";
import {
  decodeTextToUtf8,
  type TextFormat,
} from "../../../../shared/text-codec";
import { hashByteCopy, readHashedUpload } from "../ui/browser-crypto";
import { readStoredBytes, rememberSnapshotBlob, snapshotBlob } from "./bytes";
import type {
  ConflictRecord,
  LocalPendingOperationRecord,
  MoveIntentRecord,
  PendingOperationRecord,
  PendingUpload,
  SlateDatabase,
  SlateDatabaseSchema,
} from "./database";
import {
  ByteSnapshotMissingError,
  deleteUnownedFileContent,
  ensureFileContent,
  type FileContentId,
} from "./file-contents";
import type { LocalVault } from "./local-vault";

export type ByteSnapshotId = FileContentId;

/** Identifies the immutable file content held for a pending operation or recovery. */
export type ByteSnapshotRef = {
  readonly byteSnapshotId: ByteSnapshotId;
  readonly byteLength: number;
};

/** Stores whose rows may hold a `ByteSnapshotRef`; collection reads exactly these. */
export type ByteSnapshotOwnerStore =
  | "pendingOperations"
  | "conflicts"
  | "settings"
  | "moveIntents";

type HoldsByteSnapshotRef<T> = T extends ByteSnapshotRef
  ? true
  : T extends Uint8Array | Blob | string | number | boolean | null | undefined
    ? false
    : T extends ReadonlyArray<infer Item>
      ? HoldsByteSnapshotRef<Item>
      : T extends object
        ? true extends { [K in keyof T]-?: HoldsByteSnapshotRef<T[K]> }[keyof T]
          ? true
          : false
        : false;

type StoresHoldingRefsOutsideOwners = {
  [Store in Exclude<
    StoreNames<SlateDatabaseSchema>,
    ByteSnapshotOwnerStore | "byteSnapshots"
  >]: HoldsByteSnapshotRef<SlateDatabaseSchema[Store]["value"]> extends true
    ? Store
    : never;
}[Exclude<
  StoreNames<SlateDatabaseSchema>,
  ByteSnapshotOwnerStore | "byteSnapshots"
>];

// A store that holds references without being collected would lose bytes it still points at.
const everyReferencingStoreIsCollected: [
  StoresHoldingRefsOutsideOwners,
] extends [never]
  ? true
  : StoresHoldingRefsOutsideOwners = true;
void everyReferencingStoreIsCollected;

export { ByteSnapshotMissingError };

export function isByteSnapshotRef(value: unknown): value is ByteSnapshotRef {
  return (
    typeof value === "object" &&
    value !== null &&
    !ArrayBuffer.isView(value) &&
    "byteSnapshotId" in value &&
    typeof value.byteSnapshotId === "string" &&
    "byteLength" in value &&
    typeof value.byteLength === "number"
  );
}

/** Snapshots are never rewritten, so equal IDs mean equal bytes. */
export function isSameSnapshot(
  left: ByteSnapshotRef,
  right: ByteSnapshotRef,
): boolean {
  return left.byteSnapshotId === right.byteSnapshotId;
}

export function mapUploadBytes<From, To>(
  upload: PendingUpload<From>,
  map: (bytes: From) => To,
): PendingUpload<To> {
  const { content, files, ...rest } = upload;
  return {
    ...rest,
    content: map(content),
    ...(files
      ? {
          files: files.map((file) => ({ ...file, content: map(file.content) })),
        }
      : {}),
  };
}

type PendingTrash<Bytes> = NonNullable<
  LocalPendingOperationRecord<Bytes>["trash"]
>;

export function mapTrashBytes<From, To>(
  trash: PendingTrash<From>,
  map: (bytes: From) => To,
): PendingTrash<To> {
  return {
    ...trash,
    items: trash.items.map(({ content, confirmed, ...item }) => ({
      ...item,
      content: map(content),
      ...(confirmed
        ? {
            confirmed: {
              revision: confirmed.revision,
              content: map(confirmed.content),
            },
          }
        : {}),
    })),
  };
}

export function mapOperationBytes<From, To>(
  operation: LocalPendingOperationRecord<From>,
  map: (bytes: From) => To,
): LocalPendingOperationRecord<To> {
  const { upload, trash, ...rest } = operation;
  return {
    ...rest,
    ...(upload ? { upload: mapUploadBytes(upload, map) } : {}),
    ...(trash ? { trash: mapTrashBytes(trash, map) } : {}),
  };
}

export function mapPendingBytes<From, To>(
  operation: PendingOperationRecord<From>,
  map: (bytes: From) => To,
): PendingOperationRecord<To> {
  return operation.serverRequest
    ? operation
    : mapOperationBytes(operation, map);
}

export function mapConflictBytes<From, To>(
  conflict: ConflictRecord<From>,
  map: (bytes: From) => To,
): ConflictRecord<To> {
  const { upload, trash, serverBytes, localBytes, ...rest } = conflict;
  return {
    ...rest,
    ...(upload ? { upload: mapUploadBytes(upload, map) } : {}),
    ...(trash ? { trash: mapTrashBytes(trash, map) } : {}),
    ...(serverBytes !== undefined ? { serverBytes: map(serverBytes) } : {}),
    ...(localBytes !== undefined ? { localBytes: map(localBytes) } : {}),
  };
}

export function mapMoveIntentBytes<From, To>(
  intent: MoveIntentRecord<From>,
  map: (bytes: From) => To,
): MoveIntentRecord<To> {
  const { offline, ...rest } = intent;
  if (!offline) return rest;
  const { entries, recovery, ...offlineRest } = offline;
  return {
    ...rest,
    offline: {
      ...offlineRest,
      entries: entries.map(({ content, ...entry }) => ({
        ...entry,
        ...(content !== undefined ? { content: map(content) } : {}),
      })),
      ...(recovery
        ? {
            recovery: {
              ...recovery,
              entries: recovery.entries.map(({ content, ...entry }) => ({
                ...entry,
                ...(content !== undefined ? { content: map(content) } : {}),
              })),
              conflicts: recovery.conflicts.map((conflict) =>
                mapConflictBytes(conflict, map),
              ),
            },
          }
        : {}),
    },
  };
}

/** The bytes the device keeps for an uploaded file: text as UTF-8 without a BOM, anything else as uploaded. */
export function uploadDeviceBytes(file: {
  content: Uint8Array;
  textFormat?: TextFormat;
}): Uint8Array {
  return file.textFormat
    ? decodeTextToUtf8(file.content, file.textFormat.encoding).bytes
    : file.content;
}

function refsOf(
  visit: (collect: (ref: ByteSnapshotRef) => ByteSnapshotRef) => void,
): ByteSnapshotRef[] {
  const refs: ByteSnapshotRef[] = [];
  visit((ref) => {
    refs.push(ref);
    return ref;
  });
  return refs;
}

export function pendingByteSnapshotRefs(
  operation: PendingOperationRecord,
): ByteSnapshotRef[] {
  return refsOf((collect) => mapPendingBytes(operation, collect));
}

export function conflictByteSnapshotRefs(
  conflict: ConflictRecord,
): ByteSnapshotRef[] {
  return refsOf((collect) => mapConflictBytes(conflict, collect));
}

declare const atomicWriteBrand: unique symbol;

/** A readwrite transaction from `writeAtomically`; only such a transaction can add snapshots. */
export type AtomicWriteTransaction<
  Stores extends ArrayLike<StoreNames<SlateDatabaseSchema>> = ArrayLike<
    StoreNames<SlateDatabaseSchema>
  >,
> = IDBPTransaction<SlateDatabaseSchema, Stores, "readwrite"> & {
  readonly [atomicWriteBrand]: true;
};

/**
 * Runs `write` in one readwrite transaction and aborts it when `write` throws.
 * IndexedDB commits every request issued before the throw otherwise, which can
 * delete or repoint an owner without the snapshot it now refers to.
 */
export async function writeAtomically<
  Stores extends ArrayLike<StoreNames<SlateDatabaseSchema>>,
  T,
>(
  database: SlateDatabase,
  stores: Stores,
  write: (transaction: AtomicWriteTransaction<Stores>) => Promise<T>,
): Promise<T> {
  return commitAtomically(database.transaction(stores, "readwrite"), write);
}

export async function commitAtomically<
  Stores extends ArrayLike<StoreNames<SlateDatabaseSchema>>,
  T,
>(
  tx: IDBPTransaction<SlateDatabaseSchema, Stores, "readwrite">,
  write: (transaction: AtomicWriteTransaction<Stores>) => Promise<T>,
): Promise<T> {
  const transaction = tx as AtomicWriteTransaction<Stores>;
  try {
    const result = await write(transaction);
    await transaction.done;
    return result;
  } catch (error) {
    void transaction.done.catch(() => undefined);
    try {
      transaction.abort();
    } catch {
      // The transaction already finished or aborted.
    }
    throw error;
  }
}

type SnapshotSource = Uint8Array | ByteSnapshotRef;

/** Holds the bytes for one write until their owner and any missing snapshots commit together. */
export class ByteSnapshotCapture {
  readonly #refs = new Map<Uint8Array, ByteSnapshotRef>();
  readonly #bytes = new Map<ByteSnapshotId, Uint8Array>();
  readonly #needed = new Set<ByteSnapshotId>();

  constructor(stored?: ReadonlyMap<ByteSnapshotId, Uint8Array>) {
    for (const [byteSnapshotId, bytes] of stored ?? []) {
      this.#refs.set(bytes, { byteSnapshotId, byteLength: bytes.byteLength });
      this.#bytes.set(byteSnapshotId, bytes);
    }
  }

  async readFiles(
    files: readonly Blob[],
    prepareBody?: boolean,
  ): Promise<Uint8Array[]> {
    const upload = await readHashedUpload(files, prepareBody);
    return upload.map(({ bytes, digest, body }) => {
      const byteSnapshotId = digest as ByteSnapshotId;
      if (body) rememberSnapshotBlob(bytes, body, digest);
      this.#refs.set(bytes, { byteSnapshotId, byteLength: bytes.byteLength });
      this.#bytes.set(byteSnapshotId, bytes);
      return bytes;
    });
  }

  async readVaultFile(
    vault: LocalVault,
    path: string,
  ): Promise<Uint8Array | undefined> {
    if (!vault.readContent) return vault.read(path);
    const file = await vault.readContent(path);
    if (!file) return undefined;
    const bytes = await readStoredBytes(file.bytes);
    this.#refs.set(bytes, {
      byteSnapshotId: file.id,
      byteLength: bytes.byteLength,
    });
    this.#bytes.set(file.id, bytes);
    if (file.bytes instanceof Blob)
      rememberSnapshotBlob(bytes, file.bytes, file.id);
    return bytes;
  }

  async capture(value: SnapshotSource): Promise<ByteSnapshotRef> {
    if (isByteSnapshotRef(value)) {
      this.#needed.add(value.byteSnapshotId);
      return value;
    }
    let ref = this.#refs.get(value);
    if (!ref) {
      const { digest, bytes } = await hashByteCopy(value);
      ref = {
        byteSnapshotId: digest as ByteSnapshotId,
        byteLength: bytes.byteLength,
      };
      this.#refs.set(value, ref);
      this.#refs.set(bytes, ref);
      this.#bytes.set(ref.byteSnapshotId, bytes);
    }
    this.#needed.add(ref.byteSnapshotId);
    return ref;
  }

  async prepare(
    visit: (collect: (value: SnapshotSource) => void) => unknown,
  ): Promise<void> {
    const values = new Set<SnapshotSource>();
    visit((value) => values.add(value));
    for (const value of values) await this.capture(value);
  }

  readonly ref = (value: SnapshotSource): ByteSnapshotRef => {
    if (isByteSnapshotRef(value)) return value;
    const ref = this.#refs.get(value);
    if (!ref) throw new Error("snapshot_not_prepared");
    return ref;
  };

  async operation(value: LocalPendingOperationRecord<SnapshotSource>) {
    await this.prepare((collect) => mapOperationBytes(value, collect));
    return mapOperationBytes(value, this.ref);
  }

  async conflict(value: ConflictRecord<SnapshotSource>) {
    await this.prepare((collect) => mapConflictBytes(value, collect));
    return mapConflictBytes(value, this.ref);
  }

  get bytes(): ReadonlyMap<ByteSnapshotId, Uint8Array> {
    return this.#bytes;
  }

  get touchesSnapshots(): boolean {
    return this.#needed.size > 0;
  }

  contentIdFor(bytes: Uint8Array): ByteSnapshotId | undefined {
    return this.#refs.get(bytes)?.byteSnapshotId;
  }

  async addTo(transaction: AtomicWriteTransaction): Promise<void> {
    for (const id of this.#needed) {
      const bytes = this.#bytes.get(id);
      await ensureFileContent(
        transaction,
        id,
        bytes,
        bytes && snapshotBlob(bytes, id),
      );
      await transaction.objectStore("byteSnapshots").put({ id });
    }
  }
}

type SnapshotReader = Pick<
  IDBPObjectStore<
    SlateDatabaseSchema,
    ArrayLike<StoreNames<SlateDatabaseSchema>>,
    "fileContents",
    "readonly" | "readwrite"
  >,
  "get"
>;

/** Reads the bytes behind `refs`; a missing snapshot means its owner was removed meanwhile. */
export async function readByteSnapshots(
  store: SnapshotReader,
  refs: Iterable<ByteSnapshotRef>,
  known: ReadonlyMap<ByteSnapshotId, Uint8Array> = new Map(),
): Promise<Map<ByteSnapshotId, Uint8Array>> {
  const ids = [...new Set(Array.from(refs, (ref) => ref.byteSnapshotId))];
  const results = await Promise.all(
    ids.map(async (id) => {
      const value = known.get(id) ?? (await store.get(id))?.bytes;
      if (!value) throw new ByteSnapshotMissingError();
      return [id, await readStoredBytes(value)] as const;
    }),
  );
  return new Map(results);
}

export function hydrateBytes(
  bytes: ReadonlyMap<ByteSnapshotId, Uint8Array>,
): (ref: ByteSnapshotRef) => Uint8Array {
  return (ref) => {
    const value = bytes.get(ref.byteSnapshotId);
    if (!value) throw new ByteSnapshotMissingError();
    return value;
  };
}

export async function hydratePendingOperation(
  store: SnapshotReader,
  operation: PendingOperationRecord,
  known?: ReadonlyMap<ByteSnapshotId, Uint8Array>,
): Promise<PendingOperationRecord<Uint8Array>> {
  const bytes = await readByteSnapshots(
    store,
    pendingByteSnapshotRefs(operation),
    known,
  );
  return mapPendingBytes(operation, hydrateBytes(bytes));
}

export async function hydrateConflict(
  store: SnapshotReader,
  conflict: ConflictRecord,
): Promise<ConflictRecord<Uint8Array>> {
  const bytes = await readByteSnapshots(
    store,
    conflictByteSnapshotRefs(conflict),
  );
  return mapConflictBytes(conflict, hydrateBytes(bytes));
}

export async function putPendingOperation(
  database: SlateDatabase,
  operation: PendingOperationRecord<SnapshotSource>,
  capture = new ByteSnapshotCapture(),
): Promise<PendingOperationRecord> {
  const stored = operation.serverRequest
    ? operation
    : await capture.operation(operation);
  await writeAtomically(
    database,
    ["pendingOperations", "byteSnapshots", "fileContents"],
    async (transaction) => {
      await capture.addTo(transaction);
      await transaction.objectStore("pendingOperations").put(stored);
    },
  );
  return stored;
}

export async function putConflict(
  database: SlateDatabase,
  conflict: ConflictRecord<SnapshotSource>,
): Promise<ConflictRecord> {
  const capture = new ByteSnapshotCapture();
  const stored = await capture.conflict(conflict);
  await writeAtomically(
    database,
    ["conflicts", "byteSnapshots", "fileContents"],
    async (transaction) => {
      await capture.addTo(transaction);
      await transaction.objectStore("conflicts").put(stored);
    },
  );
  return stored;
}

export async function putMoveIntent(
  database: SlateDatabase,
  intent: MoveIntentRecord<SnapshotSource>,
  capture = new ByteSnapshotCapture(),
): Promise<MoveIntentRecord> {
  await capture.prepare((collect) => mapMoveIntentBytes(intent, collect));
  const stored = mapMoveIntentBytes(intent, capture.ref);
  await writeAtomically(
    database,
    ["moveIntents", "byteSnapshots", "fileContents"],
    async (transaction) => {
      await capture.addTo(transaction);
      await transaction.objectStore("moveIntents").put(stored);
    },
  );
  return stored;
}

export async function readByteSnapshot(
  database: SlateDatabase,
  ref: ByteSnapshotRef,
): Promise<Uint8Array | undefined> {
  const tx = database.transaction(["byteSnapshots", "fileContents"]);
  if (
    (await tx.objectStore("byteSnapshots").getKey(ref.byteSnapshotId)) ===
    undefined
  )
    return undefined;
  const content = await tx.objectStore("fileContents").get(ref.byteSnapshotId);
  return content && readStoredBytes(content.bytes);
}

type OwnerTransaction = IDBPTransaction<
  SlateDatabaseSchema,
  ArrayLike<StoreNames<SlateDatabaseSchema>>,
  "readwrite" | "versionchange"
>;

function claimRange(prefix: string): IDBKeyRange {
  return IDBKeyRange.bound(prefix, `${prefix}\uffff`);
}

async function referencedByteSnapshots(
  transaction: OwnerTransaction,
): Promise<Set<ByteSnapshotId>> {
  const referenced = new Set<ByteSnapshotId>();
  const keep = (ref: ByteSnapshotRef) => {
    if (isByteSnapshotRef(ref)) referenced.add(ref.byteSnapshotId);
    return ref;
  };
  for (const operation of await transaction
    .objectStore("pendingOperations")
    .getAll())
    mapPendingBytes(operation, keep);
  for (const conflict of await transaction.objectStore("conflicts").getAll())
    mapConflictBytes(conflict, keep);
  for (const intent of await transaction.objectStore("moveIntents").getAll())
    mapMoveIntentBytes(intent, keep);
  const settings = transaction.objectStore("settings");
  for (const record of await settings.getAll(claimRange("mutationClaim:")))
    if (
      typeof record.value === "object" &&
      "kind" in record.value &&
      record.value.kind === "pending"
    )
      mapOperationBytes(record.value.payload, keep);
  for (const record of await settings.getAll(
    claimRange("syncOperationOutcome:"),
  ))
    if (
      typeof record.value === "object" &&
      "retainedUpload" in record.value &&
      record.value.retainedUpload
    )
      mapOperationBytes(record.value.retainedUpload, keep);
  return referenced;
}

/**
 * Deletes snapshots no owner row refers to. Run it inside one transaction over
 * `byteSnapshots` and every owner store, under the mutation gate, so a reference
 * written elsewhere cannot appear between the scan and the delete.
 */
export async function collectUnreferencedByteSnapshots(
  transaction: OwnerTransaction,
  candidates?: Iterable<ByteSnapshotId>,
): Promise<void> {
  const snapshots = transaction.objectStore("byteSnapshots");
  const keys = candidates ? [...candidates] : await snapshots.getAllKeys();
  if (keys.length === 0) return;
  const referenced = await referencedByteSnapshots(transaction);
  for (const key of keys) {
    if (referenced.has(key)) continue;
    await snapshots.delete(key);
    await deleteUnownedFileContent(transaction, key);
  }
}

export const byteSnapshotOwnerStores = [
  "byteSnapshots",
  "fileContents",
  "localFiles",
  "pendingOperations",
  "conflicts",
  "settings",
  "moveIntents",
] as const satisfies ReadonlyArray<
  ByteSnapshotOwnerStore | "byteSnapshots" | "fileContents" | "localFiles"
>;

export async function collectUnreferencedByteSnapshotsIn(
  database: SlateDatabase,
): Promise<void> {
  const transaction = database.transaction(
    [...byteSnapshotOwnerStores],
    "readwrite",
  );
  await collectUnreferencedByteSnapshots(transaction);
  await transaction.done;
}
