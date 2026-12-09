import type { IDBPObjectStore, IDBPTransaction, StoreNames } from "idb";
import { operationId } from "../ui/browser-crypto";
import type {
  ConflictRecord,
  LocalPendingOperationRecord,
  MoveIntentRecord,
  PendingOperationRecord,
  PendingUpload,
  SlateDatabase,
  SlateDatabaseSchema,
} from "./database";

declare const byteSnapshotIdBrand: unique symbol;
export type ByteSnapshotId = string & { readonly [byteSnapshotIdBrand]: true };

/** Points at one immutable byte sequence in `byteSnapshots`. */
export type ByteSnapshotRef = {
  readonly byteSnapshotId: ByteSnapshotId;
  readonly byteLength: number;
};

/** The bytes a device-local record keeps for later sending or recovery; written once, never replaced. */
export type ByteSnapshotRecord = {
  readonly id: ByteSnapshotId;
  readonly bytes: Uint8Array;
};

/** Stores whose rows may hold a `ByteSnapshotRef`; collection reads exactly these. */
export type ByteSnapshotOwnerStore =
  | "pendingOperations"
  | "conflicts"
  | "settings"
  | "moveIntents";

type HoldsByteSnapshotRef<T> = T extends ByteSnapshotRef
  ? true
  : T extends Uint8Array | string | number | boolean | null | undefined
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

export class ByteSnapshotMissingError extends Error {
  constructor() {
    super("byte_snapshot_missing");
  }
}

export function newByteSnapshotId(): ByteSnapshotId {
  return operationId() as ByteSnapshotId;
}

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

export function mapOperationBytes<From, To>(
  operation: LocalPendingOperationRecord<From>,
  map: (bytes: From) => To,
): LocalPendingOperationRecord<To> {
  const { upload, ...rest } = operation;
  return {
    ...rest,
    ...(upload ? { upload: mapUploadBytes(upload, map) } : {}),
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
  const { upload, ...rest } = conflict;
  return {
    ...rest,
    ...(upload ? { upload: mapUploadBytes(upload, map) } : {}),
  };
}

export function mapMoveIntentBytes<From, To>(
  intent: MoveIntentRecord<From>,
  map: (bytes: From) => To,
): MoveIntentRecord<To> {
  const { offline, ...rest } = intent;
  if (!offline) return rest;
  const { recovery, ...offlineRest } = offline;
  return {
    ...rest,
    offline: {
      ...offlineRest,
      ...(recovery
        ? {
            recovery: {
              ...recovery,
              conflicts: recovery.conflicts.map((conflict) =>
                mapConflictBytes(conflict, map),
              ),
            },
          }
        : {}),
    },
  };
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

/**
 * Turns byte arrays into references for one write. The same array object gets the
 * same reference, so a batch upload's first file and its primary content stay one snapshot.
 */
export class ByteSnapshotCapture {
  readonly #refs = new Map<Uint8Array, ByteSnapshotRef>();
  readonly #bytes = new Map<ByteSnapshotId, Uint8Array>();
  readonly #added: ByteSnapshotId[] = [];

  /** `stored` are snapshots already written; capturing their arrays reuses them instead of adding copies. */
  constructor(stored: ReadonlyMap<ByteSnapshotId, Uint8Array> = new Map()) {
    for (const [byteSnapshotId, bytes] of stored) {
      this.#refs.set(bytes, { byteSnapshotId, byteLength: bytes.byteLength });
      this.#bytes.set(byteSnapshotId, bytes);
    }
  }

  readonly ref = (bytes: Uint8Array | ByteSnapshotRef): ByteSnapshotRef => {
    if (isByteSnapshotRef(bytes)) return bytes;
    const known = this.#refs.get(bytes);
    if (known) return known;
    const ref = {
      byteSnapshotId: newByteSnapshotId(),
      byteLength: bytes.byteLength,
    };
    this.#refs.set(bytes, ref);
    this.#bytes.set(ref.byteSnapshotId, bytes);
    this.#added.push(ref.byteSnapshotId);
    return ref;
  };

  /** Every byte sequence this capture knows by reference, for reading records back without IndexedDB. */
  get bytes(): ReadonlyMap<ByteSnapshotId, Uint8Array> {
    return this.#bytes;
  }

  get hasAdditions(): boolean {
    return this.#added.length > 0;
  }

  /** Adds the new snapshots; call inside the transaction that writes their first owner. */
  async addTo(
    store: Pick<
      IDBPObjectStore<
        SlateDatabaseSchema,
        ArrayLike<StoreNames<SlateDatabaseSchema>>,
        "byteSnapshots",
        "readwrite"
      >,
      "add"
    >,
  ): Promise<void> {
    for (const id of this.#added) {
      const bytes = this.#bytes.get(id);
      if (bytes) await store.add({ id, bytes });
    }
  }
}

type SnapshotReader = Pick<
  IDBPObjectStore<
    SlateDatabaseSchema,
    ArrayLike<StoreNames<SlateDatabaseSchema>>,
    "byteSnapshots",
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
  const bytes = new Map<ByteSnapshotId, Uint8Array>();
  for (const { byteSnapshotId } of refs) {
    if (bytes.has(byteSnapshotId)) continue;
    const value =
      known.get(byteSnapshotId) ?? (await store.get(byteSnapshotId))?.bytes;
    if (!value) throw new ByteSnapshotMissingError();
    bytes.set(byteSnapshotId, value);
  }
  return bytes;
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

/** Stores the operation with its byte arrays turned into snapshots, in one transaction. */
export async function putPendingOperation(
  database: SlateDatabase,
  operation: PendingOperationRecord<Uint8Array | ByteSnapshotRef>,
): Promise<PendingOperationRecord> {
  const capture = new ByteSnapshotCapture();
  const stored = mapPendingBytes(operation, capture.ref);
  const transaction = database.transaction(
    ["pendingOperations", "byteSnapshots"],
    "readwrite",
  );
  await capture.addTo(transaction.objectStore("byteSnapshots"));
  await transaction.objectStore("pendingOperations").put(stored);
  await transaction.done;
  return stored;
}

export async function readByteSnapshot(
  database: SlateDatabase,
  ref: ByteSnapshotRef,
): Promise<Uint8Array | undefined> {
  return (await database.get("byteSnapshots", ref.byteSnapshotId))?.bytes;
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
  for (const key of keys) if (!referenced.has(key)) await snapshots.delete(key);
}

export const byteSnapshotOwnerStores = [
  "byteSnapshots",
  "pendingOperations",
  "conflicts",
  "settings",
  "moveIntents",
] as const satisfies ReadonlyArray<ByteSnapshotOwnerStore | "byteSnapshots">;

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
