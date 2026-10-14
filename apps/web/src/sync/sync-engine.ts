import {
  DIRECTORY_CONTENT_REVISION_PREFIX,
  type DirectoryContentEntry,
  serializeDirectoryContent,
} from "../../../../shared/directory-content";
import {
  applyManagedTimestamps,
  normalizeNewlines,
} from "../../../../shared/frontmatter";
import { hasMarkdownExtension } from "../../../../shared/markdown-path";
import {
  encodeEditableText,
  type TextFormat,
} from "../../../../shared/text-codec";
import { mergeText } from "../../../../shared/text-merge";
import { ApiError, NetworkError } from "../api/client";
import { DOCUMENT_EDIT_LOCK_PREFIX } from "../features/workspace/document-ownership";
import {
  type BrowserMutationGate,
  consumeMutationClaim,
  createBrowserMutationGate,
  isSameTrash,
  isSameUpload,
  MutationPathError,
  readMutationClaim,
  registerPendingMutationClaim,
} from "../storage/browser-mutation";
import type {
  ConflictRecord,
  MoveIntentRecord,
  MutationClaim,
  PendingOperationRecord,
  ReplicaRecord,
  SlateDatabase,
  SyncOperationReceipt,
} from "../storage/database";
import type { LocalVault } from "../storage/local-vault";
import {
  operationId as newOperationId,
  sha256Digest,
} from "../ui/browser-crypto";

export type RemoteEntry = {
  path: string;
  unavailable?: true;
  kind: ReplicaRecord["kind"];
  revision: string;
  size: number;
  entryType?: "directory" | "file" | "symlink";
  linkTarget?: string;
  linkTargetBytes?: Uint8Array;
  hidden?: boolean;
  updatedAt?: string;
  mediaType?: string;
  textFormat?: TextFormat;
};

export type SyncOperation = PendingOperationRecord;
export type EnqueueOperation = Omit<
  SyncOperation,
  "operationId" | "createdAt"
> & {
  operationId?: string;
  createdAt?: number;
};

export type SaveResult =
  | {
      status: "saved";
      revision: string;
      content?: string;
      updatedAt?: string;
      merged?: boolean;
      uploadedEntries?: Array<{ path: string; revision: string }>;
    }
  | {
      status: "upload_conflicts";
      files: Array<{
        path: string;
        serverBytes?: Uint8Array;
        serverRevision?: string;
        serverMediaType?: string;
        serverUpdatedAt?: string;
      }>;
    }
  | {
      status: "trash_conflicts";
      files: Array<{
        path: string;
        serverValue?: string;
        serverRevision?: string;
        serverBytes?: Uint8Array;
        serverMediaType?: string;
        serverLinkTarget?: string;
        serverUpdatedAt?: string;
        serverTextFormat?: TextFormat;
      }>;
    }
  | { status: "trash_rejected" }
  | { status: "copy_rejected" }
  | { status: "failed"; kind: "network" | "server" | "protocol" }
  | { status: "deleted" }
  | {
      status: "conflict";
      serverValue: string;
      serverRevision: string;
      serverUpdatedAt?: string;
      serverTextFormat?: TextFormat;
      serverBytes?: Uint8Array;
      serverMediaType?: string;
    };

export type OperationSynchronizationOutcome =
  | {
      status: "saved";
      operationId: string;
      path: string;
      revision: string;
      content?: string;
      contentDigest?: string;
      merged?: boolean;
    }
  | { status: "conflict"; operationId: string }
  | {
      status: "retryable";
      operationId: string;
      kind: "network" | "server" | "protocol" | "transport" | "deferred";
    }
  | { status: "pending"; operationId: string };

type SettledOperationSynchronizationOutcome = Exclude<
  OperationSynchronizationOutcome,
  { status: "pending" }
>;

type TransientOperationOutcome = {
  operation: PendingOperationRecord;
  outcome: SettledOperationSynchronizationOutcome;
};

export interface SyncTransport {
  listEntries(): Promise<RemoteEntry[]>;
  readEntry(entry: RemoteEntry): Promise<string | Uint8Array>;
  save(operation: SyncOperation): Promise<SaveResult>;
}

export type SyncState = {
  pendingMove?: MoveIntentRecord;
  confirmedMove?: MoveIntentRecord;
  rejectedMove?: MoveIntentRecord;
  pendingCopy?: {
    operationId: string;
    paths: string[];
    copy: "single" | "batch";
  };
  rejectedCopy?: { operationId: string; paths: string[] };
  pendingTrash?: { operationId: string; paths: string[]; batch: boolean };
  confirmedTrash?: { operationId: string; paths: string[]; batch: boolean };
  rejectedTrash?: { operationId: string; paths: string[] };
  confirmedUploadBatch?: {
    operationId: string;
    paths: string[];
    copy?: "single" | "batch";
  };
  confirmedSave?: {
    operationId: string;
    path: string;
    baseRevision: string;
    savedValue: string;
    revision: string;
    content: string;
    merged?: boolean;
  };
  status:
    | "idle"
    | "syncing"
    | "synced"
    | "partial"
    | "offline"
    | "conflict"
    | "quota_error"
    | "save_error"
    | "error";
  persistentStorage: boolean | null;
  pendingCount: number;
  conflicts: ConflictRecord[];
  unavailablePaths?: string[];
  replicaVersion?: number;
};

export type SyncEngineOptions = {
  database: SlateDatabase;
  vault: LocalVault;
  transport: SyncTransport;
  readPersistence?: () => Promise<boolean>;
  mutationGate?: BrowserMutationGate;
};

export type StorageOverview = {
  estimate?: StorageEstimate;
  persistentStorage: boolean | null;
  onlineOnlyFiles: Array<
    Pick<ReplicaRecord, "path" | "size" | "cacheExclusion">
  >;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const synchronizationLockName = "slate-browser-sync";
const MAX_SYNCHRONIZATION_PASSES = 4;
const MAX_REPLICA_REFRESH_RETRIES = 2;
let synchronizationFallbackTail: Promise<void> = Promise.resolve();

type SynchronizationGate = {
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
};

function availableLockManager(): LockManager | undefined {
  return typeof navigator === "undefined" ? undefined : navigator.locks;
}

function createSynchronizationGate(
  lockManager = availableLockManager(),
): SynchronizationGate {
  if (lockManager) {
    return {
      runExclusive: (operation) =>
        lockManager.request(
          synchronizationLockName,
          { mode: "exclusive" },
          operation,
        ),
    };
  }
  // Without Web Locks, coordination is limited to engines in this JS realm.
  return {
    runExclusive: async (operation) => {
      const previous = synchronizationFallbackTail;
      let release!: () => void;
      synchronizationFallbackTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous.catch(() => undefined);
      try {
        return await operation();
      } finally {
        release();
      }
    },
  };
}

function bytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? encoder.encode(content) : content;
}

function isQuotaExceeded(error: unknown): boolean {
  return error instanceof DOMException && error.name === "QuotaExceededError";
}

function initialPriority(entry: RemoteEntry): number {
  switch (entry.kind) {
    case "metadata":
      return 0;
    case "text":
    case "html":
      return 1;
    case "binary":
      return /\.(?:png|jpe?g|svg|gif|webp|avif|bmp|ico|pdf)$/i.test(entry.path)
        ? 2
        : 3;
    case "other":
      return 4;
  }
}

export function byCreatedAt(left: SyncOperation, right: SyncOperation): number {
  const leftPhase = left.trash
    ? 4
    : left.createDirectory
      ? 0
      : left.upload
        ? 1
        : left.createFile
          ? 2
          : 3;
  const rightPhase = right.trash
    ? 4
    : right.createDirectory
      ? 0
      : right.upload
        ? 1
        : right.createFile
          ? 2
          : 3;
  if (leftPhase !== rightPhase) return leftPhase - rightPhase;
  if (left.createDirectory && right.createDirectory) {
    const depthDifference =
      left.path.split("/").length - right.path.split("/").length;
    if (depthDifference !== 0) return depthDifference;
  }
  return (
    left.createdAt - right.createdAt ||
    left.operationId.localeCompare(right.operationId)
  );
}

function creationReplica(
  operation: SyncOperation,
  file?: NonNullable<NonNullable<SyncOperation["upload"]>["files"]>[number],
): ReplicaRecord {
  const textFormat =
    file?.textFormat ??
    operation.upload?.textFormat ??
    (!operation.upload && !operation.createDirectory
      ? { encoding: "utf-8" as const, bom: false, newline: "lf" as const }
      : undefined);
  return {
    path: operation.path,
    kind:
      file?.entryType === "directory" || file?.entryType === "symlink"
        ? "metadata"
        : operation.upload && !textFormat
          ? "binary"
          : operation.createDirectory
            ? "metadata"
            : /\.html?$/i.test(operation.path)
              ? "html"
              : "text",
    revision:
      operation.upload && textFormat
        ? `local-create:${operation.operationId}:${encodeURIComponent(operation.path)}`
        : operation.baseRevision,
    size:
      file?.content.byteLength ??
      operation.upload?.content.byteLength ??
      encoder.encode(operation.content).byteLength,
    ...(operation.upload
      ? {
          mediaType: file?.mediaType ?? operation.upload.mediaType,
          uploadOperationId: operation.operationId,
        }
      : {}),
    ...(textFormat ? { textFormat } : {}),
    synced: false,
    lastAccessed: Date.now(),
    onlineOnly: false,
    entryType:
      file?.entryType ?? (operation.createDirectory ? "directory" : "file"),
    ...(file?.linkTarget !== undefined ? { linkTarget: file.linkTarget } : {}),
    ...(file?.entryType === "symlink" ? { linkTargetBytes: file.content } : {}),
    hidden: operation.path
      .split("/")
      .some((segment) => segment.startsWith(".")),
  };
}

function creationReplicas(operation: SyncOperation): ReplicaRecord[] {
  const upload = operation.upload;
  return upload?.files
    ? upload.files.map((file) =>
        creationReplica(
          {
            ...operation,
            path: file.path,
          },
          file,
        ),
      )
    : [creationReplica(operation)];
}

function operationContentFiles(
  operation: SyncOperation,
  content = operation.resolvedContent ?? operation.content,
) {
  if (operation.trash)
    return operation.trash.items
      .filter((item) => item.replica.entryType === "file")
      .map((item) => ({
        ...item,
        content: item.confirmed?.content ?? item.content,
      }));
  return operation.createDirectory
    ? []
    : (operation.upload?.files
        ?.filter((file) => !file.entryType || file.entryType === "file")
        .map((file) => ({
          ...file,
          content: file.textFormat
            ? encoder.encode(
                new TextDecoder(file.textFormat.encoding).decode(file.content),
              )
            : file.content,
        })) ?? [
        {
          path: operation.path,
          content: operation.upload?.textFormat
            ? encoder.encode(
                new TextDecoder(operation.upload.textFormat.encoding).decode(
                  operation.upload.content,
                ),
              )
            : (operation.upload?.content ?? encoder.encode(content)),
        },
      ]);
}

function operationOutcomeKey(
  operationId: string,
): `syncOperationOutcome:${string}` {
  return `syncOperationOutcome:${encodeURIComponent(operationId)}`;
}

