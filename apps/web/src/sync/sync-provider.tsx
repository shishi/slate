import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import {
  type CopySnapshotEntry,
  DIRECTORY_CONTENT_REVISION_PREFIX,
  type DirectoryContentEntry,
  serializeDirectoryContent,
} from "../../../../shared/directory-content";
import {
  duplicateMarkdown,
  localTimestamp,
  normalizeNewlines,
} from "../../../../shared/frontmatter";
import { mediaTypeForPath } from "../../../../shared/media-kind";
import type { PropertyTypes } from "../../../../shared/property-types";
import {
  decodeEditableText,
  decodeTextToUtf8,
  encodeEditableText,
} from "../../../../shared/text-codec";
import { hasControlCharacter } from "../../../../shared/vault-path";
import {
  compareSearchResults,
  extractMarkdownTags,
  MAX_SEARCH_RESULTS,
  matchesSearchPath,
  type SearchDocument,
  type SearchResponse,
  searchVault,
  VaultSearchIndex,
} from "../../../../shared/vault-search";
import {
  ApiError,
  NetworkError,
  networkFetch,
  PendingMutationError,
  RequestTimeoutError,
  readServerFile,
} from "../api/client";
import type {
  BatchDuplicateRequest,
  CreateFileRequest,
  DocumentLink,
  DocumentReferenceIndexResponse,
  DocumentReferencesResponse,
  OperationResult,
  VaultEntry,
  VaultFileResponse,
  VaultTreeResponse,
} from "../api/generated";
import type { BrowserApi } from "../app";
import { availableFilePath } from "../features/attachments/attachment-markup";
import { WORKSPACE_GENERATION_KEY } from "../features/workspace/workspace-state";
import {
  type BrowserMutationGate,
  consumeMutationClaim,
  createBrowserMutationGate,
  isSamePendingOperation,
  listStaleMutationClaims,
  pendingUploadBlocksPath,
  readMutationClaim,
} from "../storage/browser-mutation";
import {
  ByteSnapshotCapture,
  ByteSnapshotMissingError,
  hydrateBytes,
  readByteSnapshot,
  readByteSnapshots,
} from "../storage/byte-snapshots";
import { equalBytes, snapshotBlob } from "../storage/bytes";
import {
  type ConflictRecord,
  DatabaseMigrationRequiredError,
  DatabaseUpgradeBlockedError,
  type DraftMutationClaim,
  deleteSlateDatabase,
  type LocalPendingOperationRecord,
  type MoveIntentRecord,
  type MutationClaim,
  moveIntentMoves,
  openSlateDatabase,
  type PendingMutationClaim,
  type PendingUploadFile,
  type ReplicaRecord,
  readPendingTrashOperations,
  type SettingRecord,
  type SlateDatabase,
  type UndoIntentRecord,
  upgradeSlateDatabase,
} from "../storage/database";
import { indexDeviceWrites } from "../storage/device-write-order";
import {
  DraftQueue,
  type DraftSnapshot,
  type DraftStatus,
} from "../storage/draft-queue";
import { localFileView } from "../storage/local-file-view";
import {
  createLocalVault,
  eraseLocalVault,
  type LocalVault,
} from "../storage/local-vault";
import { sha256Digest } from "../ui/browser-crypto";
import { messages } from "../ui/messages";
import { recoverOfflineMoves } from "./offline-move-recovery";
import { OfflineMoves } from "./offline-moves";
import {
  advanceMutationEpoch,
  mutationClaim,
  protectedReplicaPaths,
  pruneReplica,
} from "./replica-pruning";
import {
  type OperationSynchronizationOutcome,
  type RemoteEntry,
  type SaveResult,
  type StorageOverview,
  SyncEngine,
  type SyncState,
  type SyncTransport,
} from "./sync-engine";

import {
  compatibleWaitingWorker,
  hasCompatibleContentReader,
} from "./vault-content-worker";

/** An attachment or update is busy, the page is unreachable, edits were not kept, or `save` failed. */
export type ReloadFailure = "busy" | "offline" | "drafts" | "setting";

/** Whether a reload can show Slate again: from the Service Worker or the server. */
async function canReloadPage(): Promise<boolean> {
  if (navigator.serviceWorker?.controller) return true;
  try {
    const response = await fetch(globalThis.location.href, {
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export type SyncServices = {
  api: BrowserApi;
  isFileCreationConfirmed: (operationId: string) => Promise<boolean>;
  state: SyncState;
  draftStatus: DraftStatus | null;
  enqueueDraft: (snapshot: DraftSnapshot) => Promise<void>;
  flushDrafts: () => Promise<void>;
  prepareForReload: () => Promise<void>;
  updating: boolean;
  registerReloadCheck: (check: () => string | null) => () => void;
  /**
   * Keeps every edit on the device, runs `save`, and reloads the page.
   * Returns why the page was not reloaded, or null.
   */
  reloadPage?: (save: () => void) => Promise<ReloadFailure | null>;
  /** `full` reads every file again; otherwise unchanged files are trusted by size and modification time. */
  synchronize: (options?: { full?: boolean }) => Promise<void>;
  withForegroundDownload: <T>(operation: () => Promise<T>) => Promise<T>;
  synchronizing: boolean;
  replicaVersion?: number;
  readStorageOverview: () => Promise<StorageOverview>;
  readRetainedUploadFiles: (
    operationId: string,
  ) => Promise<Array<{ path: string; content: Uint8Array }>>;
  /** The conflict with the bytes it refers to; rejects once the conflict is resolved. */
  readConflictBytes: (
    operationId: string,
  ) => Promise<ConflictRecord<Uint8Array>>;
  eraseLocalData?: () => Promise<void>;
  staleRecoveries: StaleMutationRecovery[];
  recoverStaleMutation: (
    request: RecoverStaleMutationRequest,
  ) => Promise<RecoveredStaleDocument | RecoveredStaleUpload>;
  discardStaleMutation: (
    claimId: string,
    kind: MutationClaim["kind"],
  ) => Promise<void>;
  resolveConflict: (
    operationId: string,
    choice: "local" | "server",
    selectedContent?: string,
  ) => Promise<{
    value: string;
    revision: string;
    queuedOperationId?: string;
    frontmatterSource?: string;
  }>;
  restoreDeletedConflict: (
    operationId: string,
    destinationPath: string,
    content: string,
  ) => Promise<RecoveredStaleDocument>;
  discardDeletedConflict: (operationId: string) => Promise<string>;
};

export type StaleMutationRecovery = {
  claimId: string;
  kind: MutationClaim["kind"];
  actions: readonly RecoverStaleMutationRequest["mode"][];
  requestedPath: string;
  effectivePath: string;
  content: string;
  baseRevision?: string;
  updatedAt: number;
};

export type RecoverStaleMutationRequest = {
  claimId: string;
  kind: MutationClaim["kind"];
  mode: "reapply" | "copy";
  destinationPath: string;
};

export type RecoveredStaleDocument = {
  frontmatterSource?: string;
  path: string;
  content: string;
  revision: string;
};

/** A recovered upload, which is not opened as text. */
export type RecoveredStaleUpload = { path: string; revision: string };

const SyncContext = createContext<SyncServices | null>(null);
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const MAX_AUTOMATIC_SYNCHRONIZATION_PASSES = 2;
const LOCAL_SESSION_LOCK = "slate-local-data-session";
// Chromium ended a closed tab's session 12–112 ms after the tab closed, so a
// retry pressed right after closing the other tabs waits this long for it.
const CLOSED_TAB_SESSION_WAIT_MS = 1_000;
const LOCAL_ERASURE_KEY = "slate.local-data-erasure";
class ContentReaderUpdateRequired extends Error {}
const prepareDefaultDatabase = (signal: AbortSignal) =>
  upgradeSlateDatabase("slate", signal);

async function acquireLocalSession(): Promise<() => Promise<void>> {
  if (!navigator.locks) return async () => {};
  return new Promise((resolve, reject) => {
    let release!: () => void;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const request = navigator.locks.request(
      LOCAL_SESSION_LOCK,
      { mode: "shared" },
      () => {
        resolve(async () => {
          release();
          await request;
        });
        return held;
      },
    );
    void request.catch(reject);
  });
}

function documentReferencesCacheKey(
  path: string,
): `documentReferences:${string}` {
  return `documentReferences:${encodeURIComponent(path)}`;
}

function isDocumentLink(value: unknown): value is DocumentLink {
  if (!value || typeof value !== "object") return false;
  const link = value as Record<string, unknown>;
  return (
    (link.kind === "wiki" ||
      link.kind === "markdown" ||
      link.kind === "html" ||
      link.kind === "css") &&
    typeof link.sourcePath === "string" &&
    typeof link.rawTarget === "string" &&
    (link.targetPath === undefined || typeof link.targetPath === "string") &&
    typeof link.occurrences === "number" &&
    Number.isInteger(link.occurrences) &&
    link.occurrences > 0
  );
}

function parseCachedDocumentReferences(
  value: string,
  path: string,
): DocumentReferencesResponse | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const references = parsed as Record<string, unknown>;
  return references.path === path &&
    references.status === "complete" &&
    typeof references.analysisComplete === "boolean" &&
    Array.isArray(references.outgoing) &&
    references.outgoing.every(isDocumentLink) &&
    Array.isArray(references.backlinks) &&
    references.backlinks.every(isDocumentLink) &&
    Array.isArray(references.broken) &&
    references.broken.every(isDocumentLink)
    ? (parsed as DocumentReferencesResponse)
    : undefined;
}

async function cachedDocumentReferences(
  database: SlateDatabase,
  path: string,
): Promise<DocumentReferencesResponse | undefined> {
  const key = documentReferencesCacheKey(path);
  const record = await database.get("settings", key);
  return record?.key === key && typeof record.value === "string"
    ? parseCachedDocumentReferences(record.value, path)
    : undefined;
}

async function cacheDocumentReferenceIndex(
  database: SlateDatabase,
  index: DocumentReferenceIndexResponse,
): Promise<void> {
  if (index.status !== "complete") return;
  const transaction = database.transaction("settings", "readwrite");
  const existing = await transaction.store.getAll();
  await Promise.all([
    ...existing
      .filter((record) => record.key.startsWith("documentReferences:"))
      .map((record) => transaction.store.delete(record.key)),
    ...index.documents.map((references) =>
      transaction.store.put({
        key: documentReferencesCacheKey(references.path),
        value: JSON.stringify(references),
      }),
    ),
  ]);
  await transaction.done;
}

function staleRecoveryActions(
  claim: MutationClaim,
): readonly RecoverStaleMutationRequest["mode"][] {
  if (claim.kind === "pending") {
    const { createDirectory, trash, upload } = claim.payload;
    if (createDirectory || trash || upload?.copy) return [];
    if (upload) return ["copy"];
  }
  return ["reapply", "copy"];
}

async function staleMutationRecoveries(
  database: SlateDatabase,
): Promise<StaleMutationRecovery[]> {
  return (await listStaleMutationClaims(database)).map((claim) => ({
    claimId: claim.claimId,
    kind: claim.kind,
    actions: staleRecoveryActions(claim),
    requestedPath: claim.requestedPath,
    effectivePath: claim.effectivePath,
    content: claim.payload.content,
    baseRevision: claim.baseRevision,
    updatedAt:
      claim.kind === "draft"
        ? claim.payload.updatedAt
        : claim.payload.createdAt,
  }));
}

function uploadBlobPart(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer && !bytes.buffer.resizable
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Uint8Array.from(bytes);
}

async function sha256Fingerprint(value: string): Promise<string> {
  return sha256Digest(encoder.encode(value));
}

async function pendingClaimFingerprint(
  claim: PendingMutationClaim,
  destinationPath: string,
): Promise<string> {
  return sha256Fingerprint(
    JSON.stringify({
      claimId: claim.claimId,
      kind: claim.kind,
      requestedPath: claim.requestedPath,
      effectivePath: claim.effectivePath,
      baseRevision: claim.baseRevision,
      moveIntentId: claim.moveIntentId ?? null,
      errorCode: claim.errorCode ?? null,
      destinationPath,
      payload: {
        operationId: claim.payload.operationId,
        path: claim.payload.path,
        baseRevision: claim.payload.baseRevision,
        content: claim.payload.content,
        createdAt: claim.payload.createdAt,
        confirmationRequired: claim.payload.confirmationRequired ?? null,
        ...(claim.payload.autoMerge === true ? { autoMerge: true } : {}),
      },
    }),
  );
}

async function staleRecoveryOperationId(
  claim: MutationClaim,
  mode: RecoverStaleMutationRequest["mode"],
  destinationPath: string,
): Promise<string> {
  const prefix = staleRecoveryOperationPrefix(claim, mode);
  if (claim.kind === "pending") {
    const fingerprint = await pendingClaimFingerprint(claim, destinationPath);
    return `${prefix}${fingerprint}`;
  }
  const generation =
    typeof claim.generation === "number"
      ? claim.generation
      : `legacy-${claim.payload.updatedAt}-${claim.payload.revision}`;
  const destinationFingerprint = await sha256Fingerprint(destinationPath);
  return `${prefix}${generation}:${destinationFingerprint}`;
}

function staleRecoveryOperationPrefix(
  claim: MutationClaim,
  mode: RecoverStaleMutationRequest["mode"],
): string {
  return `stale-${mode}:${claim.kind}:${encodeURIComponent(claim.claimId)}:`;
}

function isSameMutationClaim(
  left: MutationClaim,
  right: MutationClaim | undefined,
): boolean {
  if (
    !right ||
    left.kind !== right.kind ||
    left.claimId !== right.claimId ||
    left.requestedPath !== right.requestedPath ||
    left.effectivePath !== right.effectivePath ||
    left.baseRevision !== right.baseRevision ||
    left.moveIntentId !== right.moveIntentId ||
    left.errorCode !== right.errorCode
  ) {
    return false;
  }
  if (left.kind === "pending" && right.kind === "pending") {
    return (
      left.payload.operationId === right.payload.operationId &&
      left.payload.path === right.payload.path &&
      left.payload.baseRevision === right.payload.baseRevision &&
      left.payload.content === right.payload.content &&
      left.payload.createdAt === right.payload.createdAt &&
      left.payload.confirmationRequired === right.payload.confirmationRequired
    );
  }
  if (left.kind !== "draft" || right.kind !== "draft") return false;
  return (
    left.generation === right.generation &&
    left.payload.path === right.payload.path &&
    left.payload.revision === right.payload.revision &&
    left.payload.baseRevision === right.payload.baseRevision &&
    left.payload.content === right.payload.content &&
    left.payload.updatedAt === right.payload.updatedAt
  );
}

function isMutationErrorCode(value: unknown): boolean {
  return (
    value === undefined ||
    value === "move_reconciliation_pending" ||
    value === "move_reconciliation_conflict" ||
    value === "stale_mutation_path"
  );
}

function isPendingMutationClaim(value: unknown): value is PendingMutationClaim {
  if (!value || typeof value !== "object") return false;
  const claim = value as Record<string, unknown>;
  const payload = claim.payload;
  if (!payload || typeof payload !== "object") return false;
  const operation = payload as Record<string, unknown>;
  return (
    claim.kind === "pending" &&
    typeof claim.claimId === "string" &&
    typeof claim.requestedPath === "string" &&
    typeof claim.effectivePath === "string" &&
    typeof claim.baseRevision === "string" &&
    (claim.moveIntentId === undefined ||
      typeof claim.moveIntentId === "string") &&
    isMutationErrorCode(claim.errorCode) &&
    typeof operation.operationId === "string" &&
    typeof operation.path === "string" &&
    typeof operation.baseRevision === "string" &&
    typeof operation.content === "string" &&
    typeof operation.createdAt === "number" &&
    (operation.confirmationRequired === undefined ||
      typeof operation.confirmationRequired === "boolean")
  );
}

function isDraftMutationClaim(value: unknown): value is DraftMutationClaim {
  if (!value || typeof value !== "object") return false;
  const claim = value as Record<string, unknown>;
  const payload = claim.payload;
  if (!payload || typeof payload !== "object") return false;
  const draft = payload as Record<string, unknown>;
  return (
    claim.kind === "draft" &&
    typeof claim.claimId === "string" &&
    (claim.generation === undefined || typeof claim.generation === "number") &&
    typeof claim.requestedPath === "string" &&
    typeof claim.effectivePath === "string" &&
    (claim.baseRevision === undefined ||
      typeof claim.baseRevision === "string") &&
    (claim.moveIntentId === undefined ||
      typeof claim.moveIntentId === "string") &&
    isMutationErrorCode(claim.errorCode) &&
    typeof draft.path === "string" &&
    typeof draft.revision === "number" &&
    (draft.baseRevision === undefined ||
      typeof draft.baseRevision === "string") &&
    typeof draft.content === "string" &&
    typeof draft.updatedAt === "number"
  );
}

function storedMutationClaim(
  settings: SettingRecord[],
  expected: MutationClaim,
): MutationClaim | undefined {
  const valueAt = (key: string): unknown =>
    settings.find((record) => record.key === key)?.value;
  if (expected.kind === "draft") {
    const value = valueAt(`mutationClaim:${expected.claimId}`);
    return isDraftMutationClaim(value) ? value : undefined;
  }
  const namespaced = valueAt(
    `mutationClaim:pending:${encodeURIComponent(expected.claimId)}`,
  );
  if (isPendingMutationClaim(namespaced)) return namespaced;
  if (
    namespaced &&
    typeof namespaced === "object" &&
    "kind" in namespaced &&
    namespaced.kind === "pending"
  )
    return undefined;
  const legacy = valueAt(`mutationClaim:${expected.claimId}`);
  return isPendingMutationClaim(legacy) ? legacy : undefined;
}

async function retireSupersededStaleRecoveryAttempts(
  database: SlateDatabase,
  claim: MutationClaim,
  mode: RecoverStaleMutationRequest["mode"],
  currentOperationId: string,
): Promise<void> {
  const recoveryPrefix = staleRecoveryOperationPrefix(claim, mode);
  const receiptPrefix = `syncOperationOutcome:${encodeURIComponent(recoveryPrefix)}`;
  const currentReceiptKey = `syncOperationOutcome:${encodeURIComponent(currentOperationId)}`;
  const transaction = database.transaction(
    ["pendingOperations", "conflicts", "settings"],
    "readwrite",
  );
  const pendingOperations = transaction.objectStore("pendingOperations");
  const conflicts = transaction.objectStore("conflicts");
  const settings = transaction.objectStore("settings");
  const [pending, existingConflicts, existingSettings] = await Promise.all([
    pendingOperations.getAll(),
    conflicts.getAll(),
    settings.getAll(),
  ]);
  if (
    !isSameMutationClaim(claim, storedMutationClaim(existingSettings, claim))
  ) {
    await transaction.done;
    return;
  }
  const isSupersededOperation = (operationId: string) =>
    operationId !== currentOperationId &&
    operationId.startsWith(recoveryPrefix);
  await Promise.all([
    ...pending
      .filter((operation) => isSupersededOperation(operation.operationId))
      .map((operation) => pendingOperations.delete(operation.operationId)),
    ...existingConflicts
      .filter((conflict) => isSupersededOperation(conflict.operationId))
      .map((conflict) => conflicts.delete(conflict.operationId)),
    ...existingSettings
      .filter(
        (record) =>
          record.key.startsWith(receiptPrefix) &&
          record.key !== currentReceiptKey,
      )
      .map((record) => settings.delete(record.key)),
  ]);
  await transaction.done;
}

async function retireMatchingStaleSourceOperation(
  database: SlateDatabase,
  claim: MutationClaim,
): Promise<void> {
  if (
    claim.kind !== "pending" ||
    claim.claimId !== claim.payload.operationId ||
    claim.requestedPath !== claim.payload.path ||
    claim.baseRevision !== claim.payload.baseRevision
  ) {
    return;
  }
  const transaction = database.transaction("pendingOperations", "readwrite");
  const current = await transaction.store.get(claim.payload.operationId);
  if (isSamePendingOperation(claim.payload, current)) {
    await transaction.store.delete(claim.payload.operationId);
  }
  await transaction.done;
}

/** Uploads a stale upload's original bytes, file by file, to a new path. */
async function uploadStaleClaimBytes(
  api: BrowserApi,
  database: SlateDatabase,
  claim: PendingMutationClaim,
  destinationPath: string,
  operationId: string,
  signal: AbortSignal,
): Promise<OperationResult | undefined> {
  const upload = claim.payload.upload;
  if (!upload) return undefined;
  const files = upload.files ?? [
    {
      path: claim.payload.path,
      content: upload.content,
      mediaType: upload.mediaType,
    },
  ];
  const bytes = hydrateBytes(
    await readByteSnapshots(
      database.transaction("fileContents", "readonly").store,
      files.map((file) => file.content),
    ),
  );
  const blob = (file: (typeof files)[number]) =>
    new Blob([Uint8Array.from(bytes(file.content)).buffer], {
      type: file.mediaType,
    });
  const separator = destinationPath.lastIndexOf("/");
  const audit = { operationId, actor: "user", client: "slate-web" };
  // The destination names the first file; the rest keep their names beside it.
  return upload.files
    ? api.uploadFiles?.(
        {
          ...audit,
          parentPath: destinationPath.slice(0, Math.max(separator, 0)),
          exactPath: true,
          files: files.map(
            (file, index) =>
              new File(
                [blob(file)],
                index === 0
                  ? destinationPath.slice(separator + 1)
                  : file.path.slice(file.path.lastIndexOf("/") + 1),
                { type: file.mediaType },
              ),
          ),
        },
        signal,
      )
    : api.uploadFile?.(
        {
          ...audit,
          path: destinationPath,
          exactPath: "true",
          content: blob(files[0]),
        },
        signal,
      );
}

function requireSavedOutcome(
  outcome: Exclude<OperationSynchronizationOutcome, { status: "pending" }>,
): Extract<OperationSynchronizationOutcome, { status: "saved" }> {
  if (outcome.status === "saved") return outcome;
  if (outcome.status === "conflict") throw { status: 409 };
  throw new Error("sync_save_failed");
}

function isConflict(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "status" in error &&
      error.status === 409,
  );
}

function isDefinitiveMutationRejection(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "status" in error &&
      typeof error.status === "number" &&
      error.status >= 400 &&
      error.status < 500,
  );
}

function mutationErrorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : undefined;
}

function isPartialBatchMove(error: unknown): boolean {
  return mutationErrorCode(error) === "batch_move_partial";
}

function isPartialBatchUndo(error: unknown): boolean {
  return mutationErrorCode(error) === "batch_undo_partial";
}

function kindFor(path: string, file: VaultFileResponse): RemoteEntry["kind"] {
  if (file.kind === "symlink") return "metadata";
  if (file.kind !== "text") return "binary";
  return /\.html?$/i.test(path) ? "html" : "text";
}

function transportFailure(error: unknown): SaveResult {
  if (
    error instanceof ApiError &&
    error.status === 404 &&
    error.code === "vault_path_not_found"
  ) {
    return { status: "deleted" };
  }
  if (error instanceof NetworkError) {
    return { status: "failed", kind: "network" };
  }
  if (
    error &&
    typeof error === "object" &&
    "status" in error &&
    typeof error.status === "number" &&
    error.status >= 500
  ) {
    return { status: "failed", kind: "server" };
  }
  return { status: "failed", kind: "protocol" };
}

/** How long a check for a server answer waits before counting it as none. */
const SERVER_CHECK_TIMEOUT_MS = 1_500;

type ServerStatus = { answered: boolean; ready: boolean };

export class ServerReachability {
  #last?: ServerStatus;
  #pending?: {
    controller: AbortController;
    result: Promise<ServerStatus | undefined>;
  };

  constructor(
    private readonly probe: (signal: AbortSignal) => Promise<ServerStatus>,
  ) {}

  reset() {
    this.#last = undefined;
    this.#pending?.controller.abort();
    this.#pending = undefined;
  }

  check(signal?: AbortSignal): Promise<ServerStatus | undefined> {
    if (this.#pending) return this.#pending.result;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = signal
      ? undefined
      : setTimeout(abort, SERVER_CHECK_TIMEOUT_MS);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const result = this.probe(controller.signal)
      .catch((error: unknown) =>
        controller.signal.aborted ||
        error instanceof NetworkError ||
        error instanceof TypeError
          ? { answered: false, ready: false }
          : undefined,
      )
      .then((status) => {
        if (this.#pending?.controller !== controller) return undefined;
        this.#last = status;
        this.#pending = undefined;
        return status;
      })
      .finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      });
    this.#pending = { controller, result };
    return result;
  }

  get lastAnswer() {
    return this.#last?.answered;
  }

  async offlineForNewUpload(): Promise<boolean> {
    const disconnected = () =>
      typeof navigator !== "undefined" && navigator.onLine === false;
    if (disconnected()) return true;
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    )
      return false;
    const status = await this.check();
    return disconnected() || status?.answered === false;
  }
}

