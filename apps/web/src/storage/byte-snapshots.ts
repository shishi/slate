import type { IDBPObjectStore, IDBPTransaction, StoreNames } from "idb";
import {
  decodeTextToUtf8,
  type TextFormat,
} from "../../../../shared/text-codec";
import { operationId } from "../ui/browser-crypto";
import { equalBytes } from "./bytes";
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
  type DeviceWrite,
  lastDeviceWrite,
  queuedWritesAt,
} from "./device-write-order";
import type { LocalVault } from "./local-vault";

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

/** A snapshot a record holds for a path, and whether the device copy is certain to have its bytes. */
type HeldSnapshot = { snapshot: ByteSnapshotRef; onDevice: boolean };

/** The snapshot `move` holds for the file it put on the device at `path` unchanged. */
function movedSnapshot(
  move: MoveIntentRecord,
  path: string,
): HeldSnapshot | undefined {
  const offline = move.offline;
  if (!offline?.applied) return undefined;
  const entry = offline.entries.find((entry) => entry.destinationPath === path);
  if (!entry?.content || entry.rewrittenContent !== undefined) return undefined;
  // A confirmed write the move waited for replaces the bytes of the entries it
  // wrote, before the device copy follows. Other entries keep what the move wrote.
  const replaced = offline.dependencies?.some(
    (dependency) =>
      offline.completedDependencies?.includes(dependency.operationId) &&
      dependency.paths.includes(entry.replica.path),
  );
  return { snapshot: entry.content, onDevice: !replaced };
}

/** The file the upload `write` put on the device at `path`. */
function uploadedFile(write: LocalPendingOperationRecord, path: string) {
  const upload = write.upload;
  if (!upload || upload.request || write.createDirectory) return undefined;
  // Mirrors what enqueue writes: each listed file, or else the upload itself.
  return upload.files
    ? upload.files.find(
        (file) =>
          file.path === path && (!file.entryType || file.entryType === "file"),
      )
    : write.path === path
      ? upload
      : undefined;
}

/** The snapshot the upload `write` put on the device at `path` without converting it. */
async function uploadedSnapshot(
  database: SlateDatabase,
  write: LocalPendingOperationRecord,
  path: string,
): Promise<ByteSnapshotRef | undefined> {
  const file = uploadedFile(write, path);
  if (!file?.textFormat) return file?.content;
  // The device holds text as UTF-8 without a BOM; only bytes already in that form are kept as they are.
  if (file.textFormat.encoding !== "utf-8" || file.textFormat.bom)
    return undefined;
  const bytes = await readByteSnapshot(database, file.content);
  return bytes && uploadDeviceBytes({ ...file, content: bytes }) === bytes
    ? file.content
    : undefined;
}

/**
 * The bytes of the device copy at `path`, for a record that keeps them: the
 * snapshot that already holds them, so that they are not read and stored again,
 * or else the bytes read from the device.
 * A snapshot is returned only when it is certain to equal the device copy. The
 * copy comes from whichever changed the device last, a queued write at the path
 * or an offline move that names it. That record's snapshot is certain when it is
 * an upload stored unconverted or a move that carried the bytes unchanged. When
 * the records cannot say which came last, or the last one's bytes were replaced
 * since, a snapshot is used only if it holds the very bytes read from the device.
 */
export async function deviceCopyBytes(
  database: SlateDatabase,
  vault: Pick<LocalVault, "read">,
  operations: readonly PendingOperationRecord[],
  moveIntents: readonly MoveIntentRecord[],
  path: string,
): Promise<ByteSnapshotRef | Uint8Array | undefined> {
  type Writer = DeviceWrite &
    ({ write: LocalPendingOperationRecord } | { move: MoveIntentRecord });
  const writers: Writer[] = [
    ...queuedWritesAt(operations, path).map((write) => ({
      deviceWriteOrder: write.deviceWriteOrder,
      write,
    })),
    ...moveIntents
      .filter((intent) =>
        intent.offline?.entries.some(
          (entry) =>
            entry.replica.path === path || entry.destinationPath === path,
        ),
      )
      .map((move) => ({ deviceWriteOrder: move.deviceWriteOrder, move })),
  ];
  const held = async (writer: Writer): Promise<HeldSnapshot | undefined> => {
    if ("move" in writer) return movedSnapshot(writer.move, path);
    const snapshot = await uploadedSnapshot(database, writer.write, path);
    return snapshot && { snapshot, onDevice: true };
  };
  const last = lastDeviceWrite(writers);
  const candidates =
    last === "unknown"
      ? await Promise.all(writers.map(held))
      : [last && (await held(last))];
  if (last !== "unknown" && candidates[0]?.onDevice)
    return candidates[0].snapshot;
  const bytes = await vault.read(path);
  if (!bytes) return undefined;
  return (
    (await snapshotHolding(
      database,
      candidates.map((candidate) => candidate?.snapshot),
      bytes,
    )) ?? bytes
  );
}

/** The first of `snapshots` that holds exactly `bytes`. */
async function snapshotHolding(
  database: SlateDatabase,
  snapshots: ReadonlyArray<ByteSnapshotRef | undefined>,
  bytes: Uint8Array,
): Promise<ByteSnapshotRef | undefined> {
  for (const snapshot of snapshots) {
    if (snapshot?.byteLength !== bytes.byteLength) continue;
    const stored = await readByteSnapshot(database, snapshot);
    if (stored && equalBytes(stored, bytes)) return snapshot;
  }
  return undefined;
}