function parseOperationReceipt(
  value: unknown,
): SyncOperationReceipt | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const receipt: unknown = JSON.parse(value);
    if (
      !receipt ||
      typeof receipt !== "object" ||
      !("operationId" in receipt) ||
      typeof receipt.operationId !== "string" ||
      !("path" in receipt) ||
      typeof receipt.path !== "string" ||
      !("revision" in receipt) ||
      typeof receipt.revision !== "string"
    ) {
      return undefined;
    }
    const operationFingerprint =
      "operationFingerprint" in receipt &&
      typeof receipt.operationFingerprint === "string" &&
      /^[0-9a-f]{64}$/.test(receipt.operationFingerprint)
        ? receipt.operationFingerprint
        : undefined;
    const contentDigest =
      "contentDigest" in receipt &&
      typeof receipt.contentDigest === "string" &&
      /^[0-9a-f]{64}$/.test(receipt.contentDigest)
        ? receipt.contentDigest
        : undefined;
    return {
      operationId: receipt.operationId,
      path: receipt.path,
      revision: receipt.revision,
      ...(operationFingerprint ? { operationFingerprint } : {}),
      ...(contentDigest ? { contentDigest } : {}),
      ...("merged" in receipt && receipt.merged === true
        ? { merged: true }
        : {}),
    };
  } catch {
    return undefined;
  }
}

async function mutationEpoch(database: SlateDatabase): Promise<number> {
  const record = await database.get("settings", "mutationEpoch");
  return typeof record?.value === "number" ? record.value : 0;
}

function isSameReplicaVersion(
  left: ReplicaRecord | undefined,
  right: ReplicaRecord | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.path === right.path &&
    left.kind === right.kind &&
    left.revision === right.revision &&
    left.synced === right.synced &&
    left.onlineOnly === right.onlineOnly &&
    left.entryType === right.entryType
  );
}

function isSameOperationIdentity(
  left: PendingOperationRecord,
  right: PendingOperationRecord | undefined,
): boolean {
  return Boolean(
    right &&
      left.operationId === right.operationId &&
      left.path === right.path &&
      left.baseRevision === right.baseRevision &&
      left.content === right.content &&
      left.authoredAt === right.authoredAt &&
      left.createFile?.actor === right.createFile?.actor &&
      left.createFile?.client === right.createFile?.client &&
      left.createDirectory?.actor === right.createDirectory?.actor &&
      left.createDirectory?.client === right.createDirectory?.client &&
      isSameUpload(left.upload, right.upload) &&
      isSameTrash(left.trash, right.trash) &&
      (left.autoMerge === true) === (right.autoMerge === true) &&
      left.createdAt === right.createdAt,
  );
}

function isConflictForOperation(
  operation: PendingOperationRecord,
  conflict: ConflictRecord,
): boolean {
  return (
    operation.operationId === conflict.operationId &&
    operation.path === conflict.path &&
    operation.baseRevision === conflict.baseRevision &&
    operation.content === conflict.localValue &&
    (operation.autoMerge === true) === (conflict.autoMerge === true) &&
    operation.createdAt === conflict.createdAt
  );
}