export class BrowserSyncTransport implements SyncTransport {
  readonly #files = new Map<string, VaultFileResponse>();
  readonly #requests = new Set<AbortController>();

  cancelPendingRequests(): void {
    for (const controller of this.#requests) controller.abort();
  }
  #foregroundDownloads = 0;
  #backgroundReadPause: Promise<void> | undefined;
  #resumeBackground: (() => void) | undefined;

  constructor(
    private readonly api: BrowserApi,
    private readonly reachability?: ServerReachability,
  ) {}

  async withForegroundDownload<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#foregroundDownloads++ === 0) {
      this.#backgroundReadPause = new Promise<void>((resolve) => {
        this.#resumeBackground = resolve;
      });
    }
    try {
      return await operation();
    } finally {
      if (--this.#foregroundDownloads === 0) this.resumeBackgroundReads();
    }
  }

  resumeBackgroundReads(): void {
    const resume = this.#resumeBackground;
    this.#backgroundReadPause = undefined;
    this.#resumeBackground = undefined;
    resume?.();
  }

  async #waitForForegroundDownload(): Promise<void> {
    while (this.#backgroundReadPause) await this.#backgroundReadPause;
  }

  async listEntries(
    known?: ReadonlyMap<string, ReplicaRecord>,
  ): Promise<RemoteEntry[]> {
    const controller = new AbortController();
    this.#requests.add(controller);
    try {
      return await this.#listEntries(controller.signal, known);
    } finally {
      this.#requests.delete(controller);
    }
  }

  async #listEntries(
    signal: AbortSignal,
    known?: ReadonlyMap<string, ReplicaRecord>,
  ): Promise<RemoteEntry[]> {
    await this.#waitForForegroundDownload();
    const tree = await this.api.getTree("low", signal);
    const entries: RemoteEntry[] = [];
    // Like Git's index, size and modification time decide whether a file
    // changed, so an unchanged Vault costs one listing instead of every file.
    const unchanged = (entry: VaultEntry) => {
      const cached = known?.get(entry.path);
      return entry.type === "file" &&
        cached?.synced === true &&
        !cached.onlineOnly &&
        cached.entryType === "file" &&
        cached.kind !== "metadata" &&
        cached.listedAs !== undefined &&
        cached.listedAs.updatedAt === entry.updatedAt &&
        cached.listedAs.size === entry.size
        ? cached
        : undefined;
    };
    const files = tree.entries.filter(
      (entry) => entry.type !== "file" || !unchanged(entry),
    );
    for (const entry of tree.entries) {
      const cached = unchanged(entry);
      if (!cached) continue;
      const {
        synced: _synced,
        lastAccessed: _lastAccessed,
        onlineOnly: _onlineOnly,
        cacheExclusion: _cacheExclusion,
        uploadOperationId: _uploadOperationId,
        ...listed
      } = cached;
      entries.push({ ...listed, hidden: entry.hidden, unchanged: true });
    }
    for (let offset = 0; offset < files.length; offset += 32) {
      await this.#waitForForegroundDownload();
      const batch = files.slice(offset, offset + 32);
      const reads = await Promise.allSettled(
        batch.map((entry) =>
          entry.type === "file"
            ? this.api.readFile(entry.path, "low", signal)
            : undefined,
        ),
      );
      for (const [index, entry] of batch.entries()) {
        if (entry.type === "symlink") {
          if (!entry.revision || entry.linkTarget === undefined)
            throw new Error("symlink_metadata_missing");
          entries.push({
            path: entry.path,
            kind: "metadata",
            revision: entry.revision,
            size: entry.size ?? 0,
            entryType: "symlink",
            linkTarget: entry.linkTarget,
            ...(entry.linkTargetBase64
              ? {
                  linkTargetBytes: Uint8Array.from(
                    atob(entry.linkTargetBase64),
                    (character) => character.charCodeAt(0),
                  ),
                }
              : {}),
            hidden: entry.hidden,
            updatedAt: entry.updatedAt,
          });
          continue;
        }
        if (entry.type === "directory") {
          entries.push({
            path: entry.path,
            kind: "metadata",
            revision: "directory",
            size: 0,
            entryType: "directory",
            hidden: entry.hidden,
            updatedAt: entry.updatedAt,
          });
          continue;
        }
        let file: VaultFileResponse;
        try {
          const read = reads[index];
          if (read.status === "rejected") throw read.reason;
          if (!read.value) throw new Error("replica_content_unavailable");
          file = read.value;
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          entries.push({
            ...entry,
            kind: "metadata",
            entryType: "file",
            revision: entry.revision ?? "unavailable",
            size: entry.size ?? 0,
            unavailable: true,
          });
          continue;
        }
        this.#files.set(entry.path, file);
        entries.push({
          path: entry.path,
          kind: kindFor(entry.path, file),
          ...(file.kind === "binary" ? { mediaType: file.mediaType } : {}),
          ...(file.kind === "text" &&
          file.encoding &&
          file.bom !== undefined &&
          file.newline
            ? {
                textFormat: {
                  encoding: file.encoding,
                  bom: file.bom,
                  newline: file.newline,
                },
              }
            : {}),
          frontmatterSource: file.frontmatterSource,
          revision: file.revision,
          size: file.size,
          entryType: "file",
          hidden: entry.hidden,
          updatedAt: entry.updatedAt,
          // Listed before the read, so a later change always differs from it.
          ...(entry.size !== undefined && entry.updatedAt !== undefined
            ? { listedAs: { size: entry.size, updatedAt: entry.updatedAt } }
            : {}),
        });
      }
    }
    return entries;
  }

  async readEntry(
    entry: RemoteEntry,
    purpose?: "draft-recovery",
  ): Promise<string | Uint8Array> {
    if (purpose !== "draft-recovery") await this.#waitForForegroundDownload();
    const file = this.#files.get(entry.path);
    if (file?.kind === "text" && file.content !== undefined)
      return file.content;
    const controller = new AbortController();
    this.#requests.add(controller);
    try {
      const response = await networkFetch(
        `/api/v1/content?path=${encodeURIComponent(entry.path)}`,
        {
          credentials: "same-origin",
          signal: controller.signal,
          priority: "low",
          headers: { "X-Slate-Server-Content": "true" },
        },
      );
      if (!response.ok)
        throw new ApiError(response.status, "replica_content_unavailable");
      return new Uint8Array(await response.arrayBuffer());
    } finally {
      this.#requests.delete(controller);
    }
  }

  async serverAnswers(): Promise<boolean> {
    if (this.reachability?.lastAnswer === true) return true;
    if (this.reachability)
      return (await this.reachability.check())?.answered === true;
    if (!this.api.serverAnswers) return true;
    const controller = new AbortController();
    this.#requests.add(controller);
    // Like the periodic check, an answer that takes longer counts as none.
    const timeout = setTimeout(
      () => controller.abort(),
      SERVER_CHECK_TIMEOUT_MS,
    );
    try {
      return await this.api.serverAnswers(controller.signal);
    } finally {
      clearTimeout(timeout);
      this.#requests.delete(controller);
    }
  }

  async save(
    operation: Parameters<SyncTransport["save"]>[0],
    signal?: AbortSignal,
    uploadRevisions?: readonly string[],
  ): Promise<SaveResult> {
    if (signal) return this.#save(operation, signal, uploadRevisions);
    const controller = new AbortController();
    this.#requests.add(controller);
    try {
      return await this.#save(operation, controller.signal, uploadRevisions);
    } finally {
      this.#requests.delete(controller);
    }
  }

  async #save(
    operation: Parameters<SyncTransport["save"]>[0],
    signal: AbortSignal,
    uploadRevisions?: readonly string[],
  ): Promise<SaveResult> {
    let result: OperationResult;
    let sentUpload: Blob[] = [];
    try {
      if (operation.serverRequest) {
        const { kind, request, paths } = operation.serverRequest;
        switch (kind) {
          case "replaceText":
            result = await this.api.saveText(request, signal);
            break;
          case "replaceTexts":
            if (!this.api.replaceTexts)
              return { status: "failed", kind: "protocol" };
            result = await this.api.replaceTexts(request, signal);
            break;
          case "restoreRevision":
            if (!this.api.restoreRevision)
              return { status: "failed", kind: "protocol" };
            result = await this.api.restoreRevision(request, signal);
            break;
          case "repairTimestamps":
            if (!this.api.repairTimestamps)
              return { status: "failed", kind: "protocol" };
            result = await this.api.repairTimestamps(request, signal);
            break;
          case "repairLinks":
            if (!this.api.repairLinks)
              return { status: "failed", kind: "protocol" };
            result = await this.api.repairLinks(request, paths, signal);
            break;
          case "restoreTrash":
            result = await this.api.restoreTrash(request, signal);
            break;
          case "purgeTrash":
            result = await this.api.purgeTrash(request, signal);
            break;
          case "duplicateEntry":
            result = await this.api.duplicateEntry(request, signal);
            break;
          case "duplicateEntries":
            result = await this.api.duplicateEntries(request, signal);
            break;
          case "trashEntry":
            result = await this.api.trashEntry(request, signal);
            break;
          case "trashEntries":
            result = await this.api.trashEntries(request, signal);
            break;
          case "createFile":
            result = await this.api.createFile(request, signal);
            break;
          case "createDirectory":
            result = await this.api.createDirectory(request, signal);
            break;
        }
      } else if (operation.upload?.request) {
        const upload = operation.upload;
        const request = operation.upload.request;
        const audit = {
          operationId: operation.operationId,
          actor: upload.actor,
          client: upload.client,
        };
        if (request.kind === "upload") {
          const { kind: _, ...params } = request;
          const content = new Blob(
            [
              snapshotBlob(upload.content, uploadRevisions?.[0]) ??
                uploadBlobPart(upload.content),
            ],
            {
              type: upload.mediaType,
            },
          );
          sentUpload = [content];
          result = (await this.api.uploadFile?.(
            { ...audit, ...params, content },
            signal,
          )) as OperationResult;
        } else {
          const files = (upload.files ?? []).map(
            (file, index) =>
              new File(
                [
                  snapshotBlob(file.content, uploadRevisions?.[index]) ??
                    uploadBlobPart(file.content),
                ],
                request.names[index],
                {
                  type: file.mediaType,
                },
              ),
          );
          sentUpload = files;
          result = (await this.api.uploadFiles?.(
            {
              ...audit,
              parentPath: request.parentPath,
              ...(request.exactPath !== undefined
                ? { exactPath: request.exactPath }
                : {}),
              files,
            },
            signal,
          )) as OperationResult;
        }
      } else if (operation.upload?.copyItems && operation.upload.files) {
        const files = operation.upload.files;
        const items = operation.upload.copyItems.map((item) => ({
          ...item,
          snapshot: files
            .filter(
              (file) =>
                file.path === item.destinationPath ||
                file.path.startsWith(`${item.destinationPath}/`),
            )
            .map((file): CopySnapshotEntry => {
              const path =
                file.path === item.destinationPath
                  ? ""
                  : file.path.slice(item.destinationPath.length + 1);
              if (file.entryType === "directory")
                return { path, kind: "directory" };
              if (file.entryType === "symlink") {
                const target = encoder.encode(file.linkTarget ?? "");
                if (
                  target.length === file.content.length &&
                  target.every((byte, index) => byte === file.content[index])
                )
                  return {
                    path,
                    kind: "symlink",
                    target: file.linkTarget ?? "",
                  };
              }

              let binary = "";
              for (let offset = 0; offset < file.content.length; offset += 8192)
                binary += String.fromCharCode(
                  ...file.content.subarray(offset, offset + 8192),
                );
              return file.entryType === "symlink"
                ? {
                    path,
                    kind: "symlink",
                    target: file.linkTarget ?? "",
                    targetBase64: btoa(binary),
                  }
                : {
                    path,
                    kind: "file",
                    contentBase64: btoa(binary),
                    ...(file.frontmatterSource !== undefined
                      ? { frontmatterSource: file.frontmatterSource }
                      : {}),
                  };
            }),
        }));
        const audit = {
          operationId: operation.operationId,
          actor: operation.upload.actor,
          client: operation.upload.client,
          authoredAt: operation.authoredAt,
        };
        result =
          operation.upload.copy === "batch"
            ? await this.api.duplicateEntries({ ...audit, items }, signal)
            : await this.api.duplicateEntry({ ...audit, ...items[0] }, signal);
      } else
        result = operation.trash
          ? operation.trash.batch
            ? await this.api.trashEntries(
                {
                  operationId: operation.operationId,
                  actor: operation.trash.actor,
                  client: operation.trash.client,
                  items: (operation.trash.roots ?? operation.trash.items).map(
                    ({ path, baseRevision }) => ({
                      path,
                      baseRevision:
                        operation.trash?.items.find(
                          (item) => item.path === path,
                        )?.confirmed?.revision ?? baseRevision,
                    }),
                  ),
                },
                signal,
              )
            : await this.api.trashEntry(
                {
                  operationId: operation.operationId,
                  actor: operation.trash.actor,
                  client: operation.trash.client,
                  path: operation.path,
                  baseRevision:
                    operation.trash.items[0]?.confirmed?.revision ??
                    operation.trash.items[0]?.baseRevision,
                },
                signal,
              )
          : operation.upload?.files
            ? ((await this.api.uploadFiles?.(
                {
                  operationId: operation.operationId,
                  actor: operation.upload.actor,
                  client: operation.upload.client,
                  parentPath: operation.path.split("/").slice(0, -1).join("/"),
                  exactPath: true,
                  files: operation.upload.files.map(
                    (file) =>
                      new File(
                        [uploadBlobPart(file.content)],
                        file.path.split("/").at(-1) ?? "",
                        { type: file.mediaType },
                      ),
                  ),
                },
                signal,
              )) as OperationResult)
            : operation.upload
              ? ((await this.api.uploadFile?.(
                  {
                    operationId: operation.operationId,
                    actor: operation.upload.actor,
                    client: operation.upload.client,
                    path: operation.path,
                    exactPath: "true",
                    content: new Blob([
                      Uint8Array.from(operation.upload.content).buffer,
                    ]),
                  },
                  signal,
                )) as OperationResult)
              : operation.createDirectory
                ? await this.api.createDirectory(
                    {
                      operationId: operation.operationId,
                      ...operation.createDirectory,
                      path: operation.path,
                    },
                    signal,
                  )
                : operation.createFile
                  ? await this.api.createFile(
                      {
                        operationId: operation.operationId,
                        actor: operation.createFile.actor,
                        client: operation.createFile.client,
                        path: operation.path,
                        content: operation.createFile.contentOmitted
                          ? undefined
                          : operation.content,
                        authoredAt: operation.authoredAt,
                        frontmatterSource: operation.frontmatterSource,
                      },
                      signal,
                    )
                  : await this.api.saveText(
                      {
                        operationId: operation.operationId,
                        actor: "user",
                        client: "slate-web",
                        path: operation.path,
                        baseRevision: operation.baseRevision,
                        content: operation.content,
                        authoredAt: operation.authoredAt,
                        frontmatterSource: operation.frontmatterSource,
                        ...(operation.autoMerge !== undefined
                          ? { autoMerge: operation.autoMerge }
                          : {}),
                      },
                      signal,
                    );
    } catch (error) {
      if (signal.aborted) return { status: "failed", kind: "network" };
      if (operation.serverRequest || operation.upload?.request) {
        if (
          isDefinitiveMutationRejection(error) ||
          (error instanceof ApiError && error.code.endsWith("_partial"))
        ) {
          return {
            status: "server_rejected",
            statusCode: (error as ApiError).status,
            code: mutationErrorCode(error) ?? "api_request_failed",
            ...(mutationErrorCode(error)?.endsWith("_partial")
              ? { partial: true as const }
              : {}),
          };
        }
        return transportFailure(error);
      }
      if (operation.upload?.copyItems) {
        if (error instanceof ApiError && error.code === "destination_exists")
          return { status: "copy_rejected" };
        return transportFailure(error);
      }
      if (operation.trash) {
        if (
          !(
            error instanceof ApiError &&
            (error.status === 404 ||
              error.code === "revision_conflict" ||
              error.code === "batch_trash_partial")
          )
        )
          return transportFailure(error);
        if (
          operation.trash.items.every(
            (item) => item.replica.entryType === "directory",
          )
        )
          return error.status === 404 || error.code === "revision_conflict"
            ? { status: "trash_rejected" }
            : { status: "failed", kind: "protocol" };
        const files: Extract<
          SaveResult,
          { status: "trash_conflicts" }
        >["files"] = [];
        try {
          for (const item of operation.trash.items) {
            if (item.replica.entryType === "directory") continue;
            try {
              const server = await this.api.readFile(
                item.path,
                undefined,
                signal,
              );
              if (server.kind === "text")
                files.push({
                  path: item.path,
                  serverValue: server.content,
                  serverFrontmatterSource: server.frontmatterSource,
                  serverRevision: server.revision,
                  serverUpdatedAt: server.updatedAt,
                  ...(server.encoding &&
                  server.bom !== undefined &&
                  server.newline
                    ? {
                        serverTextFormat: {
                          encoding: server.encoding,
                          bom: server.bom,
                          newline: server.newline,
                        },
                      }
                    : {}),
                });
              else if (server.kind === "binary") {
                const serverBytes = await this.api.readFileBytes?.(
                  item.path,
                  signal,
                );
                if (!serverBytes) return { status: "failed", kind: "protocol" };
                files.push({
                  path: item.path,
                  serverBytes,
                  serverRevision: await sha256Digest(serverBytes),
                  serverMediaType: server.mediaType,
                  serverUpdatedAt: server.updatedAt,
                });
              } else if (server.kind === "symlink")
                files.push({
                  path: item.path,
                  serverValue: server.linkTarget,
                  serverRevision: server.revision,
                  serverLinkTarget: server.linkTarget,
                  serverUpdatedAt: server.updatedAt,
                });
              else return { status: "failed", kind: "protocol" };
            } catch (readError) {
              if (!(readError instanceof ApiError && readError.status === 404))
                throw readError;
              files.push({ path: item.path });
            }
          }
          return {
            status: "trash_conflicts",
            files,
            ...(error.status === 404 ? { notFound: true as const } : {}),
          };
        } catch (readError) {
          return transportFailure(readError);
        }
      }
      if (
        !isConflict(error) &&
        !(error instanceof ApiError && error.code === "unsupported_encoding")
      )
        return transportFailure(error);
      if (operation.upload?.files) {
        const files: Extract<
          SaveResult,
          { status: "upload_conflicts" }
        >["files"] = [];
        try {
          for (const file of operation.upload.files) {
            try {
              const server = await this.api.readFile(
                file.path,
                undefined,
                signal,
              );
              const serverBytes = await this.api.readFileBytes?.(
                file.path,
                signal,
              );
              if (!serverBytes) return { status: "failed", kind: "protocol" };
              files.push({
                path: file.path,
                serverBytes,
                serverRevision: await sha256Digest(serverBytes),
                serverMediaType:
                  server.kind === "binary" ? server.mediaType : "text/plain",
                serverUpdatedAt: server.updatedAt,
              });
            } catch (readError) {
              if (!(readError instanceof ApiError && readError.status === 404))
                throw readError;
              files.push({ path: file.path });
            }
          }
          return { status: "upload_conflicts", files };
        } catch (readError) {
          return transportFailure(readError);
        }
      }
      if (operation.upload) {
        try {
          const server = await this.api.readFile(
            operation.path,
            undefined,
            signal,
          );
          const serverBytes = await this.api.readFileBytes?.(
            operation.path,
            signal,
          );
          if (!serverBytes) return { status: "failed", kind: "protocol" };
          return {
            status: "conflict",
            serverValue: "",
            serverRevision: await sha256Digest(serverBytes),
            serverBytes,
            serverUpdatedAt: server.updatedAt,
            serverMediaType:
              server.kind === "binary" ? server.mediaType : "text/plain",
          };
        } catch (readError) {
          return transportFailure(readError);
        }
      }
      if (operation.createDirectory) {
        try {
          const tree = await this.api.getTree(undefined, signal);
          const entry = tree.entries.find(
            (candidate) => candidate.path === operation.path,
          );
          if (entry?.type === "directory")
            return { status: "saved", revision: "directory" };
          return { status: "failed", kind: "protocol" };
        } catch (readError) {
          return transportFailure(readError);
        }
      }
      try {
        const server = await this.api.readFile(
          operation.path,
          undefined,
          signal,
        );
        if (server.kind === "binary") {
          const serverBytes = await this.api.readFileBytes?.(
            operation.path,
            signal,
          );
          if (!serverBytes) return { status: "failed", kind: "protocol" };
          return {
            status: "conflict",
            serverValue: "",
            serverRevision: await sha256Digest(serverBytes),
            serverBytes,
            serverMediaType: server.mediaType,
            serverUpdatedAt: server.updatedAt,
          };
        }
        if (
          server.kind !== "text" ||
          typeof server.content !== "string" ||
          typeof server.revision !== "string" ||
          server.revision.length === 0
        ) {
          return { status: "failed", kind: "protocol" };
        }
        return {
          status: "conflict",
          serverValue: server.content,
          serverFrontmatterSource: server.frontmatterSource,
          serverRevision: server.revision,
          serverUpdatedAt: server.updatedAt,
          ...(server.encoding && server.bom !== undefined && server.newline
            ? {
                serverTextFormat: {
                  encoding: server.encoding,
                  bom: server.bom,
                  newline: server.newline,
                },
              }
            : {}),
        };
      } catch (readError) {
        return transportFailure(readError);
      }
    }
    if (operation.serverRequest) {
      if (
        !result ||
        result.operationId !== operation.operationId ||
        !result.path ||
        !Array.isArray(result.warnings)
      )
        return { status: "failed", kind: "protocol" };
      return { status: "server_saved", result };
    }
    if (operation.trash) {
      if (
        result.operationId !== operation.operationId ||
        result.path !== operation.path ||
        result.kind !== (operation.trash.batch ? "batch_trash" : "trash") ||
        (operation.trash.batch
          ? result.trashedEntries?.length !==
              (operation.trash.roots ?? operation.trash.items).length ||
            !(operation.trash.roots ?? operation.trash.items).every(
              (item, index) =>
                result.trashedEntries?.[index]?.originalPath === item.path &&
                Boolean(result.trashedEntries[index].revision),
            )
          : !result.revision || !result.trashId)
      )
        return { status: "failed", kind: "protocol" };
      return {
        status: "saved",
        revision: result.revision ?? result.trashedEntries?.[0]?.revision ?? "",
      };
    }
    if (operation.upload?.request) {
      const request = operation.upload.request;
      if (
        !result ||
        result.operationId !== operation.operationId ||
        result.kind !== request.kind ||
        !result.path
      )
        return { status: "failed", kind: "protocol" };
      const revisions =
        uploadRevisions ??
        (await Promise.all(
          sentUpload.map(async (blob) =>
            sha256Digest(new Uint8Array(await blob.arrayBuffer())),
          ),
        ));
      if (request.kind === "upload" && result.revision !== revisions[0])
        return { status: "failed", kind: "protocol" };
      if (
        request.kind === "batch_upload" &&
        (result.uploadedEntries?.length !== revisions.length ||
          revisions.some(
            (revision, index) =>
              revision !== result.uploadedEntries?.[index]?.revision,
          ))
      )
        return { status: "failed", kind: "protocol" };
      return {
        status: "saved",
        revision:
          result.revision ??
          result.uploadedEntries?.[0]?.revision ??
          "directory",
        ...(result.uploadedEntries
          ? { uploadedEntries: result.uploadedEntries }
          : {}),
        result,
      };
    }
    if (operation.upload?.copyItems && operation.upload.files) {
      const roots = operation.upload.copyItems;
      if (
        result.operationId !== operation.operationId ||
        result.path !== roots[0]?.destinationPath ||
        result.kind !==
          (operation.upload.copy === "batch"
            ? "batch_duplicate"
            : "duplicate") ||
        (operation.upload.copy === "batch" &&
          (result.duplicatedEntries?.length !== roots.length ||
            !roots.every(
              (item, index) =>
                result.duplicatedEntries?.[index]?.destinationPath ===
                item.destinationPath,
            )))
      )
        return { status: "failed", kind: "protocol" };
      const uploadedEntries = await Promise.all(
        operation.upload.files.map(async (file) => ({
          path: file.path,
          revision:
            file.entryType === "directory"
              ? "directory"
              : await sha256Digest(
                  file.entryType === "symlink"
                    ? new Uint8Array([
                        ...encoder.encode("symlink\0"),
                        ...file.content,
                      ])
                    : file.content,
                ),
        })),
      );
      return {
        status: "saved",
        revision: result.revision ?? uploadedEntries[0]?.revision ?? "",
        uploadedEntries,
      };
    }
    if (operation.upload?.files) {
      const first = result.uploadedEntries?.[0];
      if (
        !first ||
        result.operationId !== operation.operationId ||
        result.kind !== "batch_upload" ||
        result.uploadedEntries?.length !== operation.upload.files.length ||
        !operation.upload.files.every(
          (file, index) =>
            result.uploadedEntries?.[index]?.path === file.path &&
            Boolean(result.uploadedEntries[index].revision),
        )
      )
        return { status: "failed", kind: "protocol" };
      return {
        status: "saved",
        revision: first.revision,
        uploadedEntries: result.uploadedEntries,
        ...(operation.upload.offlineRequestDigest ? { result } : {}),
      };
    }
    if (
      result.operationId !== operation.operationId ||
      result.kind !==
        (operation.upload
          ? "upload"
          : operation.createDirectory
            ? "create_directory"
            : operation.createFile
              ? "create_file"
              : "save") ||
      result.path !== operation.path ||
      typeof result.revision !== "string" ||
      result.revision.length === 0 ||
      (!operation.createDirectory &&
        !operation.upload &&
        typeof result.content !== "string")
    ) {
      return { status: "failed", kind: "protocol" };
    }
    return {
      status: "saved",
      ...(operation.upload?.offlineRequestDigest ? { result } : {}),
      revision: result.revision,
      content: result.content,
      frontmatterSource: result.frontmatterSource,
      updatedAt: result.updatedAt,
      ...(result.merged === true ? { merged: true } : {}),
    };
  }
}

