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
import { mediaKind } from "../../../../shared/media-kind";
import {
  decodeEditableText,
  encodeEditableText,
  type TextFormat,
} from "../../../../shared/text-codec";
import { editAfterSave, mergeText } from "../../../../shared/text-merge";
import { ApiError, NetworkError } from "../api/client";
import type { OperationResult } from "../api/generated";
import { DOCUMENT_EDIT_LOCK_PREFIX } from "../features/workspace/document-ownership";
import {
  type BrowserMutationGate,
  consumeMutationClaim,
  createBrowserMutationGate,
  isSameTrashWith,
  isSameUploadWith,
  MutationPathError,
  pendingUploadBlocksPath,
  readMutationClaim,
  registerPendingMutationClaim,
} from "../storage/browser-mutation";
import {
  ByteSnapshotCapture,
  type ByteSnapshotId,
  ByteSnapshotMissingError,
  type ByteSnapshotRef,
  collectUnreferencedByteSnapshotsIn,
  hydrateBytes,
  hydrateConflict,
  isSameSnapshot,
  mapOperationBytes,
  mapPendingBytes,
  pendingByteSnapshotRefs,
  putPendingOperation,
  readByteSnapshot,
  readByteSnapshots,
  uploadDeviceBytes,
  writeAtomically,
} from "../storage/byte-snapshots";
import { equalBytes, snapshotBlob } from "../storage/bytes";
import type {
  ConflictRecord,
  HydratedPendingOperation,
  LocalPendingOperationRecord,
  MoveIntentRecord,
  MutationClaim,
  OfflineUploadConfirmation,
  PendingMutationClaim,
  PendingOperationRecord,
  PendingUpload,
  QueuedDeviceWrite,
  ReplicaRecord,
  ServerPendingOperationRecord,
  SlateDatabase,
  SyncOperationReceipt,
} from "../storage/database";
import {
  advanceDeviceWriteOrder,
  compareMoveOrder,
  indexDeviceWrites,
  type LastDeviceWrite,
  lastDeviceWrite,
  nextDeviceWriteOrder,
  orderByLocalBase,
  writesBeforeMove,
} from "../storage/device-write-order";
import type { DraftSnapshot } from "../storage/draft-queue";
import type { LocalVault, PreparedVaultWrite } from "../storage/local-vault";
import {
  operationId as newOperationId,
  sha256Digest,
} from "../ui/browser-crypto";
import {
  advanceMutationEpoch,
  protectedReplicaPaths,
  pruneReplica,
  withAncestors,
} from "./replica-pruning";