async function operationIdentityFingerprint(
  operation: PendingOperationRecord,
): Promise<string> {
  const serialized = JSON.stringify([
    "slate-content-operation-v1",
    ["operationId", "string", operation.operationId],
    ["path", "string", operation.path],
    ["baseRevision", "string", operation.baseRevision],
    ["content", "string", operation.content],
    ...(operation.authoredAt !== undefined
      ? [["authoredAt", "string", operation.authoredAt]]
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

async function isReceiptForOperation(
  receipt: SyncOperationReceipt,
  operation: PendingOperationRecord,
): Promise<boolean> {
  return (
    receipt.operationId === operation.operationId &&
    receipt.path === operation.path &&
    receipt.operationFingerprint !== undefined &&
    receipt.operationFingerprint ===
      (await operationIdentityFingerprint(operation))
  );
}

export class SyncEngine {
  readonly #database: SlateDatabase;
  readonly #vault: LocalVault;
  readonly #transport: SyncTransport;
  readonly #readPersistence: () => Promise<boolean>;
  readonly #mutationGate: BrowserMutationGate;
  readonly #synchronizationGate: SynchronizationGate;
  readonly #listeners = new Set<(state: SyncState) => void>();
  #moveRecoveryBlocked = false;
  #offlineMoveReconciler?: (localOnly: boolean) => Promise<void>;
  #synchronizing: Promise<void> | null = null;
  #refreshing: Promise<void> | null = null;
  #synchronizationRequested = false;
  #stopped = false;
  readonly #operationOutcomes = new Map<string, TransientOperationOutcome>();
  #editingOperation: PendingOperationRecord | null = null;
  #lastEnqueuedAt = 0;
  #state: SyncState = {
    status: "idle",
    persistentStorage: null,
    pendingCount: 0,
    conflicts: [],
  };

  constructor({
    database,
    vault,
    transport,
    readPersistence = async () =>
      (await navigator.storage.persisted()) === true,
    mutationGate = createBrowserMutationGate(),
  }: SyncEngineOptions) {
    this.#database = database;
    this.#vault = vault;
    this.#transport = transport;
    this.#readPersistence = readPersistence;
    this.#mutationGate = mutationGate;
    this.#synchronizationGate = createSynchronizationGate();
  }

  get state(): SyncState {
    return {
      ...this.#state,
      conflicts: this.#state.conflicts.map((conflict) => ({ ...conflict })),
    };
  }

  async getStorageOverview(): Promise<StorageOverview> {
    const onlineOnlyFiles = (await this.#database.getAll("replica"))
      .filter(
        (entry) =>
          entry.onlineOnly &&
          (entry.entryType === "file" ||
            (entry.entryType === undefined && entry.kind !== "metadata")),
      )
      .sort((left, right) => left.path.localeCompare(right.path))
      .map(({ path, size, cacheExclusion }) => ({
        path,
        size,
        cacheExclusion,
      }));
    let estimate: StorageEstimate | undefined;
    try {
      estimate =
        typeof navigator === "undefined"
          ? undefined
          : await navigator.storage?.estimate?.();
    } catch {
      // A native estimate is optional; the local replica remains readable.
    }
    let persistentStorage = this.#state.persistentStorage;
    try {
      if (typeof navigator !== "undefined" && navigator.storage?.persisted) {
        persistentStorage = await navigator.storage.persisted();
      }
    } catch {
      persistentStorage = null;
    }
    return { estimate, persistentStorage, onlineOnlyFiles };
  }

  subscribe(listener: (state: SyncState) => void): () => void {
    this.#listeners.add(listener);
    listener(this.state);
    return () => this.#listeners.delete(listener);
  }

  async initialize(): Promise<void> {
    await this.initializeLocal();
    await this.refresh();
  }

  async initializeLocal(): Promise<void> {
    await this.#offlineMoveReconciler?.(true);
    let persistentStorage = false;
    try {
      persistentStorage = await this.#readPersistence();
    } catch {
      persistentStorage = false;
    }
    await this.#database.put("settings", {
      key: "persistentStorage",
      value: persistentStorage,
    });

    await this.#recoverMutationClaims();

    const pending = (await this.#database.getAll("pendingOperations")).sort(
      byCreatedAt,
    );
    const offlineMoves = (await this.#database.getAll("moveIntents")).filter(
      (intent) => intent.offline,
    );
    const moveDependencyIds = new Set(
      offlineMoves.flatMap(
        (intent) =>
          intent.offline?.dependencies?.map(
            (dependency) => dependency.operationId,
          ) ?? [],
      ),
    );
    const moveOwnedPaths = new Set(
      offlineMoves.flatMap(
        (intent) =>
          intent.offline?.entries.map((entry) => entry.replica.path) ?? [],
      ),
    );
    for (const operation of pending) {
      if (operation.trash)
        for (const item of operation.trash.items)
          if (!(await this.#database.get("replica", item.path)))
            await this.#database.put("replica", item.replica);
      if (operation.createFile || operation.createDirectory || operation.upload)
        for (const replica of creationReplicas(operation))
          if (
            !(
              moveDependencyIds.has(operation.operationId) &&
              moveOwnedPaths.has(replica.path)
            ) &&
            !(await this.#database.get("replica", replica.path))
          )
            await this.#database.put("replica", replica);
      for (const file of operationContentFiles(operation))
        if (
          !(
            moveDependencyIds.has(operation.operationId) &&
            moveOwnedPaths.has(file.path)
          )
        )
          await this.#vault.write(file.path, file.content);
    }
    const conflicts = await this.#database.getAll("conflicts");
    const lastTrash = pending.filter((operation) => operation.trash).at(-1);
    const lastCopy = pending
      .filter(
        (operation) => operation.upload?.copy && !operation.upload.started,
      )
      .at(-1);
    this.#update({
      pendingCopy: lastCopy?.upload?.copy
        ? {
            operationId: lastCopy.operationId,
            paths: lastCopy.upload.copyItems?.map(
              (item) => item.destinationPath,
            ) ??
              lastCopy.upload.files?.map((file) => file.path) ?? [
                lastCopy.path,
              ],
            copy: lastCopy.upload.copy,
          }
        : undefined,
      persistentStorage,
      pendingCount: pending.length + offlineMoves.length,
      conflicts,
      pendingTrash: lastTrash?.trash
        ? {
            operationId: lastTrash.operationId,
            paths: (lastTrash.trash.roots ?? lastTrash.trash.items).map(
              (item) => item.path,
            ),
            batch: lastTrash.trash.batch === true,
          }
        : undefined,
      status: conflicts.length > 0 ? "conflict" : "idle",
    });
    await this.#mutationGate.runExclusive(() => this.#recoverDrafts([]));
  }

  refresh(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#refreshing) return this.#refreshing;
    const running = this.#refreshReplica();
    this.#refreshing = running;
    const clear = () => {
      if (this.#refreshing === running) this.#refreshing = null;
    };
    void running.then(clear, clear);
    return running;
  }

  async #refreshReplica(retries = 0): Promise<void> {
    const pending = await this.#database.getAll("pendingOperations");
    const drafts = await this.#database.getAll("drafts");
    const conflicts = await this.#database.getAll("conflicts");
    const offlineMoves = (await this.#database.getAll("moveIntents")).filter(
      (intent) => intent.offline,
    );

    let remoteEntries: RemoteEntry[] = [];
    try {
      const roots = conflicts.flatMap(
        (conflict) => conflict.trash?.roots?.map((root) => root.path) ?? [],
      );
      const fetched = await this.#initialReplica(
        new Set([
          ...pending.flatMap(
            (operation) =>
              operation.trash?.items.map((item) => item.path) ??
              operation.upload?.files?.map((file) => file.path) ?? [
                operation.path,
              ],
          ),
          ...conflicts.map((conflict) => conflict.path),
          ...(roots.length
            ? (await this.#database.getAll("replica"))
                .filter((entry) =>
                  roots.some(
                    (root) =>
                      entry.path === root || entry.path.startsWith(`${root}/`),
                  ),
                )
                .map((entry) => entry.path)
            : []),
          ...drafts.map((draft) => draft.path),
          ...(await this.#database.getAll("moveIntents")).flatMap(
            (intent) =>
              intent.offline?.entries.flatMap((entry) => [
                entry.replica.path,
                entry.destinationPath,
              ]) ?? [],
          ),
        ]),
      );
      if (fetched === null) {
        if (retries < MAX_REPLICA_REFRESH_RETRIES && !this.#stopped)
          return this.#refreshReplica(retries + 1);
        throw new Error("replica_changed_during_refresh");
      }
      remoteEntries = fetched;
      await this.#database.put("settings", { key: "treeCached", value: true });
      this.#update({
        replicaVersion: (this.#state.replicaVersion ?? 0) + 1,
        unavailablePaths: fetched
          .filter((entry) => entry.unavailable)
          .map((entry) => entry.path),
        status:
          conflicts.length > 0
            ? "conflict"
            : offlineMoves.some((intent) => intent.status === "conflict")
              ? "save_error"
              : offlineMoves.length
                ? "offline"
                : "synced",
      });
    } catch (error) {
      this.#update({
        status: isQuotaExceeded(error)
          ? "quota_error"
          : pending.length + offlineMoves.length > 0
            ? "offline"
            : "error",
      });
    }
    await this.#mutationGate.runExclusive(() =>
      this.#recoverDrafts(remoteEntries),
    );
  }

  async enqueue(input: EnqueueOperation): Promise<SyncOperation> {
    if (this.#stopped) throw new Error("sync_stopped");
    const editing = this.#editingOperation;
    const operationId = input.operationId ?? newOperationId();
    const pending = await this.#database.getAll("pendingOperations");
    const createdAt =
      input.createdAt ??
      Math.max(
        Date.now(),
        this.#lastEnqueuedAt + 1,
        ...pending.map((operation) => operation.createdAt + 1),
      );
    this.#lastEnqueuedAt = Math.max(this.#lastEnqueuedAt, createdAt);
    const registered = await registerPendingMutationClaim(this.#database, {
      operationId,
      path: input.path,
      baseRevision: input.baseRevision,
      content: input.content,
      ...(input.authoredAt !== undefined
        ? { authoredAt: input.authoredAt }
        : {}),
      createdAt,
      ...(input.autoMerge !== undefined ? { autoMerge: input.autoMerge } : {}),
      confirmationRequired: input.confirmationRequired,
      ...(input.createFile ? { createFile: input.createFile } : {}),
      ...(input.createDirectory
        ? { createDirectory: input.createDirectory }
        : {}),
      ...(input.upload ? { upload: input.upload } : {}),
      ...(input.trash ? { trash: input.trash } : {}),
    });
    return this.#mutationGate.runExclusive(async () => {
      if (
        (input.createFile ||
          input.createDirectory ||
          input.upload ||
          input.trash) &&
        this.#stopped
      )
        throw new Error("sync_stopped");
      const claim = await readMutationClaim(
        this.#database,
        registered.claimId,
        "pending",
      );
      if (claim?.kind !== "pending") {
        throw new Error("mutation_claim_unavailable");
      }
      if (claim.errorCode === "stale_mutation_path") {
        throw new MutationPathError("stale_mutation_path");
      }
      const operation: SyncOperation = {
        ...claim.payload,
        path: claim.effectivePath,
      };
      if (
        operation.autoMerge === false &&
        !operation.baseRevision.startsWith("local-create:") &&
        editing?.path === operation.path &&
        editing.baseRevision === operation.baseRevision
      ) {
        const preceding = await this.#database.get(
          "pendingOperations",
          editing.operationId,
        );
        if (isSameOperationIdentity(editing, preceding)) {
          operation.baseRevision = `local-create:${editing.operationId}:${encodeURIComponent(operation.path)}`;
        } else {
          const confirmed = this.#state.confirmedSave;
          if (confirmed?.operationId === editing.operationId) {
            const content = mergeText(
              editing.content,
              operation.content,
              confirmed.content,
            );
            if (content !== null) {
              operation.resolvedBaseRevision = confirmed.revision;
              operation.resolvedContent = content;
            }
          }
        }
      }
      for (const intent of await this.#database.getAll("moveIntents")) {
        if (!intent.offline?.applied) continue;
        const mapping = intent.mappings.find(
          (mapping) =>
            mapping.sourcePath === claim.requestedPath &&
            mapping.baseRevision === claim.baseRevision,
        );
        if (!mapping) continue;
        const replica = await this.#database.get(
          "replica",
          claim.effectivePath,
        );
        if (replica?.revision.startsWith("local-create:"))
          operation.baseRevision = replica.revision;
      }
      if (operation.trash) {
        const pending = await this.#database.getAll("pendingOperations");
        const moved = (await this.#database.getAll("moveIntents"))
          .filter((intent) => intent.offline?.applied)
          .sort((left, right) => left.createdAt - right.createdAt);
        if (operation.path !== claim.payload.path) {
          await consumeMutationClaim(this.#database, claim);
          throw new MutationPathError("stale_mutation_path");
        }
        const roots = operation.trash.roots ?? operation.trash.items;
        const paths = new Set(operation.trash.items.map((item) => item.path));
        if (
          (await this.#database.getAll("replica")).some(
            (entry) =>
              roots.some((root) => entry.path.startsWith(`${root.path}/`)) &&
              !paths.has(entry.path),
          )
        ) {
          await consumeMutationClaim(this.#database, claim);
          throw new Error("trash_blocked_by_unsynced_work");
        }
        for (const item of operation.trash.items) {
          const current = await this.#database.get("replica", item.path);
          const directory =
            current?.entryType === "directory" &&
            item.replica.entryType === "directory" &&
            current.revision === item.replica.revision;
          if (
            !current ||
            (!current.synced && !item.pendingOperationId) ||
            (!directory && current.revision !== item.baseRevision)
          ) {
            await consumeMutationClaim(this.#database, claim);
            throw new Error("trash_blocked_by_unsynced_work");
          }
          if (item.pendingOperationId) {
            const latest = pending
              .filter(
                (candidate) =>
                  !candidate.trash &&
                  (candidate.path === item.path ||
                    candidate.upload?.files?.some(
                      (file) => file.path === item.path,
                    )),
              )
              .sort(byCreatedAt)
              .at(-1);
            const movedDependency = moved.findLast((intent) =>
              intent.offline?.entries.some(
                (entry) => entry.destinationPath === item.path,
              ),
            );
            if (
              (latest?.operationId ?? movedDependency?.operationId) !==
              item.pendingOperationId
            ) {
              await consumeMutationClaim(this.#database, claim);
              throw new Error("trash_blocked_by_unsynced_work");
            }
          }
        }
        const work = [
          ...pending.flatMap(
            (entry) =>
              entry.trash?.items.map((item) => item.path) ??
              (
                entry.upload?.files?.map((file) => file.path) ?? [entry.path]
              ).filter(
                (path) =>
                  !operation.trash?.items.some(
                    (item) => item.path === path && item.pendingOperationId,
                  ),
              ),
          ),
          ...(await this.#database.getAll("drafts")).map((entry) => entry.path),
          ...(await this.#database.getAll("conflicts")).map(
            (entry) => entry.path,
          ),
        ];
        if (work.some((path) => paths.has(path))) {
          await consumeMutationClaim(this.#database, claim);
          throw new Error("trash_blocked_by_unsynced_work");
        }
      }
      if (
        operation.createFile ||
        operation.createDirectory ||
        operation.upload
      ) {
        const replicas = creationReplicas(operation);
        if (
          (
            await Promise.all(
              replicas.map((replica) =>
                this.#database.get("replica", replica.path),
              ),
            )
          ).some(Boolean)
        ) {
          await consumeMutationClaim(this.#database, claim);
          throw new Error("vault_path_already_exists");
        }
        const transaction = this.#database.transaction(
          ["replica", "pendingOperations"],
          "readwrite",
        );
        await Promise.all(
          replicas.map((replica) =>
            transaction.objectStore("replica").put(replica),
          ),
        );
        await transaction.objectStore("pendingOperations").put(operation);
        await transaction.done;
      } else {
        await this.#database.put("pendingOperations", operation);
      }
      for (const file of operationContentFiles(operation))
        await this.#vault.write(file.path, file.content);
      const pendingCount = await this.#database.count("pendingOperations");
      this.#update({
        pendingCount,
        ...(operation.upload?.copy
          ? {
              pendingCopy: {
                operationId: operation.operationId,
                paths: operation.upload.copyItems?.map(
                  (item) => item.destinationPath,
                ) ??
                  operation.upload.files?.map((file) => file.path) ?? [
                    operation.path,
                  ],
                copy: operation.upload.copy ?? "single",
              },
            }
          : {}),
        status: "offline",
        ...(operation.trash
          ? {
              pendingTrash: {
                operationId: operation.operationId,
                paths: (operation.trash.roots ?? operation.trash.items).map(
                  (item) => item.path,
                ),
                batch: operation.trash.batch === true,
              },
            }
          : {}),
      });
      const intent = claim.moveIntentId
        ? await this.#database.get("moveIntents", claim.moveIntentId)
        : undefined;
      if (intent?.status === "moving" && !intent.offline?.applied) {
        throw new MutationPathError("move_reconciliation_pending");
      }
      if (intent?.status === "conflict" && !intent.offline?.applied) {
        throw new MutationPathError("move_reconciliation_conflict");
      }
      await consumeMutationClaim(this.#database, claim);
      return operation;
    });
  }

  async recoverMoveDrafts(moves: Array<{ sourcePath: string }>): Promise<void> {
    if (this.#stopped) throw new Error("sync_stopped");
    const mode = await this.#database.get("settings", "autoUpdateLinks");
    const paths = new Set(
      (await this.#database.getAll("drafts"))
        .filter(
          (draft) =>
            moves.some(
              (move) =>
                draft.path === move.sourcePath ||
                draft.path.startsWith(`${move.sourcePath}/`),
            ) ||
            (mode?.key === "autoUpdateLinks" &&
              mode.value &&
              hasMarkdownExtension(draft.path)),
        )
        .map((draft) => draft.path),
    );
    await this.#mutationGate.runExclusive(() => this.#recoverDrafts([], paths));
  }

  synchronize(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    this.#synchronizationRequested = true;
    if (this.#synchronizing) return this.#synchronizing;
    this.#operationOutcomes.clear();
    const running = this.#synchronizationGate.runExclusive(() =>
      this.#drainSynchronizationRequests(),
    );
    this.#synchronizing = running;
    void running.then(
      () => {
        if (this.#synchronizing === running) this.#synchronizing = null;
      },
      () => {
        if (this.#synchronizing === running) this.#synchronizing = null;
      },
    );
    return running;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#synchronizationRequested = false;
    await this.#synchronizing;
    await this.#refreshing;
  }

  async operationOutcome(
    operationId: string,
  ): Promise<OperationSynchronizationOutcome | undefined> {
    return (await this.#operationSnapshot(operationId)).outcome;
  }

  async #operationSnapshot(
    operationId: string,
    expectedOperation?: PendingOperationRecord,
  ): Promise<{
    outcome: OperationSynchronizationOutcome | undefined;
    pending: PendingOperationRecord | undefined;
  }> {
    const transaction = this.#database.transaction(
      ["settings", "pendingOperations", "conflicts"],
      "readonly",
    );
    const [receipt, conflict, pending] = await Promise.all([
      transaction.objectStore("settings").get(operationOutcomeKey(operationId)),
      transaction.objectStore("conflicts").get(operationId),
      transaction.objectStore("pendingOperations").get(operationId),
    ]);
    await transaction.done;
    const saved = parseOperationReceipt(receipt?.value);
    const identity = expectedOperation ?? pending;
    if (
      saved?.operationId === operationId &&
      (!identity || (await isReceiptForOperation(saved, identity)))
    ) {
      return {
        outcome: {
          status: "saved",
          operationId: saved.operationId,
          path: saved.path,
          revision: saved.revision,
          ...(saved.merged === true ? { merged: true } : {}),
          ...(saved.contentDigest
            ? { contentDigest: saved.contentDigest }
            : {}),
        },
        pending,
      };
    }
    if (conflict && (!identity || isConflictForOperation(identity, conflict))) {
      return { outcome: { status: "conflict", operationId }, pending };
    }
    if (pending) {
      return { outcome: { status: "pending", operationId }, pending };
    }
    return { outcome: undefined, pending: undefined };
  }

  async synchronizeOperation(
    operationId: string,
  ): Promise<Exclude<OperationSynchronizationOutcome, { status: "pending" }>> {
    const { outcome: before, pending: expectedOperation } =
      await this.#operationSnapshot(operationId);
    if (before?.status === "saved" || before?.status === "conflict") {
      return before;
    }
    if (!before || !expectedOperation) {
      return { status: "retryable", operationId, kind: "deferred" };
    }

    await this.synchronize();
    const after = (
      await this.#operationSnapshot(operationId, expectedOperation)
    ).outcome;
    const explicit = this.#operationOutcomes.get(operationId);
    if (
      after?.status === "saved" &&
      explicit?.outcome.status === "saved" &&
      isSameOperationIdentity(expectedOperation, explicit.operation)
    ) {
      return explicit.outcome;
    }
    if (after?.status === "saved" || after?.status === "conflict") {
      return after;
    }
    return !explicit ||
      !isSameOperationIdentity(expectedOperation, explicit.operation)
      ? { status: "retryable", operationId, kind: "deferred" }
      : explicit.outcome;
  }

  async retireOperationOutcome(operationId: string): Promise<void> {
    await this.#database.delete("settings", operationOutcomeKey(operationId));
  }

  observeEditingOperation(
    operation: PendingOperationRecord,
    pendingCount: number,
  ): void {
    this.#editingOperation = { ...operation };
    this.#update({
      pendingCount,
      status: this.#state.conflicts.length > 0 ? "conflict" : "offline",
    });
  }

  releaseEditingOperation(path: string): void {
    if (this.#editingOperation?.path === path) this.#editingOperation = null;
  }

  async #confirmEditingOperation(): Promise<void> {
    const operation = this.#editingOperation;
    if (!operation) return;
    const { outcome } = await this.#operationSnapshot(
      operation.operationId,
      operation,
    );
    if (outcome?.status !== "saved" || !outcome.contentDigest) return;
    const content = await this.#vault.read(outcome.path);
    if (!content || (await sha256Digest(content)) !== outcome.contentDigest)
      return;
    if (this.#editingOperation !== operation) return;
    this.#update({
      confirmedSave: {
        operationId: operation.operationId,
        path: operation.path,
        baseRevision: operation.baseRevision,
        savedValue: operation.content,
        revision: outcome.revision,
        content: decoder.decode(content),
        ...(outcome.merged === true ? { merged: true } : {}),
      },
    });
    await this.retireOperationOutcome(operation.operationId);
  }

  async #drainSynchronizationRequests(): Promise<void> {
    let passes = 0;
    while (
      !this.#stopped &&
      this.#synchronizationRequested &&
      passes < MAX_SYNCHRONIZATION_PASSES
    ) {
      this.#synchronizationRequested = false;
      passes += 1;
      await this.#synchronizeOnce();
    }
    await this.#confirmEditingOperation();
    if (!this.#synchronizationRequested) return;

    this.#synchronizationRequested = false;
    const conflicts = await this.#database.getAll("conflicts");
    const pendingCount = await this.#database.count("pendingOperations");
    this.#update({
      conflicts,
      pendingCount,
      status:
        conflicts.length > 0
          ? "conflict"
          : pendingCount > 0
            ? "offline"
            : "synced",
    });
  }

  async #synchronizeOnce(): Promise<void> {
    try {
      await this.#offlineMoveReconciler?.(false);
    } catch (error) {
      const pendingMoves = (await this.#database.getAll("moveIntents")).filter(
        (intent) => intent.offline,
      );
      this.#update({
        status: error instanceof NetworkError ? "offline" : "save_error",
        pendingCount:
          (await this.#database.count("pendingOperations")) +
          pendingMoves.length,
      });
      return;
    }
    const moveIntents = await this.#database.getAll("moveIntents");
    const allPending = (await this.#database.getAll("pendingOperations")).sort(
      byCreatedAt,
    );
    const moveDependencyIds = new Set(
      moveIntents.flatMap((intent) =>
        intent.status === "queued"
          ? (intent.offline?.dependencies
              ?.filter(
                (dependency) =>
                  !intent.offline?.completedDependencies?.includes(
                    dependency.operationId,
                  ),
              )
              .map((dependency) => dependency.operationId) ?? [])
          : [],
      ),
    );
    const unresolved = moveIntents.filter(
      (intent) => intent.status !== "completed",
    );
    const moveRecoveryUnresolved = unresolved.some(
      (intent) =>
        !intent.offline ||
        intent.status !== "queued" ||
        !intent.offline.dependencies?.some((dependency) =>
          [...allPending, ...moveIntents].some(
            (operation) => operation.operationId === dependency.operationId,
          ),
        ),
    );
    if (moveRecoveryUnresolved) {
      this.#moveRecoveryBlocked = true;
      this.#update({
        status: "save_error",
        pendingCount:
          (await this.#database.count("pendingOperations")) +
          (await this.#database.count("moveIntents")),
      });
      return;
    }
    const pending = unresolved.length
      ? allPending.filter((operation) =>
          moveDependencyIds.has(operation.operationId),
        )
      : allPending;
    if (pending.length === 0) {
      const conflicts = await this.#database.getAll("conflicts");
      this.#update({
        conflicts,
        pendingCount: 0,
        status: conflicts.length > 0 ? "conflict" : "synced",
      });
      return;
    }
    this.#update({ status: "syncing", pendingCount: pending.length });

    for (const operation of pending) {
      if (this.#stopped) return;
      let currentOperation = operation.trash
        ? await this.#mutationGate.runExclusive(async () => {
            const current = await this.#database.get(
              "pendingOperations",
              operation.operationId,
            );
            if (!current?.trash || !isSameOperationIdentity(operation, current))
              return undefined;
            if (
              current.trash.items.some(
                (item) => item.pendingOperationId && !item.confirmed,
              )
            )
              return undefined;
            if (!current.trash.started) {
              for (const root of current.trash.roots ?? current.trash.items) {
                const item = current.trash.items.find(
                  (item) => item.path === root.path,
                );
                if (item?.replica.entryType !== "directory") continue;
                const descendants = current.trash.items.filter((entry) =>
                  entry.path.startsWith(`${root.path}/`),
                );
                if (
                  ![item, ...descendants].some(
                    (entry) => entry.pendingOperationId,
                  )
                )
                  continue;
                const snapshot = descendants.map(
                  (entry): DirectoryContentEntry =>
                    entry.replica.entryType === "directory"
                      ? [entry.path.slice(root.path.length + 1), "directory"]
                      : [
                          entry.path.slice(root.path.length + 1),
                          entry.replica.entryType === "symlink"
                            ? "symlink"
                            : "file",
                          entry.confirmed?.revision ?? entry.baseRevision,
                        ],
                );
                item.confirmed = {
                  revision: `${descendants.length ? DIRECTORY_CONTENT_REVISION_PREFIX : ""}${await sha256Digest(encoder.encode(serializeDirectoryContent(snapshot)))}`,
                  content: new Uint8Array(),
                };
              }
              current.trash.started = true;
              await this.#database.put("pendingOperations", current);
            }
            return current;
          })
        : operation.baseRevision.startsWith("local-create:")
          ? await this.#mutationGate.runExclusive(async () => {
              const current = await this.#database.get(
                "pendingOperations",
                operation.operationId,
              );
              if (!isSameOperationIdentity(operation, current))
                return undefined;
              if (!current) return undefined;
              if (
                !current.createFile &&
                current.baseRevision.startsWith("local-create:")
              ) {
                if (!current.resolvedBaseRevision) {
                  const revision = await this.#database.get(
                    "settings",
                    `createdRevision:${current.baseRevision}`,
                  );
                  if (typeof revision?.value !== "string") return undefined;
                  current.resolvedBaseRevision = revision.value;
                  await this.#database.put("pendingOperations", current);
                }
              }
              return current;
            })
          : operation;
      if (operation.upload?.copy) {
        currentOperation = await this.#mutationGate.runExclusive(async () => {
          const current = await this.#database.get(
            "pendingOperations",
            operation.operationId,
          );
          if (!current?.upload || !isSameOperationIdentity(operation, current))
            return undefined;
          current.upload.started = true;
          await this.#database.put("pendingOperations", current);
          return current;
        });
        this.#update({ pendingCopy: undefined });
      }
      if (!currentOperation) continue;
      let result: SaveResult;
      try {
        result = await this.#transport.save({
          ...currentOperation,
          content: currentOperation.resolvedContent ?? currentOperation.content,
          baseRevision:
            currentOperation.resolvedBaseRevision ??
            currentOperation.baseRevision,
        });
      } catch {
        this.#operationOutcomes.set(operation.operationId, {
          operation,
          outcome: {
            status: "retryable",
            operationId: operation.operationId,
            kind: "transport",
          },
        });
        this.#update({ status: "save_error" });
        return;
      }

      if (result.status === "copy_rejected") {
        await this.#mutationGate.runExclusive(async () => {
          const current = await this.#database.get(
            "pendingOperations",
            operation.operationId,
          );
          if (current?.upload && isSameOperationIdentity(operation, current)) {
            delete current.upload.started;
            await this.#database.put("pendingOperations", current);
          }
        });
        const paths = operation.upload?.copyItems?.map(
          (item) => item.destinationPath,
        ) ?? [operation.path];
        this.#update({
          status: "save_error",
          pendingCopy: {
            operationId: operation.operationId,
            paths,
            copy: operation.upload?.copy ?? "single",
          },
          rejectedCopy: { operationId: operation.operationId, paths },
        });
        return;
      }
      if (result.status === "trash_rejected") {
        await this.#mutationGate.runExclusive(async () => {
          const current = await this.#database.get(
            "pendingOperations",
            operation.operationId,
          );
          if (current?.trash && isSameOperationIdentity(operation, current)) {
            delete current.trash.started;
            await this.#database.put("pendingOperations", current);
          }
        });
        this.#update({
          status: "save_error",
          rejectedTrash: {
            operationId: operation.operationId,
            paths: (operation.trash?.roots ?? operation.trash?.items)?.map(
              (item) => item.path,
            ) ?? [operation.path],
          },
        });
        return;
      }
      if (result.status === "failed") {
        this.#operationOutcomes.set(operation.operationId, {
          operation,
          outcome: {
            status: "retryable",
            operationId: operation.operationId,
            kind: result.kind,
          },
        });
        this.#update({
          status: result.kind === "network" ? "offline" : "save_error",
        });
        return;
      }

      if (result.status === "trash_conflicts" && currentOperation.trash) {
        const trash = currentOperation.trash;
        await this.#mutationGate.runExclusive(async () => {
          const transaction = this.#database.transaction(
            ["pendingOperations", "conflicts"],
            "readwrite",
          );
          const current = await transaction
            .objectStore("pendingOperations")
            .get(operation.operationId);
          if (isSameOperationIdentity(operation, current)) {
            for (const [index, item] of trash.items.entries()) {
              if (item.replica.entryType === "directory") continue;
              const server = result.files.find(
                (entry) => entry.path === item.path,
              );
              await transaction.objectStore("conflicts").put({
                operationId: `${operation.operationId}:trash:${index}`,
                path: item.path,
                baseRevision: item.confirmed?.revision ?? item.baseRevision,
                createdAt: operation.createdAt,
                trash: {
                  ...trash,
                  items: [item],
                  ...(trash.roots
                    ? {
                        roots: trash.roots.filter(
                          (root) =>
                            item.path === root.path ||
                            item.path.startsWith(`${root.path}/`),
                        ),
                      }
                    : {}),
                },
                localValue:
                  item.replica.kind === "binary"
                    ? ""
                    : decoder.decode(item.confirmed?.content ?? item.content),
                ...(item.replica.kind === "binary"
                  ? { localBytes: item.confirmed?.content ?? item.content }
                  : {}),
                serverValue: server?.serverValue ?? "",
                serverRevision: server?.serverRevision ?? "",
                ...(server?.serverRevision
                  ? {
                      serverBytes: server.serverBytes,
                      serverMediaType: server.serverMediaType,
                      serverLinkTarget: server.serverLinkTarget,
                      serverUpdatedAt: server.serverUpdatedAt,
                      ...(server.serverTextFormat
                        ? { serverTextFormat: server.serverTextFormat }
                        : {}),
                    }
                  : { serverDeleted: true }),
              });
            }
            await transaction
              .objectStore("pendingOperations")
              .delete(operation.operationId);
          }
          await transaction.done;
        });
        if (this.#state.pendingTrash?.operationId === operation.operationId)
          this.#update({ pendingTrash: undefined });
        continue;
      }
      if (result.status === "trash_conflicts") {
        this.#update({ status: "save_error" });
        return;
      }
      if (result.status === "saved" && currentOperation.trash) {
        const trash = currentOperation.trash;
        await this.#mutationGate.runExclusive(async () => {
          const current = await this.#database.get(
            "pendingOperations",
            operation.operationId,
          );
          if (!isSameOperationIdentity(operation, current)) return;
          const protectedPaths = new Set([
            ...(await this.#database.getAll("drafts")).map(
              (entry) => entry.path,
            ),
            ...(await this.#database.getAll("pendingOperations"))
              .filter((entry) => entry.operationId !== operation.operationId)
              .flatMap(
                (entry) =>
                  entry.trash?.items.map((item) => item.path) ??
                  entry.upload?.files?.map((file) => file.path) ?? [entry.path],
              ),
          ]);
          const removed = trash.items.filter(
            (item) =>
              ![...protectedPaths].some(
                (path) =>
                  path === item.path || path.startsWith(`${item.path}/`),
              ),
          );
          for (const item of removed)
            if (item.replica.entryType === "file")
              await this.#vault.remove(item.path);
          const transaction = this.#database.transaction(
            ["pendingOperations", "replica", "settings"],
            "readwrite",
          );
          if (removed.length > 0) {
            const settings = transaction.objectStore("settings");
            const epoch = await settings.get("mutationEpoch");
            await settings.put({
              key: "mutationEpoch",
              value: typeof epoch?.value === "number" ? epoch.value + 1 : 1,
            });
          }
          for (const item of removed)
            await transaction.objectStore("replica").delete(item.path);
          await transaction
            .objectStore("pendingOperations")
            .delete(operation.operationId);
          await transaction.done;
          this.#update({
            pendingTrash:
              this.#state.pendingTrash?.operationId === operation.operationId
                ? undefined
                : this.#state.pendingTrash,
            confirmedTrash: {
              operationId: operation.operationId,
              paths: (trash.roots ?? trash.items).map((item) => item.path),
              batch: trash.batch === true,
            },
          });
        });
        continue;
      }
      const upload = operation.upload;
      if (result.status === "upload_conflicts" && upload?.files) {
        const files = upload.files;
        await this.#mutationGate.runExclusive(async () => {
          const transaction = this.#database.transaction(
            ["pendingOperations", "conflicts", "replica", "drafts"],
            "readwrite",
          );
          const current = await transaction
            .objectStore("pendingOperations")
            .get(operation.operationId);
          if (isSameOperationIdentity(operation, current)) {
            for (const [index, file] of files.entries()) {
              const server = result.files.find(
                (entry) => entry.path === file.path,
              );
              const operationId = `${operation.operationId}:upload:${index}`;
              const { files: _, ...singleUpload } = upload;
              let content = file.content;
              if (file.textFormat) {
                const related = (
                  await transaction.objectStore("pendingOperations").getAll()
                )
                  .filter(
                    (candidate) =>
                      candidate.path === file.path &&
                      !candidate.upload &&
                      !candidate.trash,
                  )
                  .sort(byCreatedAt);
                const latest = related.at(-1);
                const draft = await transaction
                  .objectStore("drafts")
                  .get(file.path);
                const value =
                  draft && (!latest || draft.updatedAt >= latest.createdAt)
                    ? draft.content
                    : latest?.content;
                if (value !== undefined)
                  content = encodeEditableText(value, file.textFormat);
                for (const candidate of related)
                  await transaction
                    .objectStore("pendingOperations")
                    .delete(candidate.operationId);
              }
              const conflict: ConflictRecord = {
                operationId,
                path: file.path,
                baseRevision: operation.baseRevision,
                createdAt: operation.createdAt,
                localValue: "",
                serverValue: "",
                upload: {
                  ...singleUpload,
                  content,
                  mediaType: file.mediaType,
                },
                serverRevision: server?.serverRevision ?? "",
                ...(server?.serverBytes
                  ? {
                      serverBytes: server.serverBytes,
                      serverMediaType: server.serverMediaType,
                      serverUpdatedAt: server.serverUpdatedAt,
                    }
                  : { serverDeleted: true }),
              };
              await transaction.objectStore("conflicts").put(conflict);
              const replica = await transaction
                .objectStore("replica")
                .get(file.path);
              if (replica)
                await transaction
                  .objectStore("replica")
                  .put({ ...replica, uploadOperationId: operationId });
            }
            await transaction
              .objectStore("pendingOperations")
              .delete(operation.operationId);
          }
          await transaction.done;
        });
        continue;
      }
      if (result.status === "upload_conflicts") {
        this.#update({ status: "save_error" });
        return;
      }
      if (result.status === "conflict" || result.status === "deleted") {
        this.#operationOutcomes.set(operation.operationId, {
          operation,
          outcome: {
            status: "conflict",
            operationId: operation.operationId,
          },
        });
        const { content, ...operationIdentity } = operation;
        const conflict: ConflictRecord = {
          ...operationIdentity,
          localValue: content,
          serverValue: result.status === "deleted" ? "" : result.serverValue,
          serverRevision:
            result.status === "deleted" ? "" : result.serverRevision,
          ...(result.status === "deleted"
            ? { serverDeleted: true as const }
            : {}),
          ...(result.status === "conflict" && result.serverUpdatedAt
            ? { serverUpdatedAt: result.serverUpdatedAt }
            : {}),
          ...(result.status === "conflict" && result.serverTextFormat
            ? { serverTextFormat: result.serverTextFormat }
            : {}),
          ...(result.status === "conflict" && result.serverBytes
            ? {
                serverBytes: result.serverBytes,
                serverMediaType: result.serverMediaType,
              }
            : {}),
        };
        await this.#mutationGate.runExclusive(async () => {
          if (
            result.status === "conflict" &&
            result.serverBytes &&
            !operation.upload
          ) {
            const replica = await this.#database.get("replica", operation.path);
            conflict.localBytes = replica?.textFormat
              ? encodeEditableText(
                  normalizeNewlines(
                    conflict.localValue,
                    replica.textFormat.newline,
                  ),
                  replica.textFormat,
                )
              : encoder.encode(conflict.localValue);
          }
          const transaction = this.#database.transaction(
            ["pendingOperations", "conflicts", "drafts"],
            "readwrite",
          );
          const pendingOperations =
            transaction.objectStore("pendingOperations");
          const currentPending = await pendingOperations.get(
            operation.operationId,
          );
          if (isSameOperationIdentity(operation, currentPending)) {
            if (operation.createFile) {
              const related = (await pendingOperations.getAll())
                .filter(
                  (candidate) =>
                    candidate.path === operation.path &&
                    candidate.baseRevision === operation.baseRevision,
                )
                .sort(byCreatedAt);
              const latest = related.at(-1);
              const draft = await transaction
                .objectStore("drafts")
                .get(operation.path);
              conflict.localValue =
                draft && (!latest || draft.updatedAt >= latest.createdAt)
                  ? draft.content
                  : (latest?.content ?? conflict.localValue);
              for (const candidate of related)
                await pendingOperations.delete(candidate.operationId);
            }
            await Promise.all([
              transaction.objectStore("conflicts").put(conflict),
              pendingOperations.delete(operation.operationId),
            ]);
          }
          await transaction.done;
        });
        continue;
      }

      const contentMerged =
        result.merged === true ||
        (currentOperation.resolvedContent !== undefined &&
          currentOperation.resolvedContent !== operation.content);
      const canonicalContent =
        result.content ?? currentOperation.resolvedContent ?? operation.content;
      const canonicalBytes =
        operation.upload?.content ?? encoder.encode(canonicalContent);
      let operationFingerprint: string;
      let contentDigest: string;
      try {
        operationFingerprint = await operationIdentityFingerprint(operation);
        contentDigest = await sha256Digest(canonicalBytes);
      } catch {
        this.#operationOutcomes.set(operation.operationId, {
          operation,
          outcome: {
            status: "retryable",
            operationId: operation.operationId,
            kind: "deferred",
          },
        });
        this.#update({ status: "save_error" });
        return;
      }

      let committed: boolean;
      let moveDependency = false;
      try {
        committed = await this.#mutationGate.runExclusive(async () => {
          const [current, currentPending] = await Promise.all([
            this.#database.get("replica", operation.path),
            this.#database.get("pendingOperations", operation.operationId),
          ]);
          const sameOperation = isSameOperationIdentity(
            operation,
            currentPending,
          );
          if (!sameOperation) return false;
          const dependentMoves = (
            await this.#database.getAll("moveIntents")
          ).filter((intent) =>
            intent.offline?.dependencies?.some(
              (dependency) => dependency.operationId === operation.operationId,
            ),
          );
          moveDependency = dependentMoves.length > 0;
          const moveOwnedPaths = new Set(
            dependentMoves.flatMap(
              (intent) =>
                intent.offline?.entries.map((entry) => entry.replica.path) ??
                [],
            ),
          );
          const originalCreatedRevision =
            current?.revision ??
            dependentMoves
              .flatMap((intent) => intent.offline?.entries ?? [])
              .find((entry) => entry.replica.path === operation.path)?.replica
              .revision;
          const createdUploads = operation.upload?.files
            ? creationReplicas(operation)
            : undefined;
          const uploadedReplicas = createdUploads?.map((replica) => {
            const revision = result.uploadedEntries?.find(
              (entry) => entry.path === replica.path,
            )?.revision;
            if (!revision) throw new Error("upload_revision_missing");
            return {
              ...replica,
              synced: true,
              revision,
              uploadOperationId: undefined,
            };
          });
          for (const file of operationContentFiles(operation, canonicalContent))
            if (!moveOwnedPaths.has(file.path))
              await this.#vault.write(file.path, file.content);
          const transaction = this.#database.transaction(
            [
              "replica",
              "pendingOperations",
              "settings",
              "moveIntents",
              "conflicts",
            ],
            "readwrite",
          );
          const pendingOperations =
            transaction.objectStore("pendingOperations");
          const requests: Array<PromiseLike<unknown>> = uploadedReplicas
            ? uploadedReplicas
                .filter((replica) => !moveOwnedPaths.has(replica.path))
                .map((replica) =>
                  transaction.objectStore("replica").put(replica),
                )
            : moveOwnedPaths.has(operation.path)
              ? []
              : [
                  transaction.objectStore("replica").put({
                    path: operation.path,
                    kind:
                      operation.upload && !operation.upload.textFormat
                        ? "binary"
                        : operation.createDirectory
                          ? "metadata"
                          : current?.kind === "html"
                            ? "html"
                            : "text",
                    revision: result.revision,
                    size: canonicalBytes.byteLength,
                    synced: true,
                    lastAccessed: Date.now(),
                    onlineOnly: false,
                    entryType: current?.entryType ?? "file",
                    hidden: current?.hidden,
                    updatedAt: result.updatedAt ?? current?.updatedAt,
                    ...(current?.textFormat
                      ? { textFormat: current.textFormat }
                      : {}),
                    ...(operation.upload
                      ? { mediaType: operation.upload.mediaType }
                      : {}),
                  }),
                ];
          for (const intent of dependentMoves) {
            if (!intent.offline) continue;
            const dependency = intent.offline.dependencies?.find(
              (dependency) => dependency.operationId === operation.operationId,
            );
            for (const entry of intent.offline.entries) {
              if (!dependency?.paths.includes(entry.replica.path)) continue;
              const revision =
                result.uploadedEntries?.find(
                  (file) => file.path === entry.replica.path,
                )?.revision ?? result.revision;
              entry.replica = {
                ...entry.replica,
                revision,
                synced: true,
                updatedAt: result.updatedAt ?? entry.replica.updatedAt,
                uploadOperationId: undefined,
              };
              const content = operationContentFiles(
                operation,
                canonicalContent,
              ).find((file) => file.path === entry.replica.path)?.content;
              if (content) entry.content = content;
              if (entry.replica.path in intent.offline.referenceRevisions)
                intent.offline.referenceRevisions[entry.replica.path] =
                  revision;
            }
            intent.offline.completedDependencies = [
              ...(intent.offline.completedDependencies ?? []),
              operation.operationId,
            ];
            requests.push(transaction.objectStore("moveIntents").put(intent));
          }
          requests.push(pendingOperations.delete(operation.operationId));
          for (const queued of await pendingOperations.getAll()) {
            if (
              !operation.upload &&
              !operation.createFile &&
              queued.baseRevision ===
                `local-create:${operation.operationId}:${encodeURIComponent(operation.path)}`
            ) {
              const merged = mergeText(
                operation.content,
                queued.content,
                canonicalContent,
              );
              if (merged === null) {
                requests.push(
                  transaction.objectStore("conflicts").put({
                    operationId: queued.operationId,
                    path: queued.path,
                    baseRevision: result.revision,
                    localValue: queued.content,
                    authoredAt: queued.authoredAt,
                    serverValue: canonicalContent,
                    serverRevision: result.revision,
                    ...(current?.textFormat
                      ? { serverTextFormat: current.textFormat }
                      : {}),
                    createdAt: queued.createdAt,
                  }),
                );
                requests.push(pendingOperations.delete(queued.operationId));
              } else {
                queued.resolvedBaseRevision = result.revision;
                queued.resolvedContent = merged;
                requests.push(pendingOperations.put(queued));
              }
            }
            if (
              !queued.trash?.items.some(
                (item) => item.pendingOperationId === operation.operationId,
              )
            )
              continue;
            for (const item of queued.trash.items) {
              if (item.pendingOperationId !== operation.operationId) continue;
              const uploaded = operation.upload?.files?.find(
                (file) => file.path === item.path,
              );
              const content =
                operation.createDirectory || uploaded?.entryType === "directory"
                  ? new Uint8Array()
                  : uploaded?.entryType === "symlink"
                    ? uploaded.content
                    : operationContentFiles(operation, canonicalContent).find(
                        (file) => file.path === item.path,
                      )?.content;
              const revision =
                result.uploadedEntries?.find((file) => file.path === item.path)
                  ?.revision ?? result.revision;
              if (content) item.confirmed = { revision, content };
            }
            requests.push(pendingOperations.put(queued));
          }
          if (uploadedReplicas && createdUploads)
            for (const [index, replica] of uploadedReplicas.entries()) {
              if (!replica.textFormat) continue;
              const local = createdUploads[index];
              requests.push(
                transaction.objectStore("settings").put({
                  key: `createdRevision:${local.revision}`,
                  value: replica.revision,
                }),
              );
            }
          if (operation.baseRevision.startsWith("local-create:")) {
            requests.push(
              transaction.objectStore("settings").put({
                key: `createdRevision:${operation.baseRevision}`,
                value: result.revision,
              }),
            );
          }
          if (
            operation.upload?.textFormat &&
            originalCreatedRevision?.startsWith("local-create:")
          )
            requests.push(
              transaction.objectStore("settings").put({
                key: `createdRevision:${originalCreatedRevision}`,
                value: result.revision,
              }),
            );
          if (currentPending?.confirmationRequired === true) {
            requests.push(
              transaction.objectStore("settings").put({
                key: operationOutcomeKey(operation.operationId),
                value: JSON.stringify({
                  operationId: operation.operationId,
                  path: operation.path,
                  revision: result.revision,
                  operationFingerprint,
                  contentDigest,
                  ...(contentMerged ? { merged: true } : {}),
                }),
              }),
            );
          }
          await Promise.all(requests);
          await transaction.done;
          return true;
        });
      } catch {
        this.#operationOutcomes.set(operation.operationId, {
          operation,
          outcome: {
            status: "retryable",
            operationId: operation.operationId,
            kind: "deferred",
          },
        });
        this.#update({ status: "save_error" });
        return;
      }
      if (!committed) {
        this.#operationOutcomes.set(operation.operationId, {
          operation,
          outcome: {
            status: "retryable",
            operationId: operation.operationId,
            kind: "deferred",
          },
        });
        continue;
      }
      this.#operationOutcomes.set(operation.operationId, {
        operation,
        outcome: {
          status: "saved",
          operationId: operation.operationId,
          path: operation.path,
          revision: result.revision,
          content: canonicalContent,
          ...(contentMerged ? { merged: true } : {}),
        },
      });
      if (operation.upload?.files && !moveDependency)
        this.#update({
          confirmedUploadBatch: {
            operationId: operation.operationId,
            paths:
              operation.upload.copyItems?.map((item) => item.destinationPath) ??
              operation.upload.files.map((file) => file.path),
            ...(operation.upload.copy ? { copy: operation.upload.copy } : {}),
          },
        });
      if (!operation.upload && !operation.createDirectory && !moveDependency)
        this.#update({
          confirmedSave: {
            operationId: operation.operationId,
            path: operation.path,
            baseRevision: operation.baseRevision,
            savedValue: operation.content,
            revision: result.revision,
            content: canonicalContent,
            ...(contentMerged ? { merged: true } : {}),
          },
        });
    }

    if (unresolved.length) {
      try {
        await this.#offlineMoveReconciler?.(false);
      } catch (error) {
        this.#update({
          status: error instanceof NetworkError ? "offline" : "save_error",
        });
        return;
      }
      const remainingMoves = await this.#database.count("moveIntents");
      if (remainingMoves) {
        this.#update({
          status: "save_error",
          conflicts: await this.#database.getAll("conflicts"),
          pendingCount:
            (await this.#database.count("pendingOperations")) + remainingMoves,
        });
        return;
      }
      this.#synchronizationRequested =
        (await this.#database.count("pendingOperations")) > 0;
    }
    const conflicts = await this.#database.getAll("conflicts");
    const pendingCount = await this.#database.count("pendingOperations");
    this.#update({
      conflicts,
      pendingCount,
      status:
        conflicts.length > 0
          ? "conflict"
          : pendingCount > 0
            ? "offline"
            : "synced",
    });
  }

  async cancelCopy(operationId: string): Promise<boolean> {
    return this.#mutationGate.runExclusive(async () => {
      const operation = await this.#database.get(
        "pendingOperations",
        operationId,
      );
      if (this.#stopped || !operation?.upload?.copy || operation.upload.started)
        return false;
      const paths = new Set(
        operation.upload.files?.map((file) => file.path) ?? [],
      );
      const roots = operation.upload.copyItems?.map(
        (item) => item.destinationPath,
      ) ?? [...paths];
      const inside = (path: string) =>
        roots.some((root) => path === root || path.startsWith(`${root}/`));
      const pending = await this.#database.getAll("pendingOperations");
      if (
        pending.some(
          (entry) =>
            entry.operationId !== operationId &&
            (inside(entry.path) ||
              entry.upload?.files?.some((file) => inside(file.path))),
        ) ||
        (await this.#database.getAll("drafts")).some((draft) =>
          inside(draft.path),
        )
      )
        throw new Error("copy_blocked_by_unsynced_work");
      for (const file of operationContentFiles(operation))
        await this.#vault.remove(file.path);
      const transaction = this.#database.transaction(
        ["replica", "pendingOperations"],
        "readwrite",
      );
      await transaction.objectStore("pendingOperations").delete(operationId);
      for (const path of paths)
        await transaction.objectStore("replica").delete(path);
      await transaction.done;
      this.#update({
        pendingCopy: undefined,
        rejectedCopy: undefined,
        pendingCount: pending.length - 1,
        status: pending.length > 1 ? "offline" : "synced",
      });
      return true;
    });
  }

  async cancelTrash(operationId: string): Promise<boolean> {
    return this.#mutationGate.runExclusive(async () => {
      if (this.#stopped) throw new Error("sync_stopped");
      const operation = await this.#database.get(
        "pendingOperations",
        operationId,
      );
      if (!operation?.trash || operation.trash.started) return false;
      await this.#database.delete("pendingOperations", operationId);
      const pendingCount = await this.#database.count("pendingOperations");
      const conflicts = await this.#database.getAll("conflicts");
      this.#update({
        pendingTrash:
          this.#state.pendingTrash?.operationId === operationId
            ? undefined
            : this.#state.pendingTrash,
        pendingCount,
        conflicts,
        status: conflicts.length
          ? "conflict"
          : pendingCount
            ? "offline"
            : "synced",
      });
      return true;
    });
  }

  markMoveRecoveryBlocked(): void {
    this.#moveRecoveryBlocked = true;
    this.#update({ status: "save_error" });
  }

  setOfflineMoveReconciler(
    reconcile: (localOnly: boolean) => Promise<void>,
  ): void {
    this.#offlineMoveReconciler = reconcile;
  }

  observeOfflineMove(
    intent: MoveIntentRecord | undefined,
    confirmed = false,
  ): void {
    this.#update({
      pendingMove: confirmed ? undefined : intent,
      ...(!confirmed ? { confirmedMove: undefined } : {}),
      ...(confirmed
        ? { confirmedMove: intent, rejectedMove: undefined }
        : { rejectedMove: intent?.status === "conflict" ? intent : undefined }),
    });
  }

  async resumeAfterMoveRecovery(): Promise<void> {
    if (!this.#moveRecoveryBlocked) return;
    const unresolved = (await this.#database.getAll("moveIntents")).some(
      (intent) => intent.status !== "completed",
    );
    if (unresolved) return;
    this.#moveRecoveryBlocked = false;
    const conflicts = await this.#database.getAll("conflicts");
    const pendingCount = await this.#database.count("pendingOperations");
    this.#update({
      conflicts,
      pendingCount,
      status:
        conflicts.length > 0
          ? "conflict"
          : pendingCount > 0
            ? "offline"
            : "synced",
    });
  }

  async discardDeletedConflict(operationId: string): Promise<string> {
    return this.#synchronizationGate.runExclusive(() =>
      this.#mutationGate.runExclusive(async () => {
        if (this.#stopped) throw new Error("sync_stopped");
        const candidate = await this.#database.get("conflicts", operationId);
        if (
          !candidate?.serverDeleted ||
          candidate.upload ||
          candidate.trash ||
          candidate.localBytes
        )
          throw new Error("deleted_recovery_unavailable");
        const conflicts = await this.#database.getAll("conflicts");
        const pending = await this.#database.getAll("pendingOperations");
        const sourceConflicts = conflicts.filter(
          (item) => item.path === candidate.path,
        );
        const sourcePending = pending.filter(
          (item) => item.path === candidate.path,
        );
        if (
          sourceConflicts.some(
            (item) =>
              !item.serverDeleted ||
              item.upload ||
              item.trash ||
              item.localBytes,
          ) ||
          sourcePending.some(
            (item) =>
              item.upload ||
              item.trash ||
              item.createFile ||
              item.createDirectory,
          )
        )
          throw new Error("deleted_recovery_changed");
        await this.#vault.remove(candidate.path);
        const transaction = this.#database.transaction(
          ["conflicts", "drafts", "replica", "pendingOperations"],
          "readwrite",
        );
        for (const item of sourceConflicts)
          await transaction.objectStore("conflicts").delete(item.operationId);
        for (const item of sourcePending)
          await transaction
            .objectStore("pendingOperations")
            .delete(item.operationId);
        await transaction.objectStore("drafts").delete(candidate.path);
        await transaction.objectStore("replica").delete(candidate.path);
        await transaction.done;
        this.releaseEditingOperation(candidate.path);
        const remaining = await this.#database.getAll("conflicts");
        const pendingCount = await this.#database.count("pendingOperations");
        this.#update({
          conflicts: remaining,
          pendingCount,
          status: remaining.length
            ? "conflict"
            : pendingCount
              ? "offline"
              : "synced",
        });
        return candidate.path;
      }),
    );
  }

  async restoreDeletedConflict(
    operationId: string,
    destinationPath: string,
    content: string,
  ): Promise<{ path: string; content: string; revision: string }> {
    return this.#synchronizationGate.runExclusive(() =>
      this.#mutationGate.runExclusive(async () => {
        if (this.#stopped) throw new Error("sync_stopped");
        const conflict = await this.#database.get("conflicts", operationId);
        if (
          !conflict?.serverDeleted ||
          conflict.upload ||
          conflict.trash ||
          conflict.localBytes
        )
          throw new Error("deleted_recovery_unavailable");
        const draft = await this.#database.get("drafts", conflict.path);
        const conflicts = await this.#database.getAll("conflicts");
        const sourceConflicts = conflicts.filter(
          (item) => item.path === conflict.path,
        );
        const latest =
          sourceConflicts
            .sort((left, right) => left.createdAt - right.createdAt)
            .at(-1) ?? conflict;
        const pending = await this.#database.getAll("pendingOperations");
        const sourcePending = pending.filter(
          (item) => item.path === conflict.path,
        );
        const latestPending = sourcePending.sort(byCreatedAt).at(-1);
        const selectedDraft =
          draft &&
          (!latestPending || draft.updatedAt >= latestPending.createdAt)
            ? draft
            : undefined;
        const latestContent =
          selectedDraft?.content ?? latestPending?.content ?? latest.localValue;
        const authoredAt = selectedDraft
          ? selectedDraft.authoredAt
          : latestPending
            ? latestPending.authoredAt
            : latest.authoredAt;
        if (
          content !== latestContent ||
          sourceConflicts.some(
            (item) =>
              !item.serverDeleted ||
              item.upload ||
              item.trash ||
              item.localBytes,
          ) ||
          sourcePending.some(
            (item) =>
              item.upload ||
              item.trash ||
              item.createFile ||
              item.createDirectory,
          ) ||
          (destinationPath !== conflict.path &&
            pending.some((item) => item.path === destinationPath))
        )
          throw new Error("deleted_recovery_changed");
        if (
          destinationPath !== conflict.path &&
          ((await this.#database.get("replica", destinationPath))?.synced ===
            false ||
            (await this.#database.get("drafts", destinationPath)) ||
            conflicts.some((item) => item.path === destinationPath))
        )
          throw new Error("destination_exists");
        if (authoredAt !== undefined && hasMarkdownExtension(destinationPath))
          content = applyManagedTimestamps(
            content,
            authoredAt,
            content.includes("\r\n") ? "crlf" : "lf",
            false, // Recovery has no evidence for a missing original creation time.
          ).content;
        const bytes = encoder.encode(content);
        // The server ledger can replay a successful upload after a lost response or reload.
        const recoveryId = `restore-deleted:${await sha256Digest(
          encoder.encode(
            JSON.stringify([operationId, destinationPath, content]),
          ),
        )}`;
        const result = await this.#transport.save({
          operationId: recoveryId,
          path: destinationPath,
          content,
          baseRevision: conflict.baseRevision,
          createdAt: Date.now(),
          upload: {
            actor: "user",
            client: "slate-web",
            content: bytes,
            mediaType: "text/plain",
          },
        });
        if (result.status === "conflict") throw new Error("destination_exists");
        if (result.status !== "saved")
          throw new Error("deleted_recovery_failed");
        await this.#vault.write(destinationPath, bytes);
        if (destinationPath !== conflict.path)
          await this.#vault.remove(conflict.path);
        const transaction = this.#database.transaction(
          ["conflicts", "drafts", "replica", "pendingOperations"],
          "readwrite",
        );
        for (const item of sourceConflicts)
          await transaction.objectStore("conflicts").delete(item.operationId);
        for (const item of sourcePending)
          await transaction
            .objectStore("pendingOperations")
            .delete(item.operationId);
        await transaction.objectStore("drafts").delete(conflict.path);
        if (destinationPath !== conflict.path)
          await transaction.objectStore("replica").delete(conflict.path);
        await transaction.objectStore("replica").put({
          path: destinationPath,
          revision: result.revision,
          kind: /\.html?$/i.test(destinationPath) ? "html" : "text",
          entryType: "file",
          size: bytes.byteLength,
          synced: true,
          lastAccessed: Date.now(),
          onlineOnly: false,
          updatedAt: result.updatedAt,
          textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
        });
        await transaction.done;
        const remaining = await this.#database.getAll("conflicts");
        this.#update({
          conflicts: remaining,
          pendingCount: pending.length - sourcePending.length,
          status: remaining.length
            ? "conflict"
            : pending.length > sourcePending.length
              ? "offline"
              : "synced",
        });
        return { path: destinationPath, content, revision: result.revision };
      }),
    );
  }

  async resolveConflict(
    operationId: string,
    choice: "local" | "server",
    selectedContent?: string,
  ): Promise<SyncOperation | undefined> {
    return this.#mutationGate.runExclusive(async () => {
      const conflict = await this.#database.get("conflicts", operationId);
      if (!conflict) throw new Error("conflict_not_found");
      if (conflict.serverDeleted)
        throw new Error("deleted_file_recovery_required");
      if (
        (conflict.createFile || conflict.upload || conflict.trash) &&
        choice === "local"
      )
        throw new Error("creation_conflict_requires_copy");
      if (conflict.serverBytes && choice === "local")
        throw new Error("binary_conflict_requires_copy");

      const currentSelectionDraft = await this.#database.get(
        "drafts",
        conflict.path,
      );
      const draft =
        selectedContent === undefined ||
        currentSelectionDraft?.content === selectedContent
          ? currentSelectionDraft
          : undefined;
      const pending = (await this.#database.getAll("pendingOperations"))
        .filter(
          (item) =>
            item.path === conflict.path &&
            !item.upload &&
            !item.trash &&
            !item.createDirectory &&
            !item.createFile &&
            (selectedContent === undefined ||
              (item.resolvedContent ?? item.content) === selectedContent ||
              item.createdAt <= (draft?.updatedAt ?? conflict.createdAt)),
        )
        .sort(byCreatedAt);
      const latestPending = pending.at(-1);
      const latestDraft =
        draft && (!latestPending || draft.updatedAt >= latestPending.createdAt)
          ? draft
          : undefined;
      let replacement: SyncOperation | undefined;
      if (choice === "server") {
        const content =
          conflict.serverBytes ?? encoder.encode(conflict.serverValue);
        if (conflict.serverLinkTarget === undefined)
          await this.#vault.write(conflict.path, content);
        const current = await this.#database.get("replica", conflict.path);
        const transaction = this.#database.transaction(
          ["conflicts", "replica", "drafts", "pendingOperations"],
          "readwrite",
        );
        await transaction.objectStore("replica").put({
          path: conflict.path,
          kind:
            conflict.serverLinkTarget !== undefined
              ? "metadata"
              : conflict.serverBytes
                ? "binary"
                : conflict.upload
                  ? "binary"
                  : current?.kind === "html"
                    ? "html"
                    : "text",
          revision: conflict.serverRevision,
          size: content.byteLength,
          synced: true,
          lastAccessed: Date.now(),
          onlineOnly: false,
          entryType:
            conflict.serverLinkTarget !== undefined ? "symlink" : "file",
          ...(conflict.serverLinkTarget !== undefined
            ? { linkTarget: conflict.serverLinkTarget }
            : {}),
          hidden: current?.hidden,
          updatedAt: conflict.serverUpdatedAt ?? current?.updatedAt,
          ...(conflict.serverTextFormat
            ? { textFormat: conflict.serverTextFormat }
            : {}),
          ...(conflict.serverBytes || conflict.upload || conflict.trash
            ? { mediaType: conflict.serverMediaType ?? current?.mediaType }
            : {}),
        });
        await transaction.objectStore("conflicts").delete(operationId);
        const currentDraft = await transaction
          .objectStore("drafts")
          .get(conflict.path);
        if (
          draft &&
          currentDraft?.revision === draft.revision &&
          currentDraft.updatedAt === draft.updatedAt &&
          currentDraft.content === draft.content
        )
          await transaction.objectStore("drafts").delete(conflict.path);
        for (const item of pending)
          await transaction
            .objectStore("pendingOperations")
            .delete(item.operationId);
        await transaction.done;
      } else {
        replacement = {
          operationId: newOperationId(),
          path: conflict.path,
          baseRevision: conflict.serverRevision,
          content:
            latestDraft?.content ??
            latestPending?.resolvedContent ??
            latestPending?.content ??
            conflict.localValue,
          authoredAt:
            latestDraft?.authoredAt ??
            latestPending?.authoredAt ??
            conflict.authoredAt,
          createdAt: Date.now(),
        };
        const transaction = this.#database.transaction(
          ["conflicts", "pendingOperations", "drafts"],
          "readwrite",
        );
        await transaction.objectStore("pendingOperations").put(replacement);
        await transaction.objectStore("conflicts").delete(operationId);
        const currentDraft = await transaction
          .objectStore("drafts")
          .get(conflict.path);
        if (
          draft &&
          currentDraft?.revision === draft.revision &&
          currentDraft.updatedAt === draft.updatedAt &&
          currentDraft.content === draft.content
        )
          await transaction.objectStore("drafts").delete(conflict.path);
        for (const item of pending)
          await transaction
            .objectStore("pendingOperations")
            .delete(item.operationId);
        await transaction.done;
      }

      const conflicts = await this.#database.getAll("conflicts");
      const pendingCount = await this.#database.count("pendingOperations");
      this.#update({
        conflicts,
        pendingCount,
        status:
          conflicts.length > 0
            ? "conflict"
            : pendingCount > 0
              ? "offline"
              : "synced",
      });
      return replacement;
    });
  }

  async evictSyncedBinaries(bytesToFree: number): Promise<string[]> {
    const protectedPaths = new Set([
      ...(await this.#database.getAll("pendingOperations")).flatMap(
        (operation) =>
          operation.trash?.items.map((item) => item.path) ??
          operation.upload?.files?.map((file) => file.path) ?? [operation.path],
      ),
      ...(await this.#database.getAll("drafts")).map((draft) => draft.path),
      ...(await this.#database.getAll("conflicts")).map(
        (conflict) => conflict.path,
      ),
    ]);
    const candidates = (await this.#database.getAll("replica"))
      .filter(
        (entry) =>
          entry.kind === "binary" &&
          entry.synced &&
          !entry.onlineOnly &&
          !protectedPaths.has(entry.path),
      )
      .sort(
        (left, right) =>
          left.lastAccessed - right.lastAccessed ||
          left.path.localeCompare(right.path),
      );
    const evicted: string[] = [];
    let freed = 0;
    for (const entry of candidates) {
      if (freed >= bytesToFree) break;
      await this.#vault.remove(entry.path);
      await this.#database.put("replica", {
        ...entry,
        onlineOnly: true,
        cacheExclusion: "lru",
      });
      evicted.push(entry.path);
      freed += entry.size;
    }
    return evicted;
  }

  async #initialReplica(
    protectedPaths: Set<string>,
  ): Promise<RemoteEntry[] | null> {
    const before = await this.#mutationGate.runExclusive(async () => ({
      epoch: await mutationEpoch(this.#database),
      replicas: new Map(
        (await this.#database.getAll("replica")).map((entry) => [
          entry.path,
          entry,
        ]),
      ),
    }));
    const entries = await this.#transport.listEntries();
    entries.sort(
      (left, right) =>
        initialPriority(left) - initialPriority(right) ||
        left.path.localeCompare(right.path),
    );
    for (const entry of entries) {
      if (this.#stopped) break;
      if (entry.unavailable) continue;
      if (protectedPaths.has(entry.path)) continue;
      const snapshot = await this.#mutationGate.runExclusive(async () => ({
        epoch: await mutationEpoch(this.#database),
        replica: await this.#database.get("replica", entry.path),
      }));
      const original = before.replicas.get(entry.path);
      if (snapshot.epoch !== before.epoch) return null;
      if (
        snapshot.replica?.kind !== "metadata" &&
        !isSameReplicaVersion(original, snapshot.replica) &&
        !(
          snapshot.replica?.synced &&
          snapshot.replica.onlineOnly &&
          snapshot.replica.revision === entry.revision
        )
      )
        continue;
      let content: Uint8Array | undefined;
      let reused = false;
      try {
        const cached =
          entry.kind !== "metadata" &&
          snapshot.replica?.synced &&
          snapshot.replica.kind === entry.kind &&
          !snapshot.replica.onlineOnly &&
          snapshot.replica.revision === entry.revision
            ? await this.#vault.read(entry.path).catch(() => undefined)
            : undefined;
        reused =
          cached !== undefined &&
          (await sha256Digest(cached)) === entry.revision;
        content = reused
          ? cached
          : entry.kind === "metadata"
            ? undefined
            : bytes(await this.#transport.readEntry(entry));
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        entry.unavailable = true;
        continue;
      }
      await this.#mutationGate.runExclusive(async () => {
        const currentEpoch = await mutationEpoch(this.#database);
        const currentReplica = await this.#database.get("replica", entry.path);
        if (
          this.#stopped ||
          currentEpoch !== snapshot.epoch ||
          (!isSameReplicaVersion(currentReplica, snapshot.replica) &&
            !(
              currentReplica?.synced &&
              currentReplica.onlineOnly &&
              currentReplica.revision === entry.revision
            ))
        ) {
          return;
        }
        if (
          (await this.#database.get("drafts", entry.path)) ||
          (await this.#database.get(
            "settings",
            `mutationClaim:draft:${encodeURIComponent(entry.path)}`,
          )) ||
          (await this.#database.getAll("pendingOperations")).some((operation) =>
            (
              operation.trash?.items ??
              operation.upload?.files ?? [operation]
            ).some((file) => file.path === entry.path),
          ) ||
          (await this.#database.getAll("conflicts")).some(
            (conflict) => conflict.path === entry.path,
          )
        )
          return;
        if (content && !reused) {
          try {
            await this.#vault.write(entry.path, content);
          } catch (error) {
            if (!isQuotaExceeded(error)) throw error;
            await this.evictSyncedBinaries(content.byteLength);
            try {
              await this.#vault.write(entry.path, content);
            } catch (retryError) {
              if (!isQuotaExceeded(retryError)) throw retryError;
              if (entry.kind !== "binary" && entry.kind !== "other") {
                throw retryError;
              }
              await this.#database.put("replica", {
                ...entry,
                synced: true,
                lastAccessed: Date.now(),
                onlineOnly: true,
                cacheExclusion: "quota",
              });
              return;
            }
          }
        }
        await this.#database.put("replica", {
          ...entry,
          synced: true,
          lastAccessed: Date.now(),
          onlineOnly: false,
        });
      });
      if ((await mutationEpoch(this.#database)) !== before.epoch) return null;
    }
    return entries;
  }

  async #recoverDrafts(
    remoteEntries: RemoteEntry[],
    paths?: Set<string>,
  ): Promise<void> {
    const preceding = await this.#database.getAll("pendingOperations");
    const conflicts = await this.#database.getAll("conflicts");
    const protectedPaths = new Set([
      ...preceding.flatMap(
        (operation) =>
          operation.trash?.items.map((item) => item.path) ??
          operation.upload?.files?.map((file) => file.path) ?? [operation.path],
      ),
      ...conflicts.map((conflict) => conflict.path),
    ]);
    for (const draft of await this.#database.getAll("drafts")) {
      if (paths && !paths.has(draft.path)) continue;
      const recover = async () => {
        const prior = paths
          ? preceding
              .filter(
                (operation) =>
                  !operation.trash &&
                  (operation.path === draft.path ||
                    operation.upload?.files?.some(
                      (file) => file.path === draft.path,
                    )),
              )
              .sort(byCreatedAt)
              .at(-1)
          : undefined;
        if (
          protectedPaths.has(draft.path) &&
          (!prior ||
            conflicts.some((conflict) => conflict.path === draft.path) ||
            preceding.some((operation) =>
              operation.trash?.items.some((item) => item.path === draft.path),
            ))
        )
          return;
        const replica = await this.#database.get("replica", draft.path);
        if (
          !replica ||
          (replica.kind !== "text" && replica.kind !== "html") ||
          replica.onlineOnly
        ) {
          return;
        }
        if (!draft.baseRevision) {
          const remote = remoteEntries.find(
            (entry) =>
              entry.path === draft.path &&
              (entry.kind === "text" || entry.kind === "html"),
          );
          if (!remote) return;
          const serverContent = decoder.decode(
            bytes(await this.#transport.readEntry(remote)),
          );
          await this.#vault.write(draft.path, encoder.encode(draft.content));
          const conflict: ConflictRecord = {
            operationId: newOperationId(),
            path: draft.path,
            baseRevision: "legacy-draft-base-unknown",
            localValue: draft.content,
            authoredAt: draft.authoredAt,
            serverValue: serverContent,
            serverRevision: remote.revision,
            ...(remote.textFormat
              ? { serverTextFormat: remote.textFormat }
              : {}),
            ...(remote.updatedAt ? { serverUpdatedAt: remote.updatedAt } : {}),
            createdAt: draft.updatedAt,
          };
          const transaction = this.#database.transaction(
            ["conflicts", "drafts"],
            "readwrite",
          );
          await transaction.objectStore("conflicts").put(conflict);
          await transaction.objectStore("drafts").delete(draft.path);
          await transaction.done;
          protectedPaths.add(draft.path);
          return;
        }
        const operation: SyncOperation = {
          operationId: newOperationId(),
          path: draft.path,
          baseRevision: prior
            ? prior.createFile || prior.upload
              ? replica.revision
              : `local-create:${prior.operationId}:${encodeURIComponent(draft.path)}`
            : draft.baseRevision,
          content: draft.content,
          authoredAt: draft.authoredAt,
          createdAt: Math.max(
            draft.updatedAt,
            prior ? prior.createdAt + 1 : draft.updatedAt,
          ),
        };
        await this.#vault.write(draft.path, encoder.encode(draft.content));
        const transaction = this.#database.transaction(
          ["drafts", "pendingOperations"],
          "readwrite",
        );
        await transaction.objectStore("pendingOperations").put(operation);
        await transaction.objectStore("drafts").delete(draft.path);
        await transaction.done;
        protectedPaths.add(draft.path);
      };
      const locks =
        typeof navigator === "undefined" ? undefined : navigator.locks;
      if (locks) {
        await locks.request(
          `${DOCUMENT_EDIT_LOCK_PREFIX}${draft.path}`,
          { ifAvailable: true },
          async (lock) => {
            if (lock) await recover();
          },
        );
      } else await recover();
    }
    const remainingConflicts = await this.#database.getAll("conflicts");
    const pendingCount =
      (await this.#database.count("pendingOperations")) +
      (await this.#database.getAll("moveIntents")).filter(
        (intent) => intent.offline,
      ).length;
    this.#update({
      conflicts: remainingConflicts,
      pendingCount,
      status:
        remainingConflicts.length > 0
          ? "conflict"
          : pendingCount > 0
            ? "offline"
            : this.#state.status,
    });
  }

  async #recoverMutationClaims(): Promise<void> {
    const transaction = this.#database.transaction(
      ["settings", "moveIntents", "drafts", "pendingOperations"],
      "readwrite",
    );
    const settings = transaction.objectStore("settings");
    const moveIntents = transaction.objectStore("moveIntents");
    for (const record of await settings.getAll()) {
      if (
        !record.key.startsWith("mutationClaim:") ||
        typeof record.value !== "object"
      ) {
        continue;
      }
      const claim: MutationClaim = record.value;
      const intent = claim.moveIntentId
        ? await moveIntents.get(claim.moveIntentId)
        : undefined;
      if (
        (intent?.status === "moving" && !intent.offline?.applied) ||
        (intent?.status === "conflict" && !intent.offline?.applied) ||
        claim.errorCode === "stale_mutation_path"
      ) {
        continue;
      }
      if (claim.kind === "draft") {
        const drafts = transaction.objectStore("drafts");
        const existing = await drafts.get(claim.effectivePath);
        if (!existing || existing.updatedAt <= claim.payload.updatedAt) {
          await drafts.put({
            ...claim.payload,
            path: claim.effectivePath,
          });
        }
      } else {
        const pending = transaction.objectStore("pendingOperations");
        if (!(await pending.get(claim.payload.operationId))) {
          await pending.put({
            ...claim.payload,
            path: claim.effectivePath,
          });
        }
      }
      if (intent?.status === "completed") {
        const mappings = intent.mappings.filter(
          (mapping) =>
            mapping.sourcePath !== claim.requestedPath ||
            mapping.destinationPath !== claim.effectivePath,
        );
        if (mappings.length === 0) {
          await moveIntents.delete(intent.operationId);
        } else {
          await moveIntents.put({ ...intent, mappings });
        }
      }
      await settings.delete(record.key);
    }
    await transaction.done;
  }

  #update(patch: Partial<SyncState>): void {
    this.#state = { ...this.#state, ...patch };
    if (this.#state.status === "synced" && this.#state.unavailablePaths?.length)
      this.#state.status = "partial";
    for (const listener of this.#listeners) listener(this.state);
  }
}