async function cacheTree(
  database: SlateDatabase,
  vault: LocalVault,
  tree: VaultTreeResponse,
): Promise<void> {
  const protectedPaths = await protectedReplicaPaths(database);
  await pruneReplica(
    database,
    vault,
    tree.entries.map((entry) => entry.path),
    protectedPaths,
  );
  const currentEntries = new Map(
    (await database.getAll("replica")).map((entry) => [entry.path, entry]),
  );
  const updates: ReplicaRecord[] = [];
  for (const entry of tree.entries) {
    const current = currentEntries.get(entry.path);
    if (entry.type === "symlink") {
      if (protectedPaths.has(entry.path)) continue;
      await vault.remove(entry.path);
      updates.push({
        path: entry.path,
        kind: "metadata",
        revision: entry.revision ?? "metadata",
        size: entry.size ?? 0,
        synced: true,
        lastAccessed: Date.now(),
        onlineOnly: false,
        entryType: "symlink",
        linkTarget: entry.linkTarget,
        ...(entry.linkTargetBase64
          ? {
              linkTargetBytes: Uint8Array.from(
                atob(entry.linkTargetBase64),
                (character) => character.charCodeAt(0),
              ),
            }
          : {}),
        hidden: entry.hidden,
        updatedAt: entry.updatedAt,
      });
      continue;
    }
    updates.push({
      path: entry.path,
      kind: current?.kind ?? "metadata",
      revision: current?.revision ?? "metadata",
      size: entry.size ?? current?.size ?? 0,
      synced: current?.synced ?? true,
      lastAccessed: current?.lastAccessed ?? Date.now(),
      onlineOnly: current?.onlineOnly ?? entry.type === "file",
      ...(current?.cacheExclusion
        ? { cacheExclusion: current.cacheExclusion }
        : {}),
      entryType: entry.type,
      hidden: entry.hidden,
      updatedAt: entry.updatedAt,
      mediaType: current?.mediaType,
      textFormat: current?.textFormat,
    });
  }
  const transaction = database.transaction("replica", "readwrite");
  await Promise.all([
    ...updates.map((entry) => transaction.store.put(entry)),
    transaction.done,
  ]);
  await database.put("settings", { key: "treeCached", value: true });
}

async function cacheTreeAfterPartialMutation(
  database: SlateDatabase,
  vault: LocalVault,
  tree: VaultTreeResponse,
): Promise<void> {
  await cacheTree(database, vault, tree);
  const protectedPaths = await protectedReplicaPaths(database);
  for (const entry of tree.entries) {
    if (entry.type !== "file" || protectedPaths.has(entry.path)) continue;
    const current = await database.get("replica", entry.path);
    if (current && !current.synced) continue;
    await vault.remove(entry.path);
    await database.put("replica", {
      path: entry.path,
      kind: "metadata",
      revision: "metadata",
      size: entry.size ?? current?.size ?? 0,
      synced: true,
      lastAccessed: Date.now(),
      onlineOnly: true,
      entryType: "file",
      hidden: entry.hidden,
      updatedAt: entry.updatedAt,
    });
  }
}