/**
 * `bytes` built from the text of the file at `path`, for a record that keeps
 * them: the snapshot a queued upload or an offline move holds for the file when
 * it has exactly these bytes, as it does while the text is as uploaded, or else
 * `bytes` themselves.
 */
export async function textCopyBytes(
  database: SlateDatabase,
  operations: readonly PendingOperationRecord[],
  moveIntents: readonly MoveIntentRecord[],
  path: string,
  bytes: Uint8Array,
): Promise<ByteSnapshotRef | Uint8Array> {
  return (
    (await snapshotHolding(
      database,
      [
        ...queuedWritesAt(operations, path).map(
          (write) => uploadedFile(write, path)?.content,
        ),
        ...moveIntents.map((move) => movedSnapshot(move, path)?.snapshot),
      ],
      bytes,
    )) ?? bytes
  );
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
  const transaction = database.transaction(
    stores,
    "readwrite",
  ) as AtomicWriteTransaction<Stores>;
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

/**
 * Turns byte arrays into references for one write. The same array object gets the
 * same reference, so a batch upload's first file and its primary content stay one snapshot.
 */
export class ByteSnapshotCapture {
  readonly #refs = new Map<Uint8Array, ByteSnapshotRef>();
  readonly #bytes = new Map<ByteSnapshotId, Uint8Array>();
  readonly #added: ByteSnapshotId[] = [];
  readonly #copied = new Set<ByteSnapshotId>();

  /** `stored` are snapshots already written; capturing their arrays reuses them instead of adding copies. */
  constructor(stored: ReadonlyMap<ByteSnapshotId, Uint8Array> = new Map()) {
    for (const [byteSnapshotId, bytes] of stored) {
      this.#refs.set(bytes, { byteSnapshotId, byteLength: bytes.byteLength });
      this.#bytes.set(byteSnapshotId, bytes);
    }
  }

  readonly ref = (bytes: Uint8Array | ByteSnapshotRef): ByteSnapshotRef => {
    if (isByteSnapshotRef(bytes)) {
      if (!this.#bytes.has(bytes.byteSnapshotId))
        this.#copied.add(bytes.byteSnapshotId);
      return bytes;
    }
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

  /** Whether the write needs `byteSnapshots`: to add bytes, or to check that copied references still have theirs. */
  get touchesSnapshots(): boolean {
    return this.#added.length > 0 || this.#copied.size > 0;
  }

  /**
   * Adds the new snapshots; call inside the transaction that writes their first owner.
   * A reference copied from another row must still have its snapshot here, since
   * collection may have released it after that row was read.
   */
  async addTo(transaction: AtomicWriteTransaction): Promise<void> {
    const store = transaction.objectStore("byteSnapshots");
    const copied = [...this.#copied];
    this.#copied.clear();
    const stored = await Promise.all(copied.map((id) => store.getKey(id)));
    if (stored.includes(undefined)) throw new ByteSnapshotMissingError();
    // Taken first, so a capture shared by several writes adds each snapshot once.
    for (const id of this.#added.splice(0)) {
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

/**
 * Writes a record whose byte fields may still hold arrays: each array becomes a
 * snapshot added in the same transaction, and stored references pass through.
 */
export async function storePendingOperation(
  transaction: AtomicWriteTransaction,
  operation: PendingOperationRecord<Uint8Array | ByteSnapshotRef>,
  capture = new ByteSnapshotCapture(),
): Promise<PendingOperationRecord> {
  const stored = mapPendingBytes(operation, capture.ref);
  await capture.addTo(transaction);
  await transaction.objectStore("pendingOperations").put(stored);
  return stored;
}

export async function storeConflict(
  transaction: AtomicWriteTransaction,
  conflict: ConflictRecord<Uint8Array | ByteSnapshotRef>,
  capture = new ByteSnapshotCapture(),
): Promise<ConflictRecord> {
  const stored = mapConflictBytes(conflict, capture.ref);
  await capture.addTo(transaction);
  await transaction.objectStore("conflicts").put(stored);
  return stored;
}

export async function storeMoveIntent(
  transaction: AtomicWriteTransaction,
  intent: MoveIntentRecord<Uint8Array | ByteSnapshotRef>,
  capture = new ByteSnapshotCapture(),
): Promise<MoveIntentRecord> {
  const stored = mapMoveIntentBytes(intent, capture.ref);
  await capture.addTo(transaction);
  await transaction.objectStore("moveIntents").put(stored);
  return stored;
}

/** Stores the operation with its byte arrays turned into snapshots, in one transaction. */
export async function putPendingOperation(
  database: SlateDatabase,
  operation: PendingOperationRecord<Uint8Array | ByteSnapshotRef>,
  capture?: ByteSnapshotCapture,
): Promise<PendingOperationRecord> {
  return writeAtomically(
    database,
    ["pendingOperations", "byteSnapshots"],
    (transaction) => storePendingOperation(transaction, operation, capture),
  );
}

export async function putConflict(
  database: SlateDatabase,
  conflict: ConflictRecord<Uint8Array | ByteSnapshotRef>,
): Promise<ConflictRecord> {
  return writeAtomically(
    database,
    ["conflicts", "byteSnapshots"],
    (transaction) => storeConflict(transaction, conflict),
  );
}

export async function putMoveIntent(
  database: SlateDatabase,
  intent: MoveIntentRecord<Uint8Array | ByteSnapshotRef>,
  capture?: ByteSnapshotCapture,
): Promise<MoveIntentRecord> {
  return writeAtomically(
    database,
    ["moveIntents", "byteSnapshots"],
    (transaction) => storeMoveIntent(transaction, intent, capture),
  );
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