export type RemoteEntry = {
  frontmatterSource?: string;
  path: string;
  unavailable?: true;
  /** Listed with the same size and modification time as the device copy, so its content was not read again. */
  unchanged?: true;
  listedAs?: ReplicaRecord["listedAs"];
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
type LocalEnqueueOperation = Omit<
  LocalPendingOperationRecord<Uint8Array>,
  "operationId" | "createdAt"
> & {
  operationId?: string;
  createdAt?: number;
  precedingOperationId?: string;
  submittedDraftId?: string;
};
type RequestedUpload = PendingUpload<Uint8Array> & {
  request: NonNullable<PendingUpload["request"]>;
};
type ServerEnqueueOperation = Omit<
  ServerPendingOperationRecord,
  "operationId" | "createdAt"
> & { operationId?: string; createdAt?: number };
export type EnqueueOperation = LocalEnqueueOperation | ServerEnqueueOperation;

/** Work the server carries out: a server request, or an upload it is sent to perform. */
function carriedByServer(
  input: EnqueueOperation,
): input is
  | ServerEnqueueOperation
  | (LocalEnqueueOperation & { upload: RequestedUpload }) {
  return Boolean(input.serverRequest || input.upload?.request);
}

export type SaveResult =
  | { status: "server_saved"; result: OperationResult }
  | {
      status: "saved";
      revision: string;
      content?: string;
      frontmatterSource?: string;
      updatedAt?: string;
      merged?: boolean;
      result?: OperationResult;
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
      /** The server answered that the Trash target itself is missing. */
      notFound?: true;
      files: Array<{
        path: string;
        serverValue?: string;
        serverRevision?: string;
        serverBytes?: Uint8Array;
        serverMediaType?: string;
        serverLinkTarget?: string;
        serverUpdatedAt?: string;
        serverTextFormat?: TextFormat;
        serverFrontmatterSource?: string;
      }>;
    }
  | {
      status: "server_rejected";
      statusCode: number;
      code: string;
      partial?: true;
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
      serverFrontmatterSource?: string;
      serverBytes?: Uint8Array;
      serverMediaType?: string;
    };

export type OperationSynchronizationOutcome =
  | { status: "server_saved"; operationId: string; result: OperationResult }
  | {
      status: "saved";
      operationId: string;
      path: string;
      revision: string;
      content?: string;
      frontmatterSource?: string;
      contentDigest?: string;
      merged?: boolean;
      result?: OperationResult;
      offlineUpload?: OfflineUploadConfirmation;
      offlineRequestDigest?: string;
    }
  | { status: "conflict"; operationId: string; offlineRequestDigest?: string }
  /** Trash found the entries already gone from the server, so it has nothing to undo. */
  | { status: "already_removed"; operationId: string }
  | {
      status: "retryable";
      operationId: string;
      kind: "network" | "server" | "protocol" | "transport" | "deferred";
      rejection?: { status: number; code: string };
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
  cancelPendingRequests?(): void;
  /** Entries matching a known synced row by size and modification time come back as `unchanged` without reading their content. */
  listEntries(
    known?: ReadonlyMap<string, ReplicaRecord>,
  ): Promise<RemoteEntry[]>;
  readEntry(entry: RemoteEntry): Promise<string | Uint8Array>;
  save(
    operation: HydratedPendingOperation,
    signal?: AbortSignal,
    uploadRevisions?: readonly string[],
  ): Promise<SaveResult>;
  /** Whether the server answers a request now. A transport without the check is taken to answer. */
  serverAnswers?(): Promise<boolean>;
}

export type SyncState = {
  failedOperations?: Array<{ operationId: string; path?: string }>;
  serverRequests?: Array<{
    operationId: string;
    kind: NonNullable<PendingOperationRecord["serverRequest"]>["kind"];
    createdAt: number;
    paths: string[];
    status: "pending" | "saved" | "rejected" | "partial";
    result?: OperationResult;
    code?: string;
  }>;
  uploadRequests?: Array<{
    operationId: string;
    paths: string[];
    pending: boolean;
    attachment?: true;
    kind?: OperationResult["kind"];
    rejection?: { code: string; partial?: true };
  }>;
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
  confirmedTrash?: {
    operationId: string;
    paths: string[];
    batch: boolean;
    alreadyRemoved?: true;
  };
  rejectedTrash?: { operationId: string; paths: string[]; batch: boolean };
  confirmedUploadBatch?: {
    reused?: true;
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
  runExclusive<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
};

function availableLockManager(): LockManager | undefined {
  return typeof navigator === "undefined" ? undefined : navigator.locks;
}

function createSynchronizationGate(
  lockManager = availableLockManager(),
): SynchronizationGate {
  if (lockManager) {
    return {
      runExclusive: (operation, signal) =>
        lockManager.request(
          synchronizationLockName,
          { mode: "exclusive", signal },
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

type TrashItem = NonNullable<
  LocalPendingOperationRecord["trash"]
>["items"][number];

/** The server no longer has the file and the device holds no unsent edit of it, so Trash has nothing left to move. */
function isAlreadyRemoved(item: TrashItem, serverDeleted: boolean): boolean {
  return (
    serverDeleted &&
    item.replica.entryType !== "directory" &&
    !item.pendingOperationId
  );
}

/** Whether a refreshed row shows the same entry the views already list. */
function isSameListedEntry(
  previous: ReplicaRecord | undefined,
  next: ReplicaRecord,
): boolean {
  return (
    previous !== undefined &&
    previous.synced === next.synced &&
    previous.onlineOnly === next.onlineOnly &&
    previous.revision === next.revision &&
    previous.kind === next.kind &&
    previous.size === next.size &&
    previous.entryType === next.entryType &&
    previous.hidden === next.hidden &&
    // A folder's time moves whenever a file inside is saved; the list does
    // not show it, so it alone does not reload the views.
    (next.entryType === "directory" || previous.updatedAt === next.updatedAt) &&
    previous.linkTarget === next.linkTarget
  );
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

export function localWritesInOrder<T extends LocalPendingOperationRecord>(
  writes: T[],
): T[] {
  const sorted = writes.sort(
    (left, right) =>
      (left.deviceWriteOrder ?? 0) - (right.deviceWriteOrder ?? 0) ||
      byCreatedAt(left, right),
  );
  const legacyCount = sorted.findIndex(
    (write) => write.deviceWriteOrder !== undefined,
  );
  if (legacyCount === 0 || legacyCount === 1 || sorted.length < 2)
    return sorted;
  const split = legacyCount < 0 ? sorted.length : legacyCount;
  return [...orderByLocalBase(sorted.slice(0, split)), ...sorted.slice(split)];
}

/** Preserve the queue slots of unrelated requests while sending edits of one file in device order. */
function pendingInOrder(operations: SyncOperation[]): SyncOperation[] {
  const ordered = operations.sort(byCreatedAt);
  const editSlots = new Map<string, number[]>();
  for (const [index, write] of ordered.entries()) {
    if (
      write.serverRequest ||
      write.upload ||
      write.trash ||
      write.createFile ||
      write.createDirectory
    )
      continue;
    const slots = editSlots.get(write.path);
    if (slots) slots.push(index);
    else editSlots.set(write.path, [index]);
  }
  for (const slots of editSlots.values()) {
    if (slots.length < 2) continue;
    const edits = localWritesInOrder(
      slots.map((index) => ordered[index] as LocalPendingOperationRecord),
    );
    for (const [index, slot] of slots.entries()) ordered[slot] = edits[index];
  }
  return ordered;
}

async function retireSubmittedDraft(
  store: {
    get(path: string): Promise<DraftSnapshot | undefined>;
    delete(path: string): Promise<void>;
  },
  claim: PendingMutationClaim,
) {
  if (!claim.submittedDraft) return;
  const draft = await store.get(claim.effectivePath);
  if (
    "draftId" in claim.submittedDraft
      ? draft?.draftId === claim.submittedDraft.draftId
      : !draft?.draftId &&
        draft?.revision === claim.submittedDraft.revision &&
        draft.updatedAt === claim.submittedDraft.updatedAt &&
        draft.content === claim.payload.content &&
        (!draft.baseRevision || draft.baseRevision === claim.baseRevision) &&
        draft.authoredAt === claim.payload.authoredAt &&
        draft.frontmatterSource === claim.payload.frontmatterSource
  )
    await store.delete(claim.effectivePath);
}

function rebaseFollowingDraft(
  draft: DraftSnapshot | undefined,
  saved: LocalPendingOperationRecord,
  revision: string,
  canonical: string,
  contentMerged: boolean,
) {
  if (!draft || draft.precedingOperationId !== saved.operationId) return;
  const { precedingOperationId: _, ...next } = draft;
  const merged = editAfterSave(
    saved.content,
    draft.content,
    canonical,
    contentMerged,
  );
  return merged === null
    ? next
    : { ...next, content: merged, baseRevision: revision };
}

function restoreContentOwner(
  path: string,
  candidates: LocalPendingOperationRecord[],
  latest: LastDeviceWrite,
) {
  const trash = candidates.filter((operation) => operation.trash);
  if (!trash.length || latest === "unknown") return latest;
  if (
    trash.length === 1 &&
    latest &&
    trash[0]?.trash?.items.some(
      (item) =>
        item.path === path && item.pendingOperationId === latest.operationId,
    )
  )
    return trash[0];
  return lastDeviceWrite<LocalPendingOperationRecord | MoveIntentRecord>(
    latest ? [...trash, latest] : trash,
  );
}

function creationReplica(
  operation: LocalPendingOperationRecord<Uint8Array>,
  file?: NonNullable<
    NonNullable<LocalPendingOperationRecord<Uint8Array>["upload"]>["files"]
  >[number],
): ReplicaRecord {
  const textFormat =
    file?.textFormat ??
    operation.upload?.textFormat ??
    (!operation.upload && !operation.createDirectory
      ? { encoding: "utf-8" as const, bom: false, newline: "lf" as const }
      : undefined);
  return {
    path: operation.path,
    frontmatterSource: file?.frontmatterSource ?? operation.frontmatterSource,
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

type UploadedFile = NonNullable<PendingUpload<Uint8Array>["files"]>[number];

function normalizeUploadFile(original: UploadedFile) {
  const decoded =
    !original.textFormat && !mediaKind(original.mediaType)
      ? decodeEditableText(original.content)
      : undefined;
  if (decoded?.editable)
    return {
      file: {
        ...original,
        textFormat: {
          encoding: decoded.encoding,
          bom: decoded.bom,
          newline: decoded.newline,
        },
      },
      bytes:
        decoded.encoding === "utf-8"
          ? decoded.bom
            ? original.content.subarray(3)
            : original.content
          : encoder.encode(decoded.text),
    };
  return {
    file: original,
    bytes: original.textFormat ? uploadDeviceBytes(original) : original.content,
  };
}

function creationReplicas(
  operation: HydratedPendingOperation,
): ReplicaRecord[] {
  if (operation.upload?.request || operation.serverRequest) return [];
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

/** Paths `operationContentFiles` would write, without reading any bytes. */
function operationContentPaths(operation: SyncOperation): string[] {
  if (operation.upload?.request || operation.serverRequest) return [];
  if (operation.trash)
    return operation.trash.items
      .filter((item) => item.replica.entryType === "file")
      .map((item) => item.path);
  if (operation.createDirectory) return [];
  return (
    operation.upload?.files
      ?.filter((file) => !file.entryType || file.entryType === "file")
      .map((file) => file.path) ?? [operation.path]
  );
}

function operationContentFiles(
  operation: HydratedPendingOperation,
  content = operation.resolvedContent ?? operation.content,
) {
  if (operation.upload?.request || operation.serverRequest) return [];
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
        .map((file) => ({ ...file, content: uploadDeviceBytes(file) })) ?? [
        {
          path: operation.path,
          content: operation.upload
            ? uploadDeviceBytes(operation.upload)
            : encoder.encode(content),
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
  try {
    const receipt: unknown =
      typeof value === "string" ? JSON.parse(value) : value;
    if (
      receipt &&
      typeof receipt === "object" &&
      "operationId" in receipt &&
      typeof receipt.operationId === "string" &&
      (("serverRequest" in receipt && receipt.serverRequest) ||
        ("retainedUpload" in receipt && receipt.retainedUpload))
    ) {
      const result = "result" in receipt ? receipt.result : undefined;
      const rejection = "rejection" in receipt ? receipt.rejection : undefined;
      if (
        (result &&
          typeof result === "object" &&
          "operationId" in result &&
          result.operationId === receipt.operationId) ||
        (rejection &&
          typeof rejection === "object" &&
          "status" in rejection &&
          typeof rejection.status === "number" &&
          "code" in rejection &&
          typeof rejection.code === "string")
      )
        return receipt as SyncOperationReceipt;
      return undefined;
    }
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
    const referenceFingerprint =
      "referenceFingerprint" in receipt &&
      typeof receipt.referenceFingerprint === "string" &&
      /^[0-9a-f]{64}$/.test(receipt.referenceFingerprint)
        ? receipt.referenceFingerprint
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
      ...(referenceFingerprint ? { referenceFingerprint } : {}),
      ...(contentDigest ? { contentDigest } : {}),
      ...("frontmatterSource" in receipt &&
      typeof receipt.frontmatterSource === "string"
        ? { frontmatterSource: receipt.frontmatterSource }
        : {}),
      ...("offlineRequestDigest" in receipt &&
      typeof receipt.offlineRequestDigest === "string"
        ? { offlineRequestDigest: receipt.offlineRequestDigest }
        : {}),
      ...("offlineConflict" in receipt && receipt.offlineConflict === true
        ? { offlineConflict: true as const }
        : {}),
      ...("offlineUpload" in receipt &&
      receipt.offlineUpload &&
      typeof receipt.offlineUpload === "object" &&
      "request" in receipt.offlineUpload &&
      "mediaType" in receipt.offlineUpload
        ? { offlineUpload: receipt.offlineUpload as OfflineUploadConfirmation }
        : {}),
      ...("createdAt" in receipt && typeof receipt.createdAt === "number"
        ? { createdAt: receipt.createdAt }
        : {}),
      ...("attachment" in receipt && receipt.attachment === true
        ? { attachment: true as const }
        : {}),
      ...("result" in receipt &&
      receipt.result &&
      typeof receipt.result === "object" &&
      "operationId" in receipt.result &&
      receipt.result.operationId === receipt.operationId
        ? { result: receipt.result as OperationResult }
        : {}),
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
  return isSameOperationIdentityWith(left, right, isSameSnapshot);
}

function isSameOperationIdentityWith<Bytes>(
  left: PendingOperationRecord<Bytes>,
  right: PendingOperationRecord<Bytes> | undefined,
  sameBytes: (left: Bytes, right: Bytes) => boolean,
): boolean {
  return Boolean(
    right &&
      left.operationId === right.operationId &&
      left.path === right.path &&
      left.baseRevision === right.baseRevision &&
      left.content === right.content &&
      left.authoredAt === right.authoredAt &&
      left.frontmatterSource === right.frontmatterSource &&
      left.createFile?.actor === right.createFile?.actor &&
      left.createFile?.contentOmitted === right.createFile?.contentOmitted &&
      left.createFile?.client === right.createFile?.client &&
      left.createDirectory?.actor === right.createDirectory?.actor &&
      left.createDirectory?.client === right.createDirectory?.client &&
      JSON.stringify(left.serverRequest) ===
        JSON.stringify(right.serverRequest) &&
      isSameUploadWith(left.upload, right.upload, sameBytes) &&
      isSameTrashWith(left.trash, right.trash, sameBytes) &&
      (left.autoMerge === true) === (right.autoMerge === true) &&
      left.createdAt === right.createdAt,
  );
}

function samePendingVersion(
  expected: PendingOperationRecord,
  current: PendingOperationRecord | undefined,
): boolean {
  return (
    current !== undefined &&
    isSameOperationIdentity(expected, current) &&
    expected.deviceWriteOrder === current.deviceWriteOrder &&
    expected.resolvedBaseRevision === current.resolvedBaseRevision &&
    expected.resolvedContent === current.resolvedContent &&
    (expected.trash?.items ?? []).every((item, index) => {
      const other = current.trash?.items[index]?.confirmed;
      return (
        item.confirmed?.revision === other?.revision &&
        item.confirmed?.content.byteSnapshotId === other?.content.byteSnapshotId
      );
    })
  );
}

type RestorePath = {
  candidates: LocalPendingOperationRecord[];
  replicas: Map<LocalPendingOperationRecord, ReplicaRecord>;
};

type PreparedRestore = {
  source: PendingOperationRecord;
  replicas: ReplicaRecord[];
  writes: Map<string, { content: Uint8Array; missing: boolean }>;
  unreadable: boolean;
};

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

type DigestBytes<Bytes> = (bytes: Bytes) => string | Promise<string>;

async function operationIdentityFingerprint<Bytes>(
  operation: PendingOperationRecord<Bytes>,
  digest: DigestBytes<Bytes>,
): Promise<string> {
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
                await digest(item.content),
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
            ...(operation.upload.offlineRequestDigest
              ? [
                  [
                    "offlineRequestDigest",
                    operation.upload.offlineRequestDigest,
                  ],
                ]
              : []),
            ...(operation.upload.offlineRequest
              ? [["offlineRequest", operation.upload.offlineRequest]]
              : []),
            ...(operation.upload.attachment ? ["attachment"] : []),
            operation.upload.mediaType,
            await digest(operation.upload.content),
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
                      await digest(file.content),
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

async function isReceiptForOperation<Bytes>(
  receipt: SyncOperationReceipt,
  operation: PendingOperationRecord<Bytes>,
  digest: DigestBytes<Bytes>,
): Promise<boolean> {
  const pathMatches = operation.serverRequest
    ? Boolean(receipt.serverRequest)
    : (receipt.retainedUpload?.path ?? receipt.path) === operation.path;
  if (
    receipt.operationId !== operation.operationId ||
    !pathMatches ||
    (!receipt.operationFingerprint && !receipt.referenceFingerprint)
  )
    return false;
  const fingerprint = await operationIdentityFingerprint(operation, digest);
  return (
    fingerprint === receipt.operationFingerprint ||
    fingerprint === receipt.referenceFingerprint
  );
}

const snapshotDigest = (ref: ByteSnapshotRef) => ref.byteSnapshotId;

function storedOperationFingerprint(
  operation: PendingOperationRecord,
): Promise<string> {
  return operationIdentityFingerprint(operation, snapshotDigest);
}

export class SyncEngine {
  readonly #uploadPreparations = new Map<
    string,
    {
      stage?: {
        digest: ByteSnapshotId;
        ready: Promise<PreparedVaultWrite | undefined>;
      };
    }
  >();

  async withUploadPreparation<T>(
    operationId: string,
    submit: () => Promise<T>,
  ): Promise<T> {
    const selection: {
      stage?: {
        digest: ByteSnapshotId;
        ready: Promise<PreparedVaultWrite | undefined>;
      };
    } = {};
    this.#uploadPreparations.set(operationId, selection);
    try {
      return await submit();
    } finally {
      this.#uploadPreparations.delete(operationId);
      await (await selection.stage?.ready)?.discard();
    }
  }

  prepareSelectedUpload(operationId: string) {
    const selection = this.#uploadPreparations.get(operationId);
    if (!selection || !this.#vault.prepareWrite) return;
    return (digest: ByteSnapshotId, blob: Blob) => {
      if (
        selection !== this.#uploadPreparations.get(operationId) ||
        selection.stage
      )
        return;
      const ready = this.#vault.prepareWrite?.(blob);
      if (ready)
        selection.stage = { digest, ready: ready.catch(() => undefined) };
    };
  }

  #takeUploadPreparation(
    operationId: string,
    digest: ByteSnapshotId | undefined,
  ) {
    const selection = this.#uploadPreparations.get(operationId);
    if (!selection?.stage || selection.stage.digest !== digest) return;
    const { ready } = selection.stage;
    delete selection.stage;
    return ready;
  }

  async #persistUploadOriginal<T>(
    operationId: string,
    persist: () => Promise<T>,
  ) {
    try {
      return await persist();
    } catch (error) {
      const selection = this.#uploadPreparations.get(operationId);
      if (!isQuotaExceeded(error) || !selection?.stage) throw error;
      const { ready } = selection.stage;
      delete selection.stage;
      const prepared = await ready;
      if (!prepared) throw error;
      await prepared.discard();
      if (this.#stopped) throw new Error("sync_stopped");
      return persist();
    }
  }

  readonly #database: SlateDatabase;
  readonly #vault: LocalVault;
  readonly #transport: SyncTransport;
  readonly #readPersistence: () => Promise<boolean>;
  readonly #mutationGate: BrowserMutationGate;
  readonly #synchronizationGate: SynchronizationGate;
  readonly #listeners = new Set<(state: SyncState) => void>();
  #moveRecoveryBlocked = false;
  #offlineMoveReconciler?: (
    localOnly: boolean,
    signal?: AbortSignal,
  ) => Promise<void>;
  #synchronizing: Promise<void> | null = null;
  #refreshing: Promise<void> | null = null;
  /** Set when a refresh changed rows the views show, until views are told. */
  #replicaDirty = false;
  #synchronizationRequested = false;
  #interrupting = false;
  #synchronizationController = new AbortController();
  #recoveries = new Map<
    AbortController,
    Promise<{ path: string; content: string; revision: string }>
  >();
  #stopped = false;
  readonly #operationOutcomes = new Map<string, TransientOperationOutcome>();
  /** Whether the last request to the server got an answer; undefined until one is made. */
  #serverAnswered: boolean | undefined;
  #recentUploadBytes = new Map<ByteSnapshotId, WeakRef<Uint8Array>>();
  #editingOperation: LocalPendingOperationRecord | null = null;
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

  /** Whether the last request to the server got an answer; undefined until one is made. */
  get serverAnswered(): boolean | undefined {
    return this.#serverAnswered;
  }

  get state(): SyncState {
    const failedOperations = [...this.#operationOutcomes.values()]
      .filter(
        ({ outcome }) =>
          outcome.status === "retryable" &&
          outcome.kind !== "network" &&
          outcome.kind !== "deferred",
      )
      .map(({ operation }) => ({
        operationId: operation.operationId,
        path: operation.path,
      }));
    return {
      ...this.#state,
      ...(failedOperations.length ? { failedOperations } : {}),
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

  async #publishUploadRequests(): Promise<void> {
    const operations = await this.#database.getAll("pendingOperations");
    const pending = operations.filter(
      (operation): operation is LocalPendingOperationRecord =>
        !operation.serverRequest && Boolean(operation.upload?.request),
    );
    const receipts = (await this.#database.getAll("settings"))
      .filter((entry) => entry.key.startsWith("syncOperationOutcome:"))
      .flatMap((entry) => {
        const receipt = parseOperationReceipt(entry.value);
        return (receipt?.result || receipt?.rejection) &&
          !("offlineRequestDigest" in receipt)
          ? [receipt]
          : [];
      });
    const serverPending = operations.filter(
      (operation) => operation.serverRequest,
    );
    this.#update({
      serverRequests: [
        ...serverPending.flatMap((operation) =>
          operation.serverRequest
            ? [
                {
                  operationId: operation.operationId,
                  kind: operation.serverRequest.kind,
                  createdAt: operation.createdAt,
                  paths: operation.serverRequest.paths,
                  status: "pending" as const,
                },
              ]
            : [],
        ),
        ...receipts.flatMap((receipt) =>
          receipt.serverRequest
            ? [
                {
                  operationId: receipt.operationId,
                  kind: receipt.serverRequest.kind,
                  createdAt: receipt.createdAt,
                  paths: receipt.serverRequest.paths,
                  ...(receipt.result ? { result: receipt.result } : {}),
                  status: receipt.partial
                    ? ("partial" as const)
                    : receipt.rejection
                      ? ("rejected" as const)
                      : ("saved" as const),
                  ...(receipt.rejection
                    ? { code: receipt.rejection.code }
                    : {}),
                },
              ]
            : [],
        ),
      ],
      uploadRequests: [
        ...pending.map((operation) => ({
          operationId: operation.operationId,
          paths: operation.upload?.files?.map((file) => file.path) ?? [
            operation.path,
          ],
          pending: true,
          ...(operation.upload?.attachment
            ? { attachment: true as const }
            : {}),
          kind: operation.upload?.request?.kind,
        })),
        ...receipts
          .filter((receipt) => !receipt.serverRequest)
          .map((receipt) => ({
            operationId: receipt.operationId,
            paths: receipt.retainedUpload
              ? (receipt.retainedUpload.upload?.files?.map(
                  (file) => file.path,
                ) ?? [receipt.retainedUpload.path])
              : (receipt.result?.uploadedEntries?.map((file) => file.path) ?? [
                  receipt.result?.path ?? receipt.path,
                ]),
            pending: false,
            ...(receipt.rejection
              ? {
                  rejection: {
                    code: receipt.rejection.code,
                    ...(receipt.partial ? { partial: true as const } : {}),
                  },
                }
              : {}),
            ...(receipt.attachment ? { attachment: true as const } : {}),
            kind: receipt.result?.kind,
          })),
      ],
    });
  }

  async readRetainedUploadFiles(
    operationId: string,
  ): Promise<Array<{ path: string; content: Uint8Array }>> {
    const transaction = this.#database.transaction(
      ["settings", "fileContents"],
      "readonly",
    );
    const record = await transaction
      .objectStore("settings")
      .get(operationOutcomeKey(operationId));
    const receipt = parseOperationReceipt(record?.value);
    const operation = receipt?.retainedUpload;
    if (!operation?.upload) throw new Error("upload_recovery_unavailable");
    const files = operation.upload.files ?? [
      { path: operation.path, content: operation.upload.content },
    ];
    const bytes = await readByteSnapshots(
      transaction.objectStore("fileContents"),
      files.map((file) => file.content),
    ).catch((error: unknown) => {
      if (error instanceof ByteSnapshotMissingError)
        throw new Error("upload_recovery_unavailable");
      throw error;
    });
    const read = hydrateBytes(bytes);
    return files.map((file) => ({
      path: file.path,
      content: read(file.content),
    }));
  }

  async readConflictBytes(
    operationId: string,
  ): Promise<ConflictRecord<Uint8Array>> {
    const transaction = this.#database.transaction(
      ["conflicts", "fileContents"],
      "readonly",
    );
    const conflict = await transaction
      .objectStore("conflicts")
      .get(operationId);
    if (!conflict) throw new Error("conflict_unavailable");
    return hydrateConflict(transaction.objectStore("fileContents"), conflict);
  }

  async #hydrateStored(
    operation: PendingOperationRecord,
    known?: ReadonlyMap<ByteSnapshotId, Uint8Array>,
  ): Promise<
    | {
        operation: HydratedPendingOperation;
        bytes: ReadonlyMap<ByteSnapshotId, Uint8Array>;
      }
    | undefined
  > {
    const refs = pendingByteSnapshotRefs(operation);
    if (refs.length === 0)
      return {
        operation: mapPendingBytes(operation, hydrateBytes(new Map())),
        bytes: new Map(),
      };
    try {
      const bytes = await readByteSnapshots(
        this.#database.transaction("fileContents", "readonly").store,
        refs,
        known,
      );
      return {
        operation: mapPendingBytes(operation, hydrateBytes(bytes)),
        bytes,
      };
    } catch (error) {
      // Collection keeps every snapshot a row refers to, so a snapshot missing
      // under a row that is still there is lost data rather than a removal.
      if (
        error instanceof ByteSnapshotMissingError &&
        !samePendingVersion(
          operation,
          await this.#database.get("pendingOperations", operation.operationId),
        )
      )
        return undefined;
      throw error;
    }
  }

  /** Resolves references with bytes still in memory, reading only those another write replaced. */
  async #hydrateWith(
    operation: LocalPendingOperationRecord,
    known: ReadonlyMap<ByteSnapshotId, Uint8Array>,
  ): Promise<LocalPendingOperationRecord<Uint8Array>> {
    const bytes = await readByteSnapshots(
      this.#database.transaction("fileContents", "readonly").store,
      pendingByteSnapshotRefs(operation),
      known,
    );
    return mapOperationBytes(operation, hydrateBytes(bytes));
  }

  refreshOperationResults(): Promise<void> {
    return this.#publishUploadRequests();
  }

  async initialize(): Promise<void> {
    await this.initializeLocal();
    await this.refresh();
  }

  async initializeLocal(): Promise<void> {
    let storageFull = false;
    try {
      await this.#offlineMoveReconciler?.(true);
    } catch (error) {
      if (!isQuotaExceeded(error)) throw error;
      storageFull = true;
    }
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

    await this.#mutationGate.runExclusive(async () => {
      await this.#recoverMutationClaims();
      await collectUnreferencedByteSnapshotsIn(this.#database);
    });

    const restored = await this.#restorePendingFiles();
    await this.#mutationGate.runExclusive(async () => {
      await this.#retireSettledTrashConflicts();
      const [queued, moves, conflicts] = await Promise.all([
        this.#database.getAll("pendingOperations"),
        this.#database.getAll("moveIntents"),
        this.#database.getAll("conflicts"),
      ]);
      const pending = pendingInOrder(queued);
      const offlineMoves = moves.filter((move) => move.offline);
      if (storageFull)
        this.observeOfflineMove(
          offlineMoves.find((move) => !move.offline?.applied),
        );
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
    });
    try {
      await this.#mutationGate.runExclusive(() => this.#recoverDrafts([]));
    } catch (error) {
      if (!isQuotaExceeded(error)) throw error;
      storageFull = true;
    }
    await this.#publishUploadRequests();
    if (storageFull || restored.storageFull)
      this.#update({ status: "quota_error" });
    else if (restored.unreadable) this.#update({ status: "save_error" });
  }

  async #prepareRestore(
    source: PendingOperationRecord,
  ): Promise<PreparedRestore> {
    const result: PreparedRestore = {
      source,
      replicas: [],
      writes: new Map(),
      unreadable: false,
    };
    try {
      const operation = (await this.#hydrateStored(source))?.operation;
      if (!operation) return result;
      if (operation.trash)
        result.replicas = operation.trash.items.map((item) => item.replica);
      else if (
        operation.createFile ||
        operation.createDirectory ||
        operation.upload
      )
        result.replicas = creationReplicas(operation);
      for (const file of operationContentFiles(operation)) {
        const current = await this.#vault
          .read(file.path)
          .catch(() => undefined);
        if (!current || !equalBytes(current, file.content))
          result.writes.set(file.path, {
            content: file.content,
            missing: !current,
          });
      }
    } catch (error) {
      if (!(error instanceof ByteSnapshotMissingError)) throw error;
      result.unreadable = true;
    }
    return result;
  }

  async #restorePendingFiles() {
    const prepared = new Map<string, PreparedRestore>();
    let missing = await this.#database.getAll("pendingOperations");
    for (;;) {
      for (const source of missing)
        prepared.set(source.operationId, await this.#prepareRestore(source));

      const restored = await this.#mutationGate.runExclusive(async () => {
        const pending = await this.#database.getAll("pendingOperations");
        missing = pending.filter(
          (source) =>
            !samePendingVersion(
              source,
              prepared.get(source.operationId)?.source,
            ),
        );
        if (missing.length) return;
        const offlineMoves = (
          await this.#database.getAll("moveIntents")
        ).filter((intent) => intent.offline);
        const movedSources = new Map<string, Set<string>>();
        const destinations = new Map<string, MoveIntentRecord[]>();
        for (const move of offlineMoves) {
          const entries = move.offline?.entries ?? [];
          const sources = new Set(entries.map((entry) => entry.replica.path));
          for (const dependency of move.offline?.dependencies ?? []) {
            const moved = movedSources.get(dependency.operationId) ?? new Set();
            for (const path of dependency.paths)
              if (sources.has(path)) moved.add(path);
            movedSources.set(dependency.operationId, moved);
          }
          if (move.offline?.applied)
            for (const entry of entries) {
              const moves = destinations.get(entry.destinationPath) ?? [];
              moves.push(move);
              destinations.set(entry.destinationPath, moves);
            }
        }

        let unreadable = false;
        let storageFull = false;
        const paths = new Map<string, RestorePath>();
        for (const source of pending) {
          const record = prepared.get(source.operationId);
          if (!record) continue;
          unreadable ||= record.unreadable;
          if (source.serverRequest) continue;
          const replicas = new Map(
            record.replicas.map((entry) => [entry.path, entry]),
          );
          const moved = movedSources.get(source.operationId);
          for (const path of new Set([
            ...replicas.keys(),
            ...operationContentPaths(source),
          ])) {
            if (moved?.has(path)) continue;
            const target: RestorePath = paths.get(path) ?? {
              candidates: [],
              replicas: new Map(),
            };
            target.candidates.push(source);
            const replica = replicas.get(path);
            if (replica) target.replicas.set(source, replica);
            paths.set(path, target);
          }
        }
        const writes = indexDeviceWrites(pending, offlineMoves);
        for (const [path, { candidates, replicas }] of paths) {
          const moves = destinations.get(path) ?? [];
          const latest =
            candidates.length === 1 && !moves.length
              ? candidates[0]
              : restoreContentOwner(path, candidates, writes.lastAt(path));
          if (latest === "unknown") {
            unreadable ||= candidates.some(
              (candidate) =>
                prepared.get(candidate.operationId)?.writes.get(path)?.missing,
            );
            continue;
          }
          if (!latest || "mappings" in latest || !candidates.includes(latest))
            continue;
          const replica =
            replicas.get(latest) ??
            (replicas.size === 1 && moves.length === 0
              ? replicas.values().next().value
              : undefined);
          if (replica && !(await this.#database.getKey("replica", path)))
            await this.#database.put("replica", replica);
          const content = prepared
            .get(latest.operationId)
            ?.writes.get(path)?.content;
          if (!content) continue;
          try {
            await this.#vault.write(path, content);
          } catch (error) {
            if (!isQuotaExceeded(error)) throw error;
            storageFull = true;
          }
        }
        return { storageFull, unreadable };
      });
      if (restored) return restored;
    }
  }

  /** Earlier versions kept Trash for a file the server had already removed as a conflict, which blocked the device copy forever. */
  async #retireSettledTrashConflicts(): Promise<void> {
    const retired = (await this.#database.getAll("conflicts")).filter(
      (conflict) =>
        conflict.serverDeleted &&
        conflict.trash?.items.every((item) => isAlreadyRemoved(item, true)),
    );
    if (retired.length === 0) return;
    for (const conflict of retired)
      await this.#database.delete("conflicts", conflict.operationId);
    await this.#forgetRemovedPaths(retired.map((conflict) => conflict.path));
  }

  /** Drops device copies of entries the server reported missing, unless local work still needs them. */
  forgetRemovedPaths(paths: string[]): Promise<void> {
    return this.#mutationGate.runExclusive(() =>
      this.#forgetRemovedPaths(paths),
    );
  }

  async #forgetRemovedPaths(paths: string[]): Promise<void> {
    const needed = await protectedReplicaPaths(this.#database);
    let removed = false;
    for (const path of paths) {
      if (needed.has(path)) continue;
      const replica = await this.#database.get("replica", path);
      if (!replica) continue;
      if (!removed) {
        await advanceMutationEpoch(this.#database);
        removed = true;
      }
      if (replica.entryType === "file") await this.#vault.remove(path);
      await this.#database.delete("replica", path);
    }
  }

  /** Brings the device copy up to the server; `full` reads every file again instead of trusting size and modification time. */
  refresh(full = false): Promise<void> {
    if (this.#stopped || this.#interrupting) return Promise.resolve();
    if (this.#refreshing)
      return full
        ? this.#refreshing.catch(() => undefined).then(() => this.refresh(true))
        : this.#refreshing;
    const running = this.#refreshReplica(full);
    this.#refreshing = running;
    const clear = () => {
      if (this.#refreshing === running) this.#refreshing = null;
    };
    void running.then(clear, clear);
    return running;
  }

  async #refreshReplica(full: boolean, retries = 0): Promise<void> {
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
          ...pending
            .filter(
              (operation): operation is LocalPendingOperationRecord =>
                !operation.upload?.request && !operation.serverRequest,
            )
            .flatMap(
              (operation) =>
                operation.trash?.items.map((item) => item.path) ??
                operation.upload?.files?.map((file) => file.path) ?? [
                  operation.path,
                ],
            ),
          ...conflicts
            .filter(
              (conflict) =>
                !conflict.upload?.request && !conflict.serverRequest,
            )
            .map((conflict) => conflict.path),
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
        full,
      );
      if (fetched === null) {
        if (
          retries < MAX_REPLICA_REFRESH_RETRIES &&
          !this.#stopped &&
          !this.#interrupting
        )
          return this.#refreshReplica(full, retries + 1);
        throw new Error("replica_changed_during_refresh");
      }
      remoteEntries = fetched;
      this.#serverAnswered = true;
      await this.#database.put("settings", { key: "treeCached", value: true });
      this.#update({
        // An unchanged listing leaves the views alone, so periodic checks stay quiet.
        ...this.#publishReplicaChanges(full),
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
      if (error instanceof NetworkError) this.#serverAnswered = false;
      this.#update({
        // Rows an interrupted refresh already wrote still reach the views.
        ...this.#publishReplicaChanges(false),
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

  /** Bumps the version views reload on, only when a refresh wrote rows they show, so quiet periodic checks leave them alone. */
  #publishReplicaChanges(full: boolean): Pick<SyncState, "replicaVersion"> {
    if (!this.#replicaDirty && !full) return {};
    this.#replicaDirty = false;
    return { replicaVersion: (this.#state.replicaVersion ?? 0) + 1 };
  }

  async enqueuePreparedTrash(
    prepare: (
      capture: ByteSnapshotCapture,
    ) => Promise<LocalEnqueueOperation & { operationId: string }>,
  ) {
    return this.#mutationGate.runExclusive(async () => {
      const capture = new ByteSnapshotCapture();
      const input = await prepare(capture);
      await this.#enqueue(input, (write) => write(), capture);
      return {
        operationId: input.operationId,
        path: input.path,
        baseRevision: input.baseRevision,
      };
    });
  }

  async enqueue(
    input: LocalEnqueueOperation,
    capture?: ByteSnapshotCapture,
  ): Promise<LocalPendingOperationRecord>;
  async enqueue(
    input: ServerEnqueueOperation,
  ): Promise<ServerPendingOperationRecord>;
  async enqueue(input: EnqueueOperation): Promise<SyncOperation>;
  async enqueue(
    input: EnqueueOperation,
    capture?: ByteSnapshotCapture,
  ): Promise<SyncOperation> {
    return this.#enqueue(
      input,
      (write) => this.#mutationGate.runExclusive(write),
      capture,
    );
  }

  async #enqueue(
    input: EnqueueOperation,
    runExclusive: BrowserMutationGate["runExclusive"],
    capture = new ByteSnapshotCapture(),
  ): Promise<SyncOperation> {
    if (this.#stopped) throw new Error("sync_stopped");
    const precedingOperationId =
      "precedingOperationId" in input ? input.precedingOperationId : undefined;
    const preceding = precedingOperationId
      ? await this.#database.get("pendingOperations", precedingOperationId)
      : undefined;
    const editing =
      preceding && !preceding.serverRequest && !preceding.upload?.request
        ? preceding
        : this.#editingOperation?.operationId === precedingOperationId
          ? this.#editingOperation
          : undefined;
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
    if (carriedByServer(input)) {
      return runExclusive(async () => {
        if (this.#stopped) throw new Error("sync_stopped");
        const current = await this.#database.get(
          "pendingOperations",
          operationId,
        );
        const receipt = parseOperationReceipt(
          (
            await this.#database.get(
              "settings",
              operationOutcomeKey(operationId),
            )
          )?.value,
        );
        const acceptedAt =
          receipt?.retainedUpload?.createdAt ??
          (receipt && "createdAt" in receipt ? receipt.createdAt : undefined);
        // A request the server carries out holds no Trash, whose items may be references.
        const { trash: _trash, ...request } = input;
        const operation: HydratedPendingOperation = {
          ...request,
          operationId,
          createdAt: current?.createdAt ?? acceptedAt ?? createdAt,
        };
        if (receipt) {
          const stored = operation.serverRequest
            ? operation
            : await capture.operation(operation);
          if (!(await isReceiptForOperation(receipt, stored, snapshotDigest)))
            throw new Error("operation_id_reused");
          return stored;
        }
        if (operation.serverRequest && !current) {
          const otherPending = (
            await this.#database.getAll("pendingOperations")
          ).filter((entry) => entry.operationId !== operationId);
          const protectedPaths = [
            ...(await this.#database.getAll("drafts")).map(
              (draft) => draft.path,
            ),
            ...(await this.#database.getAll("conflicts")).map(
              (conflict) => conflict.path,
            ),
            ...otherPending.flatMap((entry) =>
              entry.serverRequest
                ? entry.serverRequest.paths
                : entry.upload?.request
                  ? []
                  : (entry.upload?.files?.map((file) => file.path) ?? [
                      entry.path,
                    ]),
            ),
            ...(await this.#database.getAll("moveIntents")).flatMap((intent) =>
              intent.mappings.flatMap((mapping) => [
                mapping.sourcePath,
                mapping.destinationPath,
              ]),
            ),
          ];
          const trashId =
            "trashId" in operation.serverRequest.request
              ? operation.serverRequest.request.trashId
              : undefined;
          if (
            trashId &&
            otherPending.some(
              (entry) =>
                entry.serverRequest &&
                "trashId" in entry.serverRequest.request &&
                entry.serverRequest.request.trashId === trashId,
            )
          )
            throw new Error("history_pending_edits");
          if (
            operation.serverRequest.paths.some((root) =>
              protectedPaths.some(
                (path) =>
                  path === root ||
                  path.startsWith(`${root}/`) ||
                  root.startsWith(`${path}/`),
              ),
            )
          )
            throw new Error("history_pending_edits");
        }
        let uploadBytes = capture.bytes;
        if (current) {
          const hydrated = await this.#hydrateStored(current);
          if (
            !hydrated ||
            !isSameOperationIdentityWith(
              operation,
              hydrated.operation,
              equalBytes,
            )
          )
            throw new Error("operation_id_reused");
          uploadBytes = hydrated.bytes;
        }
        const stored =
          current ??
          (await this.#persistUploadOriginal(operationId, () =>
            putPendingOperation(this.#database, operation, capture),
          ));
        if (operation.upload?.request && uploadBytes.size) {
          this.#recentUploadBytes.clear();
          for (const [id, bytes] of uploadBytes)
            this.#recentUploadBytes.set(id, new WeakRef(bytes));
        }
        this.#update({
          pendingCount: await this.#database.count("pendingOperations"),
          status: "offline",
        });
        await this.#publishUploadRequests();
        return stored;
      });
    }
    // The bytes are written once, with the claim; later records refer to them.
    const payload = await capture.operation({
      operationId,
      path: input.path,
      baseRevision: input.baseRevision,
      content: input.content,
      ...(input.authoredAt !== undefined
        ? { authoredAt: input.authoredAt }
        : {}),
      ...(input.frontmatterSource !== undefined
        ? { frontmatterSource: input.frontmatterSource }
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
    const registered = await this.#persistUploadOriginal(operationId, () =>
      registerPendingMutationClaim(
        this.#database,
        payload,
        capture,
        input.submittedDraftId,
      ),
    );
    return runExclusive(async () => {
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
        editing?.path === operation.path &&
        !editing.createFile &&
        !editing.createDirectory &&
        !editing.upload &&
        !editing.trash &&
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
      if (
        operation.createFile ||
        operation.createDirectory ||
        operation.upload
      ) {
        const pending = await this.#database.getAll("pendingOperations");
        if (
          pending.some(
            (entry) =>
              entry.serverRequest &&
              entry.operationId !== operation.operationId &&
              pendingUploadBlocksPath(entry, operation.path),
          )
        ) {
          await consumeMutationClaim(this.#database, claim);
          throw new Error("history_pending_edits");
        }
      }
      if (operation.trash) {
        const pending = await this.#database.getAll("pendingOperations");
        if (
          operation.trash.items.some((item) =>
            pending.some((other) =>
              pendingUploadBlocksPath(other, item.path, item.replica.entryType),
            ),
          )
        ) {
          await consumeMutationClaim(this.#database, claim);
          throw new Error("trash_blocked_by_unsynced_work");
        }
        const moveIntents = await this.#database.getAll("moveIntents");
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
        const writes = indexDeviceWrites(pending, moveIntents);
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
            const followed = writes.lastAt(item.path);
            if (
              followed === "unknown" ||
              followed?.operationId !== item.pendingOperationId
            ) {
              await consumeMutationClaim(this.#database, claim);
              throw new Error("trash_blocked_by_unsynced_work");
            }
          }
        }
        const work = [
          ...pending
            .filter(
              (operation): operation is LocalPendingOperationRecord =>
                !operation.upload?.request && !operation.serverRequest,
            )
            .flatMap(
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
      const hydrated = await this.#hydrateWith(operation, capture.bytes);
      const queued: QueuedDeviceWrite = {
        ...operation,
        deviceWriteOrder: await nextDeviceWriteOrder(this.#database),
      };
      if (queued.createFile || queued.createDirectory || queued.upload) {
        const replicas = creationReplicas(hydrated);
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
        await transaction.objectStore("pendingOperations").put(queued);
        await transaction.done;
      } else if (claim.submittedDraft) {
        const tx = this.#database.transaction(
          ["drafts", "pendingOperations"],
          "readwrite",
        );
        await tx.objectStore("pendingOperations").put(queued);
        await retireSubmittedDraft(tx.objectStore("drafts"), claim);
        await tx.done;
      } else {
        await this.#database.put("pendingOperations", queued);
      }
      for (const file of operationContentFiles(hydrated)) {
        const digest = capture.contentIdFor(file.content);
        const staged = await this.#takeUploadPreparation(operationId, digest);
        if (staged) {
          try {
            await staged.publish(file.path);
            continue;
          } catch {
            await staged.discard();
          }
        }
        await this.#vault.write(file.path, file.content, digest);
      }
      const pendingCount = await this.#database.count("pendingOperations");
      this.#update({
        pendingCount,
        ...(queued.upload?.copy
          ? {
              pendingCopy: {
                operationId: queued.operationId,
                paths: queued.upload.copyItems?.map(
                  (item) => item.destinationPath,
                ) ??
                  queued.upload.files?.map((file) => file.path) ?? [
                    queued.path,
                  ],
                copy: queued.upload.copy ?? "single",
              },
            }
          : {}),
        status: "offline",
        ...(queued.trash
          ? {
              pendingTrash: {
                operationId: queued.operationId,
                paths: (queued.trash.roots ?? queued.trash.items).map(
                  (item) => item.path,
                ),
                batch: queued.trash.batch === true,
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
      return queued;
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
    this.#synchronizationController = new AbortController();
    const signal = this.#synchronizationController.signal;
    const running = this.#synchronizationGate
      .runExclusive(() => this.#drainSynchronizationRequests(), signal)
      .catch((error) => {
        if (!signal.aborted) throw error;
      });
    this.#synchronizing = running;
    const clearSynchronizing = () => {
      if (this.#synchronizing === running) this.#synchronizing = null;
    };
    void running.then(clearSynchronizing, clearSynchronizing);
    return running;
  }

  async interruptRecoveries(): Promise<void> {
    for (const controller of this.#recoveries.keys()) controller.abort();
    await Promise.allSettled(this.#recoveries.values());
  }

  async interruptSynchronization(
    scope: "all" | "background" = "all",
  ): Promise<void> {
    this.#interrupting = true;
    this.#synchronizationController.abort();
    const recoveries = scope === "all" ? this.interruptRecoveries() : undefined;
    this.#synchronizationRequested = false;
    this.#transport.cancelPendingRequests?.();
    try {
      await this.#synchronizing;
      await this.#refreshing;
      await recoveries;
    } finally {
      this.#interrupting = false;
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#synchronizationController.abort();
    const recoveries = this.interruptRecoveries();
    this.#transport.cancelPendingRequests?.();
    this.#synchronizationRequested = false;
    await this.#synchronizing;
    await this.#refreshing;
    await recoveries;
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
      (!identity ||
        (await isReceiptForOperation(saved, identity, snapshotDigest)))
    ) {
      if ("offlineConflict" in saved && saved.offlineConflict)
        return {
          outcome: {
            status: "conflict",
            operationId,
            offlineRequestDigest: saved.offlineRequestDigest,
          },
          pending,
        };
      if (saved.rejection)
        return {
          outcome: {
            status: "retryable",
            operationId,
            kind: "server",
            rejection: saved.rejection,
          },
          pending,
        };
      if (saved.serverRequest && saved.result)
        return {
          outcome: {
            status: "server_saved",
            operationId,
            result: saved.result,
          },
          pending,
        };
      if (!saved.serverRequest && !saved.retainedUpload)
        return {
          outcome: {
            status: "saved",
            operationId: saved.operationId,
            path: saved.path,
            revision: saved.revision,
            frontmatterSource: saved.frontmatterSource,
            ...(saved.result ? { result: saved.result } : {}),
            ...(saved.offlineRequestDigest
              ? { offlineRequestDigest: saved.offlineRequestDigest }
              : {}),
            ...(saved.offlineUpload
              ? { offlineUpload: saved.offlineUpload }
              : {}),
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
    if (
      before?.status === "server_saved" ||
      before?.status === "saved" ||
      before?.status === "conflict" ||
      (before?.status === "retryable" && before.rejection)
    ) {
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
    if (
      after?.status === "server_saved" ||
      after?.status === "saved" ||
      after?.status === "conflict" ||
      (after?.status === "retryable" && after.rejection)
    ) {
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
    operation: LocalPendingOperationRecord,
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
    const canPass = () =>
      !this.#stopped &&
      !this.#interrupting &&
      this.#synchronizationRequested &&
      passes < MAX_SYNCHRONIZATION_PASSES;
    // A request that arrives during the closing work still gets its pass:
    // callers joining this run would otherwise wait on a run that skips them.
    do {
      while (canPass()) {
        this.#synchronizationRequested = false;
        passes += 1;
        while (await this.#synchronizeBatch()) {
          if (this.#stopped || this.#interrupting) return;
        }
      }
      // Sent, resolved and retired records leave bytes nothing refers to.
      if (await this.#database.count("byteSnapshots"))
        await this.#mutationGate.runExclusive(() =>
          collectUnreferencedByteSnapshotsIn(this.#database),
        );
      await this.#confirmEditingOperation();
    } while (canPass());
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

  /**
   * The stored operation as this pass will send it; undefined when it has to wait
   * or is gone. A folder's Trash gets the revision of its confirmed contents here.
   */
  async #prepareToSend(
    operation: PendingOperationRecord,
  ): Promise<PendingOperationRecord | undefined> {
    return operation.serverRequest
      ? operation
      : operation.trash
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
              const capture = new ByteSnapshotCapture();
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
                const revision = `${descendants.length ? DIRECTORY_CONTENT_REVISION_PREFIX : ""}${await sha256Digest(encoder.encode(serializeDirectoryContent(snapshot)))}`;
                // A pass that stops before sending leaves this for the next one.
                if (item.confirmed?.revision !== revision)
                  item.confirmed = {
                    revision,
                    content: await capture.capture(new Uint8Array()),
                  };
              }
              if (capture.touchesSnapshots)
                await putPendingOperation(this.#database, current, capture);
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
              if (!current || current.serverRequest) return undefined;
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
  }

  #startSend(
    expected: PendingOperationRecord,
    sending: HydratedPendingOperation,
    signal: AbortSignal,
  ): Promise<{ request: Promise<SaveResult> } | undefined> {
    return this.#mutationGate.runExclusive(async () => {
      const current = await this.#database.get(
        "pendingOperations",
        expected.operationId,
      );
      if (signal.aborted || !current || !samePendingVersion(expected, current))
        return;
      const cancellable =
        current.trash ?? (current.upload?.copy ? current.upload : undefined);
      if (cancellable && !cancellable.started) {
        cancellable.started = true;
        await this.#database.put("pendingOperations", current);
        if (signal.aborted) {
          delete cancellable.started;
          await this.#database.put("pendingOperations", current);
          return;
        }
        if (current.upload?.copy) this.#update({ pendingCopy: undefined });
      }
      const operation = sending.serverRequest
        ? sending
        : {
            ...sending,
            content: sending.resolvedContent ?? sending.content,
            baseRevision: sending.resolvedBaseRevision ?? sending.baseRevision,
          };
      const upload = current.upload;
      const request = upload?.request
        ? this.#transport.save(
            operation,
            undefined,
            (upload.files ?? [upload]).map(
              (file) => file.content.byteSnapshotId,
            ),
          )
        : this.#transport.save(operation);
      return { request };
    });
  }

  /** Ends a pass at an operation that could not be prepared or sent; its row stays queued. */
  #reportUnsent(operation: PendingOperationRecord, error: unknown): void {
    this.#operationOutcomes.set(operation.operationId, {
      operation,
      outcome: {
        status: "retryable",
        operationId: operation.operationId,
        kind: "transport",
      },
    });
    this.#update({
      status: isQuotaExceeded(error) ? "quota_error" : "save_error",
    });
  }

  /** Returns true when a preceding write left the queue and its move can be reconsidered. */
  async #synchronizeBatch(): Promise<true | undefined> {
    const signal = this.#synchronizationController.signal;
    try {
      await this.#offlineMoveReconciler?.(false, signal);
    } catch (error) {
      const pendingMoves = (await this.#database.getAll("moveIntents")).filter(
        (intent) => intent.offline,
      );
      this.#update({
        status: isQuotaExceeded(error)
          ? "quota_error"
          : error instanceof NetworkError
            ? "offline"
            : "save_error",
        pendingCount:
          (await this.#database.count("pendingOperations")) +
          pendingMoves.length,
      });
      return;
    }
    const queue = this.#database.transaction([
      "moveIntents",
      "pendingOperations",
    ]);
    const [moveIntents, operations] = await Promise.all([
      queue.objectStore("moveIntents").getAll(),
      queue.objectStore("pendingOperations").getAll(),
    ]);
    const unresolved = moveIntents.filter(
      (intent) => intent.status !== "completed",
    );
    const firstMove = unresolved.sort(compareMoveOrder)[0];
    const pending = firstMove
      ? localWritesInOrder(writesBeforeMove(operations, firstMove))
      : pendingInOrder(operations);
    if (
      firstMove &&
      (unresolved.some((intent) => !intent.offline) ||
        firstMove.status !== "queued" ||
        !pending.length)
    ) {
      this.#moveRecoveryBlocked = true;
      this.#update({
        status: "save_error",
        pendingCount: operations.length + unresolved.length,
      });
      return;
    }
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
      if (this.#stopped || this.#interrupting) return;
      let currentOperation: PendingOperationRecord | undefined;
      try {
        currentOperation = await this.#prepareToSend(operation);
      } catch (error) {
        this.#reportUnsent(operation, error);
        return;
      }
      if (!currentOperation) continue;
      if (
        this.#serverAnswered !== true &&
        pendingByteSnapshotRefs(currentOperation).length > 0
      ) {
        // A check that fails says no more than one that got no answer.
        this.#serverAnswered =
          (await this.#transport.serverAnswers?.().catch(() => false)) ?? true;
        // Reading the bytes would only prepare a request that cannot arrive.
        if (!this.#serverAnswered) {
          this.#operationOutcomes.set(operation.operationId, {
            operation,
            outcome: {
              status: "retryable",
              operationId: operation.operationId,
              kind: "network",
            },
          });
          this.#update({ status: "offline" });
          return;
        }
      }
      let sending: HydratedPendingOperation;
      let sentBytes: ReadonlyMap<ByteSnapshotId, Uint8Array>;
      let result: SaveResult;
      let localUpload: ReturnType<typeof normalizeUploadFile> | undefined;
      let staged: PreparedVaultWrite | undefined;
      try {
        const known = new Map<ByteSnapshotId, Uint8Array>();
        for (const { byteSnapshotId } of pendingByteSnapshotRefs(
          currentOperation,
        )) {
          const bytes = this.#recentUploadBytes.get(byteSnapshotId)?.deref();
          if (bytes) known.set(byteSnapshotId, bytes);
          this.#recentUploadBytes.delete(byteSnapshotId);
        }
        const hydration = await this.#hydrateStored(currentOperation, known);
        if (!hydration) continue;
        ({ operation: sending, bytes: sentBytes } = hydration);
        const started = await this.#startSend(
          currentOperation,
          sending,
          signal,
        );
        if (!started) continue;
        const upload = sending.upload;
        let preparing: Promise<PreparedVaultWrite | undefined> | undefined;
        if (
          this.#vault.prepareWrite &&
          upload?.request &&
          (upload.files?.length ?? 1) === 1
        ) {
          const first = upload.files?.[0] ?? {
            path: sending.path,
            content: upload.content,
            mediaType: upload.mediaType,
            textFormat: upload.textFormat,
          };
          localUpload = normalizeUploadFile(first);
          preparing =
            (localUpload.bytes === first.content
              ? this.#takeUploadPreparation(
                  operation.operationId,
                  currentOperation.upload?.content.byteSnapshotId,
                )
              : undefined) ??
            this.#vault
              .prepareWrite(
                snapshotBlob(
                  localUpload.bytes,
                  currentOperation.upload?.content.byteSnapshotId,
                ) ?? localUpload.bytes,
              )
              .catch(() => undefined);
        }
        try {
          result = await started.request;
        } catch (error) {
          await (await preparing)?.discard();
          throw error;
        }
        staged = await preparing;
        if (result.status !== "saved" || !result.result)
          await staged?.discard();
      } catch (error) {
        this.#reportUnsent(operation, error);
        return;
      }
      this.#serverAnswered =
        result.status !== "failed" || result.kind !== "network";
      const trashFiles =
        result.status === "trash_conflicts" ? result.files : [];
      const trashNotFound =
        result.status === "trash_conflicts" && result.notFound === true;
      const serverDeleted = (path: string) =>
        trashFiles.some(
          (file) => file.path === path && file.serverRevision === undefined,
        );
      // Trash of files already gone from the server ends as a completed
      // Trash; a completed Trash leaves no revision behind.
      // A folder counts as gone only when the server said the target is missing.
      const alreadyRemoved =
        result.status === "trash_conflicts" &&
        currentOperation.trash?.items.every(
          (item) =>
            isAlreadyRemoved(item, serverDeleted(item.path)) ||
            (item.replica.entryType === "directory" &&
              !item.pendingOperationId &&
              trashNotFound),
        ) === true;
      if (alreadyRemoved) result = { status: "saved", revision: "" };
      // A folder still on the server with none of the device's files left is
      // a changed folder, which Trash rejects like any other changed folder.
      else if (
        result.status === "trash_conflicts" &&
        currentOperation.trash?.items.every(
          (item) =>
            item.replica.entryType === "directory" ||
            isAlreadyRemoved(item, serverDeleted(item.path)),
        )
      )
        result = { status: "trash_rejected" };

      if (
        result.status === "server_rejected" &&
        (operation.serverRequest || operation.upload?.request)
      ) {
        const fingerprint = await storedOperationFingerprint(operation);
        await this.#mutationGate.runExclusive(async () => {
          const current = await this.#database.get(
            "pendingOperations",
            operation.operationId,
          );
          if (!current || !isSameOperationIdentity(operation, current)) return;
          const tx = this.#database.transaction(
            ["settings", "pendingOperations"],
            "readwrite",
          );
          if (result.partial) {
            const epoch = await tx.objectStore("settings").get("mutationEpoch");
            await tx.objectStore("settings").put({
              key: "mutationEpoch",
              value: (typeof epoch?.value === "number" ? epoch.value : 0) + 1,
            });
          }
          const receipt: SyncOperationReceipt = {
            operationId: operation.operationId,
            operationFingerprint: fingerprint,
            ...(operation.serverRequest
              ? {
                  serverRequest: operation.serverRequest,
                  createdAt: operation.createdAt,
                }
              : { retainedUpload: operation }),
            rejection: { status: result.statusCode, code: result.code },
            ...(result.partial ? { partial: true as const } : {}),
          };
          await tx.objectStore("settings").put({
            key: operationOutcomeKey(operation.operationId),
            value: operation.serverRequest ? JSON.stringify(receipt) : receipt,
          });
          await tx
            .objectStore("pendingOperations")
            .delete(operation.operationId);
          await tx.done;
          // Trash of an entry the server no longer has leaves only a stale row.
          if (
            operation.serverRequest?.kind === "trashEntry" &&
            result.code === "vault_path_not_found"
          )
            await this.#forgetRemovedPaths(operation.serverRequest.paths);
        });
        await this.#publishUploadRequests();
        if (result.partial) void this.refresh();
        continue;
      }
      if (result.status === "server_rejected") {
        this.#update({ status: "save_error" });
        return;
      }
      if (
        result.status === "server_saved" &&
        operation.serverRequest &&
        result.result
      ) {
        const fingerprint = await storedOperationFingerprint(operation);
        await this.#mutationGate.runExclusive(async () => {
          const current = await this.#database.get(
            "pendingOperations",
            operation.operationId,
          );
          if (!isSameOperationIdentity(operation, current))
            throw new Error("server_request_changed");
          const tx = this.#database.transaction(
            ["settings", "pendingOperations"],
            "readwrite",
          );
          const epoch = await tx.objectStore("settings").get("mutationEpoch");
          await tx.objectStore("settings").put({
            key: "mutationEpoch",
            value: (typeof epoch?.value === "number" ? epoch.value : 0) + 1,
          });
          await tx.objectStore("settings").put({
            key: operationOutcomeKey(operation.operationId),
            value: JSON.stringify({
              operationId: operation.operationId,
              operationFingerprint: fingerprint,
              result: result.result,
              serverRequest: operation.serverRequest,
              createdAt: operation.createdAt,
            }),
          });
          await tx
            .objectStore("pendingOperations")
            .delete(operation.operationId);
          await tx.done;
        });
        this.#operationOutcomes.set(operation.operationId, {
          operation,
          outcome: {
            status: "server_saved",
            operationId: operation.operationId,
            result: result.result,
          },
        });
        await this.#publishUploadRequests();
        void this.refresh();
        continue;
      }

      if (operation.serverRequest) {
        this.#operationOutcomes.set(operation.operationId, {
          operation,
          outcome: {
            status: "retryable",
            operationId: operation.operationId,
            kind: result.status === "failed" ? result.kind : "protocol",
          },
        });
        this.#update({
          status:
            result.status === "failed" && result.kind === "network"
              ? "offline"
              : "save_error",
        });
        return;
      }
      if (result.status === "server_saved") {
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
            batch: operation.trash?.batch === true,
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
        const sent = hydrateBytes(sentBytes);
        await this.#mutationGate.runExclusive(async () => {
          const capture = new ByteSnapshotCapture();
          const conflicts: ConflictRecord[] = [];
          for (const [index, item] of trash.items.entries()) {
            if (
              item.replica.entryType === "directory" ||
              isAlreadyRemoved(item, serverDeleted(item.path))
            )
              continue;
            const server = result.files.find(
              (entry) => entry.path === item.path,
            );
            conflicts.push(
              await capture.conflict({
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
                    : decoder.decode(
                        sent(item.confirmed?.content ?? item.content),
                      ),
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
                      ...(server.serverFrontmatterSource !== undefined
                        ? {
                            serverFrontmatterSource:
                              server.serverFrontmatterSource,
                          }
                        : {}),
                      ...(server.serverTextFormat
                        ? { serverTextFormat: server.serverTextFormat }
                        : {}),
                    }
                  : { serverDeleted: true }),
              }),
            );
          }
          await writeAtomically(
            this.#database,
            ["pendingOperations", "conflicts", "byteSnapshots", "fileContents"],
            async (transaction) => {
              const current = await transaction
                .objectStore("pendingOperations")
                .get(operation.operationId);
              if (isSameOperationIdentity(operation, current)) {
                await capture.addTo(transaction);
                for (const conflict of conflicts)
                  await transaction.objectStore("conflicts").put(conflict);
                await transaction
                  .objectStore("pendingOperations")
                  .delete(operation.operationId);
              }
            },
          );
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
              .flatMap((entry) =>
                entry.serverRequest
                  ? entry.serverRequest.paths
                  : (entry.trash?.items.map((item) => item.path) ??
                    entry.upload?.files?.map((file) => file.path) ?? [
                      entry.path,
                    ]),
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
              ...(alreadyRemoved ? { alreadyRemoved: true as const } : {}),
            },
          });
        });
        if (alreadyRemoved)
          this.#operationOutcomes.set(operation.operationId, {
            operation,
            outcome: {
              status: "already_removed",
              operationId: operation.operationId,
            },
          });
        continue;
      }
      const upload = operation.upload;
      if (result.status === "upload_conflicts" && upload?.files) {
        const files = upload.files;
        await this.#mutationGate.runExclusive(async () => {
          const capture = new ByteSnapshotCapture();
          const pending = await this.#database.getAll("pendingOperations");
          const conflicts: ConflictRecord[] = [];
          const replaced: string[] = [];
          for (const [index, file] of files.entries()) {
            const server = result.files.find(
              (entry) => entry.path === file.path,
            );
            const operationId = `${operation.operationId}:upload:${index}`;
            const {
              files: _,
              offlineRequestDigest: _batchIdentity,
              ...singleUpload
            } = upload;
            let content = file.content;
            if (file.textFormat) {
              const related = localWritesInOrder(
                pending.filter(
                  (candidate): candidate is LocalPendingOperationRecord =>
                    !candidate.serverRequest &&
                    candidate.path === file.path &&
                    !candidate.upload &&
                    !candidate.trash,
                ),
              );
              const latest = related.at(-1);
              const draft = await this.#database.get("drafts", file.path);
              const value =
                draft && (!latest || draft.updatedAt >= latest.createdAt)
                  ? draft.content
                  : latest?.content;
              if (value !== undefined)
                content = await capture.capture(
                  encodeEditableText(value, file.textFormat),
                );
              for (const candidate of related)
                replaced.push(candidate.operationId);
            }
            conflicts.push(
              await capture.conflict({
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
              }),
            );
          }
          await writeAtomically(
            this.#database,
            [
              "pendingOperations",
              "conflicts",
              "replica",
              "drafts",
              "settings",
              "byteSnapshots",
              "fileContents",
            ],
            async (transaction) => {
              const current = await transaction
                .objectStore("pendingOperations")
                .get(operation.operationId);
              if (isSameOperationIdentity(operation, current)) {
                if (upload.offlineRequestDigest)
                  await transaction.objectStore("settings").put({
                    key: operationOutcomeKey(operation.operationId),
                    value: JSON.stringify({
                      operationId: operation.operationId,
                      path: operation.path,
                      revision: operation.baseRevision,
                      offlineRequestDigest: upload.offlineRequestDigest,
                      offlineConflict: true,
                    }),
                  });
                await capture.addTo(transaction);
                for (const id of replaced)
                  await transaction.objectStore("pendingOperations").delete(id);
                for (const conflict of conflicts) {
                  await transaction.objectStore("conflicts").put(conflict);
                  const replica = await transaction
                    .objectStore("replica")
                    .get(conflict.path);
                  if (replica)
                    await transaction.objectStore("replica").put({
                      ...replica,
                      uploadOperationId: conflict.operationId,
                    });
                }
                await transaction
                  .objectStore("pendingOperations")
                  .delete(operation.operationId);
              }
            },
          );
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
        // A conflict is no longer a write waiting on the device, so it leaves the write order.
        const {
          content,
          deviceWriteOrder: _order,
          ...operationIdentity
        } = operation;
        const conflict: ConflictRecord<Uint8Array | ByteSnapshotRef> = {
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
          ...(result.status === "conflict" &&
          result.serverFrontmatterSource !== undefined
            ? { serverFrontmatterSource: result.serverFrontmatterSource }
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
          const capture = new ByteSnapshotCapture();
          const stored = await capture.conflict(conflict);
          await writeAtomically(
            this.#database,
            [
              "pendingOperations",
              "conflicts",
              "drafts",
              "byteSnapshots",
              "fileContents",
            ],
            async (transaction) => {
              const pendingOperations =
                transaction.objectStore("pendingOperations");
              const currentPending = await pendingOperations.get(
                operation.operationId,
              );
              if (isSameOperationIdentity(operation, currentPending)) {
                if (operation.createFile) {
                  const related = localWritesInOrder(
                    (await pendingOperations.getAll()).filter(
                      (candidate): candidate is LocalPendingOperationRecord =>
                        candidate.path === operation.path &&
                        candidate.baseRevision === operation.baseRevision,
                    ),
                  );
                  const latest = related.at(-1);
                  const draft = await transaction
                    .objectStore("drafts")
                    .get(operation.path);
                  const selected =
                    draft && (!latest || draft.updatedAt >= latest.createdAt)
                      ? draft
                      : latest;
                  if (selected) {
                    stored.localValue = selected.content;
                    stored.frontmatterSource = selected.frontmatterSource;
                    stored.authoredAt = selected.authoredAt;
                  }
                  for (const candidate of related)
                    await pendingOperations.delete(candidate.operationId);
                }
                await capture.addTo(transaction);
                await transaction.objectStore("conflicts").put(stored);
                await pendingOperations.delete(operation.operationId);
              }
            },
          );
        });
        continue;
      }

      if (
        result.status === "saved" &&
        operation.upload?.request &&
        !sending.serverRequest &&
        sending.upload &&
        result.result
      ) {
        const upload = operation.upload;
        const canonical = result.result;
        const sentOperation = sending;
        const sentUpload = sending.upload;
        const originalFiles = sentUpload.files ?? [
          {
            path: operation.path,
            content: sentUpload.content,
            mediaType: sentUpload.mediaType,
            textFormat: sentUpload.textFormat,
          },
        ];
        const canonicalEntries = canonical.uploadedEntries ?? [
          { path: canonical.path, revision: result.revision },
        ];
        try {
          const fingerprint = await storedOperationFingerprint(operation);
          const digest = upload.content.byteSnapshotId;
          await this.#mutationGate.runExclusive(async () => {
            const pending = await this.#database.get(
              "pendingOperations",
              operation.operationId,
            );
            if (!isSameOperationIdentity(operation, pending))
              throw new Error("upload_changed");
            const protectedPaths = await protectedReplicaPaths(this.#database);
            const replicas: ReplicaRecord[] = [];
            if (
              upload.request?.kind === "upload" ||
              upload.request?.kind === "batch_upload"
            ) {
              for (const [index, originalFile] of originalFiles.entries()) {
                const entry = canonicalEntries[index];
                if (!entry || protectedPaths.has(entry.path)) continue;
                const { file, bytes } =
                  localUpload ?? normalizeUploadFile(originalFile);
                const contentId =
                  bytes === originalFile.content
                    ? (upload.files?.[index]?.content ?? upload.content)
                        .byteSnapshotId
                    : undefined;
                const writeFile = () =>
                  contentId && this.#vault.readContent
                    ? this.#vault.write(entry.path, bytes, contentId)
                    : this.#vault.write(entry.path, bytes);
                if (staged) {
                  try {
                    await staged.publish(entry.path);
                  } catch {
                    await writeFile();
                  }
                } else {
                  await writeFile();
                }
                replicas.push({
                  ...creationReplica(
                    { ...sentOperation, path: entry.path },
                    file,
                  ),
                  revision: entry.revision,
                  synced: true,
                  uploadOperationId: undefined,
                  updatedAt: canonical.updatedAt,
                });
              }
            }
            const transaction = this.#database.transaction(
              ["replica", "settings", "pendingOperations"],
              "readwrite",
            );
            const epoch = await transaction
              .objectStore("settings")
              .get("mutationEpoch");
            await Promise.all([
              transaction.objectStore("settings").put({
                key: "mutationEpoch",
                value: typeof epoch?.value === "number" ? epoch.value + 1 : 1,
              }),
              ...replicas.map((replica) =>
                transaction.objectStore("replica").put(replica),
              ),
              transaction.objectStore("settings").put({
                key: operationOutcomeKey(operation.operationId),
                value: JSON.stringify({
                  operationId: operation.operationId,
                  path: operation.path,
                  revision: result.revision,
                  operationFingerprint: fingerprint,
                  referenceFingerprint: fingerprint,
                  contentDigest: digest,
                  createdAt: operation.createdAt,
                  result: canonical,
                  ...(upload.attachment ? { attachment: true } : {}),
                }),
              }),
              transaction
                .objectStore("pendingOperations")
                .delete(operation.operationId),
              transaction.done,
            ]);
          });
        } catch {
          this.#update({ status: "save_error" });
          return;
        } finally {
          await staged?.discard();
        }
        this.#operationOutcomes.set(operation.operationId, {
          operation,
          outcome: {
            status: "saved",
            operationId: operation.operationId,
            path: operation.path,
            revision: result.revision,
            result: canonical,
          },
        });
        this.#update({
          ...(!upload.attachment
            ? {
                confirmedUploadBatch: {
                  operationId: operation.operationId,
                  paths: canonicalEntries.map((entry) => entry.path),
                  ...(upload.copy ? { copy: upload.copy } : {}),
                  ...(canonical.warnings.includes("asset_reused")
                    ? { reused: true as const }
                    : {}),
                },
              }
            : {}),
          replicaVersion: (this.#state.replicaVersion ?? 0) + 1,
        });
        await this.#publishUploadRequests();
        if (upload.copy) void this.refresh();
        continue;
      }

      const contentMerged =
        result.merged === true ||
        (currentOperation.resolvedContent !== undefined &&
          currentOperation.resolvedContent !== operation.content);
      const canonicalContent =
        result.content ?? currentOperation.resolvedContent ?? operation.content;
      const canonicalBytes = sending.serverRequest
        ? encoder.encode(canonicalContent)
        : (sending.upload?.content ?? encoder.encode(canonicalContent));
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
          const fingerprint =
            currentPending?.confirmationRequired === true ||
            operation.upload?.offlineRequest ||
            operation.upload?.offlineRequestDigest
              ? await storedOperationFingerprint(operation)
              : undefined;
          const receipt = fingerprint
            ? {
                operationFingerprint: fingerprint,
                ...(pendingByteSnapshotRefs(operation).length
                  ? { referenceFingerprint: fingerprint }
                  : {}),
                contentDigest:
                  !operation.serverRequest && operation.upload
                    ? operation.upload.content.byteSnapshotId
                    : await sha256Digest(canonicalBytes),
                frontmatterSource: result.frontmatterSource,
              }
            : undefined;
          const moves = await this.#database.getAll("moveIntents");
          const dependentMoves = moves.filter((intent) =>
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
            ? creationReplicas(sending)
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
          const contentFiles = operationContentFiles(sending, canonicalContent);
          const queuedOperations =
            await this.#database.getAll("pendingOperations");
          const owners = indexDeviceWrites(queuedOperations, moves);
          const rebased = new Map<string, string | null>();
          if (!operation.upload && !operation.createFile) {
            const base = `local-create:${operation.operationId}:${encodeURIComponent(operation.path)}`;
            for (const queued of queuedOperations) {
              if (
                queued.path === operation.path &&
                queued.baseRevision === base
              )
                rebased.set(
                  queued.operationId,
                  mergeText(
                    operation.content,
                    queued.content,
                    canonicalContent,
                  ),
                );
            }
          }
          for (const file of contentFiles) {
            if (moveOwnedPaths.has(file.path)) continue;
            let content = file.content;
            const owner = owners.lastAt(file.path);
            if (!owner || owner === "unknown") continue;
            if (owner.operationId !== operation.operationId) {
              const merged = rebased.get(owner.operationId);
              if (
                typeof merged !== "string" ||
                !("content" in owner) ||
                merged === owner.content
              )
                continue;
              content = encoder.encode(merged);
            }
            const cached = await this.#vault
              .read(file.path)
              .catch(() => undefined);
            if (!cached || !equalBytes(cached, content))
              await this.#vault.write(file.path, content);
          }
          const capture = new ByteSnapshotCapture(sentBytes);
          const trashPaths = new Set(
            queuedOperations.flatMap(
              (queued) =>
                queued.trash?.items
                  .filter(
                    (item) => item.pendingOperationId === operation.operationId,
                  )
                  .map((item) => item.path) ?? [],
            ),
          );
          const requiredPaths = new Set([
            ...trashPaths,
            ...dependentMoves.flatMap(
              (move) =>
                move.offline?.dependencies?.find(
                  (dependency) =>
                    dependency.operationId === operation.operationId,
                )?.paths ?? [],
            ),
          ]);
          const confirmedFiles = new Map<string, ByteSnapshotRef>();
          for (const file of contentFiles) {
            if (requiredPaths.has(file.path))
              confirmedFiles.set(
                file.path,
                await capture.capture(file.content),
              );
          }
          const confirmedTrash = new Map(confirmedFiles);
          if (operation.createDirectory && trashPaths.has(operation.path))
            confirmedTrash.set(
              operation.path,
              await capture.capture(new Uint8Array()),
            );
          for (const file of sending.upload?.files ?? []) {
            if (
              !trashPaths.has(file.path) ||
              (file.entryType !== "symlink" && file.entryType !== "directory")
            )
              continue;
            confirmedTrash.set(
              file.path,
              await capture.capture(
                file.entryType === "directory"
                  ? new Uint8Array()
                  : file.content,
              ),
            );
          }
          const confirmsText =
            !operation.upload &&
            !operation.createDirectory &&
            !operation.createFile &&
            !moveOwnedPaths.has(operation.path);
          await writeAtomically(
            this.#database,
            [
              "replica",
              "pendingOperations",
              "settings",
              ...(confirmsText ? (["drafts"] as const) : []),
              "moveIntents",
              "conflicts",
              "byteSnapshots",
              "fileContents",
            ] as const,
            async (transaction) => {
              const pendingOperations =
                transaction.objectStore("pendingOperations");
              if (confirmsText) {
                const drafts = transaction.objectStore("drafts");
                const draft = rebaseFollowingDraft(
                  await drafts.get(operation.path),
                  operation,
                  result.revision,
                  canonicalContent,
                  contentMerged,
                );
                if (draft) await drafts.put(draft);
                const settings = transaction.objectStore("settings");
                const keys = new Set([
                  operation.path,
                  ...moves.flatMap((move) =>
                    move.mappings.flatMap((mapping) =>
                      operation.path === mapping.destinationPath ||
                      operation.path.startsWith(`${mapping.destinationPath}/`)
                        ? [
                            mapping.sourcePath +
                              operation.path.slice(
                                mapping.destinationPath.length,
                              ),
                          ]
                        : [],
                    ),
                  ),
                ]);
                for (const path of keys) {
                  const key =
                    `mutationClaim:draft:${encodeURIComponent(path)}` as const;
                  const record = await settings.get(key);
                  if (
                    !record ||
                    typeof record.value !== "object" ||
                    !("kind" in record.value) ||
                    record.value.kind !== "draft" ||
                    record.value.effectivePath !== operation.path
                  )
                    continue;
                  const payload = rebaseFollowingDraft(
                    record.value.payload,
                    operation,
                    result.revision,
                    canonicalContent,
                    contentMerged,
                  );
                  if (payload)
                    await settings.put({
                      key,
                      value: { ...record.value, payload },
                    });
                }
              }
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
                        frontmatterSource: result.frontmatterSource,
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
                  (dependency) =>
                    dependency.operationId === operation.operationId,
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
                  const content = confirmedFiles.get(entry.replica.path);
                  if (content) entry.content = content;
                  if (entry.replica.path in intent.offline.referenceRevisions)
                    intent.offline.referenceRevisions[entry.replica.path] =
                      revision;
                }
                intent.offline.completedDependencies = [
                  ...(intent.offline.completedDependencies ?? []),
                  operation.operationId,
                ];
                requests.push(
                  transaction.objectStore("moveIntents").put(intent),
                );
              }
              requests.push(pendingOperations.delete(operation.operationId));
              for (const queued of queuedOperations) {
                if (queued.operationId === operation.operationId) continue;
                const merged = rebased.get(queued.operationId);
                if (!queued.serverRequest && merged !== undefined) {
                  if (merged === null) {
                    requests.push(
                      transaction.objectStore("conflicts").put({
                        operationId: queued.operationId,
                        path: queued.path,
                        baseRevision: result.revision,
                        localValue: queued.content,
                        authoredAt: queued.authoredAt,
                        frontmatterSource: queued.frontmatterSource,
                        serverValue: canonicalContent,
                        serverRevision: result.revision,
                        serverFrontmatterSource: result.frontmatterSource,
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
                  if (item.pendingOperationId !== operation.operationId)
                    continue;
                  const content = confirmedTrash.get(item.path);
                  const revision =
                    result.uploadedEntries?.find(
                      (file) => file.path === item.path,
                    )?.revision ?? result.revision;
                  if (content)
                    item.confirmed = {
                      revision,
                      content,
                    };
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
                !uploadedReplicas &&
                operation.upload?.textFormat &&
                originalCreatedRevision?.startsWith("local-create:")
              )
                requests.push(
                  transaction.objectStore("settings").put({
                    key: `createdRevision:${originalCreatedRevision}`,
                    value: result.revision,
                  }),
                );
              if (receipt) {
                requests.push(
                  transaction.objectStore("settings").put({
                    key: operationOutcomeKey(operation.operationId),
                    value: JSON.stringify({
                      operationId: operation.operationId,
                      path: operation.path,
                      revision: result.revision,
                      ...receipt,
                      ...(operation.upload?.offlineRequestDigest
                        ? {
                            offlineRequestDigest:
                              operation.upload.offlineRequestDigest,
                            result: result.result,
                          }
                        : {}),
                      ...(operation.upload?.offlineRequest
                        ? {
                            offlineUpload: {
                              request: operation.upload.offlineRequest,
                              mediaType: operation.upload.mediaType,
                            },
                          }
                        : {}),
                      ...(contentMerged ? { merged: true } : {}),
                    }),
                  }),
                );
              }
              requests.push(capture.addTo(transaction));
              await Promise.all(requests);
            },
          );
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
          ...(operation.upload?.offlineRequestDigest && result.result
            ? {
                result: result.result,
                offlineRequestDigest: operation.upload.offlineRequestDigest,
              }
            : {}),
          content: canonicalContent,
          frontmatterSource: result.frontmatterSource,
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

    if (firstMove) {
      const remaining = new Set(
        await this.#database.getAllKeys("pendingOperations"),
      );
      if (pending.some((operation) => !remaining.has(operation.operationId)))
        return true;
      this.#update({
        status: "save_error",
        conflicts: await this.#database.getAll("conflicts"),
        pendingCount:
          remaining.size + (await this.#database.count("moveIntents")),
      });
      return;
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
            (entry.serverRequest
              ? entry.serverRequest.paths.some(inside)
              : inside(entry.path) ||
                entry.upload?.files?.some((file) => inside(file.path))),
        ) ||
        (await this.#database.getAll("moveIntents")).some((move) =>
          move.offline?.dependencies?.some(
            (dependency) => dependency.operationId === operationId,
          ),
        ) ||
        (await this.#database.getAll("drafts")).some((draft) =>
          inside(draft.path),
        )
      )
        throw new Error("copy_blocked_by_unsynced_work");
      for (const path of operationContentPaths(operation))
        await this.#vault.remove(path);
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
    reconcile: (localOnly: boolean, signal?: AbortSignal) => Promise<void>,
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
  ): Promise<{
    path: string;
    content: string;
    revision: string;
    frontmatterSource?: string;
  }> {
    const controller = new AbortController();
    const running = this.#synchronizationGate.runExclusive(async () => {
      const snapshot = await this.#mutationGate.runExclusive(async () => {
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
          // Copy before sorting: the snapshot keeps stored order for the post-save check.
          [...sourceConflicts]
            .sort((left, right) => left.createdAt - right.createdAt)
            .at(-1) ?? conflict;
        const pending = await this.#database.getAll("pendingOperations");
        const sourcePending = pending.filter(
          (item) => item.path === conflict.path,
        );
        const latestPending = pendingInOrder([...sourcePending]).at(-1);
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
        const frontmatterSource = !hasMarkdownExtension(destinationPath)
          ? undefined
          : selectedDraft
            ? selectedDraft.frontmatterSource
            : latestPending
              ? latestPending.frontmatterSource
              : latest.frontmatterSource;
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
            {
              createdAtSource: frontmatterSource,
              preserveIncompleteFrontmatter: frontmatterSource !== undefined,
            },
          ).content;
        const bytes = encoder.encode(content);
        // The server ledger can replay a successful upload after a lost response or reload.
        const recoveryId = `restore-deleted:${await sha256Digest(
          encoder.encode(
            JSON.stringify([
              operationId,
              destinationPath,
              content,
              ...(frontmatterSource !== undefined ? [frontmatterSource] : []),
            ]),
          ),
        )}`;
        return {
          recoveryId,
          frontmatterSource,
          conflict,
          draft,
          sourceConflicts,
          sourcePending,
          bytes,
          content,
          destinationReplica: await this.#database.get(
            "replica",
            destinationPath,
          ),
        };
      });
      const { recoveryId, conflict, sourceConflicts, sourcePending, bytes } =
        snapshot;
      controller.signal.throwIfAborted();
      content = snapshot.content;
      const result = await this.#transport.save(
        {
          operationId: recoveryId,
          path: destinationPath,
          content,
          baseRevision: conflict.baseRevision,
          createdAt: Date.now(),
          ...(snapshot.frontmatterSource !== undefined
            ? {
                frontmatterSource: snapshot.frontmatterSource,
                createFile: { actor: "user", client: "slate-web" },
              }
            : {
                upload: {
                  actor: "user",
                  client: "slate-web",
                  content: bytes,
                  mediaType: "text/plain",
                },
              }),
        },
        controller.signal,
      );
      if (result.status === "conflict") throw new Error("destination_exists");
      if (result.status === "failed")
        throw new NetworkError(new TypeError("recovery_confirmation_pending"));
      if (result.status !== "saved") throw new Error("deleted_recovery_failed");
      return this.#mutationGate.runExclusive(async () => {
        controller.signal.throwIfAborted();
        const currentPending = (
          await this.#database.getAll("pendingOperations")
        ).filter((item) => item.path === conflict.path);
        const currentConflicts = (
          await this.#database.getAll("conflicts")
        ).filter((item) => item.path === conflict.path);
        if (
          JSON.stringify(currentPending) !== JSON.stringify(sourcePending) ||
          JSON.stringify(currentConflicts) !==
            JSON.stringify(sourceConflicts) ||
          JSON.stringify(await this.#database.get("drafts", conflict.path)) !==
            JSON.stringify(snapshot.draft) ||
          JSON.stringify(
            await this.#database.get("replica", destinationPath),
          ) !== JSON.stringify(snapshot.destinationReplica)
        )
          throw new Error("deleted_recovery_changed");
        if (
          destinationPath !== conflict.path &&
          ((await this.#database.get("drafts", destinationPath)) ||
            (await this.#database.getAll("pendingOperations")).some(
              (item) =>
                item.path === destinationPath ||
                pendingUploadBlocksPath(item, destinationPath),
            ) ||
            (await this.#database.getAll("conflicts")).some(
              (item) => item.path === destinationPath,
            ))
        )
          throw new Error("deleted_recovery_changed");
        await this.#vault.write(destinationPath, bytes);
        if (destinationPath !== conflict.path)
          await this.#vault.remove(conflict.path);
        const transaction = this.#database.transaction(
          ["conflicts", "drafts", "replica", "pendingOperations", "settings"],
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
          frontmatterSource: snapshot.frontmatterSource,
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
        const epoch = await transaction
          .objectStore("settings")
          .get("mutationEpoch");
        await transaction.objectStore("settings").put({
          key: "mutationEpoch",
          value: typeof epoch?.value === "number" ? epoch.value + 1 : 1,
        });
        await transaction.done;
        const remaining = await this.#database.getAll("conflicts");
        const pendingCount = await this.#database.count("pendingOperations");
        this.#update({
          conflicts: remaining,
          pendingCount,
          status: remaining.length
            ? "conflict"
            : pendingCount > 0
              ? "offline"
              : "synced",
        });
        return {
          path: destinationPath,
          content,
          revision: result.revision,
          frontmatterSource: snapshot.frontmatterSource,
        };
      });
    }, controller.signal);
    this.#recoveries.set(controller, running);
    try {
      return await running;
    } finally {
      this.#recoveries.delete(controller);
    }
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
      const resolvedConflicts = (
        await this.#database.getAll("conflicts")
      ).filter(
        (candidate) =>
          candidate.operationId === operationId ||
          (candidate.path === conflict.path &&
            candidate.baseRevision === conflict.baseRevision &&
            candidate.serverRevision === conflict.serverRevision &&
            candidate.createdAt <= conflict.createdAt &&
            [conflict, candidate].every(
              (entry) =>
                !entry.serverRequest &&
                !entry.upload &&
                !entry.trash &&
                !entry.createFile &&
                !entry.createDirectory &&
                !entry.serverDeleted &&
                !entry.serverBytes &&
                !entry.localBytes &&
                entry.serverLinkTarget === undefined,
            )),
      );

      const currentSelectionDraft = await this.#database.get(
        "drafts",
        conflict.path,
      );
      const draft =
        selectedContent === undefined ||
        currentSelectionDraft?.content === selectedContent
          ? currentSelectionDraft
          : undefined;
      const candidates = (
        await this.#database.getAll("pendingOperations")
      ).filter(
        (item): item is LocalPendingOperationRecord =>
          item.path === conflict.path &&
          !item.serverRequest &&
          !item.upload &&
          !item.trash &&
          !item.createDirectory &&
          !item.createFile,
      );
      const pending = candidates.filter(
        (item) =>
          selectedContent === undefined ||
          (item.resolvedContent ?? item.content) === selectedContent ||
          item.createdAt <= (draft?.updatedAt ?? conflict.createdAt),
      );
      const dependencies = new Map(
        candidates.map((item) => [
          `local-create:${item.operationId}:${encodeURIComponent(item.path)}`,
          item,
        ]),
      );
      const included = new Set(pending.map((item) => item.operationId));
      for (const item of pending) {
        const predecessor = dependencies.get(item.baseRevision);
        if (predecessor && !included.has(predecessor.operationId)) {
          included.add(predecessor.operationId);
          pending.push(predecessor);
        }
      }
      const retiredDependencies = new Set(
        [...pending, ...resolvedConflicts].map(
          (item) =>
            `local-create:${item.operationId}:${encodeURIComponent(item.path)}`,
        ),
      );
      if (
        candidates.some(
          (item) =>
            !included.has(item.operationId) &&
            !item.resolvedBaseRevision &&
            retiredDependencies.has(item.baseRevision),
        )
      )
        throw new Error("conflict_selection_changed");
      const selectionIncludesPending = candidates.every((candidate) =>
        included.has(candidate.operationId),
      );
      const latestPending = localWritesInOrder(pending).at(-1);
      if (
        choice === "local" &&
        (!selectionIncludesPending ||
          (currentSelectionDraft &&
            !draft &&
            currentSelectionDraft.updatedAt >=
              (latestPending?.createdAt ?? conflict.createdAt)))
      )
        throw new Error("conflict_selection_changed");
      const latestDraft =
        draft && (!latestPending || draft.updatedAt >= latestPending.createdAt)
          ? draft
          : undefined;
      let replacement: SyncOperation | undefined;
      if (choice === "server") {
        const content = conflict.serverBytes
          ? await readByteSnapshot(this.#database, conflict.serverBytes)
          : encoder.encode(conflict.serverValue);
        if (!content) throw new Error("conflict_not_found");
        if (conflict.serverLinkTarget === undefined && selectionIncludesPending)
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
          frontmatterSource: conflict.serverFrontmatterSource,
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
        for (const resolved of resolvedConflicts)
          await transaction
            .objectStore("conflicts")
            .delete(resolved.operationId);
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
          frontmatterSource: latestDraft
            ? latestDraft.frontmatterSource
            : latestPending
              ? latestPending.frontmatterSource
              : conflict.frontmatterSource,
          authoredAt:
            latestDraft?.authoredAt ??
            latestPending?.authoredAt ??
            conflict.authoredAt,
          createdAt: Date.now(),
          deviceWriteOrder: await nextDeviceWriteOrder(this.#database),
          confirmationRequired: true,
        } satisfies QueuedDeviceWrite;
        const transaction = this.#database.transaction(
          ["conflicts", "pendingOperations", "drafts"],
          "readwrite",
        );
        await transaction.objectStore("pendingOperations").put(replacement);
        for (const resolved of resolvedConflicts)
          await transaction
            .objectStore("conflicts")
            .delete(resolved.operationId);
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
        await this.#vault.write(
          replacement.path,
          encoder.encode(replacement.content),
        );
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
      ...(await this.#database.getAll("pendingOperations"))
        .filter(
          (operation): operation is LocalPendingOperationRecord =>
            !operation.upload?.request && !operation.serverRequest,
        )
        .flatMap(
          (operation) =>
            operation.trash?.items.map((item) => item.path) ??
            operation.upload?.files?.map((file) => file.path) ?? [
              operation.path,
            ],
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
    full: boolean,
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
    const entries = await this.#transport.listEntries(
      full ? undefined : before.replicas,
    );
    entries.sort(
      (left, right) =>
        initialPriority(left) - initialPriority(right) ||
        left.path.localeCompare(right.path),
    );
    for (const entry of entries) {
      if (this.#interrupting) return null;
      if (this.#stopped) break;
      if (entry.unavailable) continue;
      if (protectedPaths.has(entry.path)) continue;
      const snapshot = await this.#mutationGate.runExclusive(async () => ({
        epoch: await mutationEpoch(this.#database),
        replica: await this.#database.get("replica", entry.path),
      }));
      const original = before.replicas.get(entry.path);
      if (snapshot.epoch !== before.epoch) return null;
      if (entry.unchanged && isSameReplicaVersion(original, snapshot.replica))
        continue;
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
          (snapshot.replica.kind === entry.kind || entry.kind === "binary") &&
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
          (await this.#database.getAll("pendingOperations")).some(
            (operation) =>
              !operation.upload?.request &&
              !operation.serverRequest &&
              (
                operation.trash?.items ??
                operation.upload?.files ?? [operation]
              ).some((file) => file.path === entry.path),
          ) ||
          (await this.#database.getAll("conflicts")).some(
            (conflict) =>
              !conflict.upload?.request &&
              !conflict.serverRequest &&
              conflict.path === entry.path,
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
              this.#replicaDirty = true;
              return;
            }
          }
        }
        const previous = await this.#database.get("replica", entry.path);
        const next = {
          ...entry,
          synced: true,
          lastAccessed: Date.now(),
          onlineOnly: false,
        };
        await this.#database.put("replica", next);
        if (!isSameListedEntry(previous, next) || (content && !reused))
          this.#replicaDirty = true;
      });
      if ((await mutationEpoch(this.#database)) !== before.epoch) return null;
    }
    if (this.#stopped) return entries;
    const pruned = await this.#mutationGate.runExclusive(async () => {
      if ((await mutationEpoch(this.#database)) !== before.epoch) return false;
      // Rows written while the listing ran, such as a save that completed
      // meanwhile, are newer than the listing and stay.
      if (
        await pruneReplica(
          this.#database,
          this.#vault,
          entries.map((entry) => entry.path),
          withAncestors(
            new Set([
              ...protectedPaths,
              ...(await protectedReplicaPaths(this.#database)),
            ]),
          ),
          (cached) =>
            before.replicas.has(cached.path) &&
            isSameReplicaVersion(before.replicas.get(cached.path), cached),
        )
      )
        this.#replicaDirty = true;
      return true;
    });
    return pruned ? entries : null;
  }

  async #recoverDrafts(
    remoteEntries: RemoteEntry[],
    paths?: Set<string>,
  ): Promise<void> {
    const drafts = await this.#database.getAll("drafts");
    const preceding = (
      drafts.length ? await this.#database.getAll("pendingOperations") : []
    ).filter(
      (operation): operation is LocalPendingOperationRecord =>
        !operation.upload?.request && !operation.serverRequest,
    );
    const conflicts = await this.#database.getAll("conflicts");
    const writers = indexDeviceWrites(
      preceding,
      drafts.length && preceding.length
        ? await this.#database.getAll("moveIntents")
        : [],
    );
    const protectedPaths = new Set([
      ...preceding.flatMap(
        (operation) =>
          operation.trash?.items.map((item) => item.path) ??
          operation.upload?.files?.map((file) => file.path) ?? [operation.path],
      ),
      ...conflicts
        .filter(
          (conflict) => !conflict.upload?.request && !conflict.serverRequest,
        )
        .map((conflict) => conflict.path),
    ]);
    for (const draft of drafts) {
      if (paths && !paths.has(draft.path)) continue;
      const recover = async () => {
        const writer = writers.lastAt(draft.path);
        const after =
          writer &&
          writer !== "unknown" &&
          "path" in writer &&
          writer.operationId === draft.precedingOperationId
            ? writer
            : undefined;
        const prior = paths
          ? localWritesInOrder(
              preceding.filter(
                (operation) =>
                  !operation.trash &&
                  (operation.path === draft.path ||
                    operation.upload?.files?.some(
                      (file) => file.path === draft.path,
                    )),
              ),
            ).at(-1)
          : after;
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
            frontmatterSource: draft.frontmatterSource,
            serverValue: serverContent,
            serverRevision: remote.revision,
            serverFrontmatterSource: remote.frontmatterSource,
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
        const operation: QueuedDeviceWrite = {
          operationId: newOperationId(),
          path: draft.path,
          baseRevision: prior
            ? prior.createFile || prior.upload
              ? replica.revision
              : `local-create:${prior.operationId}:${encodeURIComponent(draft.path)}`
            : draft.baseRevision,
          content: draft.content,
          authoredAt: draft.authoredAt,
          frontmatterSource: draft.frontmatterSource,
          createdAt: Math.max(
            draft.updatedAt,
            prior ? prior.createdAt + 1 : draft.updatedAt,
          ),
          deviceWriteOrder: await nextDeviceWriteOrder(this.#database),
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
    await writeAtomically(
      this.#database,
      ["settings", "moveIntents", "drafts", "pendingOperations"],
      async (transaction) => {
        const settings = transaction.objectStore("settings");
        const moveIntents = transaction.objectStore("moveIntents");
        const unapplied = new Map<string, LocalPendingOperationRecord>();
        for (const record of await settings.getAll()) {
          if (
            !record.key.startsWith("mutationClaim:") ||
            typeof record.value !== "object" ||
            !("kind" in record.value)
          ) {
            continue;
          }
          const claim: MutationClaim = record.value;
          const intent = claim.moveIntentId
            ? await moveIntents.get(claim.moveIntentId)
            : undefined;
          if (
            (intent?.offline && !intent.offline.applied) ||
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
            if (
              !unapplied.has(claim.payload.operationId) &&
              !(await pending.get(claim.payload.operationId))
            ) {
              await retireSubmittedDraft(
                transaction.objectStore("drafts"),
                claim,
              );
              unapplied.set(claim.payload.operationId, {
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
        for (const write of orderByLocalBase(
          [...unapplied.values()].sort(byCreatedAt),
        )) {
          const queued: QueuedDeviceWrite = {
            ...write,
            deviceWriteOrder: await advanceDeviceWriteOrder(settings),
          };
          await transaction.objectStore("pendingOperations").put(queued);
        }
      },
    );
  }

  #update(patch: Partial<SyncState>): void {
    this.#state = { ...this.#state, ...patch };
    if (this.#state.status === "synced" && this.#state.unavailablePaths?.length)
      this.#state.status = "partial";
    for (const listener of this.#listeners) listener(this.state);
  }
}