function isPathAtOrBelow(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

function movedPath(path: string, source: string, destination: string): string {
  return path === source
    ? destination
    : `${destination}${path.slice(source.length)}`;
}

async function moveCachedEntries(
  database: SlateDatabase,
  vault: LocalVault,
  source: string,
  destination: string,
): Promise<void> {
  const cachedEntries = (await database.getAll("replica")).filter((entry) =>
    isPathAtOrBelow(entry.path, source),
  );
  for (let offset = 0; offset < cachedEntries.length; offset += 8) {
    const writes = await Promise.allSettled(
      cachedEntries.slice(offset, offset + 8).map(async (cached) => {
        if (cached.entryType !== "file") return;
        const nextPath = movedPath(cached.path, source, destination);
        const content = await vault.read(cached.path);
        if (content) await vault.write(nextPath, content);
        await vault.remove(cached.path);
      }),
    );
    const failure = writes.find((write) => write.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
  const transaction = database.transaction("replica", "readwrite");
  for (const cached of cachedEntries) {
    const nextPath = movedPath(cached.path, source, destination);
    await transaction.store.put({ ...cached, path: nextPath });
    await transaction.store.delete(cached.path);
  }
  await transaction.done;
}

async function createMoveIntent(
  database: SlateDatabase,
  request:
    | Parameters<BrowserApi["moveEntry"]>[0]
    | Parameters<BrowserApi["moveEntries"]>[0],
): Promise<MoveIntentRecord> {
  const moves =
    "moves" in request
      ? request.moves
      : [
          {
            sourcePath: request.sourcePath,
            destinationPath: request.destinationPath,
            baseRevision: request.baseRevision,
          },
        ];
  const firstMove = moves[0];
  if (!firstMove) throw new Error("move_requires_entries");
  const transaction = database.transaction(
    [
      "drafts",
      "pendingOperations",
      "conflicts",
      "settings",
      "replica",
      "moveIntents",
    ],
    "readwrite",
  );
  const [drafts, pendingOperations, conflicts, settings, replicas] =
    await Promise.all([
      transaction.objectStore("drafts").getAll(),
      transaction.objectStore("pendingOperations").getAll(),
      transaction.objectStore("conflicts").getAll(),
      transaction.objectStore("settings").getAll(),
      transaction.objectStore("replica").getAll(),
    ]);
  const claims = settings.flatMap((record) => {
    const claim = mutationClaim(record);
    return claim ? [claim] : [];
  });
  const hasUnsyncedWork = [
    ...drafts.map((record) => record.path),
    ...pendingOperations
      .filter(
        (record): record is LocalPendingOperationRecord =>
          !record.upload?.request && !record.serverRequest,
      )
      .flatMap(
        (record) =>
          record.trash?.items.map((item) => item.path) ??
          record.upload?.files?.map((file) => file.path) ?? [record.path],
      ),
    ...conflicts.map((record) => record.path),
    ...claims.flatMap((claim) => [
      claim.requestedPath,
      claim.effectivePath,
      ...(claim.kind === "pending"
        ? (claim.payload.trash?.items.map((item) => item.path) ?? [])
        : []),
    ]),
  ].some((path) =>
    moves.some(({ sourcePath }) => isPathAtOrBelow(path, sourcePath)),
  );
  if (
    hasUnsyncedWork ||
    pendingOperations.some((operation) =>
      moves.some((move) =>
        pendingUploadBlocksPath(
          operation,
          move.sourcePath,
          replicas.find((replica) => replica.path === move.sourcePath)
            ?.entryType,
        ),
      ),
    )
  ) {
    await transaction.done;
    throw new Error("move_blocked_by_unsynced_work");
  }
  const epoch = settings.find((record) => record.key === "mutationEpoch");
  const nextEpoch = typeof epoch?.value === "number" ? epoch.value + 1 : 1;
  const mappings = replicas.flatMap((entry) => {
    if (entry.entryType !== "file") return [];
    const move = moves.find(({ sourcePath }) =>
      isPathAtOrBelow(entry.path, sourcePath),
    );
    return move
      ? [
          {
            sourcePath: entry.path,
            destinationPath: movedPath(
              entry.path,
              move.sourcePath,
              move.destinationPath,
            ),
            baseRevision: entry.revision,
          },
        ]
      : [];
  });
  const intent: MoveIntentRecord = {
    operationId: request.operationId,
    actor: request.actor,
    client: request.client,
    sourcePath: firstMove.sourcePath,
    destinationPath: firstMove.destinationPath,
    baseRevision: "moves" in request ? undefined : request.baseRevision,
    moves: "moves" in request ? request.moves : undefined,
    confirmationId: request.confirmationId,
    createdAt: Date.now(),
    status: "moving",
    mappings,
  };
  await transaction
    .objectStore("settings")
    .put({ key: "mutationEpoch", value: nextEpoch });
  await transaction.objectStore("moveIntents").put(intent);
  await transaction.done;
  return intent;
}

async function completeMoveIntent(
  database: SlateDatabase,
  intent: MoveIntentRecord,
  result?: OperationResult,
  retainForCache = false,
): Promise<void> {
  const completion = database.transaction(
    ["settings", "moveIntents"],
    "readwrite",
  );
  const epoch = await completion.objectStore("settings").get("mutationEpoch");
  await completion.objectStore("settings").put({
    key: "mutationEpoch",
    value: typeof epoch?.value === "number" ? epoch.value + 1 : 1,
  });
  await completion
    .objectStore("moveIntents")
    .put({ ...intent, status: "completed", result });
  await completion.done;
  if (retainForCache) return;
  const transaction = database.transaction(
    ["settings", "moveIntents"],
    "readwrite",
  );
  await transaction.objectStore("settings").getAll();
  await transaction.objectStore("moveIntents").delete(intent.operationId);
  await transaction.done;
}

async function rollBackMoveClaims(
  database: SlateDatabase,
  intent: MoveIntentRecord,
): Promise<void> {
  const transaction = database.transaction(
    ["settings", "moveIntents"],
    "readwrite",
  );
  const settings = transaction.objectStore("settings");
  const epoch = await settings.get("mutationEpoch");
  await settings.put({
    key: "mutationEpoch",
    value: typeof epoch?.value === "number" ? epoch.value + 1 : 1,
  });
  for (const record of await settings.getAll()) {
    const claim = mutationClaim(record);
    if (claim?.moveIntentId !== intent.operationId) continue;
    await settings.put({
      key: record.key as `mutationClaim:${string}`,
      value: {
        ...claim,
        effectivePath: claim.requestedPath,
        moveIntentId: undefined,
        errorCode: undefined,
      },
    });
  }
  await transaction.objectStore("moveIntents").delete(intent.operationId);
  await transaction.done;
}

async function markMoveIntentConflict(
  database: SlateDatabase,
  intent: MoveIntentRecord,
): Promise<void> {
  await database.put("moveIntents", { ...intent, status: "conflict" });
}

async function retireConflictedMoveIntents(
  database: SlateDatabase,
): Promise<void> {
  const transaction = database.transaction(
    ["settings", "moveIntents"],
    "readwrite",
  );
  const settings = transaction.objectStore("settings");
  const moveIntents = transaction.objectStore("moveIntents");
  const conflicts = (await moveIntents.getAll()).filter(
    (intent) => intent.status === "conflict",
  );
  if (conflicts.length === 0) {
    await transaction.done;
    return;
  }
  const conflictIds = new Set(conflicts.map((intent) => intent.operationId));
  for (const record of await settings.getAll()) {
    const claim = mutationClaim(record);
    if (!claim?.moveIntentId || !conflictIds.has(claim.moveIntentId)) continue;
    await settings.put({
      key: record.key as `mutationClaim:${string}`,
      value: {
        ...claim,
        moveIntentId: undefined,
        errorCode: "stale_mutation_path",
      },
    });
  }
  for (const intent of conflicts) await moveIntents.delete(intent.operationId);
  const epoch = await settings.get("mutationEpoch");
  await settings.put({
    key: "mutationEpoch",
    value: typeof epoch?.value === "number" ? epoch.value + 1 : 1,
  });
  await transaction.done;
}

async function persistUndoIntent(
  database: SlateDatabase,
  request: Parameters<BrowserApi["undoOperation"]>[0],
  paths?: string[],
): Promise<UndoIntentRecord> {
  const intent: UndoIntentRecord = {
    ...request,
    createdAt: Date.now(),
    ...(paths ? { paths } : {}),
  };
  await database.put("undoIntents", intent);
  return intent;
}

async function persistUndoResultScope(
  database: SlateDatabase,
  result: OperationResult,
): Promise<void> {
  const tx = database.transaction("undoIntents", "readwrite");
  const intent = await tx.store.get(result.operationId);
  if (intent) {
    const inferred =
      result.revision ||
      result.movedEntries ||
      result.savedEntries ||
      (result.originalPath && result.destinationPath);
    if (intent.paths || inferred) {
      const paths = [
        ...new Set(
          [
            ...(intent.paths ?? []),
            result.path,
            ...(result.originalPath ? [result.originalPath] : []),
            ...(result.destinationPath ? [result.destinationPath] : []),
            ...(result.movedEntries?.flatMap((move) => [
              move.sourcePath,
              move.destinationPath,
            ]) ?? []),
            ...(result.savedEntries?.map((entry) => entry.path) ?? []),
            ...(result.updatedLinks?.map((entry) => entry.path) ?? []),
          ].filter(Boolean),
        ),
      ];
      await tx.store.put({ ...intent, paths });
    }
  }
  await tx.done;
}

async function deleteUndoIntent(
  database: SlateDatabase,
  operationId: string,
): Promise<void> {
  await database.delete("undoIntents", operationId);
}

async function refreshAfterPartialUndo(
  remote: BrowserApi,
  database: SlateDatabase,
  vault: LocalVault,
  operationId: string,
  signal: AbortSignal | undefined,
  mutationGate: BrowserMutationGate,
): Promise<void> {
  await fetchAndCacheCoherently(
    database,
    mutationGate,
    () => remote.getTree(undefined, signal),
    async (tree) => {
      signal?.throwIfAborted();
      await cacheTreeAfterPartialMutation(database, vault, tree);
      const tx = database.transaction(["settings", "undoIntents"], "readwrite");
      const epoch = await tx.objectStore("settings").get("mutationEpoch");
      await tx.objectStore("settings").put({
        key: "mutationEpoch",
        value: typeof epoch?.value === "number" ? epoch.value + 1 : 1,
      });
      await tx.objectStore("undoIntents").delete(operationId);
      await tx.done;
    },
  );
}

async function applyUndoResult(
  remote: BrowserApi,
  database: SlateDatabase,
  vault: LocalVault,
  result: OperationResult,
  signal: AbortSignal | undefined,
  mutationGate: BrowserMutationGate,
): Promise<void> {
  await mutationGate.runExclusive(() => advanceMutationEpoch(database));
  if (
    result.revision &&
    !result.originalPath &&
    !result.movedEntries &&
    !result.destinationPath
  ) {
    try {
      await fetchAndCacheCoherently(
        database,
        mutationGate,
        () => remote.readFile(result.path, undefined, signal),
        async (file) => {
          if (!(await protectedReplicaPaths(database)).has(result.path))
            await cacheFile(database, vault, result.path, file);
        },
        result.path,
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        await fetchAndCacheCoherently(
          database,
          mutationGate,
          () => remote.getTree(undefined, signal),
          (tree) => cacheTree(database, vault, tree),
        );
      } else throw new Error("history_refresh_failed", { cause: error });
    }
    return;
  }
  if (result.movedEntries) {
    await mutationGate.runExclusive(async () => {
      for (const move of result.movedEntries ?? [])
        await moveCachedEntries(
          database,
          vault,
          move.sourcePath,
          move.destinationPath,
        );
    });
  } else if (result.originalPath && result.destinationPath) {
    const { originalPath, destinationPath } = result;
    await mutationGate.runExclusive(() =>
      moveCachedEntries(database, vault, originalPath, destinationPath),
    );
  } else {
    await fetchAndCacheCoherently(
      database,
      mutationGate,
      () => remote.getTree(undefined, signal),
      (tree) => cacheTree(database, vault, tree),
    );
  }
  await refreshUpdatedLinkCaches(
    remote,
    database,
    vault,
    result,
    signal,
    mutationGate,
  );
}

async function reconcileUndoIntents(
  remote: BrowserApi,
  database: SlateDatabase,
  vault: LocalVault,
  mutationGate: BrowserMutationGate,
  signal?: AbortSignal,
): Promise<OperationResult[]> {
  const completed: OperationResult[] = [];
  const intents = await database.getAll("undoIntents");
  for (const intent of intents) {
    signal?.throwIfAborted();
    if (!(await database.get("undoIntents", intent.operationId))) continue;
    let result: OperationResult;
    try {
      result = await remote.undoOperation(
        {
          operationId: intent.operationId,
          actor: intent.actor,
          client: intent.client,
          targetOperationId: intent.targetOperationId,
        },
        undefined,
        signal,
      );
    } catch (error) {
      if (isPartialBatchUndo(error)) {
        await refreshAfterPartialUndo(
          remote,
          database,
          vault,
          intent.operationId,
          signal,
          mutationGate,
        );
        continue;
      }
      if (isDefinitiveMutationRejection(error)) {
        await mutationGate.runExclusive(() =>
          deleteUndoIntent(database, intent.operationId),
        );
        continue;
      }
      if (
        error instanceof NetworkError ||
        (error instanceof ApiError && error.status >= 500)
      )
        throw new PendingMutationError(intent.operationId);
      throw error;
    }
    await applyUndoResult(
      remote,
      database,
      vault,
      result,
      signal,
      mutationGate,
    );
    await mutationGate.runExclusive(() =>
      deleteUndoIntent(database, intent.operationId),
    );
    completed.push(result);
  }
  return completed;
}

async function reconcileMoveIntents(
  remote: BrowserApi,
  database: SlateDatabase,
  vault: LocalVault,
  mutationGate: BrowserMutationGate,
  signal?: AbortSignal,
): Promise<Array<{ intent: MoveIntentRecord; result: OperationResult }>> {
  const completed: Array<{
    intent: MoveIntentRecord;
    result: OperationResult;
  }> = [];
  const intents = await database.getAll("moveIntents");
  for (const original of intents) {
    signal?.throwIfAborted();
    const confirmed = await mutationGate.runExclusive(async () => {
      const intent = await database.get("moveIntents", original.operationId);
      if (!intent || intent.offline || intent.status === "conflict")
        return null;
      if (intent.status === "completed")
        return intent.result ? { intent, result: intent.result } : null;
      let result: OperationResult;
      try {
        result = intent.moves
          ? await remote.moveEntries(
              {
                operationId: intent.operationId,
                actor: intent.actor,
                client: intent.client,
                moves: intent.moves,
                confirmationId: intent.confirmationId,
              },
              signal,
            )
          : await remote.moveEntry(
              {
                operationId: intent.operationId,
                actor: intent.actor,
                client: intent.client,
                sourcePath: intent.sourcePath,
                destinationPath: intent.destinationPath,
                baseRevision: intent.baseRevision,
                confirmationId: intent.confirmationId,
              },
              signal,
            );
      } catch (error) {
        if (isPartialBatchMove(error)) {
          await markMoveIntentConflict(database, intent);
          return null;
        }
        if (isDefinitiveMutationRejection(error)) {
          await rollBackMoveClaims(database, intent);
          return null;
        }
        throw error;
      }
      for (const move of moveIntentMoves(intent)) {
        await moveCachedEntries(
          database,
          vault,
          move.sourcePath,
          move.destinationPath,
        );
      }
      await completeMoveIntent(database, intent, result, true);
      return { intent, result };
    });
    if (!confirmed) continue;
    await refreshUpdatedLinkCaches(
      remote,
      database,
      vault,
      confirmed.result,
      signal,
      mutationGate,
      confirmed.intent.operationId,
    );
    signal?.throwIfAborted();
    await mutationGate.runExclusive(() =>
      completeMoveIntent(database, confirmed.intent, confirmed.result),
    );
    completed.push(confirmed);
  }
  return completed;
}

async function refreshUpdatedLinkCaches(
  remote: BrowserApi,
  database: SlateDatabase,
  vault: LocalVault,
  result: OperationResult,
  signal: AbortSignal | undefined,
  mutationGate: BrowserMutationGate,
  completedMoveOperationId?: string,
): Promise<void> {
  const updatedLinks = [
    ...(result.updatedLinks ?? []),
    ...(result.savedEntries ?? []),
  ];
  for (const updated of updatedLinks) {
    await mutationGate.runExclusive(async () => {
      if (
        (
          await protectedReplicaPaths(database, { completedMoveOperationId })
        ).has(updated.path)
      )
        return;
      await vault.remove(updated.path);
      const current = await database.get("replica", updated.path);
      await database.put("replica", {
        path: updated.path,
        kind: "metadata",
        revision: updated.revision,
        size: current?.size ?? 0,
        synced: true,
        lastAccessed: Date.now(),
        onlineOnly: true,
        entryType: "file",
        hidden:
          current?.hidden ??
          updated.path.split("/").some((part) => part.startsWith(".")),
        updatedAt: current?.updatedAt,
      });
    });
  }
  for (const updated of updatedLinks) {
    try {
      await fetchAndCacheCoherently(
        database,
        mutationGate,
        () => remote.readFile(updated.path, undefined, signal),
        async (file) => {
          if (
            file.revision === updated.revision &&
            !(
              await protectedReplicaPaths(database, {
                completedMoveOperationId,
              })
            ).has(updated.path)
          )
            await cacheFile(database, vault, updated.path, file);
        },
        updated.path,
      );
    } catch {
      // The canonical revision remains metadata-only instead of serving stale bytes.
    }
  }
}

async function cacheFile(
  database: SlateDatabase,
  vault: LocalVault,
  path: string,
  file: VaultFileResponse,
  selectedDraftId?: string,
): Promise<void> {
  const content = file.kind === "text" ? file.content : undefined;
  if (file.kind === "symlink" || selectedDraftId !== undefined) {
    const protectedPaths = await protectedReplicaPaths(
      database,
      selectedDraftId === undefined
        ? {}
        : { draft: { path, draftId: selectedDraftId } },
    );
    if (protectedPaths.has(path)) {
      if (selectedDraftId !== undefined)
        throw new Error("conflict_selection_changed");
      return;
    }
  }
  if (content !== undefined)
    await vault.write(path, new TextEncoder().encode(content));
  const current = await database.get("replica", path);
  const cachedBinary =
    file.kind === "binary" &&
    current?.synced &&
    !current.onlineOnly &&
    current.revision === file.revision
      ? await vault.read(path)
      : undefined;
  const binaryAvailable =
    cachedBinary !== undefined &&
    (await sha256Digest(cachedBinary)) === file.revision;
  if (file.kind === "symlink") await vault.remove(path);
  await database.put("replica", {
    path,
    kind: kindFor(path, file),
    frontmatterSource: file.frontmatterSource,
    revision: file.revision,
    size: file.size,
    synced: true,
    lastAccessed: Date.now(),
    onlineOnly:
      file.kind === "symlink"
        ? false
        : content === undefined && !binaryAvailable,
    ...(content === undefined &&
    current?.onlineOnly &&
    current.revision === file.revision &&
    current.cacheExclusion
      ? { cacheExclusion: current.cacheExclusion }
      : {}),
    entryType: file.kind === "symlink" ? "symlink" : "file",
    ...(file.kind === "symlink"
      ? {
          linkTarget: file.linkTarget,
          ...(file.linkTargetBase64
            ? {
                linkTargetBytes: Uint8Array.from(
                  atob(file.linkTargetBase64),
                  (character) => character.charCodeAt(0),
                ),
              }
            : {}),
        }
      : {}),
    ...(file.kind === "binary" ? { mediaType: file.mediaType } : {}),
    ...(file.kind === "text" &&
    file.encoding &&
    file.bom !== undefined &&
    file.newline
      ? {
          textFormat: {
            encoding: file.encoding,
            bom: file.bom,
            newline: file.newline,
          },
        }
      : {}),
    hidden:
      current?.hidden ?? path.split("/").some((part) => part.startsWith(".")),
    updatedAt: current?.updatedAt,
  });
}

async function mutationEpoch(database: SlateDatabase): Promise<number> {
  const record = await database.get("settings", "mutationEpoch");
  return typeof record?.value === "number" ? record.value : 0;
}

const MAX_COHERENT_READ_REFETCHES = 2;

class CoherentReadRetryLimitError extends Error {
  constructor() {
    super("coherent_read_retry_limit");
    this.name = "CoherentReadRetryLimitError";
  }
}

async function fetchAndCacheCoherently<T>(
  database: SlateDatabase,
  mutationGate: BrowserMutationGate,
  fetchRemote: (onlineOnly: boolean) => Promise<T>,
  commitCache: (value: T) => Promise<void>,
  filePath?: string,
): Promise<T> {
  for (
    let refetches = 0;
    refetches <= MAX_COHERENT_READ_REFETCHES;
    refetches += 1
  ) {
    const before = await mutationEpoch(database);
    const replica =
      filePath === undefined
        ? undefined
        : await database.get("replica", filePath);
    const value = await fetchRemote(
      replica?.onlineOnly === true && replica.kind !== "metadata",
    );
    const committed = await mutationGate.runExclusive(async () => {
      if (
        (await mutationEpoch(database)) !== before ||
        (filePath !== undefined &&
          (await database.get("replica", filePath))?.revision !==
            replica?.revision)
      )
        return false;
      await commitCache(value);
      return true;
    });
    if (committed) return value;
  }
  throw new CoherentReadRetryLimitError();
}

function operationResult(
  request: Parameters<BrowserApi["saveText"]>[0],
  revision: string,
  content = request.content,
  merged?: boolean,
): OperationResult {
  return {
    operationId: request.operationId,
    kind: "save",
    path: request.path,
    replayed: false,
    warnings: [],
    revision,
    content,
    frontmatterSource: request.frontmatterSource,
    ...(merged === true ? { merged: true } : {}),
  };
}

const uploadRegistrations = new Map<string, Promise<unknown>>();

function withUploadId<T>(
  database: SlateDatabase,
  id: string,
  submit: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify(["slate-upload", database.name, id]);
  if (typeof navigator !== "undefined" && navigator.locks)
    return navigator.locks.request(key, submit);
  const previous = uploadRegistrations.get(key);
  const work = previous
    ? previous.catch(() => undefined).then(submit)
    : submit();
  uploadRegistrations.set(key, work);
  return work.finally(() => {
    if (uploadRegistrations.get(key) === work) uploadRegistrations.delete(key);
  });
}

export function createOfflineApi(
  source: BrowserApi,
  database: SlateDatabase,
  vault: LocalVault,
  engine: SyncEngine,
  queue: DraftQueue,
  mutationGate: BrowserMutationGate = createBrowserMutationGate(),
  isActive: () => boolean = () => true,
  onCacheUpdated?: () => void,
  getRecoverySignal: () => AbortSignal | undefined = () => undefined,
  reachability = new ServerReachability(async (signal) => {
    const answered = (await source.serverAnswers?.(signal)) ?? true;
    return { answered, ready: answered };
  }),
): BrowserApi {
  // Check again at the network boundary: an existing action can resume after
  // awaiting drafts or a mutation lock, after this session has been stopped.
  const remote = new Proxy(source, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function"
        ? (...args: unknown[]) => {
            if (!isActive()) return Promise.reject(new Error("sync_stopped"));
            return Reflect.apply(value, target, args);
          }
        : value;
    },
  });
  const replaceTexts = remote.replaceTexts;
  const offlineMoves = new OfflineMoves(
    remote,
    database,
    vault,
    mutationGate,
    (intent, confirmed) => engine.observeOfflineMove(intent, confirmed),
  );
  engine.setOfflineMoveReconciler(async (localOnly, signal) => {
    if (!localOnly) {
      await reconcileMoveIntents(remote, database, vault, mutationGate, signal);
      await reconcileUndoIntents(remote, database, vault, mutationGate, signal);
    }
    await offlineMoves.reconcile(localOnly);
  });
  const repairLinks = remote.repairLinks;
  let referenceScanGeneration = 0;
  let referenceIndexCachedForCurrentScan = false;
  let referenceIndexCache: Promise<void> | null = null;
  const cacheCurrentReferenceIndex = async (): Promise<void> => {
    if (referenceIndexCachedForCurrentScan) return;
    if (referenceIndexCache) {
      await referenceIndexCache;
      if (referenceIndexCachedForCurrentScan) return;
      return cacheCurrentReferenceIndex();
    }
    const generation = referenceScanGeneration;
    const caching = (async () => {
      const index = await remote.getReferenceIndex();
      if (index.status !== "complete") return;
      await cacheDocumentReferenceIndex(database, index);
      if (generation === referenceScanGeneration) {
        referenceIndexCachedForCurrentScan = true;
      }
    })();
    referenceIndexCache = caching;
    try {
      await caching;
    } finally {
      if (referenceIndexCache === caching) referenceIndexCache = null;
    }
  };
  async function finishConfirmedMove(
    { intent, result }: { intent: MoveIntentRecord; result: OperationResult },
    signal: AbortSignal | undefined,
  ): Promise<OperationResult> {
    const completing = (async () => {
      await refreshUpdatedLinkCaches(
        remote,
        database,
        vault,
        result,
        signal,
        mutationGate,
        intent.operationId,
      );
      signal?.throwIfAborted();
      await mutationGate.runExclusive(() =>
        completeMoveIntent(database, intent, result),
      );
      onCacheUpdated?.();
      return result;
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const completed = await Promise.race([
      completing.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 500);
      }),
    ]).finally(() => clearTimeout(timer));
    return (
      completed ?? {
        ...result,
        warnings: [...result.warnings, "replica_refresh_pending"],
      }
    );
  }

  const reconcileMutationIntents = async (): Promise<void> => {
    const signal = getRecoverySignal();
    await reconcileMoveIntents(remote, database, vault, mutationGate, signal);
    await reconcileUndoIntents(remote, database, vault, mutationGate, signal);
    await engine.resumeAfterMoveRecovery();
  };
  const readLocalView = async (moves?: MoveIntentRecord[]) =>
    localFileView(
      ...(await Promise.all([
        database.getAll("pendingOperations"),
        moves ?? database.getAll("moveIntents"),
        database.getAll("conflicts"),
      ])),
    );
  const readDurableEditingFile = async (
    path: string,
    observeEditing = true,
    snapshot?: ReturnType<ReturnType<typeof localFileView>["at"]>,
  ) => {
    const view =
      snapshot ??
      (await readLocalView()).at(path, await database.get("drafts", path));
    const { pending, draft, conflict: textConflict, upload, uploadFile } = view;
    const uploadFormat = upload?.textFormat;
    if (uploadFile?.entryType === "symlink")
      return {
        kind: "symlink" as const,
        linkTarget: uploadFile.linkTarget ?? "",
        revision: pending?.baseRevision ?? "",
        size: uploadFile.content.byteLength,
      };
    if (pending && upload && !uploadFormat)
      return {
        kind: "binary" as const,
        revision: pending.baseRevision,
        size: upload.content.byteLength,
        mediaType: upload.mediaType,
      };
    const linkConflict =
      textConflict?.trash?.items[0]?.replica.entryType === "symlink"
        ? textConflict
        : undefined;
    if (linkConflict) {
      const replica = linkConflict.trash?.items[0]?.replica;
      return {
        kind: "symlink" as const,
        linkTarget: replica?.linkTarget ?? linkConflict.localValue,
        revision: linkConflict.baseRevision,
        size: replica?.size ?? 0,
        updatedAt: replica?.updatedAt,
      };
    }
    const binaryConflict =
      textConflict?.upload || (textConflict?.trash && textConflict.localBytes)
        ? textConflict
        : undefined;
    if (binaryConflict && (binaryConflict.upload || binaryConflict.localBytes))
      return {
        kind: "binary" as const,
        revision: binaryConflict.baseRevision,
        size:
          (binaryConflict.localBytes ?? binaryConflict.upload?.content)
            ?.byteLength ?? 0,
        mediaType:
          binaryConflict.upload?.mediaType ??
          binaryConflict.trash?.items[0]?.replica.mediaType ??
          "application/octet-stream",
      };
    if (observeEditing && pending && !pending.upload) {
      await database.put("pendingOperations", {
        ...pending,
        confirmationRequired: true,
      });
      engine.observeEditingOperation(
        pending,
        await database.count("pendingOperations"),
      );
    }
    if (draft || pending || textConflict) {
      const uploadBytes =
        uploadFormat && upload
          ? await readByteSnapshot(database, upload.content)
          : undefined;
      // The pending upload was removed after it was listed, so its text is gone with it.
      if (uploadFormat && !uploadBytes) throw new ByteSnapshotMissingError();
      const decodedUpload =
        uploadFormat && uploadBytes
          ? decodeTextToUtf8(uploadBytes, uploadFormat.encoding)
          : undefined;
      const content = view.text ?? decodedUpload?.text ?? "";
      const replica = await database.get("replica", path);
      let baselineValue =
        decodedUpload?.text ?? pending?.content ?? textConflict?.localValue;
      if (baselineValue === undefined) {
        const cached = await vault.read(path);
        baselineValue = cached ? decoder.decode(cached) : "";
      }
      return {
        kind: "text" as const,
        content,
        localEdit: true,
        draftId: draft?.draftId,
        frontmatterSource: view.frontmatterSource,
        authoredAt: draft
          ? draft.authoredAt
          : (pending?.authoredAt ?? textConflict?.authoredAt),
        revision:
          (draft
            ? draft.baseRevision
            : pending?.upload
              ? replica?.revision
              : pending?.baseRevision) ??
          pending?.baseRevision ??
          textConflict?.baseRevision ??
          replica?.revision ??
          "legacy-draft-base-unknown",
        baselineValue,
        ...(pending && !pending.upload
          ? { queuedOperationId: pending.operationId }
          : {}),
        size:
          !draft && decodedUpload
            ? decodedUpload.bytes.byteLength
            : new TextEncoder().encode(content).length,
        ...(replica?.textFormat ?? {
          encoding: "utf-8" as const,
          bom: false,
          newline: "lf" as const,
        }),
      };
    }
    if (view.original || (view.write && view.write !== "unknown"))
      return offlineMoves.readFile(path, view.original);
    if (view.write === "unknown") return readReplicaFile(path);
    return undefined;
  };
  const readCachedTree = async () => {
    const entries = (await database.getAll("replica"))
      .filter((entry) => entry.entryType !== undefined)
      .map((entry) => ({
        path: entry.path,
        type: entry.entryType as "directory" | "file" | "symlink",
        hidden: entry.hidden ?? false,
        updatedAt: entry.updatedAt,
        size: entry.entryType !== "directory" ? entry.size : undefined,
        ...(entry.entryType === "symlink"
          ? { linkTarget: entry.linkTarget, revision: entry.revision }
          : {}),
      }));
    if (
      entries.length === 0 &&
      !(await database.get("settings", "treeCached"))?.value
    )
      throw new Error("offline_tree_unavailable");
    return hidePendingTrash({ entries });
  };
  const readCachedFile = async (path: string) =>
    (await readDurableEditingFile(path, false)) ?? readReplicaFile(path);
  const readReplicaFile = async (
    path: string,
  ): ReturnType<BrowserApi["readFile"]> => {
    const replica = await database.get("replica", path);
    if (replica?.entryType === "symlink" && replica.linkTarget !== undefined)
      return {
        kind: "symlink" as const,
        linkTarget: replica.linkTarget,
        revision: replica.revision,
        size: replica.size,
        updatedAt: replica.updatedAt,
      };
    const content = await vault.read(path);
    if (!replica || !content || replica.onlineOnly) {
      throw new Error("offline_file_unavailable");
    }
    if (replica.kind === "binary")
      return {
        kind: "binary",
        revision: replica.revision,
        size: replica.size,
        mediaType: replica.mediaType ?? "application/octet-stream",
        updatedAt: replica.updatedAt,
      };
    const value = decoder.decode(content);
    return {
      kind: "text",
      content: value,
      frontmatterSource: replica.frontmatterSource,
      revision: replica.revision,
      size: replica.size,
      ...(replica.textFormat ?? {
        encoding: "utf-8" as const,
        bom: false,
        newline: "lf" as const,
      }),
    };
  };
  const uploadFile = remote.uploadFile;
  const uploadFiles = remote.uploadFiles;
  const readUpload = async (
    operationId: string,
    blobs: readonly Blob[],
    checkOffline = () => reachability.offlineForNewUpload(),
  ) => {
    const capture = new ByteSnapshotCapture();
    const identity = Promise.all([
      database.get("pendingOperations", operationId),
      database.get("conflicts", operationId),
      engine.operationOutcome(operationId),
    ]);
    const prepare =
      blobs.length === 1
        ? engine.prepareSelectedUpload(operationId)
        : undefined;
    let online = false;
    const decision = identity.then(async ([pending, conflict, outcome]) => {
      if (pending || conflict || outcome) return false;
      const offline = await checkOffline();
      online = !offline;
      return offline;
    });
    const reading = capture.readFiles(blobs);
    const [[pending, conflict, outcome], offline, contents] = await Promise.all(
      [
        identity,
        decision,
        reading,
        prepare &&
          Promise.all([identity, reading]).then(
            ([[pending, conflict, outcome], [bytes]]) => {
              if (!online && !pending && !conflict && !outcome && bytes) {
                const digest = capture.ref(bytes).byteSnapshotId;
                const blob = snapshotBlob(bytes, digest);
                if (blob) prepare(digest, blob);
              }
            },
          ),
      ],
    );
    return { pending, conflict, outcome, offline, contents, capture };
  };
  const prepareUpload = async (
    operationId: string,
    read: Awaited<ReturnType<typeof readUpload>>,
    fields: ReadonlyArray<unknown>,
    mediaTypes: readonly string[],
    kind: "upload" | "batch_upload",
  ) => {
    const { pending, conflict, outcome, offline, contents, capture } = read;
    const prior =
      pending?.upload?.offlineRequestDigest ??
      conflict?.upload?.offlineRequestDigest ??
      (outcome?.status === "saved" || outcome?.status === "conflict"
        ? outcome.offlineRequestDigest
        : undefined);
    const requestDigest =
      offline || prior
        ? await sha256Fingerprint(
            JSON.stringify([
              kind,
              fields,
              contents.map((bytes, index) => [
                mediaTypes[index],
                capture.ref(bytes).byteSnapshotId,
              ]),
            ]),
          )
        : undefined;
    let replay: (OperationResult & { queued: boolean }) | undefined;
    if (prior) {
      if (prior !== requestDigest) throw new Error("operation_id_reused");
      if (conflict || outcome?.status === "conflict")
        throw new ApiError(409, "upload_conflict");
      if (outcome?.status === "saved" && outcome.result)
        replay = { ...outcome.result, replayed: true, queued: false };
      else if (pending && !pending.serverRequest)
        replay = {
          operationId,
          kind,
          path: pending.path,
          revision: pending.baseRevision,
          replayed: true,
          queued: true,
          warnings: [],
        };
      else throw new Error("offline_upload_unavailable");
    }
    return {
      pending,
      conflict,
      outcome,
      offline,
      contents,
      capture,
      requestDigest,
      replay,
    };
  };
  const queueOfflineCreation = async (
    request: CreateFileRequest,
    directory: boolean,
    upload?: NonNullable<Parameters<SyncEngine["enqueue"]>[0]["upload"]>,
    capture?: ByteSnapshotCapture,
  ): Promise<OperationResult & { queued: true }> => {
    if (!isActive()) throw new Error("sync_stopped");
    if (upload) {
      for (const file of upload.files ?? [upload]) {
        if (
          ("entryType" in file &&
            (file.entryType === "directory" || file.entryType === "symlink")) ||
          file.textFormat ||
          /^(?:image|audio|video)\//.test(file.mediaType) ||
          file.mediaType === "application/pdf"
        )
          continue;
        const decoded = decodeEditableText(file.content);
        if (decoded.editable)
          file.textFormat = {
            encoding: decoded.encoding,
            bom: decoded.bom,
            newline: decoded.newline,
          };
      }
    }
    for (const path of upload?.files?.map((file) => file.path) ?? [
      request.path,
    ]) {
      const segments = path.split("/");
      if (
        segments.some(
          (segment) =>
            !segment ||
            segment === "." ||
            segment === ".." ||
            /[. ]$/.test(segment) ||
            /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(segment),
        ) ||
        /[\\<>:"|?*]/.test(path) ||
        hasControlCharacter(path) ||
        (!directory && !upload && !/\.(md|markdown|html|htm)$/i.test(path))
      )
        throw new Error("invalid_vault_path");
      const parent = segments.slice(0, -1).join("/");
      if (
        parent &&
        (await database.get("replica", parent))?.entryType !== "directory" &&
        !upload?.files?.some(
          (file) => file.path === parent && file.entryType === "directory",
        )
      )
        throw new Error("offline_parent_unavailable");
    }
    const audit = { actor: request.actor, client: request.client };
    const operation = await engine.enqueue(
      {
        operationId: request.operationId,
        path: request.path,
        baseRevision: `${directory ? "local-directory" : upload ? "local-upload" : "local-create"}:${request.operationId}`,
        content: directory ? "" : (request.content ?? ""),
        ...(request.frontmatterSource !== undefined
          ? { frontmatterSource: request.frontmatterSource }
          : {}),
        ...(request.authoredAt !== undefined
          ? { authoredAt: request.authoredAt }
          : {}),
        ...(upload
          ? { upload }
          : directory
            ? { createDirectory: audit }
            : {
                createFile: {
                  ...audit,
                  ...(request.content === undefined
                    ? { contentOmitted: true as const }
                    : {}),
                },
              }),
      },
      capture,
    );
    return {
      operationId: operation.operationId,
      kind: upload?.files
        ? "batch_upload"
        : upload
          ? "upload"
          : directory
            ? "create_directory"
            : "create_file",
      path: operation.path,
      revision: operation.baseRevision,
      ...(directory
        ? {}
        : {
            content: operation.content,
            frontmatterSource: operation.frontmatterSource,
          }),
      replayed: false,
      warnings: [],
      queued: true,
    };
  };
  const queueOfflineCopy = async (
    request: {
      operationId: string;
      actor: string;
      client: string;
      authoredAt?: string;
    },
    items: BatchDuplicateRequest["items"],
    copy: "single" | "batch",
    serverCopy = false,
  ): Promise<OperationResult & { queued: true }> => {
    if (!isActive()) throw new Error("sync_stopped");
    await queue.flush();
    const capture = new ByteSnapshotCapture();
    const snapshot = await mutationGate.runExclusive(async () => {
      const replicas = await database.getAll("replica");
      const intents = await database.getAll("moveIntents");
      const unfinishedMoves = intents.filter(
        (intent) => intent.offline && !intent.offline.applied,
      );
      const occupied = new Set(
        replicas.map((entry) =>
          entry.path.normalize("NFC").toLocaleLowerCase("en-US"),
        ),
      );
      const files: PendingUploadFile<Uint8Array>[] = [];
      let structural = false;
      const view = await readLocalView(intents);
      const warnings = new Set<"invalid_frontmatter">();
      const parent = items[0]?.destinationPath
        .split("/")
        .slice(0, -1)
        .join("/");
      for (const item of items) {
        const root = replicas.find((entry) => entry.path === item.sourcePath);
        if (
          !root ||
          item.destinationPath === item.sourcePath ||
          (root.entryType === "directory" &&
            item.destinationPath.startsWith(`${item.sourcePath}/`))
        )
          throw new Error("invalid_vault_path");
        if (item.destinationPath.split("/").slice(0, -1).join("/") !== parent)
          throw new Error("offline_copy_unavailable");
        const entries = [
          root,
          ...(root.entryType === "directory"
            ? replicas
                .filter((entry) => entry.path.startsWith(`${root.path}/`))
                .sort((left, right) => left.path.localeCompare(right.path))
            : []),
        ];
        structural ||= root.entryType !== "file";
        for (const replica of entries) {
          if (
            unfinishedMoves.some((intent) =>
              intent.offline?.entries.some(
                (entry) => entry.replica.path === replica.path,
              ),
            )
          )
            throw new Error("move_reconciliation_pending");
          const destinationPath = `${item.destinationPath}${replica.path.slice(item.sourcePath.length)}`;
          const metadata = replica.entryType === "directory";
          const symlink =
            replica.entryType === "symlink" && replica.linkTarget !== undefined;
          if (
            replica.onlineOnly ||
            (!metadata &&
              !symlink &&
              (replica.entryType !== "file" ||
                !["text", "html", "binary", "other"].includes(replica.kind)))
          )
            throw new Error("offline_copy_unavailable");
          const key = destinationPath
            .normalize("NFC")
            .toLocaleLowerCase("en-US");
          if (occupied.has(key)) throw new Error("vault_path_already_exists");
          occupied.add(key);
          const editable = replica.kind === "text" || replica.kind === "html";
          let content = metadata
            ? new Uint8Array()
            : symlink
              ? (replica.linkTargetBytes ?? encoder.encode(replica.linkTarget))
              : await capture.readVaultFile(vault, replica.path);
          if (!content) throw new Error("offline_file_unavailable");
          if (
            symlink &&
            !replica.revision.startsWith("local-upload:") &&
            (await sha256Digest(
              new Uint8Array([...encoder.encode("symlink\0"), ...content]),
            )) !== replica.revision
          )
            throw new Error("offline_copy_unavailable");
          let frontmatterSource = replica.frontmatterSource;
          // Text is copied as it was last saved.
          if (editable) {
            if (!replica.textFormat)
              throw new Error("offline_copy_unavailable");
            const current = view.at(
              replica.path,
              await database.get("drafts", replica.path),
            );
            const upload = current.upload ?? current.conflict?.upload;
            let value = current.text;
            if (value === undefined && upload) {
              const raw = await readByteSnapshot(database, upload.content);
              if (!raw) throw new Error("offline_copy_unavailable");
              value = new TextDecoder(replica.textFormat.encoding).decode(raw);
            }
            value ??= decoder.decode(content);
            if (current.draft || current.pending || current.conflict)
              frontmatterSource = current.frontmatterSource;
            if (/\.(md|markdown)$/i.test(replica.path)) {
              const duplicated = duplicateMarkdown(
                frontmatterSource ??
                  normalizeNewlines(value, replica.textFormat.newline),
                request.authoredAt ?? localTimestamp(),
                replica.textFormat.newline,
              );
              if (frontmatterSource !== undefined) {
                frontmatterSource = duplicated.content;
                warnings.add("invalid_frontmatter");
              } else value = duplicated.content;
              if (duplicated.warning) warnings.add(duplicated.warning);
            }
            content = encodeEditableText(value, replica.textFormat);
          }
          files.push({
            path: destinationPath,
            frontmatterSource,
            content,
            mediaType: replica.mediaType ?? "application/octet-stream",
            ...(replica.textFormat ? { textFormat: replica.textFormat } : {}),
            ...(structural || replica.entryType !== "file"
              ? {
                  entryType: replica.entryType,
                  ...(symlink ? { linkTarget: replica.linkTarget } : {}),
                }
              : {}),
          });
        }
      }
      return { files, structural, warnings: [...warnings] };
    });
    const files = snapshot.files;
    const first = files[0];
    if (!first) throw new Error("copy_requires_files");
    const result = await queueOfflineCreation(
      { ...request, path: first.path },
      false,
      {
        actor: request.actor,
        client: request.client,
        copy,
        ...(snapshot.structural ||
        serverCopy ||
        files.some((file) => file.frontmatterSource !== undefined)
          ? {
              copyItems: items.map(({ sourcePath, destinationPath }) => ({
                sourcePath,
                destinationPath,
              })),
            }
          : {}),
        content: first.content,
        mediaType: first.mediaType,
        files,
      },
      capture,
    );
    return {
      ...result,
      warnings: snapshot.warnings,
      kind:
        copy === "single"
          ? ("duplicate" as const)
          : ("batch_duplicate" as const),
    };
  };
  const queueOfflineTrash = async (
    request: { operationId: string; actor: string; client: string },
    requested: Array<{ path: string; baseRevision?: string }>,
    batch: boolean,
  ): Promise<OperationResult & { queued: true }> => {
    if (!isActive()) throw new Error("sync_stopped");
    await queue.flush();
    const operation = await engine.enqueuePreparedTrash(async (capture) => {
      const items: NonNullable<
        Parameters<SyncEngine["enqueue"]>[0]["trash"]
      >["items"] = [];
      const replicas = await database.getAll("replica");
      const pending = (await database.getAll("pendingOperations")).filter(
        (operation): operation is LocalPendingOperationRecord =>
          !operation.upload?.request && !operation.serverRequest,
      );
      const moves = await database.getAll("moveIntents");
      const writes = indexDeviceWrites(pending, moves);
      const roots: Array<{ path: string; baseRevision: string }> = [];
      for (const root of requested) {
        const replica = replicas.find((entry) => entry.path === root.path);
        if (!replica) throw new Error("offline_trash_unavailable");
        const directory = replica.entryType === "directory";
        const descendants = directory
          ? replicas.filter((entry) => entry.path.startsWith(`${root.path}/`))
          : [];
        const snapshot = descendants.map(
          (entry): DirectoryContentEntry =>
            entry.entryType === "directory"
              ? [entry.path.slice(root.path.length + 1), "directory"]
              : [
                  entry.path.slice(root.path.length + 1),
                  entry.entryType === "symlink" ? "symlink" : "file",
                  entry.revision,
                ],
        );
        const revision = directory
          ? `${descendants.length ? DIRECTORY_CONTENT_REVISION_PREFIX : ""}${await sha256Digest(encoder.encode(serializeDirectoryContent(snapshot)))}`
          : replica.revision;
        if (root.baseRevision && root.baseRevision !== revision)
          throw new Error("trash_blocked_by_unsynced_work");
        roots.push({ path: root.path, baseRevision: revision });
        for (const entry of [replica, ...descendants]) {
          if (
            moves.some(
              (intent) =>
                intent.offline &&
                !intent.offline.applied &&
                intent.offline.entries.some(
                  (item) => item.replica.path === entry.path,
                ),
            )
          )
            throw new Error("move_reconciliation_pending");
          const followed = writes.lastAt(entry.path);
          const symlink =
            entry.entryType === "symlink" && entry.linkTarget !== undefined;
          const metadata = entry.entryType === "directory";
          if (
            (!entry.synced && !followed) ||
            entry.onlineOnly ||
            (!metadata &&
              !symlink &&
              (entry.entryType !== "file" ||
                !["text", "html", "binary"].includes(entry.kind)))
          )
            throw new Error("offline_trash_unavailable");
          // Trash is sent for the revision that change produces, so it is not queued on a guess.
          if (followed === "unknown")
            throw new Error("trash_blocked_by_unsynced_work");
          const content = symlink
            ? (entry.linkTargetBytes ?? encoder.encode(entry.linkTarget))
            : metadata
              ? new Uint8Array()
              : await capture.readVaultFile(vault, entry.path);
          if (!content) throw new Error("offline_file_unavailable");
          items.push({
            path: entry.path,
            baseRevision: entry.path === root.path ? revision : entry.revision,
            replica: entry,
            ...(followed ? { pendingOperationId: followed.operationId } : {}),
            content,
          });
        }
      }
      const first = items[0];
      if (!first) throw new Error("trash_requires_entries");
      return {
        operationId: request.operationId,
        path: first.path,
        baseRevision: first.baseRevision,
        content: "",
        trash: {
          actor: request.actor,
          client: request.client,
          ...(batch ? { batch: true } : {}),
          ...(items.some((item) => item.replica.entryType === "directory")
            ? { roots }
            : {}),
          items,
        },
      };
    });
    return {
      operationId: operation.operationId,
      path: operation.path,
      kind: batch ? ("batch_trash" as const) : ("trash" as const),
      revision: operation.baseRevision,
      replayed: false,
      warnings: [],
      queued: true,
    };
  };
  const sendQueuedMutation = async <
    T extends OperationResult & { queued?: boolean },
  >(
    result: T,
  ): Promise<OperationResult & { queued?: boolean }> => {
    if (typeof navigator !== "undefined" && navigator.onLine === false)
      return result;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      engine.synchronizeOperation(result.operationId),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 500);
      }),
    ]).finally(() => clearTimeout(timer));
    if (!settled || settled.status === "retryable") return result;
    if (settled.status === "conflict") throw { status: 409 };
    if (settled.status === "already_removed")
      throw new Error("trash_already_removed");
    if (settled.status === "server_saved") return settled.result;
    if (settled.result)
      return { ...settled.result, replayed: result.replayed, queued: false };
    return {
      ...result,
      queued: false,
      revision: settled.revision,
      frontmatterSource: settled.frontmatterSource,
      ...(settled.content !== undefined ? { content: settled.content } : {}),
    };
  };
  const sendCanonicalOperation = async (
    input: Omit<LocalPendingOperationRecord<Uint8Array>, "createdAt">,
    capture: ByteSnapshotCapture,
  ) => {
    const operation = await engine.enqueue(input, capture);
    const completion = new Promise<OperationResult>((resolve, reject) => {
      let unsubscribe: (() => void) | undefined;
      const inspect = async () => {
        if (!isActive()) {
          unsubscribe?.();
          reject(new Error("sync_stopped"));
          return;
        }
        const outcome = await engine.operationOutcome(operation.operationId);
        if (outcome?.status === "saved" && outcome.result) {
          unsubscribe?.();
          resolve(outcome.result);
        } else if (outcome?.status === "retryable" && outcome.rejection) {
          unsubscribe?.();
          reject(
            new ApiError(outcome.rejection.status, outcome.rejection.code),
          );
        } else if (outcome?.status === "conflict") {
          unsubscribe?.();
          reject(new Error("upload_conflict"));
        }
      };
      unsubscribe = engine.subscribe(() => {
        void inspect().catch(reject);
      });
    });
    void completion.catch(() => undefined);
    const sending = engine.synchronizeOperation(operation.operationId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = operation.upload?.attachment
      ? undefined
      : await Promise.race([
          sending,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), 500);
          }),
        ]).finally(() => clearTimeout(timer));
    void sending.catch(() => undefined);
    if (settled?.status === "saved" && settled.result)
      return { ...settled.result, queued: false as const };
    if (settled?.status === "conflict") throw { status: 409 };
    if (settled?.status === "retryable" && settled.rejection)
      throw new ApiError(settled.rejection.status, settled.rejection.code);
    return {
      operationId: operation.operationId,
      kind: operation.upload?.request?.kind ?? "upload",
      path: operation.path,
      replayed: false,
      warnings: [],
      queued: true as const,
      canonicalPending: true as const,
      completion,
    };
  };
  const sendServerOperation = async (
    serverRequest: NonNullable<
      Parameters<SyncEngine["enqueue"]>[0]["serverRequest"]
    >,
  ): Promise<OperationResult> => {
    if (typeof navigator !== "undefined" && navigator.onLine === false)
      throw new NetworkError(new TypeError("online_required"));
    const operation = await engine.enqueue({
      operationId: serverRequest.request.operationId,
      serverRequest,
    });
    let confirmed: OperationResult | undefined;
    const signal = getRecoverySignal();
    const completing = (async () => {
      const outcome = await engine.synchronizeOperation(operation.operationId);
      if (outcome.status !== "server_saved") {
        if (outcome.status === "retryable" && outcome.rejection)
          throw new ApiError(outcome.rejection.status, outcome.rejection.code);
        throw new PendingMutationError(operation.operationId);
      }
      confirmed = outcome.result;
      try {
        const result = outcome.result;
        const files =
          result.savedEntries ??
          result.updatedLinks ??
          (result.revision &&
          ["replaceText", "restoreRevision", "repairTimestamps"].includes(
            serverRequest.kind,
          )
            ? [{ path: result.path, revision: result.revision }]
            : []);
        for (const entry of files) {
          await fetchAndCacheCoherently(
            database,
            mutationGate,
            () => remote.readFile(entry.path, undefined, signal),
            async (file) => {
              if (
                file.revision !== entry.revision ||
                (await protectedReplicaPaths(database)).has(entry.path)
              )
                return;
              await cacheFile(database, vault, entry.path, file);
            },
            entry.path,
          );
        }
        await fetchAndCacheCoherently(
          database,
          mutationGate,
          () => remote.getTree(undefined, signal),
          (tree) => cacheTree(database, vault, tree),
        );
        onCacheUpdated?.();
      } catch {
        /* The confirmed result remains available while replica refresh retries. */
      }
      return outcome.result;
    })();
    void completing.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const completed = await Promise.race([
      completing,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 500);
      }),
    ]).finally(() => clearTimeout(timer));
    if (completed) return completed;
    if (confirmed)
      return {
        ...confirmed,
        warnings: [...confirmed.warnings, "replica_refresh_pending"],
      };
    throw new PendingMutationError(operation.operationId);
  };

  let recoveringMove:
    | { destinationPath: string; promise: Promise<{ path: string }> }
    | undefined;
  const hidePendingTrash = async (
    tree: VaultTreeResponse,
  ): Promise<VaultTreeResponse> => {
    const paths = new Set(
      (await readPendingTrashOperations(database)).flatMap(
        (operation) => operation.trash?.items.map((item) => item.path) ?? [],
      ),
    );
    return {
      ...tree,
      entries: tree.entries.filter((entry) => !paths.has(entry.path)),
    };
  };
  const searchIndex = new VaultSearchIndex();
  // Read one durable snapshot so local drafts cannot be replaced by a remote match.
  const readSearchDocuments = (localOnly = false, selectedPath?: string) =>
    mutationGate.runExclusive(async () => {
      const drafts = new Map(
        (await database.getAll("drafts")).map((draft) => [draft.path, draft]),
      );
      const view = await readLocalView();
      const replica = new Map(
        (await database.getAll("replica"))
          .filter((entry) => entry.entryType === "file")
          .map((entry) => [entry.path, entry]),
      );
      const documents: SearchDocument[] = [];
      for (const path of new Set([
        ...replica.keys(),
        ...drafts.keys(),
        ...view.paths,
      ])) {
        if (!matchesSearchPath(path, selectedPath)) continue;
        const { draft, write, upload, hasConflict, original, text } = view.at(
          path,
          drafts.get(path),
        );
        const entry = original?.replica ?? replica.get(path);
        if (localOnly && !draft && !write && !hasConflict && !original)
          continue;
        let content = text;
        if (content === undefined && upload?.textFormat) {
          const raw = await readByteSnapshot(database, upload.content);
          if (raw)
            content = new TextDecoder(upload.textFormat.encoding).decode(raw);
        }
        if (
          content === undefined &&
          entry &&
          !entry.onlineOnly &&
          (entry.kind === "text" || entry.kind === "html")
        ) {
          const moved = original
            ? await offlineMoves.readFile(path, original)
            : undefined;
          if (moved?.kind === "text") content = moved.content;
          else {
            const cached = await vault.read(path);
            if (cached) content = decoder.decode(cached);
          }
        }
        documents.push({
          path,
          content,
          updatedAt: entry?.updatedAt,
          ...(hasConflict
            ? { local: "conflict" as const }
            : draft
              ? { local: "draft" as const }
              : write
                ? { local: "pending" as const }
                : {}),
        });
      }
      return documents;
    });
  const offlineApi: BrowserApi = {
    ...remote,
    getCachedTree: async () => {
      try {
        return await readCachedTree();
      } catch {
        return offlineApi.getTree();
      }
    },
    readCachedFile: async (path, priority, signal) => {
      try {
        return await mutationGate.runExclusive(() => readCachedFile(path));
      } catch {
        return offlineApi.readFile(path, priority, signal);
      }
    },
    recoverOfflineMoves: async (destinationPath) => {
      await queue.flush();
      if (recoveringMove && recoveringMove.destinationPath !== destinationPath)
        throw new Error("move_recovery_destination_locked");
      if (!recoveringMove) {
        const signal = getRecoverySignal();
        const promise = (async () => {
          const result = await recoverOfflineMoves(
            remote,
            database,
            vault,
            mutationGate,
            destinationPath,
            (tree) => cacheTree(database, vault, tree),
            signal,
          );
          engine.observeOfflineMove(undefined);
          await engine.resumeAfterMoveRecovery();
          await engine.initialize();
          return result;
        })();
        recoveringMove = { destinationPath, promise };
        void promise
          .finally(() => {
            recoveringMove = undefined;
          })
          .catch(() => undefined);
      }
      return recoveringMove.promise;
    },
    previewMove: async (request) => {
      await queue.flush();
      try {
        return await remote.previewMove(request);
      } catch (error) {
        if (
          !(error instanceof NetworkError) ||
          error instanceof RequestTimeoutError
        )
          throw error;
        await engine.recoverMoveDrafts([request]);
        return offlineMoves.preview(
          request.actor,
          request.client,
          [request],
          false,
        );
      }
    },
    previewMoveEntries: async (request) => {
      await queue.flush();
      try {
        return await remote.previewMoveEntries(request);
      } catch (error) {
        if (
          !(error instanceof NetworkError) ||
          error instanceof RequestTimeoutError
        )
          throw error;
        await engine.recoverMoveDrafts(request.moves);
        return offlineMoves.preview(
          request.actor,
          request.client,
          request.moves,
          true,
        );
      }
    },
    getSettings: remote.getSettings
      ? async () => {
          try {
            const settings = await remote.getSettings?.();
            return await mutationGate.runExclusive(async () => {
              if (!settings || !isActive()) throw new Error("sync_stopped");
              const transaction = database.transaction("settings", "readwrite");
              await transaction.store.put({
                key: "assetDirectory",
                value: settings.assetDirectory,
              });
              await transaction.store.put({
                key: "assetDirectories",
                value: JSON.stringify(
                  settings.assetDirectories ?? [settings.assetDirectory],
                ),
              });
              await transaction.store.put({
                key: "autoUpdateLinks",
                value: settings.autoUpdateLinks ?? true,
              });
              await transaction.store.put({
                key: "textWarningMiB",
                value: settings.textWarningMiB ?? 10,
              });
              await transaction.store.put({
                key: "textMaxMiB",
                value: settings.textMaxMiB ?? 50,
              });
              await transaction.done;
              return settings;
            });
          } catch (error) {
            if (!isActive()) throw error;
            const cached = await database.get("settings", "assetDirectory");
            if (cached?.key === "assetDirectory") {
              const directories = await database.get(
                "settings",
                "assetDirectories",
              );
              const mode = await database.get("settings", "autoUpdateLinks");
              const warning = await database.get("settings", "textWarningMiB");
              const maximum = await database.get("settings", "textMaxMiB");
              return {
                assetDirectory: cached.value,
                assetDirectories:
                  directories?.key === "assetDirectories"
                    ? (JSON.parse(directories.value) as string[])
                    : [cached.value],
                autoUpdateLinks:
                  mode?.key === "autoUpdateLinks" ? mode.value : true,
                textWarningMiB:
                  warning?.key === "textWarningMiB" ? warning.value : 10,
                textMaxMiB: maximum?.key === "textMaxMiB" ? maximum.value : 50,
              };
            }
            throw error;
          }
        }
      : undefined,
    updateSettings: remote.updateSettings
      ? async (request) => {
          const settings = await remote.updateSettings?.(request);
          return mutationGate.runExclusive(async () => {
            if (!settings || !isActive()) throw new Error("sync_stopped");
            const transaction = database.transaction("settings", "readwrite");
            await transaction.store.put({
              key: "assetDirectory",
              value: settings.assetDirectory,
            });
            await transaction.store.put({
              key: "assetDirectories",
              value: JSON.stringify(
                settings.assetDirectories ?? [settings.assetDirectory],
              ),
            });
            await transaction.store.put({
              key: "autoUpdateLinks",
              value: settings.autoUpdateLinks ?? true,
            });
            await transaction.store.put({
              key: "textWarningMiB",
              value: settings.textWarningMiB ?? 10,
            });
            await transaction.store.put({
              key: "textMaxMiB",
              value: settings.textMaxMiB ?? 50,
            });
            await transaction.done;
            return settings;
          });
        }
      : undefined,
    getRunOrigin: remote.getRunOrigin
      ? async () => {
          try {
            const origin = await remote.getRunOrigin?.();
            return await mutationGate.runExclusive(async () => {
              if (!isActive()) throw new Error("sync_stopped");
              await database.put("settings", {
                key: "runOrigin",
                value: origin ?? "",
              });
              return origin ?? null;
            });
          } catch (error) {
            if (!isActive()) throw error;
            const cached = await database.get("settings", "runOrigin");
            if (cached?.key === "runOrigin") return cached.value || null;
            throw error;
          }
        }
      : undefined,
    readRunDependency: (path) =>
      mutationGate.runExclusive(async () => {
        if (!isActive()) throw new Error("sync_stopped");
        const replica = await database.get("replica", path);
        if (
          !replica?.synced ||
          replica.onlineOnly ||
          replica.kind === "metadata" ||
          replica.entryType === "symlink" ||
          replica.entryType === "directory" ||
          (await protectedReplicaPaths(database)).has(path)
        )
          throw new Error("run_dependency_unavailable");
        const content = await vault.read(path);
        if (!content) throw new Error("run_dependency_unavailable");
        await database.put("replica", { ...replica, lastAccessed: Date.now() });
        return content.slice();
      }),
    getPropertyTypes: remote.getPropertyTypes
      ? async () => {
          try {
            const types = await remote.getPropertyTypes?.();
            return await mutationGate.runExclusive(async () => {
              if (!types || !isActive()) throw new Error("sync_stopped");
              await database.put("settings", {
                key: "propertyTypes",
                value: JSON.stringify(types),
              });
              return types;
            });
          } catch (error) {
            if (!isActive()) throw error;
            const record = await database.get("settings", "propertyTypes");
            if (record?.key === "propertyTypes")
              return JSON.parse(record.value) as PropertyTypes;
            throw error;
          }
        }
      : undefined,
    setPropertyType: remote.setPropertyType
      ? async (key, kind) => {
          const types = await remote.setPropertyType?.(key, kind);
          return mutationGate.runExclusive(async () => {
            if (!types || !isActive()) throw new Error("sync_stopped");
            await database.put("settings", {
              key: "propertyTypes",
              value: JSON.stringify(types),
            });
            return types;
          });
        }
      : undefined,
    listTags: async () =>
      [
        ...new Set(
          (await readSearchDocuments()).flatMap((document) =>
            extractMarkdownTags(document.path, document.content ?? ""),
          ),
        ),
      ].sort(),
    search: async (query, options): Promise<SearchResponse> => {
      searchVault([], query, options);
      const documents = await readSearchDocuments(true, options?.path);
      const local = searchIndex.search(documents, query, options);
      let result: SearchResponse;
      try {
        if (!remote.search) throw new Error("search_unavailable");
        result = await remote.search(query, options);
      } catch (error) {
        if (error instanceof ApiError && error.status < 500) throw error;
        const documents = await readSearchDocuments(false, options?.path);
        return {
          results: searchIndex.search(documents, query, options),
          scope: "local",
          unavailablePaths: documents
            .filter(
              (document) =>
                document.content === undefined &&
                matchesSearchPath(document.path, options?.path),
            )
            .map((document) => document.path),
        };
      }
      const overrides = new Set(
        documents
          .filter((document) => document.local)
          .map((document) => document.path),
      );
      return {
        ...result,
        results: [
          ...result.results.filter((match) => !overrides.has(match.path)),
          ...local.filter((match) => overrides.has(match.path)),
        ]
          .sort(compareSearchResults)
          .slice(0, MAX_SEARCH_RESULTS),
      };
    },
    previewTimestampRepair: remote.previewTimestampRepair
      ? async (request) => {
          await reconcileMutationIntents();
          await queue.flush();
          return mutationGate.runExclusive(async () => {
            if ((await protectedReplicaPaths(database)).has(request.path))
              throw new Error("history_pending_edits");
            if (!remote.previewTimestampRepair)
              throw new Error("timestamp_repair_unavailable");
            return remote.previewTimestampRepair(request);
          });
        }
      : undefined,
    repairTimestamps: remote.repairTimestamps
      ? async (request) => {
          await reconcileMutationIntents();
          await queue.flush();
          return sendServerOperation({
            kind: "repairTimestamps",
            request,
            paths: [request.path],
          });
        }
      : undefined,
    restoreRevision: remote.restoreRevision
      ? async (request) => {
          await reconcileMutationIntents();
          await queue.flush();
          return sendServerOperation({
            kind: "restoreRevision",
            request,
            paths: [request.path],
          });
        }
      : undefined,
    replaceText: async (request) => {
      await reconcileMutationIntents();
      await queue.flush();
      return sendServerOperation({
        kind: "replaceText",
        request: { ...request, autoMerge: false },
        paths: [request.path],
      });
    },
    readReplacementDocuments: remote.readReplacementDocuments
      ? async function* (path) {
          await reconcileMutationIntents();
          await queue.flush();
          if ((await protectedReplicaPaths(database)).size > 0)
            throw new Error("history_pending_edits");
          const tree = await remote.getTree();
          const entries = tree.entries.filter(
            (entry) =>
              entry.type === "file" && matchesSearchPath(entry.path, path),
          );
          for (let offset = 0; offset < entries.length; offset += 32) {
            const batch = entries.slice(offset, offset + 32);
            const reads = await Promise.allSettled(
              batch.map((entry) => remote.readFile(entry.path)),
            );
            for (const [index, entry] of batch.entries()) {
              const read = reads[index];
              if (read.status === "rejected") throw read.reason;
              const file = read.value;
              if (!isActive()) throw new Error("sync_stopped");
              if (file.kind === "text" && file.content !== undefined)
                yield {
                  path: entry.path,
                  frontmatterSource: file.frontmatterSource,
                  revision: file.revision,
                  content: file.content,
                };
            }
          }
        }
      : undefined,
    replaceTexts: replaceTexts
      ? async (request) => {
          await reconcileMutationIntents();
          await queue.flush();
          return sendServerOperation({
            kind: "replaceTexts",
            request,
            paths: request.items.map((item) => item.path),
          });
        }
      : undefined,
    repairLinks: repairLinks
      ? async (request, paths) => {
          await reconcileMutationIntents();
          await queue.flush();
          return sendServerOperation({ kind: "repairLinks", request, paths });
        }
      : undefined,
    createFile: async (request) => {
      request = {
        ...request,
        authoredAt: request.authoredAt ?? localTimestamp(),
      };
      await reconcileMutationIntents();
      try {
        return await sendQueuedMutation(
          await queueOfflineCreation(request, false),
        );
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== "offline_parent_unavailable"
        )
          throw error;
        return sendServerOperation({
          kind: "createFile",
          request,
          paths: [request.path],
        });
      }
    },
    uploadFile: uploadFile
      ? (request) => submitFile(request, async () => request.path)
      : undefined,
    attachmentBatch: uploadFile
      ? () => {
          let status: Promise<boolean> | undefined;
          const checkOffline = () =>
            (status ??= reachability.offlineForNewUpload());
          return {
            createDirectory: async (request) =>
              createDirectory(request, await checkOffline()),
            upload: (request, destination) =>
              withLocalUpload(request.operationId, () =>
                submitFile(request, destination, checkOffline),
              ),
          };
        }
      : undefined,
    uploadFiles: uploadFiles
      ? async (request) => {
          const [
            {
              capture,
              contents,
              offline,
              requestDigest,
              replay,
              pending,
              conflict,
              outcome,
            },
          ] = await Promise.all([
            readUpload(request.operationId, request.files).then((read) =>
              prepareUpload(
                request.operationId,
                read,
                [
                  request.actor,
                  request.client,
                  request.parentPath,
                  request.exactPath ?? null,
                  request.files.map((f) => f.name),
                ],
                request.files.map((f) => mediaTypeForPath(f.name, f.type)),
                "batch_upload",
              ),
            ),
            reconcileMutationIntents(),
          ]);
          if (replay)
            return replay.queued ? sendQueuedMutation(replay) : replay;
          if (conflict || outcome?.status === "conflict")
            throw new ApiError(409, "upload_conflict");
          if (pending && !pending.upload?.request)
            throw new Error("operation_id_reused");
          const occupied = offline
            ? new Set(
                (await database.getAll("replica")).map((entry) =>
                  entry.path.normalize("NFC").toLocaleLowerCase("en-US"),
                ),
              )
            : undefined;
          const files = request.files.map((file, index) => {
            const path = request.parentPath
              ? `${request.parentPath}/${file.name}`
              : file.name;
            return {
              path: occupied ? availableFilePath(path, occupied) : path,
              content: contents[index],
              mediaType: mediaTypeForPath(file.name, file.type),
            };
          });
          const first = files[0];
          if (!first) throw new Error("upload_requires_files");
          if (offline)
            return queueOfflineCreation(
              { ...request, path: first.path },
              false,
              {
                offlineRequestDigest: requestDigest,
                actor: request.actor,
                client: request.client,
                content: first.content,
                mediaType: first.mediaType,
                files,
              },
              capture,
            );
          return sendCanonicalOperation(
            {
              operationId: request.operationId,
              path: first.path,
              baseRevision: `local-upload:${request.operationId}`,
              content: "",
              upload: {
                actor: request.actor,
                client: request.client,
                content: first.content,
                mediaType: first.mediaType,
                files,
                request: {
                  kind: "batch_upload",
                  parentPath: request.parentPath,
                  names: request.files.map((file) => file.name),
                  ...(request.exactPath !== undefined
                    ? { exactPath: request.exactPath }
                    : {}),
                },
              },
            },
            capture,
          );
        }
      : undefined,
    createDirectory: (request) => createDirectory(request, false),
    duplicateEntry: async (request) => {
      request = {
        ...request,
        authoredAt: request.authoredAt ?? localTimestamp(),
      };
      await reconcileMutationIntents();
      const online =
        typeof navigator === "undefined" || navigator.onLine !== false;
      try {
        return await sendQueuedMutation(
          await queueOfflineCopy(request, [request], "single", online),
        );
      } catch (error) {
        if (
          !online ||
          !(error instanceof Error) ||
          ![
            "offline_copy_unavailable",
            "offline_file_unavailable",
            "offline_parent_unavailable",
            "invalid_vault_path",
          ].includes(error.message)
        )
          throw error;
        return sendServerOperation({
          kind: "duplicateEntry",
          request,
          paths: [request.sourcePath, request.destinationPath],
        });
      }
    },
    duplicateEntries: async (request) => {
      request = {
        ...request,
        authoredAt: request.authoredAt ?? localTimestamp(),
      };
      await reconcileMutationIntents();
      const online =
        typeof navigator === "undefined" || navigator.onLine !== false;
      try {
        return await sendQueuedMutation(
          await queueOfflineCopy(request, request.items, "batch", online),
        );
      } catch (error) {
        if (
          !online ||
          !(error instanceof Error) ||
          ![
            "offline_copy_unavailable",
            "offline_file_unavailable",
            "offline_parent_unavailable",
            "invalid_vault_path",
          ].includes(error.message)
        )
          throw error;
        const first = request.items[0];
        if (!first) throw error;
        return sendServerOperation({
          kind: "duplicateEntries",
          request,
          paths: request.items.flatMap((item) => [
            item.sourcePath,
            item.destinationPath,
          ]),
        });
      }
    },
    trashEntry: async (request) => {
      await reconcileMutationIntents();
      try {
        return await sendQueuedMutation(
          await queueOfflineTrash(request, [request], false),
        );
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !["offline_trash_unavailable", "offline_file_unavailable"].includes(
            error.message,
          )
        )
          throw error;
        try {
          return await sendServerOperation({
            kind: "trashEntry",
            request,
            paths: [request.path],
          });
        } catch (serverError) {
          if (
            !(serverError instanceof ApiError) ||
            serverError.code !== "vault_path_not_found"
          )
            throw serverError;
          await engine.forgetRemovedPaths([request.path]);
          throw new Error("trash_already_removed");
        }
      }
    },
    trashEntries: async (request) => {
      await reconcileMutationIntents();
      try {
        return await sendQueuedMutation(
          await queueOfflineTrash(request, request.items, true),
        );
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !["offline_trash_unavailable", "offline_file_unavailable"].includes(
            error.message,
          )
        )
          throw error;
        return sendServerOperation({
          kind: "trashEntries",
          request,
          paths: request.items.map((item) => item.path),
        });
      }
    },
    restoreTrash: async (request, _signal, originalPath) => {
      await reconcileMutationIntents();
      const destination = request.destinationPath ?? originalPath;
      return sendServerOperation({
        kind: "restoreTrash",
        request,
        paths: destination ? [destination] : [],
      });
    },
    purgeTrash: async (request) => {
      await reconcileMutationIntents();
      return sendServerOperation({ kind: "purgeTrash", request, paths: [] });
    },
    getScanStatus: async () => {
      const status = await remote.getScanStatus();
      if (status.status === "complete") {
        try {
          await cacheCurrentReferenceIndex();
        } catch {
          // The scanner status remains usable if secondary caching fails.
        }
      } else {
        referenceScanGeneration += 1;
        referenceIndexCachedForCurrentScan = false;
      }
      return status;
    },
    startScan: async () => {
      referenceScanGeneration += 1;
      referenceIndexCachedForCurrentScan = false;
      const status = await remote.startScan();
      if (status.status === "complete") {
        try {
          await cacheCurrentReferenceIndex();
        } catch {
          // The scan result remains usable if secondary caching fails.
        }
      }
      return status;
    },
    getTree: async () => {
      await reconcileMutationIntents();
      if (
        (await database.getAll("moveIntents")).some(
          (intent) => intent.offline?.applied,
        )
      ) {
        return hidePendingTrash({
          entries: (await database.getAll("replica"))
            .filter((entry) => entry.entryType !== undefined)
            .map((entry) => ({
              path: entry.path,
              type: entry.entryType as "file" | "directory" | "symlink",
              hidden: entry.hidden ?? false,
              size: entry.size,
              revision: entry.revision,
              linkTarget: entry.linkTarget,
            })),
        });
      }
      try {
        const nextTree = await fetchAndCacheCoherently(
          database,
          mutationGate,
          () => remote.getTree(),
          async (tree) => {
            const hasPartialMove = (await database.getAll("moveIntents")).some(
              (intent) => intent.status === "conflict",
            );
            if (hasPartialMove) {
              await cacheTreeAfterPartialMutation(database, vault, tree);
              await retireConflictedMoveIntents(database);
              return;
            }
            await cacheTree(database, vault, tree);
          },
        );
        await engine.resumeAfterMoveRecovery();
        return mutationGate.runExclusive(async () => {
          const conflicts = (await database.getAll("conflicts")).filter(
            (conflict) => !conflict.upload?.request && !conflict.serverRequest,
          );
          const directoryRecoveryRoots = conflicts.flatMap(
            (conflict) =>
              conflict.trash?.roots
                ?.filter((root) => root.path !== conflict.path)
                .map((root) => root.path) ?? [],
          );
          const deletedPaths = conflicts
            .filter(
              (conflict) =>
                conflict.serverDeleted || conflict.createFile || conflict.trash,
            )
            .map((conflict) => conflict.path);
          deletedPaths.push(
            ...(await database.getAll("pendingOperations"))
              .filter(
                (operation): operation is LocalPendingOperationRecord =>
                  !operation.upload?.request && !operation.serverRequest,
              )
              .filter(
                (operation) =>
                  operation.createFile ||
                  operation.createDirectory ||
                  operation.upload,
              )
              .flatMap(
                (operation) =>
                  operation.upload?.files?.map((file) => file.path) ?? [
                    operation.path,
                  ],
              ),
          );
          const remotePaths = new Set(
            nextTree.entries.map((entry) => entry.path),
          );
          const recoveryEntries = (await database.getAll("replica"))
            .filter(
              (entry) =>
                entry.entryType !== undefined &&
                !remotePaths.has(entry.path) &&
                (deletedPaths.some((path) =>
                  isPathAtOrBelow(path, entry.path),
                ) ||
                  directoryRecoveryRoots.some((root) =>
                    isPathAtOrBelow(entry.path, root),
                  )),
            )
            .map((entry) => ({
              path: entry.path,
              type: entry.entryType as "directory" | "file" | "symlink",
              hidden: entry.hidden ?? false,
              updatedAt: entry.updatedAt,
              size: entry.entryType !== "directory" ? entry.size : undefined,
              ...(entry.entryType === "symlink"
                ? { linkTarget: entry.linkTarget, revision: entry.revision }
                : {}),
            }));
          return hidePendingTrash({
            ...nextTree,
            entries: [...nextTree.entries, ...recoveryEntries],
          });
        });
      } catch (error) {
        const hasPartialMove = (await database.getAll("moveIntents")).some(
          (intent) => intent.status === "conflict",
        );
        if (hasPartialMove) throw error;
        return readCachedTree();
      }
    },
    releaseEditingFile: (path) => engine.releaseEditingOperation(path),
    readEditingFile: async (path, refreshRemote = true, openSignal) => {
      const durable = await mutationGate.runExclusive(() =>
        readDurableEditingFile(path),
      );
      if (durable) return durable;
      const cached = await mutationGate.runExclusive(() =>
        readCachedFile(path).catch(() => undefined),
      );
      if (!refreshRemote) {
        if (cached) return cached;
        throw new Error("offline_file_unavailable");
      }
      // Only text is edited, so only text needs the server's latest version.
      if (cached && cached.kind !== "text") return cached;
      const reading = (async () => {
        let latest: Awaited<ReturnType<typeof readDurableEditingFile>>;
        try {
          const file = await fetchAndCacheCoherently(
            database,
            mutationGate,
            (onlineOnly) =>
              cached
                ? remote.readFile(path, "low")
                : remote.readFile(
                    path,
                    openSignal ? "high" : undefined,
                    openSignal,
                    onlineOnly,
                  ),
            async (file) => {
              latest = await readDurableEditingFile(path);
              if (!latest) await cacheFile(database, vault, path, file);
            },
            path,
          );
          if (cached && !latest && file.revision !== cached.revision)
            onCacheUpdated?.();
          return latest ?? file;
        } catch {
          if (!cached) openSignal?.throwIfAborted();
          return mutationGate.runExclusive(async () => {
            const durable = await readDurableEditingFile(path);
            if (durable) return durable;
            return readCachedFile(path);
          });
        }
      })();
      if (!cached) return reading;
      void reading.catch(() => undefined);
      return cached;
    },
    readServerFile: (path) =>
      fetchAndCacheCoherently(
        database,
        mutationGate,
        () => remote.readFile(path),
        async (file) => {
          if (!(await protectedReplicaPaths(database)).has(path))
            await cacheFile(database, vault, path, file);
        },
        path,
      ),
    retireDraft: async (path, draftId, expected) => {
      await queue.flush();
      return mutationGate.runExclusive(async () => {
        const draft = await database.get("drafts", path);
        if (draft?.draftId !== draftId) {
          if (typeof expected !== "string")
            throw new Error("conflict_selection_changed");
          return;
        }
        if (typeof expected !== "string") {
          await cacheFile(database, vault, path, expected, draftId);
          await database.delete("drafts", path);
          return;
        }
        const view = (await readLocalView()).at(path);
        const prior = draft.precedingOperationId;
        if (
          !view.write &&
          (
            await protectedReplicaPaths(database, { draft: { path, draftId } })
          ).has(path)
        )
          throw new Error("draft_save_unconfirmed");
        if (
          view.hasConflict ||
          view.write === "unknown" ||
          view.original ||
          (view.write && !view.pending)
        )
          throw new Error("conflict_selection_changed");
        const file =
          view.pending && !view.pending.upload && view.text !== undefined
            ? {
                kind: "text" as const,
                content: view.text,
                revision: view.pending.baseRevision,
              }
            : view.pending
              ? await readDurableEditingFile(path, false, view)
              : await readReplicaFile(path);
        if (
          view.pending &&
          prior !== view.pending.operationId &&
          draft.baseRevision !==
            `local-create:${view.pending.operationId}:${encodeURIComponent(path)}`
        )
          throw new Error("conflict_selection_changed");
        if (file?.kind !== "text" || file.content === undefined)
          throw new Error("offline_file_unavailable");
        const matches = file.content === expected;
        if (matches) await database.delete("drafts", path);
        return {
          content: file.content,
          revision: matches
            ? file.revision
            : (view.pending?.baseRevision ??
              draft.baseRevision ??
              file.revision),
          ...(view.pending &&
          draft.precedingOperationId === view.pending.operationId
            ? { queuedOperationId: view.pending.operationId }
            : {}),
        };
      });
    },
    readFile: async (path, priority, signal) => {
      const durable = await mutationGate.runExclusive(() =>
        readDurableEditingFile(path, false),
      );
      if (durable) return durable;
      try {
        let latest: VaultFileResponse | undefined;
        const file = await fetchAndCacheCoherently(
          database,
          mutationGate,
          (onlineOnly) => remote.readFile(path, priority, signal, onlineOnly),
          async (file) => {
            latest = await readDurableEditingFile(path, false);
            if (!latest) await cacheFile(database, vault, path, file);
          },
          path,
        );
        return latest ?? file;
      } catch {
        signal?.throwIfAborted();
        return mutationGate.runExclusive(() => readCachedFile(path));
      }
    },
    getReferences: async (path) => {
      let references: DocumentReferencesResponse;
      try {
        references = await remote.getReferences(path);
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        const cached = await cachedDocumentReferences(database, path);
        if (cached) return cached;
        throw error;
      }
      if (references.status === "complete") {
        try {
          await database.put("settings", {
            key: documentReferencesCacheKey(path),
            value: JSON.stringify(references),
          });
        } catch {
          // A secondary cache failure must not hide a successful server read.
        }
      }
      return references;
    },
    saveText: async (request) => {
      await queue.flush();
      const creationConflict =
        request.baseRevision.startsWith("local-create:") &&
        (await mutationGate.runExclusive(async () => {
          const conflict = (await database.getAll("conflicts")).find(
            (candidate) =>
              candidate.path === request.path && candidate.createFile,
          );
          if (!conflict) return false;
          if (!isActive()) throw new Error("sync_stopped");
          await database.put("conflicts", {
            ...conflict,
            localValue: request.content,
            authoredAt: request.authoredAt,
            frontmatterSource: request.frontmatterSource,
          });
          await vault.write(request.path, encoder.encode(request.content));
          return true;
        }));
      if (creationConflict) throw { status: 409 };
      let outcome = await engine.operationOutcome(request.operationId);
      let effectivePath = request.path;
      let effectiveBaseRevision = request.baseRevision;
      if (!outcome) {
        const offline =
          typeof navigator !== "undefined" && navigator.onLine === false;
        const operation = await engine.enqueue({
          operationId: request.operationId,
          path: request.path,
          baseRevision: request.baseRevision,
          content: request.content,
          ...(request.authoredAt !== undefined
            ? { authoredAt: request.authoredAt }
            : {}),
          ...(request.frontmatterSource !== undefined
            ? { frontmatterSource: request.frontmatterSource }
            : {}),
          ...(request.autoMerge !== undefined
            ? { autoMerge: request.autoMerge }
            : {}),
          confirmationRequired: offline ? undefined : true,
          precedingOperationId: request.precedingOperationId,
          submittedDraftId: request.submittedDraftId,
        });
        effectivePath = operation.path;
        effectiveBaseRevision = operation.baseRevision;
        if (offline && operation.content === request.content) {
          engine.observeEditingOperation(
            operation,
            await database.count("pendingOperations"),
          );
          return {
            ...operationResult(
              { ...request, path: effectivePath },
              effectiveBaseRevision,
            ),
            queued: true,
          };
        }
        outcome = { status: "pending", operationId: operation.operationId };
      } else if (outcome.status === "pending") {
        const pending = await database.get(
          "pendingOperations",
          request.operationId,
        );
        effectivePath = pending?.path ?? request.path;
        effectiveBaseRevision = pending?.baseRevision ?? request.baseRevision;
      }
      const synchronization =
        outcome.status === "pending"
          ? engine.synchronizeOperation(request.operationId)
          : Promise.resolve(outcome);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        synchronization,
        new Promise<
          | "queued"
          | Exclude<OperationSynchronizationOutcome, { status: "pending" }>
        >((resolve, reject) => {
          // Keep the upload running, but release the editor once its durable
          // local operation is ready. Slow transfers must not block navigation.
          timer = setTimeout(() => {
            void mutationGate
              .runExclusive(async () => {
                const transaction = database.transaction(
                  "pendingOperations",
                  "readwrite",
                );
                const pending = await transaction.store.get(
                  request.operationId,
                );
                if (!pending) {
                  await transaction.done;
                  return false;
                }
                if (
                  pending.path !== effectivePath ||
                  pending.baseRevision !== effectiveBaseRevision ||
                  pending.content !== request.content
                ) {
                  await transaction.done;
                  throw new Error("sync_save_failed");
                }
                const { confirmationRequired: _, ...accepted } = pending;
                await transaction.store.put(accepted);
                await transaction.done;
                engine.observeEditingOperation(
                  accepted,
                  await database.count("pendingOperations"),
                );
                return true;
              })
              .then(async (queued) => {
                if (queued) return "queued" as const;
                const completed = await engine.operationOutcome(
                  request.operationId,
                );
                if (
                  completed?.status === "saved" ||
                  completed?.status === "conflict"
                )
                  return completed;
                throw new Error("sync_save_failed");
              })
              .then(resolve, reject);
          }, 500);
        }),
      ]).finally(() => clearTimeout(timer));
      if (settled === "queued") {
        return {
          ...operationResult(
            { ...request, path: effectivePath },
            effectiveBaseRevision,
          ),
          queued: true,
        };
      }
      if (settled.status === "conflict") throw { status: 409 };
      if (settled.status === "retryable") {
        if (
          settled.kind === "network" ||
          (settled.kind === "deferred" &&
            (engine.state.status === "offline" ||
              // An interrupted run hands the queued save to the one now running.
              engine.state.status === "syncing" ||
              engine.state.status === "quota_error" ||
              (await offlineMoves.contains(effectivePath))))
        ) {
          await mutationGate.runExclusive(async () => {
            const transaction = database.transaction(
              "pendingOperations",
              "readwrite",
            );
            const pending = await transaction.store.get(request.operationId);
            if (
              !pending ||
              pending.path !== effectivePath ||
              pending.baseRevision !== effectiveBaseRevision ||
              pending.content !== request.content
            ) {
              await transaction.done;
              throw new Error("sync_save_failed");
            }
            const { confirmationRequired: _, ...accepted } = pending;
            if (pending.confirmationRequired)
              await transaction.store.put(accepted);
            await transaction.done;
            engine.observeEditingOperation(
              accepted,
              await database.count("pendingOperations"),
            );
          });
          return {
            ...operationResult(
              { ...request, path: effectivePath },
              effectiveBaseRevision,
            ),
            queued: true,
          };
        }
        throw new Error("sync_save_failed");
      }
      if (
        settled.status === "server_saved" ||
        settled.status === "already_removed"
      )
        throw new Error("sync_save_failed");
      const saved = settled;
      let savedContent = saved.content;
      if (savedContent === undefined) {
        const persistedContent = await vault.read(saved.path);
        if (persistedContent === undefined) {
          throw new Error("canonical_content_unavailable");
        }
        if (saved.contentDigest === undefined) {
          throw new Error("canonical_content_unverified");
        }
        if ((await sha256Digest(persistedContent)) !== saved.contentDigest) {
          throw new Error("canonical_content_unverified");
        }
        savedContent = decoder.decode(persistedContent);
      }
      await engine.retireOperationOutcome(request.operationId);
      return operationResult(
        {
          ...request,
          path: saved.path,
          frontmatterSource: saved.frontmatterSource,
        },
        saved.revision,
        savedContent,
        saved.merged,
      );
    },
    moveEntry: async (request) => {
      const signal = getRecoverySignal();
      if (request.confirmationId?.startsWith("offline-move:")) {
        await queue.flush();
        return offlineMoves.confirm(request);
      }
      const reconciledMoves = await reconcileMoveIntents(
        remote,
        database,
        vault,
        mutationGate,
        signal,
      );
      await reconcileUndoIntents(remote, database, vault, mutationGate, signal);
      await engine.resumeAfterMoveRecovery();
      const matching = reconciledMoves.find(
        ({ intent }) =>
          intent.moves === undefined &&
          intent.actor === request.actor &&
          intent.client === request.client &&
          intent.sourcePath === request.sourcePath &&
          intent.destinationPath === request.destinationPath,
      );
      if (matching) {
        await completeMoveIntent(database, matching.intent, matching.result);
        return matching.result;
      }
      await queue.flush();
      const confirmed = await mutationGate.runExclusive(async () => {
        const intent = await createMoveIntent(database, request);
        let result: Awaited<ReturnType<BrowserApi["moveEntry"]>>;
        try {
          result = await remote.moveEntry(request, signal);
        } catch (error) {
          if (isDefinitiveMutationRejection(error)) {
            await rollBackMoveClaims(database, intent);
          }
          if (error instanceof NetworkError)
            throw new PendingMutationError(request.operationId);
          throw error;
        }
        await moveCachedEntries(
          database,
          vault,
          request.sourcePath,
          request.destinationPath,
        );
        await completeMoveIntent(database, intent, result, true);
        return { intent, result };
      });
      return finishConfirmedMove(confirmed, signal);
    },
    moveEntries: async (request) => {
      const signal = getRecoverySignal();
      if (request.confirmationId?.startsWith("offline-move:")) {
        await queue.flush();
        return offlineMoves.confirm(request);
      }
      const reconciledMoves = await reconcileMoveIntents(
        remote,
        database,
        vault,
        mutationGate,
        signal,
      );
      await reconcileUndoIntents(remote, database, vault, mutationGate, signal);
      await engine.resumeAfterMoveRecovery();
      const matching = reconciledMoves.find(
        ({ intent }) =>
          intent.actor === request.actor &&
          intent.client === request.client &&
          intent.moves?.length === request.moves.length &&
          intent.moves.every(
            (move, index) =>
              move.sourcePath === request.moves[index]?.sourcePath &&
              move.destinationPath === request.moves[index]?.destinationPath &&
              move.baseRevision === request.moves[index]?.baseRevision,
          ),
      );
      if (matching) {
        await completeMoveIntent(database, matching.intent, matching.result);
        return matching.result;
      }
      await queue.flush();
      const confirmed = await mutationGate.runExclusive(async () => {
        const intent = await createMoveIntent(database, request);
        let result: OperationResult;
        try {
          result = await remote.moveEntries(request, signal);
        } catch (error) {
          if (isPartialBatchMove(error)) {
            await markMoveIntentConflict(database, intent);
          } else if (isDefinitiveMutationRejection(error)) {
            await rollBackMoveClaims(database, intent);
          }
          if (error instanceof NetworkError)
            throw new PendingMutationError(request.operationId);
          throw error;
        }
        for (const move of request.moves) {
          await moveCachedEntries(
            database,
            vault,
            move.sourcePath,
            move.destinationPath,
          );
        }
        await completeMoveIntent(database, intent, result, true);
        return { intent, result };
      });
      return finishConfirmedMove(confirmed, signal);
    },
    undoOperation: async (request, contentPath) => {
      const signal = getRecoverySignal();
      await queue.flush();
      const localMove = await database.get(
        "moveIntents",
        request.targetOperationId,
      );
      if (await offlineMoves.cancel(request.targetOperationId)) {
        await engine.resumeAfterMoveRecovery();
        return {
          operationId: request.operationId,
          kind: "undo",
          path: localMove?.sourcePath ?? "",
          undoneOperationId: request.targetOperationId,
          replayed: false,
          warnings: [],
        };
      }
      const localTrash = await database.get(
        "pendingOperations",
        request.targetOperationId,
      );
      if (
        (localTrash?.trash &&
          (await engine.cancelTrash(request.targetOperationId))) ||
        (localTrash?.upload?.copy &&
          (await engine.cancelCopy(request.targetOperationId)))
      )
        return {
          operationId: request.operationId,
          kind: "undo",
          path: localTrash.path,
          undoneOperationId: request.targetOperationId,
          replayed: false,
          warnings: [],
        };
      await reconcileMoveIntents(remote, database, vault, mutationGate, signal);
      const reconciled = await reconcileUndoIntents(
        remote,
        database,
        vault,
        mutationGate,
        signal,
      );
      const matching = reconciled.find(
        (result) => result.undoneOperationId === request.targetOperationId,
      );
      if (matching) return matching;
      await engine.resumeAfterMoveRecovery();
      await queue.flush();
      await mutationGate.runExclusive(async () => {
        const protectedPaths = await protectedReplicaPaths(database);
        const paths =
          typeof contentPath === "string" ? [contentPath] : (contentPath ?? []);
        if (paths.some((path) => protectedPaths.has(path)))
          throw new Error("history_pending_edits");
        const movePaths = localMove
          ? [
              ...moveIntentMoves(localMove).flatMap((move) => [
                move.sourcePath,
                move.destinationPath,
              ]),
              ...localMove.mappings.flatMap((mapping) => [
                mapping.sourcePath,
                mapping.destinationPath,
              ]),
            ]
          : undefined;
        await persistUndoIntent(
          database,
          request,
          contentPath !== undefined ? paths : movePaths,
        );
      });
      let confirmed: OperationResult | undefined;
      let partial: unknown;
      const completing = (async () => {
        let result: OperationResult;
        try {
          result = await remote.undoOperation(request, undefined, signal);
        } catch (error) {
          if (isPartialBatchUndo(error)) {
            partial = error;
            await refreshAfterPartialUndo(
              remote,
              database,
              vault,
              request.operationId,
              signal,
              mutationGate,
            ).catch(() => undefined);
            throw error;
          }
          if (isDefinitiveMutationRejection(error))
            await mutationGate.runExclusive(() =>
              deleteUndoIntent(database, request.operationId),
            );
          if (
            error instanceof NetworkError ||
            (error instanceof ApiError && error.status >= 500)
          )
            throw new PendingMutationError(request.operationId);
          throw error;
        }
        confirmed = result;
        await mutationGate.runExclusive(() =>
          persistUndoResultScope(database, result),
        );
        try {
          await applyUndoResult(
            remote,
            database,
            vault,
            result,
            signal,
            mutationGate,
          );
          await mutationGate.runExclusive(() =>
            deleteUndoIntent(database, request.operationId),
          );
          onCacheUpdated?.();
          return result;
        } catch {
          return {
            ...result,
            warnings: [...result.warnings, "replica_refresh_pending"],
          };
        }
      })();
      void completing.catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const completed = await Promise.race([
        completing,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 500);
        }),
      ]).finally(() => clearTimeout(timer));
      if (completed) return completed;
      if (partial) throw partial;
      if (confirmed)
        return {
          ...confirmed,
          warnings: [...confirmed.warnings, "replica_refresh_pending"],
        };
      throw new PendingMutationError(request.operationId);
    },
  };
  async function createDirectory(
    request: Parameters<BrowserApi["createDirectory"]>[0],
    offline: boolean,
  ) {
    await reconcileMutationIntents();
    try {
      const queued = await queueOfflineCreation(request, true);
      return offline ? queued : await sendQueuedMutation(queued);
    } catch (error) {
      if (
        offline ||
        !(error instanceof Error) ||
        error.message !== "offline_parent_unavailable"
      )
        throw error;
      return sendServerOperation({
        kind: "createDirectory",
        request,
        paths: [request.path],
      });
    }
  }
  async function submitFile(
    input: Omit<Parameters<NonNullable<BrowserApi["uploadFile"]>>[0], "path">,
    destination: () => Promise<string>,
    checkOffline?: () => Promise<boolean>,
  ): ReturnType<NonNullable<BrowserApi["uploadFile"]>> {
    const blob = input.content;
    const [read, path] = await Promise.all([
      readUpload(input.operationId, [blob], checkOffline),
      destination(),
    ]);
    const request = { ...input, path };
    const {
      capture,
      contents: [content],
      pending,
      conflict,
      outcome,
      offline,
      requestDigest,
      replay,
    } = await prepareUpload(
      request.operationId,
      read,
      [
        request.actor,
        request.client,
        request.path,
        request.deduplicate ?? null,
        request.exactPath ?? null,
        request.attachment ?? null,
      ],
      [mediaTypeForPath(request.path, blob.type)],
      "upload",
    );
    if (replay) return replay.queued ? sendQueuedMutation(replay) : replay;
    if (!content) throw new Error("upload_requires_files");
    const offlineRequest =
      pending?.upload?.offlineRequest ??
      conflict?.upload?.offlineRequest ??
      (outcome?.status === "saved"
        ? outcome.offlineUpload?.request
        : undefined);
    if (offlineRequest) {
      const { content: blob, ...params } = request;
      const normalized = (value: typeof params) =>
        JSON.stringify(
          Object.entries(value)
            .filter(([, entry]) => entry !== undefined)
            .sort(([left], [right]) => left.localeCompare(right)),
        );
      const upload = pending?.upload ?? conflict?.upload;
      const path =
        pending?.path ??
        conflict?.path ??
        (outcome?.status === "saved" ? outcome.path : request.path);
      const mediaType = mediaTypeForPath(path, blob.type);
      const storedBytes = upload
        ? await readByteSnapshot(database, upload.content)
        : undefined;
      if (
        normalized(params) !== normalized(offlineRequest) ||
        (upload
          ? mediaType !== upload.mediaType ||
            !storedBytes ||
            !equalBytes(content, storedBytes)
          : outcome?.status !== "saved" ||
            mediaType !== outcome.offlineUpload?.mediaType ||
            capture.ref(content).byteSnapshotId !== outcome.contentDigest)
      )
        throw new Error("operation_id_reused");
      if (conflict?.upload?.offlineRequest)
        throw new ApiError(409, "upload_conflict");
      if (outcome?.status === "saved")
        return {
          operationId: request.operationId,
          kind: "upload" as const,
          path: outcome.path,
          revision: outcome.revision,
          replayed: true,
          warnings: [],
          queued: false,
        };
      if (!pending || pending.serverRequest)
        throw new Error("offline_upload_unavailable");
      return sendQueuedMutation({
        operationId: pending.operationId,
        kind: "upload" as const,
        path: pending.path,
        revision: pending.baseRevision,
        replayed: false,
        warnings: [],
        queued: true,
      });
    }
    if (conflict || outcome?.status === "conflict")
      throw new ApiError(409, "upload_conflict");
    const originalCanonical =
      Boolean(pending?.upload?.request) ||
      outcome?.status === "saved" ||
      (outcome?.status === "retryable" && Boolean(outcome.rejection));
    if (!originalCanonical) await reconcileMutationIntents();
    if (offline) {
      const occupied = new Set(
        (await database.getAll("replica")).map((entry) =>
          entry.path.normalize("NFC").toLocaleLowerCase("en-US"),
        ),
      );
      const path = availableFilePath(request.path, occupied);
      const { content: _, ...offlineRequest } = request;
      return queueOfflineCreation(
        {
          operationId: request.operationId,
          actor: request.actor,
          client: request.client,
          path,
        },
        false,
        {
          actor: request.actor,
          client: request.client,
          content,
          mediaType: mediaTypeForPath(path, request.content.type),
          offlineRequest,
          offlineRequestDigest: requestDigest,
        },
        capture,
      );
    }
    const {
      content: originalBlob,
      operationId,
      actor,
      client,
      attachment,
      ...canonicalParams
    } = request;
    return sendCanonicalOperation(
      {
        operationId,
        path: request.path,
        baseRevision: `local-upload:${operationId}`,
        content: "",
        upload: {
          actor,
          client,
          content,
          mediaType: mediaTypeForPath(request.path, originalBlob.type),
          ...(attachment ? { attachment: true } : {}),
          request: { kind: "upload", ...canonicalParams },
        },
      },
      capture,
    );
  }
  function withLocalUpload<T>(operationId: string, submit: () => Promise<T>) {
    return withUploadId(database, operationId, () =>
      engine.withUploadPreparation(operationId, submit),
    );
  }
  function registerUpload<Request extends { operationId: string }, Result>(
    submit: (request: Request) => Promise<Result>,
  ) {
    return (request: Request) =>
      withLocalUpload(request.operationId, () => submit(request));
  }
  if (offlineApi.uploadFile)
    offlineApi.uploadFile = registerUpload(offlineApi.uploadFile);
  if (offlineApi.uploadFiles)
    offlineApi.uploadFiles = registerUpload(offlineApi.uploadFiles);
  return offlineApi;
}

export function UpdateBanner({
  updateAvailable,
  hasPendingWork,
  applying = false,
  error,
  onApply,
}: {
  updateAvailable: boolean;
  hasPendingWork: boolean;
  applying?: boolean;
  error?: string | null;
  onApply: () => void;
}) {
  if (!updateAvailable) return null;
  return (
    <aside
      aria-label={messages.sync.updateTitle}
      className="update-banner"
      role="status"
    >
      <div>
        <p>{messages.sync.updateAvailable}</p>
        {hasPendingWork ? <p>{messages.sync.updatePending}</p> : null}
        {applying ? <p>{messages.sync.updateApplying}</p> : null}
        {error ? <p role="alert">{error}</p> : null}
      </div>
      <button disabled={applying} onClick={onApply} type="button">
        {messages.sync.applyUpdate}
      </button>
    </aside>
  );
}

/** How often an open page checks the server for changes made elsewhere. */
const REMOTE_REFRESH_INTERVAL_MS = 60_000;

export function startAutomaticSync(
  engine: SyncEngine,
  isOnline = () => navigator.onLine,
  browserWindow: Window = window,
  reconnect?: () => Promise<void>,
  resume?: () => void,
  checkConnection?: (signal: AbortSignal) => Promise<boolean>,
  invalidateConnection?: () => void,
): () => void {
  let synchronizing: Promise<void> | null = null;
  let rerunRequested = false;
  let wasOnline = isOnline();
  let serverOnline: boolean | undefined = wasOnline ? undefined : false;
  let checkingConnection: AbortController | undefined;
  let stopped = false;
  const isHidden = () => browserWindow.document.visibilityState === "hidden";
  const canSynchronize = () => {
    const state = engine.state;
    return !(
      state.pendingCount === 0 ||
      (state.status !== "offline" && state.status !== "syncing")
    );
  };
  const synchronize = (restart?: () => Promise<void>) => {
    if (isHidden()) return;
    if (!restart && !canSynchronize()) return;
    if (synchronizing && !restart) {
      rerunRequested = true;
      return;
    }
    const running = Promise.resolve().then(async () => {
      let passes = 0;
      do {
        if (isHidden()) return;
        rerunRequested = false;
        passes += 1;
        if (passes === 1 && restart) await restart();
        else await engine.synchronize();
      } while (
        synchronizing === running &&
        rerunRequested &&
        canSynchronize() &&
        passes < MAX_AUTOMATIC_SYNCHRONIZATION_PASSES
      );
      if (synchronizing === running) rerunRequested = false;
    });
    synchronizing = running;
    const clear = () => {
      if (synchronizing === running) synchronizing = null;
    };
    void running.then(clear, clear);
  };
  const handleOffline = () => {
    invalidateConnection?.();
    wasOnline = false;
    serverOnline = false;
    checkingConnection?.abort();
  };
  const checkServer = async () => {
    if (!checkConnection || checkingConnection || stopped || isHidden()) return;
    const controller = new AbortController();
    checkingConnection = controller;
    const timeout = browserWindow.setTimeout(
      () => controller.abort(),
      SERVER_CHECK_TIMEOUT_MS,
    );
    try {
      const reachable = await checkConnection(controller.signal).catch(
        () => false,
      );
      if (stopped || !isOnline() || isHidden()) return;
      // Queued work also reads as offline before its first send, so only a
      // request that got no answer shows the server was away.
      const reconnected =
        reachable &&
        (serverOnline === false ||
          (!synchronizing &&
            (engine.state.status === "error" ||
              (serverOnline === undefined &&
                (engine.serverAnswered === false ||
                  engine.state.status === "save_error")))));
      serverOnline = reachable;
      if (reachable)
        synchronize(
          reconnected
            ? (reconnect ??
                (async () => {
                  await engine.interruptSynchronization("background");
                  await engine.synchronize();
                  await engine.refresh();
                }))
            : undefined,
        );
    } finally {
      browserWindow.clearTimeout(timeout);
      checkingConnection = undefined;
    }
  };
  const handleOnline = () => {
    if (isHidden()) return;
    const reconnected = !wasOnline;
    if (reconnected) invalidateConnection?.();
    wasOnline = isOnline();
    if (!wasOnline) return;
    if (checkConnection) {
      void checkServer();
      return;
    }
    synchronize(
      reconnected
        ? (reconnect ??
            (async () => {
              await engine.interruptSynchronization("background");
              await engine.synchronize();
            }))
        : undefined,
    );
  };
  const handleVisibility = () => {
    if (isHidden()) {
      invalidateConnection?.();
      serverOnline = false;
      checkingConnection?.abort();
      return;
    }
    if (checkConnection || (!wasOnline && isOnline()) || !resume)
      handleOnline();
    resume?.();
  };
  const retryTimer = browserWindow.setInterval(() => {
    if (!isOnline()) handleOffline();
    else if (checkConnection) void checkServer();
    else synchronize();
  }, 1_000);
  browserWindow.addEventListener("online", handleOnline);
  browserWindow.addEventListener("offline", handleOffline);
  browserWindow.document.addEventListener("visibilitychange", handleVisibility);

  return () => {
    stopped = true;
    invalidateConnection?.();
    checkingConnection?.abort();
    browserWindow.clearInterval(retryTimer);
    browserWindow.removeEventListener("online", handleOnline);
    browserWindow.removeEventListener("offline", handleOffline);
    browserWindow.document.removeEventListener(
      "visibilitychange",
      handleVisibility,
    );
    synchronizing = null;
  };
}

export function SyncProvider({
  api,
  children,
  openDatabase = openSlateDatabase,
  prepareDatabase = openDatabase === openSlateDatabase
    ? prepareDefaultDatabase
    : undefined,
}: {
  api: BrowserApi;
  children: ReactNode;
  openDatabase?: typeof openSlateDatabase;
  prepareDatabase?: (signal: AbortSignal) => Promise<void>;
}) {
  const [services, setServices] = useState<SyncServices | null>(null);
  const [syncState, setSyncState] = useState<SyncState | null>(null);
  const [cacheVersion, setCacheVersion] = useState(0);
  const [draftStatus, setDraftStatus] = useState<DraftStatus | null>(null);
  const [synchronizing, setSynchronizing] = useState(false);
  const [staleRecoveries, setStaleRecoveries] = useState<
    StaleMutationRecovery[]
  >([]);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [applyingUpdate, setApplyingUpdate] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const updateBusy = useRef(false);
  const activatedUpdate = useRef(false);
  const reloadChecks = useRef(new Set<() => string | null>());
  const cancelUpdate = useRef<() => void>(() => {});
  useEffect(() => () => cancelUpdate.current(), []);
  const [registration, setRegistration] =
    useState<ServiceWorkerRegistration | null>(null);
  const [initializationError, setInitializationError] = useState<
    "blocked" | "storage_full" | "reader" | "other" | null
  >(null);
  // A new object starts initialization again. `afterBlocked` marks a retry of a
  // start that another tab blocked.
  const [readerIncompatible, setReaderIncompatible] = useState(false);
  const [initialization, setInitialization] = useState({ afterBlocked: false });
  const [erasureState, setErasureState] = useState<
    "stopping" | "pending" | "erased" | "blocked" | "failed" | null
  >(null);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const closeSession = useRef<() => Promise<void>>(async () => {});

  const eraseLocalData = useCallback(async () => {
    // A reload in progress would interrupt the erasure.
    if (!navigator.locks || updateBusy.current) return;
    setErasureState("stopping");
    try {
      await closeSession.current();
      await navigator.locks.request(
        LOCAL_SESSION_LOCK,
        { mode: "exclusive", ifAvailable: true },
        async (lock) => {
          if (!lock) {
            setErasureState("blocked");
            return;
          }
          localStorage.setItem(LOCAL_ERASURE_KEY, "pending");
          await eraseLocalVault();
          await deleteSlateDatabase();
          sessionStorage.removeItem("slate.workspace.v1");
          sessionStorage.removeItem(WORKSPACE_GENERATION_KEY);
          for (const key of [
            "slate.workspace.v1",
            "slate.workspace-layout.v1",
            "slate.explorer.preferences.v1",
          ]) {
            localStorage.removeItem(key);
          }
          localStorage.setItem(WORKSPACE_GENERATION_KEY, crypto.randomUUID());
          localStorage.setItem(LOCAL_ERASURE_KEY, "erased");
          setErasureState("erased");
        },
      );
    } catch {
      setErasureState("failed");
    }
  }, []);

  const resumeSync = async () => {
    setResumeError(null);
    try {
      const canResume = await navigator.locks.request(
        LOCAL_SESSION_LOCK,
        { mode: "exclusive", ifAvailable: true },
        (lock) => {
          const erasure = localStorage.getItem(LOCAL_ERASURE_KEY);
          if (erasure && erasure !== "erased") {
            setErasureState("pending");
            return false;
          }
          if (erasure === "erased") {
            if (!lock) {
              setResumeError(messages.sync.resumeBusy);
              return false;
            }
            localStorage.removeItem(LOCAL_ERASURE_KEY);
          }
          // Another tab may have resumed already. Initialization acquires a
          // shared lease and rechecks erasure state before opening storage.
          return true;
        },
      );
      if (!canResume) return;
      setServices(null);
      setSyncState(null);
      setDraftStatus(null);
      setStaleRecoveries([]);
      setErasureState(null);
      setInitialization({ afterBlocked: false });
    } catch {
      setResumeError(messages.sync.resumeFailed);
    }
  };

  useEffect(() => {
    let active = true;
    let ownedDatabase: SlateDatabase | undefined;
    let ownedVault: Awaited<ReturnType<typeof createLocalVault>> | undefined;
    let ownedEngine: SyncEngine | undefined;
    let ownedTransport: BrowserSyncTransport | undefined;
    let ownedReachability: ServerReachability | undefined;
    let ownedQueue: DraftQueue | undefined;
    let recoveryController = new AbortController();
    let synchronizationController = new AbortController();
    let releaseSession: (() => Promise<void>) | undefined;
    let unsubscribe: (() => void) | undefined;
    let detachAutomaticSync: (() => void) | undefined;
    const syncControl =
      typeof BroadcastChannel !== "undefined"
        ? new BroadcastChannel("slate-sync-control")
        : undefined;
    const mutationGate = createBrowserMutationGate();
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      active = false;
      ownedReachability?.reset();
      recoveryController.abort();
      synchronizationController.abort();
      detachAutomaticSync?.();
      syncControl?.close();
      unsubscribe?.();
      ownedTransport?.resumeBackgroundReads();
      const stopping = ownedEngine?.stop();
      closing ??= (async () => {
        await initializing.catch(() => undefined);
        await stopping?.catch(() => undefined);
        await ownedEngine?.stop().catch(() => undefined);
        await ownedQueue?.flush().catch(() => undefined);
        await mutationGate.runExclusive(async () => {
          await ownedVault?.close();
          ownedDatabase?.close();
        });
        await releaseSession?.();
      })();
      return closing;
    };
    closeSession.current = close;
    setInitializationError(null);
    const initializing = (async () => {
      const workers = navigator.serviceWorker;
      const initialController = workers?.controller;
      const checkReader = async () => {
        if (workers && !(await hasCompatibleContentReader(workers)))
          throw new ContentReaderUpdateRequired();
      };
      await checkReader();
      if (!active) return;
      // Only a tab holding the exclusive session converts stored data; a tab of
      // an earlier version still writing it keeps the others from opening it.
      if (navigator.locks && prepareDatabase) {
        // That retry follows closing the other tabs, so it waits for their
        // sessions to end. Any other start would only wait on tabs left open.
        const waited = initialization.afterBlocked
          ? AbortSignal.timeout(CLOSED_TAB_SESSION_WAIT_MS)
          : undefined;
        let granted = false;
        try {
          await navigator.locks.request(
            LOCAL_SESSION_LOCK,
            waited
              ? { mode: "exclusive", signal: waited }
              : { mode: "exclusive", ifAvailable: true },
            async (lock) => {
              granted = true;
              if (!lock || !active || localStorage.getItem(LOCAL_ERASURE_KEY))
                return;
              if (workers?.controller !== initialController)
                await checkReader();
              await prepareDatabase(recoveryController.signal);
            },
          );
        } catch (error) {
          // Still held when the wait ended: another tab is open.
          if (granted || !waited?.aborted) throw error;
        }
      } else if (prepareDatabase && !localStorage.getItem(LOCAL_ERASURE_KEY))
        await prepareDatabase(recoveryController.signal);
      if (!active) return;
      releaseSession = await acquireLocalSession();
      if (!active) return;
      const erasure = localStorage.getItem(LOCAL_ERASURE_KEY);
      if (erasure) {
        setErasureState(erasure === "erased" ? "erased" : "pending");
        await releaseSession();
        releaseSession = undefined;
        return;
      }
      if (workers?.controller !== initialController) await checkReader();
      if (!active) return;
      const database = await openDatabase();
      ownedDatabase = database;
      if (!active) return;
      const vault = await createLocalVault(database);
      ownedVault = vault;
      if (!active) return;
      const refreshStaleRecoveries = async () => {
        const recoveries = await staleMutationRecoveries(database);
        if (active) setStaleRecoveries(recoveries);
      };
      const reachability = new ServerReachability(async (signal) => {
        if (!active) throw new Error("sync_stopped");
        const response = await networkFetch("/api/v1/status", {
          cache: "no-store",
          priority: "low",
          signal,
        });
        return { answered: true, ready: response.ok };
      });
      ownedReachability = reachability;
      const transport = new BrowserSyncTransport(api, reachability);
      ownedTransport = transport;
      const engine = new SyncEngine({
        database,
        vault,
        transport,
        mutationGate,
      });
      ownedEngine = engine;
      const queue = new DraftQueue({
        database,
        mutationGate,
        onStatus: (status) => {
          if (active) {
            setDraftStatus(status);
            if (status === "stale_path_error") {
              void refreshStaleRecoveries();
            }
          }
        },
      });
      ownedQueue = queue;
      let publishedResults = "";
      unsubscribe = engine.subscribe((state) => {
        if (active) setSyncState(state);
        const results = JSON.stringify([
          state.uploadRequests,
          state.serverRequests,
        ]);
        if (results !== publishedResults) {
          publishedResults = results;
          syncControl?.postMessage({ type: "results" });
        }
      });
      const offlineApi = createOfflineApi(
        api,
        database,
        vault,
        engine,
        queue,
        mutationGate,
        () => active,
        () => {
          if (active) setCacheVersion((version) => version + 1);
        },
        () => recoveryController.signal,
        reachability,
      );
      await engine.initializeLocal();
      if (!active) {
        return;
      }
      await refreshStaleRecoveries();
      if (!active) return;
      let backgroundSync: Promise<void> | null = null;
      const synchronize = (
        sendPending = true,
        refreshRemote = true,
        full = false,
      ): Promise<void> => {
        if (!active) return Promise.reject(new Error("sync_stopped"));
        if (backgroundSync) return backgroundSync;
        setSynchronizing(true);
        const running = (async () => {
          const signal = synchronizationController.signal;
          const waitUntilVisible = async () => {
            signal.throwIfAborted();
            if (document.visibilityState === "hidden")
              await new Promise<void>((resolve, reject) => {
                const cleanup = () => {
                  document.removeEventListener(
                    "visibilitychange",
                    onVisibility,
                  );
                  signal.removeEventListener("abort", onAbort);
                };
                const onVisibility = () => {
                  if (document.visibilityState === "hidden") return;
                  cleanup();
                  resolve();
                };
                const onAbort = () => {
                  cleanup();
                  reject(signal.reason);
                };
                document.addEventListener("visibilitychange", onVisibility);
                signal.addEventListener("abort", onAbort, { once: true });
              });
            signal.throwIfAborted();
          };
          await waitUntilVisible();
          await queue.flush();
          await waitUntilVisible();
          try {
            await reconcileMoveIntents(
              api,
              database,
              vault,
              mutationGate,
              signal,
            );
            await waitUntilVisible();
            await reconcileUndoIntents(
              api,
              database,
              vault,
              mutationGate,
              signal,
            );
          } catch (error) {
            if (!signal.aborted) engine.markMoveRecoveryBlocked();
            throw error;
          }
          await waitUntilVisible();
          if (sendPending) await engine.synchronize();
          await waitUntilVisible();
          if (!refreshRemote) {
            await refreshStaleRecoveries();
            await waitUntilVisible();
            return;
          }
          // Refetching would replace the reason queued work could not be sent.
          if (
            engine.state.status === "save_error" ||
            engine.state.status === "quota_error"
          )
            throw new Error("sync_save_failed");
          await engine.refresh(full);
          await waitUntilVisible();
          await refreshStaleRecoveries();
          await waitUntilVisible();
          if (
            ["error", "offline", "quota_error", "save_error"].includes(
              engine.state.status,
            )
          )
            throw new Error("sync_refresh_failed");
          if (offlineApi.getSettings)
            await offlineApi.getSettings().catch(() => undefined);
          await waitUntilVisible();
        })();
        backgroundSync = running;
        const clear = () => {
          if (backgroundSync === running) backgroundSync = null;
          if (active) setSynchronizing(false);
        };
        void running.then(clear, clear);
        return running;
      };
      let resetting: Promise<void> | undefined;
      const interruptBackgroundSync = () => {
        if (!resetting) {
          const previous = backgroundSync;
          const interrupting = engine.interruptSynchronization("background");
          synchronizationController.abort();
          resetting = (async () => {
            await Promise.all([previous?.catch(() => undefined), interrupting]);
            if (active) synchronizationController = new AbortController();
          })().finally(() => {
            resetting = undefined;
          });
        }
        return resetting;
      };
      let manualSync: Promise<void> | undefined;
      const reconnect = async () => {
        if (!active) return;
        if (!manualSync) await interruptBackgroundSync();
        return manualSync ?? synchronize();
      };
      const retrySynchronization = async (
        notify = true,
        full = false,
      ): Promise<void> => {
        if (!active) throw new Error("sync_stopped");
        if (notify) syncControl?.postMessage({ type: "retry" });
        recoveryController.abort();
        recoveryController = new AbortController();
        const running = Promise.all([
          engine.interruptRecoveries(),
          interruptBackgroundSync(),
        ]).then(() => synchronize(true, true, full));
        manualSync = running;
        try {
          await running;
        } finally {
          if (manualSync === running) manualSync = undefined;
        }
      };
      const refreshResults = () => {
        if (!active || document.visibilityState === "hidden") return;
        void engine
          .refreshOperationResults()
          .then(() => {
            if (active && document.visibilityState !== "hidden")
              setCacheVersion((version) => version + 1);
          })
          .catch(() => undefined);
      };
      if (syncControl)
        syncControl.onmessage = (event: MessageEvent<unknown>) => {
          if (
            !active ||
            !event.data ||
            typeof event.data !== "object" ||
            !("type" in event.data)
          )
            return;
          if (event.data.type === "retry")
            void retrySynchronization(false).catch(() => undefined);
          if (event.data.type === "results") refreshResults();
        };
      detachAutomaticSync = startAutomaticSync(
        engine,
        () => navigator.onLine,
        window,
        reconnect,
        refreshResults,
        async (signal) => (await reachability.check(signal))?.ready === true,
        () => reachability.reset(),
      );
      // Picks up changes made elsewhere while the page stays open; returning
      // to the page already refreshes through the reconnection above. An
      // unchanged Vault costs one listing, and views reload only on change.
      // Local work waiting to be sent goes first, and its state stays shown.
      const refreshFromServer = () => {
        const { status, pendingCount } = engine.state;
        if (
          !active ||
          document.visibilityState === "hidden" ||
          !navigator.onLine ||
          backgroundSync ||
          pendingCount > 0 ||
          !["idle", "synced", "conflict", "error"].includes(status)
        )
          return;
        void engine.refresh().catch(() => undefined);
      };
      const remoteRefreshTimer = window.setInterval(
        refreshFromServer,
        REMOTE_REFRESH_INTERVAL_MS,
      );
      const detachConnectionSync = detachAutomaticSync;
      detachAutomaticSync = () => {
        detachConnectionSync();
        window.clearInterval(remoteRefreshTimer);
      };
      const staleClaim = async (
        claimId: string,
        kind: MutationClaim["kind"],
      ) => {
        if (!active) throw new Error("sync_stopped");
        const claim = await readMutationClaim(database, claimId, kind);
        if (claim?.errorCode !== "stale_mutation_path") {
          throw new Error("stale_mutation_claim_not_found");
        }
        return claim;
      };
      const retireStaleClaim = async (
        claimId: string,
        kind: MutationClaim["kind"],
      ) => {
        const claim = await staleClaim(claimId, kind);
        await mutationGate.runExclusive(() =>
          consumeMutationClaim(database, claim, {
            retirePendingOperation: true,
          }),
        );
        await refreshStaleRecoveries();
      };
      setServices({
        api: offlineApi,
        isFileCreationConfirmed: async (operationId) =>
          typeof (
            await database.get(
              "settings",
              `createdRevision:local-create:${operationId}`,
            )
          )?.value === "string",
        state: engine.state,
        draftStatus: null,
        synchronize: (options) =>
          retrySynchronization(true, options?.full === true),
        withForegroundDownload: (operation) =>
          active
            ? transport.withForegroundDownload(operation)
            : Promise.reject(new Error("sync_stopped")),
        synchronizing: false,
        staleRecoveries: [],
        enqueueDraft: (snapshot) =>
          active
            ? queue.enqueue(snapshot)
            : Promise.reject(new Error("sync_stopped")),
        flushDrafts: () => queue.flush(),
        prepareForReload: () => queue.prepareForReload(),
        updating: false,
        registerReloadCheck: (check) => {
          reloadChecks.current.add(check);
          return () => {
            reloadChecks.current.delete(check);
          };
        },
        readRetainedUploadFiles: (operationId) =>
          engine.readRetainedUploadFiles(operationId),
        readConflictBytes: (operationId) =>
          engine.readConflictBytes(operationId),
        readStorageOverview: () => engine.getStorageOverview(),
        eraseLocalData: navigator.locks ? eraseLocalData : undefined,
        discardStaleMutation: retireStaleClaim,
        recoverStaleMutation: async ({
          claimId,
          kind,
          mode,
          destinationPath,
        }) => {
          const claim = await staleClaim(claimId, kind);
          const upload =
            claim.kind === "pending" ? claim.payload.upload : undefined;
          if (!staleRecoveryActions(claim).includes(mode))
            throw new Error("stale_recovery_target_not_text");
          const content = claim.payload.content;
          const operationId = await staleRecoveryOperationId(
            claim,
            mode,
            destinationPath,
          );
          await mutationGate.runExclusive(() =>
            retireSupersededStaleRecoveryAttempts(
              database,
              claim,
              mode,
              operationId,
            ),
          );
          if (mode === "copy") {
            const signal = recoveryController.signal;
            const completing = (async (): Promise<
              RecoveredStaleDocument | RecoveredStaleUpload
            > => {
              if (claim.kind === "pending" && upload) {
                const uploaded = await uploadStaleClaimBytes(
                  api,
                  database,
                  claim,
                  destinationPath,
                  operationId,
                  signal,
                );
                if (!uploaded) throw new Error("upload_unavailable");
                await mutationGate.runExclusive(() =>
                  advanceMutationEpoch(database),
                );
                // Released only now that the server holds the bytes.
                await mutationGate.runExclusive(() =>
                  consumeMutationClaim(database, claim, {
                    retirePendingOperation: true,
                  }),
                );
                // The upload went past the device copy, so the file list lacks
                // the recovered files until they are read from the server. The
                // recovery is complete without that read and does not wait for it.
                void Promise.all(
                  (uploaded.uploadedEntries ?? [uploaded]).map((entry) =>
                    offlineApi.readFile(entry.path).catch(() => undefined),
                  ),
                ).then(() => {
                  if (active) setCacheVersion((version) => version + 1);
                });
                if (active) setCacheVersion((version) => version + 1);
                await refreshStaleRecoveries();
                return {
                  path: uploaded.path,
                  revision: uploaded.revision ?? "",
                };
              }
              const created = await api.createFile(
                {
                  operationId,
                  actor: "user",
                  client: "slate-web",
                  path: destinationPath,
                  content,
                  authoredAt: claim.payload.authoredAt,
                  frontmatterSource: claim.payload.frontmatterSource,
                },
                signal,
              );
              await mutationGate.runExclusive(() =>
                advanceMutationEpoch(database),
              );
              const file = await readServerFile(offlineApi, created.path).catch(
                (error: unknown) => {
                  if (error instanceof NetworkError)
                    throw new Error("offline_file_unavailable", {
                      cause: error,
                    });
                  throw error;
                },
              );
              if (file.kind !== "text" || file.content === undefined) {
                throw new Error("stale_recovery_target_not_text");
              }
              await mutationGate.runExclusive(() =>
                consumeMutationClaim(database, claim, {
                  retirePendingOperation: true,
                }),
              );
              if (active) setCacheVersion((version) => version + 1);
              await refreshStaleRecoveries();
              return {
                path: created.path,
                content,
                frontmatterSource: file.frontmatterSource,
                revision: file.revision,
              };
            })();
            void completing.catch(() => undefined);
            let timer: ReturnType<typeof setTimeout> | undefined;
            const completed = await Promise.race([
              completing,
              new Promise<undefined>((resolve) => {
                timer = setTimeout(() => resolve(undefined), 500);
              }),
            ]).finally(() => clearTimeout(timer));
            if (completed) return completed;
            throw new PendingMutationError(operationId);
          }
          await mutationGate.runExclusive(() =>
            retireMatchingStaleSourceOperation(database, claim),
          );
          let outcome = await engine.operationOutcome(operationId);
          if (!outcome) {
            const target = await offlineApi.readFile(destinationPath);
            if (target.kind !== "text" || target.content === undefined) {
              throw new Error("stale_recovery_target_not_text");
            }
            await engine.enqueue({
              operationId,
              path: destinationPath,
              baseRevision: target.revision,
              content,
              authoredAt: claim.payload.authoredAt,
              frontmatterSource: claim.payload.frontmatterSource,
              confirmationRequired: true,
            });
            outcome = { status: "pending", operationId };
          }
          const saved =
            outcome.status === "saved"
              ? outcome
              : requireSavedOutcome(
                  outcome.status === "conflict"
                    ? outcome
                    : await engine.synchronizeOperation(operationId),
                );
          await mutationGate.runExclusive(() =>
            consumeMutationClaim(database, claim, {
              relatedOperationId: operationId,
              retirePendingOperation: true,
            }),
          );
          await refreshStaleRecoveries();
          return {
            path: saved.path,
            content,
            frontmatterSource: saved.frontmatterSource,
            revision: saved.revision,
          };
        },
        discardDeletedConflict: async (operationId) => {
          await queue.flush();
          return engine.discardDeletedConflict(operationId);
        },
        restoreDeletedConflict: async (
          operationId,
          destinationPath,
          content,
        ) => {
          await queue.flush();
          return engine.restoreDeletedConflict(
            operationId,
            destinationPath,
            content,
          );
        },
        resolveConflict: async (operationId, choice, selectedContent) => {
          await queue.flush();
          const conflict = engine.state.conflicts.find(
            (candidate) => candidate.operationId === operationId,
          );
          if (!conflict) throw new Error("conflict_not_found");
          const replacement = await engine.resolveConflict(
            operationId,
            choice,
            selectedContent,
          );
          if (choice === "local") {
            const saved = replacement
              ? await engine.synchronizeOperation(replacement.operationId)
              : undefined;
            if (
              saved?.status === "conflict" ||
              (replacement &&
                engine.state.conflicts.some(
                  (candidate) =>
                    candidate.operationId === replacement.operationId,
                ))
            ) {
              throw { status: 409 };
            }
            if (saved?.status === "saved") {
              let value = saved.content;
              if (value === undefined) {
                const content = await vault.read(saved.path);
                if (content === undefined)
                  throw new Error("canonical_content_unavailable");
                if (
                  saved.contentDigest === undefined ||
                  (await sha256Digest(content)) !== saved.contentDigest
                )
                  throw new Error("canonical_content_unverified");
                value = decoder.decode(content);
              }
              await engine.retireOperationOutcome(saved.operationId);
              return {
                value,
                revision: saved.revision,
                frontmatterSource: saved.frontmatterSource,
              };
            }
          }
          const replica = await database.get("replica", conflict.path);
          const pending = replacement
            ? await database.get("pendingOperations", replacement.operationId)
            : undefined;
          return {
            value:
              choice === "local"
                ? (replacement?.content ?? conflict.localValue)
                : conflict.serverValue,
            frontmatterSource: pending
              ? pending.frontmatterSource
              : replica?.frontmatterSource,
            revision:
              pending?.baseRevision ??
              replica?.revision ??
              conflict.serverRevision,
            ...(pending
              ? {
                  queuedOperationId: pending.operationId,
                  authoredAt: pending.authoredAt,
                }
              : {}),
          };
        },
      });
      const online = navigator.onLine !== false;
      await synchronize(
        online && (await staleMutationRecoveries(database)).length === 0,
        online,
      ).catch(() => undefined);
    })();
    void initializing.catch((error) => {
      if (active) {
        setInitializationError(
          error instanceof ContentReaderUpdateRequired
            ? "reader"
            : error instanceof DatabaseUpgradeBlockedError ||
                error instanceof DatabaseMigrationRequiredError
              ? "blocked"
              : error instanceof DOMException &&
                  error.name === "QuotaExceededError"
                ? "storage_full"
                : "other",
        );
      }
      void close();
    });
    return () => {
      void close();
    };
  }, [api, openDatabase, prepareDatabase, initialization, eraseLocalData]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    let active = true;
    const serviceWorker = navigator.serviceWorker;
    let previousController = serviceWorker.controller;
    const observeController = () => {
      const controller = serviceWorker.controller;
      if (
        previousController &&
        controller &&
        controller !== previousController
      ) {
        activatedUpdate.current = true;
        setUpdateAvailable(true);
      }
      previousController = controller;
      if (controller) {
        // The worker only reads device data, so editing goes on during the
        // check. Freezing it would drop keys and the caret on a first visit.
        void hasCompatibleContentReader(serviceWorker).then((compatible) => {
          if (active && controller === serviceWorker.controller)
            setReaderIncompatible(!compatible);
        });
      }
    };
    serviceWorker.addEventListener("controllerchange", observeController);
    let cleanup: (() => void) | undefined;
    void serviceWorker
      .register("/sw.js")
      .then((next) => {
        if (!active) return;
        setRegistration(next);
        const offerInstalledUpdate = (candidate: ServiceWorker | null) => {
          const current = serviceWorker.controller ?? next.active;
          if (candidate && current && candidate !== current)
            setUpdateAvailable(true);
        };
        offerInstalledUpdate(next.waiting);
        let worker: ServiceWorker | null = null;
        const onStateChange = () => {
          if (worker?.state === "installed") offerInstalledUpdate(worker);
        };
        const observeInstalling = () => {
          worker?.removeEventListener("statechange", onStateChange);
          worker = next.installing;
          worker?.addEventListener("statechange", onStateChange);
          onStateChange();
        };
        let checking = false;
        const checkForUpdate = async () => {
          if (
            checking ||
            next.installing ||
            next.waiting ||
            !navigator.onLine ||
            document.visibilityState === "hidden"
          )
            return;
          checking = true;
          try {
            await next.update();
          } catch {
            // Retry at the next check when the server becomes reachable.
          } finally {
            checking = false;
          }
        };
        next.addEventListener("updatefound", observeInstalling);
        observeInstalling();
        window.addEventListener("focus", checkForUpdate);
        window.addEventListener("online", checkForUpdate);
        document.addEventListener("visibilitychange", checkForUpdate);
        // Check once a minute while visible so an open editor discovers deployments.
        const interval = window.setInterval(checkForUpdate, 60_000);
        cleanup = () => {
          window.clearInterval(interval);
          window.removeEventListener("focus", checkForUpdate);
          window.removeEventListener("online", checkForUpdate);
          document.removeEventListener("visibilitychange", checkForUpdate);
          next.removeEventListener("updatefound", observeInstalling);
          worker?.removeEventListener("statechange", onStateChange);
        };
        void checkForUpdate();
      })
      .catch(() => {
        // The editor remains usable when registration is unavailable offline.
      });
    return () => {
      active = false;
      serviceWorker.removeEventListener("controllerchange", observeController);
      cleanup?.();
    };
  }, []);

  const reloadPage = useCallback(
    async (save: () => void): Promise<ReloadFailure | null> => {
      if (updateBusy.current || !services) return "busy";
      updateBusy.current = true;
      // The editor is read-only until the page reloads.
      flushSync(() => setApplyingUpdate(true));
      const failure = await (async () => {
        for (const check of reloadChecks.current) if (check()) return "busy";
        if (!(await canReloadPage())) return "offline";
        try {
          await services.prepareForReload();
        } catch {
          return "drafts";
        }
        try {
          save();
        } catch {
          return "setting";
        }
        globalThis.location.reload();
        return null;
      })();
      if (failure) {
        updateBusy.current = false;
        setApplyingUpdate(false);
      }
      return failure;
    },
    [services],
  );

  const value = useMemo(() => {
    if (!services || !syncState) return null;
    return {
      ...services,
      state: syncState,
      replicaVersion: (syncState.replicaVersion ?? 0) + cacheVersion,
      draftStatus,
      staleRecoveries,
      synchronizing,
      updating: applyingUpdate || readerIncompatible,
      reloadPage,
    };
  }, [
    reloadPage,
    readerIncompatible,
    services,
    syncState,
    cacheVersion,
    draftStatus,
    staleRecoveries,
    synchronizing,
    applyingUpdate,
  ]);
  const hasPendingWork = Boolean(
    value &&
      (value.state.pendingCount > 0 ||
        value.state.status === "quota_error" ||
        value.draftStatus === "draft_saving" ||
        value.draftStatus === "draft_error" ||
        value.draftStatus === "stale_path_error" ||
        value.draftStatus === "quota_error" ||
        value.staleRecoveries.length > 0),
  );
  const applyUpdate = async () => {
    const repairingReader =
      initializationError === "reader" || readerIncompatible;
    if (updateBusy.current || (!services && !repairingReader)) return;
    cancelUpdate.current();
    let cancelled = false;
    cancelUpdate.current = () => {
      cancelled = true;
    };
    updateBusy.current = true;
    flushSync(() => {
      setApplyingUpdate(true);
      setUpdateError(null);
    });
    const fail = (message: string) => {
      if (cancelled) return;
      cancelUpdate.current();
      updateBusy.current = false;
      setApplyingUpdate(false);
      setUpdateError(message);
    };
    const prepare = async () => {
      try {
        for (const check of reloadChecks.current) {
          const reason = check();
          if (reason) {
            fail(reason);
            return false;
          }
        }
        await services?.prepareForReload();
      } catch {
        fail(messages.sync.updateSaveFailed);
        return false;
      }
      return !cancelled;
    };
    const reload = async (prepareAgain = false) => {
      if (cancelled) return;
      try {
        if (!(await hasCompatibleContentReader(navigator.serviceWorker))) {
          if (!cancelled) setReaderIncompatible(true);
          fail(messages.sync.updateFailed);
          return;
        }
        if (cancelled || (prepareAgain && !(await prepare()))) return;
        globalThis.location.reload();
      } catch {
        fail(messages.sync.updateFailed);
      }
    };
    if (!(await prepare())) return;
    let worker = registration?.waiting;
    if (repairingReader) {
      const selectionTimer = window.setTimeout(
        () => fail(messages.sync.updateFailed),
        30_000,
      );
      cancelUpdate.current = () => {
        cancelled = true;
        window.clearTimeout(selectionTimer);
      };
      try {
        const container = navigator.serviceWorker;
        const initialController = container.controller;
        if (await hasCompatibleContentReader(container)) {
          reload();
          return;
        }
        const installed =
          registration ??
          (await container.getRegistration()) ??
          (await container.register("/sw.js"));
        worker = await compatibleWaitingWorker(installed);
        if (cancelled) return;
        if (
          container.controller !== initialController &&
          (await hasCompatibleContentReader(container))
        ) {
          reload();
          return;
        }
      } catch {
        fail(messages.sync.updateFailed);
        return;
      } finally {
        window.clearTimeout(selectionTimer);
      }
    } else if (activatedUpdate.current) {
      reload();
      return;
    }
    if (cancelled) return;
    if (!worker) {
      fail(messages.sync.updateUnavailable);
      return;
    }
    const changed = async () => {
      clearActivation();
      activatedUpdate.current = true;
      await reload(true);
    };
    const stateChanged = () => {
      if (worker.state === "redundant") fail(messages.sync.updateFailed);
    };
    const timer = window.setTimeout(
      () => fail(messages.sync.updateFailed),
      30_000,
    );
    const clearActivation = () => {
      window.clearTimeout(timer);
      navigator.serviceWorker.removeEventListener("controllerchange", changed);
      worker.removeEventListener("statechange", stateChanged);
    };
    cancelUpdate.current = () => {
      cancelled = true;
      clearActivation();
    };
    navigator.serviceWorker.addEventListener("controllerchange", changed, {
      once: true,
    });
    worker.addEventListener("statechange", stateChanged);
    try {
      worker.postMessage({ type: "SKIP_WAITING" });
    } catch {
      fail(messages.sync.updateFailed);
    }
  };

  if (erasureState) {
    return (
      <main className="startup-message">
        {erasureState === "erased" ? (
          <>
            <h1>{messages.sync.erased}</h1>
            <p>{messages.sync.erasedHelp}</p>
            {resumeError ? <p role="alert">{resumeError}</p> : null}
            <button type="button" onClick={() => void resumeSync()}>
              {messages.sync.resume}
            </button>
          </>
        ) : erasureState === "stopping" ? (
          <p role="status">{messages.sync.preparingErase}</p>
        ) : (
          <>
            <p role="alert">
              {erasureState === "blocked"
                ? messages.sync.eraseBlocked
                : messages.sync.eraseFailed}
            </p>
            <button type="button" onClick={() => void eraseLocalData()}>
              {messages.sync.retryErase}
            </button>
          </>
        )}
      </main>
    );
  }
  const issue = readerIncompatible ? "reader" : initializationError;
  const retryView = issue && (
    <div className="startup-message" role="alert">
      <p>
        {
          {
            reader: messages.sync.contentReaderUpdate,
            blocked: messages.sync.initializationBlocked,
            storage_full: messages.sync.initializationStorageFull,
            other: messages.sync.initializationFailed,
          }[issue]
        }
      </p>
      {issue === "reader" && updateError ? <p>{updateError}</p> : null}
      <button
        type="button"
        disabled={applyingUpdate}
        onClick={() => {
          if (issue === "reader") void applyUpdate();
          else setInitialization({ afterBlocked: issue === "blocked" });
        }}
      >
        {messages.sync.retry}
      </button>
    </div>
  );
  if (initializationError) return retryView;
  if (!value)
    return (
      <p className="startup-message" role="status">
        {messages.sync.initializing}
      </p>
    );
  return (
    <SyncContext.Provider value={value}>
      {retryView || (
        <UpdateBanner
          applying={applyingUpdate}
          error={updateError}
          hasPendingWork={hasPendingWork}
          onApply={() => void applyUpdate()}
          updateAvailable={updateAvailable}
        />
      )}
      <div
        inert={applyingUpdate || readerIncompatible || undefined}
        style={{ display: "contents" }}
      >
        {children}
      </div>
    </SyncContext.Provider>
  );
}

export function useSyncServices(): SyncServices | null {
  return useContext(SyncContext);
}
