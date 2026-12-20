import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { isMap, parseDocument } from "yaml";
import {
  type CopySnapshotEntry,
  DIRECTORY_CONTENT_REVISION_PREFIX,
  serializeDirectoryContent,
} from "../../../../shared/directory-content";
import {
  applyManagedTimestamps,
  duplicateMarkdown,
  migrateManagedTimestampsToJst,
  normalizeNewlines,
  splitFrontmatter,
  timestampFrontmatterSource,
} from "../../../../shared/frontmatter";
import {
  decodeEditableText,
  encodeEditableText,
  type TextFormat,
} from "../../../../shared/text-codec";
import { mergeText } from "../../../../shared/text-merge";
import { hasControlCharacter } from "../../../../shared/vault-path";
import { VaultError } from "../domain/errors";
import {
  assertWriteRootsSeparated,
  resolveExistingVaultPath,
  resolveVaultEntryPath,
  resolveWriteSafePath,
  resolveWriteSafeRoot,
  validateVaultPath,
} from "../domain/path-policy";
import { readSymlinkEntry } from "../domain/symlink-entry";
import type {
  Ledger,
  OperationKind,
  RevisionRecord,
  StoredOperation,
} from "../storage/ledger";
import { RevisionStore, type StagedUpload } from "../storage/revision-store";
import type { ReferenceSource } from "../vault/asset-references";
import {
  type DocumentLink,
  exceedsMarkdownLinkDelimiterLimit,
  indexDocumentLinks,
  standardTarget,
  wikiBasenameIndex,
  wikiTarget,
} from "../vault/document-references";
import {
  type DocumentLinkMovePlan,
  type DocumentLinkMovesPlan,
  type LinkMove,
  type LinkRewrite,
  planDocumentLinkMove,
  planDocumentLinkMoves,
  UnsafeWikiTargetError,
} from "../vault/link-maintenance";
import { isMarkdownPath } from "../vault/markdown-path";
import {
  isExcludedVaultEntry as isExplorerExcludedName,
  type VaultEntry,
  VaultReader,
} from "../vault/vault-reader";
import { isReferenceSourcePath } from "../vault/vault-scanner";
import {
  AtomicPathChangedError,
  AtomicWriteCommittedError,
  CopyEntryError,
  copyEntryDurable,
  type DirectoryTreeSnapshotEntry,
  directoryTreeRevision,
  directoryTreeSnapshot,
  hashOpenFile,
  isWriteRefused,
  RenameRefusedError,
  removeStagedEntry,
  renameNoReplaceAndSync,
  syncDirectory,
  trashDirectoryRevision,
  writeAtomicFile,
} from "./atomic-file";
import { parseStoredBatchDuplicate } from "./batch-duplicate-operation";
import {
  type LinkRepairReferences,
  parseStoredBatchSave,
  type StoredBatchSave,
} from "./batch-save-operation";
import { parseStoredBatchUpload } from "./batch-upload-operation";
import {
  completedBatchMoveRevisions,
  parseStagedLinkMove,
  parseStagedUndoMove,
  parseStoredBatchMove,
  parseStoredBatchUndo,
  type StagedLinkUpdate,
  type StoredBatchUndo,
} from "./move-operation";
import { operationToken } from "./operation-token";
import { recoverPendingChanges } from "./recovery";
import { parseStoredBatchTrash } from "./trash-operation";

export type ChangeErrorCode =
  | "batch_duplicate_partial"
  | "batch_move_partial"
  | "batch_upload_partial"
  | "batch_trash_partial"
  | "batch_undo_partial"
  | "destination_exists"
  | "file_too_large"
  | "confirmation_expired"
  | "confirmation_invalid"
  | "confirmation_required"
  | "confirmation_stale"
  | "invalid_frontmatter"
  | "timestamp_repair_not_needed"
  | "invalid_operation_id"
  | "invalid_vault_path"
  | "operation_id_conflict"
  | "operation_pending"
  | "operation_not_undoable"
  | "revision_conflict"
  | "revision_not_found"
  | "revision_content_unavailable"
  | "reference_analysis_incomplete"
  | "symlink_unsupported"
  | "unsupported_encoding"
  | "unsupported_entry_type"
  | "unsupported_file_type"
  | "vault_path_not_found"
  | "vault_unavailable";

export class ChangeError extends Error {
  constructor(
    readonly code: ChangeErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "ChangeError";
  }
}

type AuditInput = {
  operationId: string;
  actor: string;
  client: string;
};

export type SaveTextInput = AuditInput & {
  authoredAt?: string;
  path: string;
  baseRevision: string;
  content: string;
  autoMerge?: boolean;
  frontmatterSource?: string;
};

export type BatchSaveTextInput = AuditInput & {
  authoredAt?: string;
  items: Array<{ path: string; baseRevision: string; content: string }>;
  confirmationId?: string;
};

export type LinkRepairCandidates = {
  targets: Array<{
    oldPath: string;
    references: DocumentLink[];
    candidates: Array<{
      path: string;
      revision: string;
      evidence:
        | "latest_retained_revision"
        | "older_retained_revision"
        | "shared_retained_revision";
    }>;
  }>;
};
export type LinkRepairPreviewInput = {
  actor: string;
  client: string;
  moves: LinkMove[];
};
export type LinkRepairInput = AuditInput & { confirmationId: string };
export type LinkRepairPreview = {
  confirmationId: string;
  expiresAt: string;
  moves: LinkMove[];
  totalOccurrences: number;
  files: Array<{
    path: string;
    revision: string;
    before: string;
    after: string;
    beforeSize: number;
    afterSize: number;
    rewrites: LinkRewrite[];
  }>;
};

export type TimestampRepairPreviewInput = {
  actor: string;
  client: string;
  path: string;
  baseRevision: string;
};

export type TimestampRepairInput = TimestampRepairPreviewInput &
  AuditInput & {
    confirmationId: string;
  };

export type TimestampRepairPreview = {
  path: string;
  baseRevision: string;
  confirmationId: string;
  expiresAt: string;
  content: string;
  estimates: Array<{
    field: "created_at" | "updated_at";
    value: string;
    source:
      | "filesystem_birthtime"
      | "earliest_retained_observation"
      | "filesystem_mtime";
  }>;
};

export type RestoreRevisionInput = AuditInput & {
  path: string;
  revision: string;
  baseRevision: string;
};

export type CreateFileInput = AuditInput & {
  authoredAt?: string;
  path: string;
  content?: string;
  frontmatterSource?: string;
};

export type UploadFileInput = AuditInput & {
  path: string;
  content: Uint8Array;
  deduplicate?: boolean;
  exactPath?: boolean;
};

export type BatchUploadItem = {
  path: string;
  content: Uint8Array;
};

export type BatchUploadInput = AuditInput & {
  items: BatchUploadItem[];
  exactPath?: boolean;
};

export type CreateDirectoryInput = AuditInput & { path: string };

export type MoveEntryInput = AuditInput & {
  sourcePath: string;
  destinationPath: string;
  baseRevision?: string;
  confirmationId?: string;
};

export type MovePreviewInput = Omit<
  MoveEntryInput,
  "operationId" | "confirmationId"
> & {
  referenceRevisions?: Record<string, string>;
  autoUpdateLinks?: boolean;
};

export type MovePreview = {
  confirmationId: string;
  expiresAt: string;
  sourcePath: string;
  destinationPath: string;
  files: Array<{
    path: string;
    movedPath: string;
    rewrites: LinkRewrite[];
  }>;
  totalOccurrences: number;
};

export type BatchMoveItem = {
  sourcePath: string;
  destinationPath: string;
  baseRevision?: string;
};

export type BatchMoveInput = AuditInput & {
  moves: BatchMoveItem[];
  confirmationId?: string;
};

export type BatchMovePreviewInput = Omit<
  BatchMoveInput,
  "operationId" | "confirmationId"
> &
  Pick<MovePreviewInput, "referenceRevisions" | "autoUpdateLinks">;

export type BatchMovePreview = {
  confirmationId: string;
  expiresAt: string;
  moves: BatchMoveItem[];
  files: Array<{
    path: string;
    movedPath: string;
    rewrites: LinkRewrite[];
  }>;
  totalOccurrences: number;
};

export type DuplicateEntryInput = AuditInput & {
  authoredAt?: string;
  sourcePath: string;
  destinationPath: string;
  snapshot?: readonly CopySnapshotEntry[];
};

export type BatchDuplicateItem = {
  sourcePath: string;
  destinationPath: string;
  snapshot?: readonly CopySnapshotEntry[];
};

export type BatchDuplicateInput = AuditInput & {
  authoredAt?: string;
  items: BatchDuplicateItem[];
  confirmationId?: string;
};

export type TrashEntryInput = AuditInput & {
  path: string;
  baseRevision?: string;
};

export type BatchTrashItem = {
  path: string;
  baseRevision?: string;
};

export type BatchTrashInput = AuditInput & {
  items: BatchTrashItem[];
  confirmationId?: string;
};

export type RestoreTrashInput = AuditInput & {
  trashId: string;
  baseRevision: string;
  destinationPath?: string;
};

export type PurgeTrashInput = AuditInput & {
  trashId: string;
  baseRevision: string;
};

export type TrashItem = {
  trashId: string;
  originalPath?: string;
  trashedAt?: string;
  type: "file" | "directory" | "symlink" | "unsupported";
  size?: number;
  revision?: string;
};

export type UndoOperationInput = AuditInput & { targetOperationId: string };

type MutationRequest =
  | { kind: "save"; input: SaveTextInput }
  | { kind: "batch_save"; input: BatchSaveTextInput }
  | { kind: "link_repair"; input: LinkRepairInput }
  | { kind: "discard_conflict"; input: AuditInput & { confirmationId: string } }
  | { kind: "timestamp_repair"; input: TimestampRepairInput }
  | {
      kind: "timestamp_migration";
      input: AuditInput & { path: string; baseRevision: string };
    }
  | { kind: "restore_revision"; input: RestoreRevisionInput }
  | { kind: "create_file"; input: CreateFileInput }
  | { kind: "upload"; input: UploadFileInput }
  | { kind: "batch_upload"; input: BatchUploadInput }
  | { kind: "create_directory"; input: CreateDirectoryInput }
  | { kind: "move"; input: MoveEntryInput }
  | { kind: "batch_move"; input: BatchMoveInput }
  | { kind: "undo"; input: UndoOperationInput }
  | { kind: "duplicate"; input: DuplicateEntryInput }
  | { kind: "batch_duplicate"; input: BatchDuplicateInput }
  | { kind: "trash"; input: TrashEntryInput }
  | { kind: "batch_trash"; input: BatchTrashInput }
  | { kind: "restore"; input: RestoreTrashInput }
  | { kind: "purge"; input: PurgeTrashInput };

export type ChangeResult = Record<string, unknown> & {
  operationId: string;
  kind: OperationKind;
  path: string;
  replayed: boolean;
  warnings: string[];
  revision?: string;
  updatedAt?: string;
  content?: string;
  frontmatterSource?: string;
  destinationPath?: string;
  merged?: boolean;
  originalPath?: string;
  trashId?: string;
  updatedLinkFiles?: number;
  updatedLinkOccurrences?: number;
  updatedLinks?: Array<{ path: string; revision: string }>;
  undoneOperationId?: string;
  movedEntries?: BatchMoveItem[];
  trashedEntries?: Array<{
    trashId: string;
    originalPath: string;
    revision: string;
  }>;
  uploadedEntries?: Array<{ path: string; revision: string }>;
  duplicatedEntries?: Array<Omit<BatchDuplicateItem, "snapshot">>;
  savedEntries?: Array<{ path: string; revision: string }>;
  discardedOperationIds?: string[];
};

type PreparedLinkRewrite = DocumentLinkMovePlan["files"][number] & {
  frontmatterSource?: string;
  revision: string;
  format: TextFormat;
  timestampEstimate?: TimestampRepairPreview["estimates"][number];
};

type PreparedMovePlan = {
  fingerprint: string;
  linkPlanInputs?: string;
  sourceRevision?: string;
  linkPlan: DocumentLinkMovePlan;
  files: PreparedLinkRewrite[];
  entrySnapshot: Array<readonly ["directory" | "file" | "symlink", string]>;
  markdownSnapshot: Array<readonly [string, string]>;
};

type PreparedBatchMovePlan = {
  fingerprint: string;
  linkPlanInputs?: string;
  moves: BatchMoveItem[];
  sourceRevisions: Array<readonly [string, string]>;
  sourceTreeEntries: Array<DirectoryTreeSnapshotEntry[] | null>;
  linkPlan: DocumentLinkMovesPlan;
  files: PreparedLinkRewrite[];
  entrySnapshot: Array<readonly ["directory" | "file" | "symlink", string]>;
  markdownSnapshot: Array<readonly [string, string]>;
};

type WrittenLinkUpdate = StagedLinkUpdate & {
  absolute: string;
};

type MoveConfirmation = {
  preparedLinks: Pick<PreparedMovePlan, "linkPlan" | "linkPlanInputs">;
  actor: string;
  client: string;
  sourcePath: string;
  destinationPath: string;
  fingerprint: string;
  expiresAtMs: number;
};

type BatchMoveConfirmation = {
  preparedLinks: Pick<PreparedBatchMovePlan, "linkPlan" | "linkPlanInputs">;
  actor: string;
  client: string;
  moves: BatchMoveItem[];
  fingerprint: string;
  expiresAtMs: number;
};

export type ChangeCoordinatorOptions = {
  vaultRoot: string;
  stateRoot: string;
  ledger: Ledger;
  now?: () => Date;
  mutationBarrier?: () => Promise<void>;
  /** Runs after each mutation, whether or not it succeeded. */
  onMutation?: () => void;
  createDirectoryCommitBarrier?: () => Promise<void>;
  writeFileTempSyncedBarrier?: () => Promise<void>;
  writeFileDestinationReplacedBarrier?: () => Promise<void>;
  uploadCommitBarrier?: () => Promise<void>;
  batchUploadChildCompletedBarrier?: (index: number) => Promise<void>;
  batchDuplicateChildCompletedBarrier?: (index: number) => Promise<void>;
  moveCommitBarrier?: () => Promise<void>;
  moveSourceCommitBarrier?: () => Promise<void>;
  moveAfterCommitBarrier?: () => Promise<void>;
  moveLinksStagedBarrier?: () => Promise<void>;
  moveLinkWriteBarrier?: (index: number) => Promise<void>;
  moveSnapshotValidationBarrier?: () => Promise<void>;
  batchMoveChildrenCompletedBarrier?: () => Promise<void>;
  batchUndoChildCompletedBarrier?: (index: number) => Promise<void>;
  batchTrashChildCompletedBarrier?: (index: number) => Promise<void>;
  linkDestinationReplacedBarrier?: (
    kind: "move" | "undo",
    index: number,
    recovery: boolean,
  ) => Promise<void>;
  recoveryLinkWriteBarrier?: (
    kind: "move" | "undo",
    index: number,
  ) => Promise<void>;
  trashCommitBarrier?: () => Promise<void>;
  trashCopyReadyBarrier?: () => Promise<void>;
  forceTrashCopyFallback?: boolean;
  forceRestoreCopyFallback?: boolean;
  duplicateFileReadBarrier?: () => Promise<void>;
  duplicateCommitBarrier?: () => Promise<void>;
  duplicateDestinationOwnedBarrier?: () => Promise<void>;
};

export function assertStateRootOutsideVault(
  vaultRoot: string,
  stateRoot: string,
): void {
  const containment = relative(resolve(vaultRoot), resolve(stateRoot));
  if (
    containment === "" ||
    (!isAbsolute(containment) &&
      containment !== ".." &&
      !containment.startsWith(`..${sep}`))
  ) {
    throw new Error("state_root_inside_vault");
  }
}

export async function assertStateRootOutsideVaultCanonical(
  vaultRoot: string,
  stateRoot: string,
): Promise<void> {
  assertStateRootOutsideVault(vaultRoot, stateRoot);
  await assertWriteRootsSeparated(vaultRoot, stateRoot);
}

const reservedCharacters = /[<>:"|?*]/;
const deviceBasename = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function hashFile(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return await hashOpenFile(handle);
  } finally {
    await handle.close();
  }
}

async function hashFileOrSymlink(path: string): Promise<string> {
  return (await lstat(path)).isSymbolicLink()
    ? (await readSymlinkEntry(path)).revision
    : hashFile(path);
}

const EMPTY_DIRECTORY_TREE_REVISION = createHash("sha256")
  .update("[]")
  .digest("hex");

function requestFingerprint(
  request: MutationRequest,
  uploadContentRevision: (bytes: Uint8Array) => string = hashBytes,
): string {
  const { kind, input } = request;
  const fields: Array<readonly [string, string, string | boolean | null]> = [
    ["kind", "string", kind],
    ["operationId", "string", input.operationId],
    ["actor", "string", input.actor],
    ["client", "string", input.client],
  ];
  if ("authoredAt" in input && input.authoredAt !== undefined)
    fields.push(["authoredAt", "string", input.authoredAt]);
  switch (kind) {
    case "timestamp_migration":
      fields.push(
        ["path", "string", input.path],
        ["baseRevision", "string", input.baseRevision],
      );
      break;
    case "timestamp_repair":
      fields.push(
        ["path", "string", input.path],
        ["baseRevision", "string", input.baseRevision],
        ["confirmationId", "string", input.confirmationId],
      );
      break;
    case "restore_revision":
      fields.push(
        ["path", "string", input.path],
        ["revision", "string", input.revision],
        ["baseRevision", "string", input.baseRevision],
      );
      break;
    case "save":
      fields.push(
        ["path", "string", input.path],
        ["baseRevision", "string", input.baseRevision],
        ["content", "string", input.content],
      );
      if (input.autoMerge === true) fields.push(["autoMerge", "boolean", true]);
      if (input.frontmatterSource !== undefined)
        fields.push(["frontmatterSource", "string", input.frontmatterSource]);
      break;
    case "batch_save":
      fields.push([
        "items",
        "string",
        JSON.stringify(
          input.items.map((item) => [
            item.path,
            item.baseRevision,
            hashBytes(new TextEncoder().encode(item.content)),
          ]),
        ),
      ]);
      if (input.confirmationId)
        fields.push(["confirmationId", "string", input.confirmationId]);
      break;
    case "discard_conflict":
    case "link_repair":
      fields.push(["confirmationId", "string", input.confirmationId]);
      break;
    case "create_file":
      fields.push(
        ["path", "string", input.path],
        ["content", "string|null", input.content ?? null],
      );
      if (input.frontmatterSource !== undefined)
        fields.push(["frontmatterSource", "string", input.frontmatterSource]);
      break;
    case "upload":
      fields.push(
        ["path", "string", input.path],
        ["contentSha256", "string", uploadContentRevision(input.content)],
        ["deduplicate", "boolean", input.deduplicate !== false],
      );
      if (input.exactPath === true) fields.push(["exactPath", "boolean", true]);
      break;
    case "batch_upload":
      fields.push([
        "items",
        "string",
        JSON.stringify(
          input.items.map((item) => [
            item.path,
            uploadContentRevision(item.content),
          ]),
        ),
      ]);
      if (input.exactPath === true) fields.push(["exactPath", "boolean", true]);
      break;
    case "create_directory":
      fields.push(["path", "string", input.path]);
      break;
    case "move":
      fields.push(
        ["sourcePath", "string", input.sourcePath],
        ["destinationPath", "string", input.destinationPath],
        ["baseRevision", "string|null", input.baseRevision ?? null],
        ["confirmationId", "string|null", input.confirmationId ?? null],
      );
      break;
    case "batch_move":
      fields.push(
        ["moves", "string", JSON.stringify(input.moves)],
        ["confirmationId", "string|null", input.confirmationId ?? null],
      );
      break;
    case "undo":
      fields.push(["targetOperationId", "string", input.targetOperationId]);
      break;
    case "duplicate":
      fields.push(
        ["sourcePath", "string", input.sourcePath],
        ["destinationPath", "string", input.destinationPath],
      );
      if (input.snapshot)
        fields.push(["snapshot", "string", JSON.stringify(input.snapshot)]);
      break;
    case "batch_duplicate":
      fields.push(["items", "string", JSON.stringify(input.items)]);
      if (input.confirmationId)
        fields.push(["confirmationId", "string", input.confirmationId]);
      break;
    case "trash":
      fields.push(
        ["path", "string", input.path],
        ["baseRevision", "string|null", input.baseRevision ?? null],
      );
      break;
    case "batch_trash":
      fields.push(["items", "string", JSON.stringify(input.items)]);
      break;
    case "restore":
      fields.push(
        ["trashId", "string", input.trashId],
        ["baseRevision", "string", input.baseRevision],
        ["destinationPath", "string|null", input.destinationPath ?? null],
      );
      break;
    case "purge":
      fields.push(
        ["trashId", "string", input.trashId],
        ["baseRevision", "string", input.baseRevision],
      );
      break;
  }
  return createHash("sha256")
    .update(JSON.stringify(["slate-mutation-request-v1", ...fields]))
    .digest("hex");
}

function activeTrashOperation(
  operations: readonly StoredOperation[],
  trashId: string,
): StoredOperation | undefined {
  const trashPath = `trash/${trashId}`;
  if (
    operations.some(
      (operation) =>
        (operation.kind === "restore" || operation.kind === "purge") &&
        operation.state === "completed" &&
        operation.trashPath === trashPath,
    )
  ) {
    return undefined;
  }
  return [...operations]
    .reverse()
    .find(
      (operation) =>
        operation.kind === "trash" &&
        operation.state === "completed" &&
        operation.trashPath === trashPath,
    );
}

function pathChanged(error: unknown): boolean {
  return (
    error instanceof AtomicPathChangedError ||
    ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "")
  );
}

async function existsAfterPathChange(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (pathChanged(error)) return false;
    throw error;
  }
}

function toChangeError(error: unknown): never {
  if (error instanceof ChangeError) throw error;
  if (error instanceof VaultError) throw new ChangeError(error.code);
  if (error instanceof CopyEntryError) throw new ChangeError(error.code);
  if (error instanceof AtomicPathChangedError) {
    throw new ChangeError("revision_conflict");
  }
  throw error;
}

export function validateMutationPath(path: string): string {
  let safePath: string;
  try {
    safePath = validateVaultPath(path);
  } catch (error) {
    return toChangeError(error);
  }
  for (const segment of safePath.split("/")) {
    if (
      reservedCharacters.test(segment) ||
      hasControlCharacter(segment) ||
      /[. ]$/.test(segment) ||
      deviceBasename.test(segment)
    ) {
      throw new ChangeError("invalid_vault_path");
    }
  }
  return safePath;
}

function validateCopySnapshot(snapshot: readonly CopySnapshotEntry[]): void {
  if (snapshot[0]?.path !== "") throw new ChangeError("invalid_vault_path");
  const entries = new Map(snapshot.map((entry) => [entry.path, entry]));
  const paths = new Set<string>();
  for (const entry of snapshot) {
    if (entry.path && validateMutationPath(entry.path) !== entry.path)
      throw new ChangeError("invalid_vault_path");
    const key = entry.path.normalize("NFC").toLocaleLowerCase("en-US");
    const parent = dirname(entry.path) === "." ? "" : dirname(entry.path);
    if (
      paths.has(key) ||
      (entry.path && entries.get(parent)?.kind !== "directory")
    )
      throw new ChangeError("invalid_vault_path");
    paths.add(key);
    if (entry.kind === "file") {
      if (
        entry.frontmatterSource !== undefined &&
        timestampFrontmatterSource(entry.frontmatterSource) !==
          entry.frontmatterSource
      )
        throw new ChangeError("invalid_frontmatter");
      const content = Buffer.from(entry.contentBase64, "base64");
      if (content.toString("base64") !== entry.contentBase64)
        throw new ChangeError("invalid_vault_path");
    } else if (entry.kind === "symlink") {
      const target =
        entry.targetBase64 !== undefined
          ? Buffer.from(entry.targetBase64, "base64")
          : Buffer.from(entry.target);
      if (
        !target.byteLength ||
        target.includes(0) ||
        target.toString("utf8") !== entry.target ||
        (entry.targetBase64 !== undefined &&
          target.toString("base64") !== entry.targetBase64)
      )
        throw new ChangeError("invalid_vault_path");
    }
  }
}

function assertOfflineMoveReferences(
  input: Pick<MovePreviewInput, "referenceRevisions" | "autoUpdateLinks">,
  autoUpdateLinks: boolean,
  revisions: Array<readonly [string, string]>,
): void {
  if (
    input.autoUpdateLinks !== undefined &&
    input.autoUpdateLinks !== autoUpdateLinks
  )
    throw new ChangeError("confirmation_stale");
  if (input.referenceRevisions !== undefined) {
    const byPath = (
      left: readonly [string, string],
      right: readonly [string, string],
    ) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0);
    if (
      JSON.stringify(Object.entries(input.referenceRevisions).sort(byPath)) !==
      JSON.stringify([...revisions].sort(byPath))
    )
      throw new ChangeError("confirmation_stale");
  }
}

function validateTrashId(trashId: string): string {
  if (
    !trashId ||
    trashId === "." ||
    trashId === ".." ||
    basename(trashId) !== trashId ||
    hasControlCharacter(trashId) ||
    trashId.startsWith(".slate-tmp-")
  ) {
    throw new ChangeError("invalid_vault_path");
  }
  return trashId;
}

/**
 * Whether a requested revision still describes the folder. Clients build the
 * content revision from the file list, which leaves out excluded names, so a
 * change to those alone is not a conflict.
 */
function matchesDirectoryRevision(
  requested: string,
  snapshot: { revision: string; entries: DirectoryTreeSnapshotEntry[] },
): boolean {
  if (requested === snapshot.revision) return true;
  const listed = snapshot.entries.filter(
    ([path]) => !path.split("/").some(isExplorerExcludedName),
  );
  const content = hashBytes(Buffer.from(serializeDirectoryContent(listed)));
  return (
    requested === `${DIRECTORY_CONTENT_REVISION_PREFIX}${content}` ||
    // A folder that looks empty is sent without the prefix.
    (listed.length === 0 && requested === content)
  );
}

function isStrictDescendant(path: string, ancestor: string): boolean {
  return path.startsWith(`${ancestor}/`);
}

function movedSnapshotPath(
  path: string,
  sourcePath: string,
  destinationPath: string,
): string {
  return path === sourcePath || isStrictDescendant(path, sourcePath)
    ? `${destinationPath}${path.slice(sourcePath.length)}`
    : path;
}

function relativePath(root: string, absolute: string): string {
  return relative(resolve(root), absolute).split(sep).join("/");
}

async function optionalStatus(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function saveMarkdown(
  requested: string,
  current: string,
  observedAt: Date,
  newline: "lf" | "crlf",
  estimatedCreatedAt?: string,
  authoredAt?: string,
  preserveIncompleteFrontmatter = false,
): { content: string; warning?: "invalid_frontmatter" } {
  return applyManagedTimestamps(
    requested,
    authoredAt ?? observedAt,
    newline,
    true,
    {
      createdAtSource: current,
      preserveIncompleteFrontmatter,
      fallbackCreatedAt: estimatedCreatedAt ?? observedAt.toISOString(),
    },
  );
}

export class ChangeCoordinator {
  readonly vaultRoot: string;
  readonly stateRoot: string;
  readonly ledger: Ledger;
  readonly revisionStore: RevisionStore;
  private readonly reader: VaultReader;
  private readonly now: () => Date;
  private recoveryWorker?: ChangeCoordinator;
  private needsRecovery = false;
  private recoveryAttempt?: Promise<void>;
  private readonly mutationBarrier?: () => Promise<void>;
  private readonly onMutation?: () => void;
  private readonly createDirectoryCommitBarrier?: () => Promise<void>;
  private readonly writeFileTempSyncedBarrier?: () => Promise<void>;
  private readonly writeFileDestinationReplacedBarrier?: () => Promise<void>;
  private readonly uploadCommitBarrier?: () => Promise<void>;
  private readonly batchUploadChildCompletedBarrier?: (
    index: number,
  ) => Promise<void>;
  private readonly batchDuplicateChildCompletedBarrier?: (
    index: number,
  ) => Promise<void>;
  private readonly moveCommitBarrier?: () => Promise<void>;
  private readonly moveSourceCommitBarrier?: () => Promise<void>;
  private readonly moveAfterCommitBarrier?: () => Promise<void>;
  private readonly moveLinksStagedBarrier?: () => Promise<void>;
  private readonly moveLinkWriteBarrier?: (index: number) => Promise<void>;
  private readonly moveSnapshotValidationBarrier?: () => Promise<void>;
  private readonly batchMoveChildrenCompletedBarrier?: () => Promise<void>;
  private readonly batchUndoChildCompletedBarrier?: (
    index: number,
  ) => Promise<void>;
  private readonly batchTrashChildCompletedBarrier?: (
    index: number,
  ) => Promise<void>;
  private readonly linkDestinationReplacedBarrier?: (
    kind: "move" | "undo",
    index: number,
    recovery: boolean,
  ) => Promise<void>;
  private readonly recoveryLinkWriteBarrier?: (
    kind: "move" | "undo",
    index: number,
  ) => Promise<void>;
  private readonly trashCommitBarrier?: () => Promise<void>;
  private readonly trashCopyReadyBarrier?: () => Promise<void>;
  private readonly forceTrashCopyFallback: boolean;
  private readonly forceRestoreCopyFallback: boolean;
  private readonly duplicateFileReadBarrier?: () => Promise<void>;
  private readonly duplicateCommitBarrier?: () => Promise<void>;
  private readonly duplicateDestinationOwnedBarrier?: () => Promise<void>;
  private readonly moveConfirmations = new Map<string, MoveConfirmation>();
  private readonly linkRepairConfirmations = new Map<
    string,
    {
      actor: string;
      client: string;
      expiresAtMs: number;
      files: PreparedLinkRewrite[];
      references: LinkRepairReferences;
      warnings: string[];
    }
  >();
  private readonly timestampRepairConfirmations = new Map<
    string,
    {
      input: TimestampRepairPreviewInput;
      preview: TimestampRepairPreview;
      format: TextFormat;
      metadata: string;
      expiresAtMs: number;
    }
  >();
  private readonly batchMoveConfirmations = new Map<
    string,
    BatchMoveConfirmation
  >();
  private mutationTail: Promise<void> = Promise.resolve();
  private readTail: Promise<void> = Promise.resolve();
  private readonly discardConfirmations = new Map<
    string,
    {
      actor: string;
      client: string;
      operationIds: string[];
      fingerprint: string;
      expiresAtMs: number;
    }
  >();
  private readonly trashConfirmations = new Map<
    string,
    {
      actor: string;
      client: string;
      items: BatchTrashItem[];
      expiresAtMs: number;
    }
  >();
  private readonly saveConfirmations = new Map<
    string,
    {
      actor: string;
      client: string;
      items: BatchSaveTextInput["items"];
      expiresAtMs: number;
      prepared: Awaited<ReturnType<ChangeCoordinator["prepareBatchSave"]>>;
    }
  >();
  private readonly duplicateConfirmations = new Map<
    string,
    {
      actor: string;
      client: string;
      items: BatchDuplicateItem[];
      expiresAtMs: number;
      revisions: string[];
    }
  >();

  constructor(options: ChangeCoordinatorOptions) {
    assertStateRootOutsideVault(options.vaultRoot, options.stateRoot);
    this.vaultRoot = resolve(options.vaultRoot);
    this.stateRoot = resolve(options.stateRoot);
    this.ledger = options.ledger;
    this.revisionStore = new RevisionStore(this.stateRoot);
    this.reader = new VaultReader(this.vaultRoot, () =>
      this.ledger.getTextReadSettings(),
    );
    this.now = options.now ?? (() => new Date());
    this.mutationBarrier = options.mutationBarrier;
    this.onMutation = options.onMutation;
    this.createDirectoryCommitBarrier = options.createDirectoryCommitBarrier;
    this.writeFileTempSyncedBarrier = options.writeFileTempSyncedBarrier;
    this.writeFileDestinationReplacedBarrier =
      options.writeFileDestinationReplacedBarrier;
    this.uploadCommitBarrier = options.uploadCommitBarrier;
    this.batchUploadChildCompletedBarrier =
      options.batchUploadChildCompletedBarrier;
    this.batchDuplicateChildCompletedBarrier =
      options.batchDuplicateChildCompletedBarrier;
    this.moveCommitBarrier = options.moveCommitBarrier;
    this.moveSourceCommitBarrier = options.moveSourceCommitBarrier;
    this.moveAfterCommitBarrier = options.moveAfterCommitBarrier;
    this.moveLinksStagedBarrier = options.moveLinksStagedBarrier;
    this.moveLinkWriteBarrier = options.moveLinkWriteBarrier;
    this.moveSnapshotValidationBarrier = options.moveSnapshotValidationBarrier;
    this.batchMoveChildrenCompletedBarrier =
      options.batchMoveChildrenCompletedBarrier;
    this.batchUndoChildCompletedBarrier =
      options.batchUndoChildCompletedBarrier;
    this.batchTrashChildCompletedBarrier =
      options.batchTrashChildCompletedBarrier;
    this.linkDestinationReplacedBarrier =
      options.linkDestinationReplacedBarrier;
    this.recoveryLinkWriteBarrier = options.recoveryLinkWriteBarrier;
    this.trashCommitBarrier = options.trashCommitBarrier;
    this.trashCopyReadyBarrier = options.trashCopyReadyBarrier;
    this.forceTrashCopyFallback = options.forceTrashCopyFallback ?? false;
    this.forceRestoreCopyFallback = options.forceRestoreCopyFallback ?? false;
    this.duplicateFileReadBarrier = options.duplicateFileReadBarrier;
    this.duplicateCommitBarrier = options.duplicateCommitBarrier;
    this.duplicateDestinationOwnedBarrier =
      options.duplicateDestinationOwnedBarrier;
  }

  async startRecovery(): Promise<void> {
    await recoverPendingChanges(this);
    // Recovery may run nested mutations. Its queue is isolated from the live queue it holds.
    this.recoveryWorker = new ChangeCoordinator({
      vaultRoot: this.vaultRoot,
      stateRoot: this.stateRoot,
      ledger: this.ledger,
    });
    this.needsRecovery = this.ledger.listPending().length > 0;
  }

  async saveText(input: SaveTextInput): Promise<ChangeResult> {
    await this.mutationBarrier?.();
    return this.runMutation(() => this.saveTextLocked(input));
  }

  readVault<T>(operation: () => Promise<T>): Promise<T> {
    if (this.needsRecovery) {
      this.recoveryAttempt ??= this.runExclusive(() =>
        this.resumePending(),
      ).finally(() => {
        this.recoveryAttempt = undefined;
      });
      return this.recoveryAttempt.then(() => this.readVault(operation));
    }
    const reading = this.mutationTail.then(() => {
      if (this.ledger.listPending().length > 0) {
        throw new Error("vault_unavailable");
      }
      return operation();
    });
    this.readTail = Promise.allSettled([this.readTail, reading]).then(() => {});
    return reading;
  }

  private async linkRepairSources(existingEntries?: VaultEntry[]) {
    const entries = existingEntries ?? (await this.reader.listTree());
    const paths = new Set(
      entries
        .filter((entry) => entry.type === "file")
        .map((entry) => entry.path),
    );
    const sources: ReferenceSource[] = [];
    const metadata = new Map<
      string,
      { revision: string; format: TextFormat }
    >();
    const referencePaths = [...paths].filter(isReferenceSourcePath);
    for (let index = 0; index < referencePaths.length; index += 32) {
      const batch = referencePaths.slice(index, index + 32);
      const results = await Promise.allSettled(
        batch.map((path) => this.reader.read(path)),
      );
      for (const [position, path] of batch.entries()) {
        const result = results[position];
        if (result?.status !== "fulfilled")
          throw new ChangeError("reference_analysis_incomplete");
        const file = result.value;
        const extension = extname(path).toLowerCase();
        const kind = isMarkdownPath(path)
          ? "markdown"
          : extension === ".css"
            ? "css"
            : "html";
        if (
          file?.kind !== "text" ||
          (kind === "markdown" &&
            exceedsMarkdownLinkDelimiterLimit(file.content))
        )
          throw new ChangeError("reference_analysis_incomplete");
        sources.push({ path, kind, source: file.content });
        metadata.set(path, {
          revision: file.revision,
          format: {
            encoding: file.encoding,
            bom: file.bom,
            newline: file.newline,
          },
        });
      }
    }
    return { paths, sources, metadata };
  }

  async findLinkRepairs(): Promise<LinkRepairCandidates> {
    return this.runMutation(async () => {
      const vault = await this.linkRepairSources();
      const knownPaths = new Set([
        ...vault.paths,
        ...this.ledger.listRevisionPaths(),
      ]);
      const basenames = wikiBasenameIndex(knownPaths);
      const links = indexDocumentLinks(vault.sources, vault.paths, () => {
        throw new ChangeError("reference_analysis_incomplete");
      });
      const groups = new Map<string, LinkRepairCandidates["targets"][number]>();
      for (const link of links) {
        if (link.targetPath) continue;
        const oldPath =
          link.kind === "wiki"
            ? wikiTarget(link.sourcePath, link.rawTarget, knownPaths, basenames)
            : standardTarget(link.sourcePath, link.rawTarget, knownPaths);
        if (!oldPath || vault.paths.has(oldPath)) continue;
        let group = groups.get(oldPath);
        if (!group) {
          group = { oldPath, references: [], candidates: [] };
          groups.set(oldPath, group);
        }
        group.references.push(link);
      }
      const byHash = new Map<
        string,
        Array<{
          group: LinkRepairCandidates["targets"][number];
          evidence: LinkRepairCandidates["targets"][number]["candidates"][number]["evidence"];
        }>
      >();
      for (const group of groups.values()) {
        const revisions = this.ledger.listRevisions(group.oldPath);
        const visited = new Set<string>();
        for (const [index, record] of revisions.entries()) {
          if (
            visited.has(record.revision) ||
            !(await this.revisionStore.has(record.revision))
          )
            continue;
          visited.add(record.revision);
          const matching = byHash.get(record.revision) ?? [];
          matching.push({
            group,
            evidence:
              index === 0
                ? "latest_retained_revision"
                : "older_retained_revision",
          });
          byHash.set(record.revision, matching);
        }
      }
      if (byHash.size)
        for (const path of vault.paths) {
          let revision = vault.metadata.get(path)?.revision;
          if (!revision) {
            const file = await this.reader.openContent(path);
            revision = file.revision;
            await file.close();
          }
          const matchingGroups = new Set<string>();
          for (const [index, retained] of [
            revision,
            ...this.ledger.listRevisions(path).map((record) => record.revision),
          ].entries()) {
            for (const match of byHash.get(retained) ?? []) {
              if (matchingGroups.has(match.group.oldPath)) continue;
              matchingGroups.add(match.group.oldPath);
              match.group.candidates.push({
                path,
                revision,
                evidence:
                  index === 0 ? match.evidence : "shared_retained_revision",
              });
            }
          }
        }
      return {
        targets: [...groups.values()].filter(
          (group) => group.candidates.length > 0,
        ),
      };
    });
  }

  async previewLinkRepair(
    input: LinkRepairPreviewInput,
  ): Promise<LinkRepairPreview> {
    return this.runMutation(async () => {
      const vault = await this.linkRepairSources();
      const missingPaths: string[] = [];
      const targets = new Map<string, string>();
      const moves: LinkMove[] = [];
      for (const move of input.moves) {
        const sourcePath = validateMutationPath(move.sourcePath);
        const destinationPath = validateMutationPath(move.destinationPath);
        if (
          vault.paths.has(sourcePath) ||
          missingPaths.includes(sourcePath) ||
          !vault.paths.has(destinationPath)
        )
          throw new ChangeError("confirmation_stale");
        const target = await this.reader.openContent(destinationPath);
        const revision = target.revision;
        await target.close();
        let matchesRetainedContent = false;
        for (const retained of [
          revision,
          ...this.ledger
            .listRevisions(destinationPath)
            .map((record) => record.revision),
        ]) {
          if (
            this.ledger.hasRevision(sourcePath, retained) &&
            (await this.revisionStore.has(retained))
          ) {
            matchesRetainedContent = true;
            break;
          }
        }
        if (!matchesRetainedContent)
          throw new ChangeError("confirmation_stale");
        missingPaths.push(sourcePath);
        targets.set(destinationPath, revision);
        moves.push({ sourcePath, destinationPath });
      }
      let plan: DocumentLinkMovesPlan;
      try {
        plan = planDocumentLinkMoves({
          moves,
          existingPaths: new Set([...vault.paths, ...missingPaths]),
          sources: vault.sources,
          webReferences: true,
        });
      } catch (error) {
        if (error instanceof UnsafeWikiTargetError)
          throw new ChangeError("reference_analysis_incomplete");
        throw error;
      }
      if (plan.files.length === 0) throw new ChangeError("confirmation_stale");
      const observedAt = this.now();
      const warnings = new Set<string>();
      const files: PreparedLinkRewrite[] = await Promise.all(
        plan.files.map(async (file) => {
          const metadata = vault.metadata.get(file.path);
          if (!metadata) throw new ChangeError("reference_analysis_incomplete");
          const current = isMarkdownPath(file.path)
            ? await this.readEditable(file.path)
            : undefined;
          const frontmatterSource =
            current && !timestampFrontmatterSource(current.content)
              ? this.ledger.frontmatterSource(file.path, current.revision)
              : undefined;
          const managed = isMarkdownPath(file.path)
            ? saveMarkdown(
                file.rewrittenSource,
                frontmatterSource ?? file.source,
                observedAt,
                metadata.format.newline,
                current?.createdAtEstimate?.value,
                undefined,
                frontmatterSource !== undefined,
              )
            : {
                content: normalizeNewlines(
                  file.rewrittenSource,
                  metadata.format.newline,
                ),
              };
          if (managed.warning) warnings.add(managed.warning);
          return {
            ...file,
            ...metadata,
            rewrittenSource: managed.content,
            ...(frontmatterSource !== undefined ? { frontmatterSource } : {}),
            ...(!managed.warning && current?.createdAtEstimate
              ? { timestampEstimate: current.createdAtEstimate }
              : {}),
          };
        }),
      );
      const references = {
        missingPaths,
        targets: [...targets].map(([path, revision]) => ({ path, revision })),
      };
      await this.assertLinkRepairReferences(references);
      for (const [id, confirmation] of this.linkRepairConfirmations)
        if (confirmation.expiresAtMs <= observedAt.getTime())
          this.linkRepairConfirmations.delete(id);
      const confirmationId = randomUUID();
      const expiresAtMs = observedAt.getTime() + 5 * 60_000;
      this.linkRepairConfirmations.set(confirmationId, {
        actor: input.actor,
        client: input.client,
        expiresAtMs,
        files,
        references,
        warnings: [...warnings],
      });
      return {
        confirmationId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        moves,
        totalOccurrences: plan.totalOccurrences,
        files: files.map((file) => ({
          path: file.path,
          revision: file.revision,
          before: file.source,
          after: file.rewrittenSource,
          beforeSize: encodeEditableText(file.source, file.format).byteLength,
          afterSize: encodeEditableText(file.rewrittenSource, file.format)
            .byteLength,
          rewrites: file.rewrites,
        })),
      };
    });
  }

  async repairLinks(input: LinkRepairInput): Promise<ChangeResult> {
    return this.runMutation(async () => {
      const fingerprint = requestFingerprint({ kind: "link_repair", input });
      const replay = this.replay(input.operationId, fingerprint);
      if (replay) return replay;
      this.assertNewOperation(input.operationId);
      const confirmation = this.linkRepairConfirmations.get(
        input.confirmationId,
      );
      if (
        !confirmation ||
        confirmation.actor !== input.actor ||
        confirmation.client !== input.client
      )
        throw new ChangeError("confirmation_invalid");
      this.linkRepairConfirmations.delete(input.confirmationId);
      if (confirmation.expiresAtMs <= this.now().getTime())
        throw new ChangeError("confirmation_expired");
      await this.assertLinkRepairReferences(confirmation.references);
      const files: StoredBatchSave["files"] = [];
      for (const file of confirmation.files) {
        const current = await this.readEditable(file.path);
        if (current.revision !== file.revision)
          throw new ChangeError("confirmation_stale");
        const after = encodeEditableText(file.rewrittenSource, file.format);
        await this.revisionStore.captureBytes(
          encodeEditableText(current.content, current.format),
        );
        await this.revisionStore.captureBytes(after);
        files.push({
          path: file.path,
          beforeRevision: file.revision,
          afterRevision: hashBytes(after),
          ...(file.frontmatterSource !== undefined
            ? { frontmatterSource: file.frontmatterSource }
            : {}),
        });
      }
      return this.startBatchSave(
        input,
        files,
        this.now().toISOString(),
        fingerprint,
        confirmation.warnings,
        undefined,
        confirmation.references,
        confirmation.files.flatMap((file) =>
          file.timestampEstimate
            ? [{ path: file.path, ...file.timestampEstimate }]
            : [],
        ),
      );
    });
  }

  private async assertLinkRepairReferences(
    references: LinkRepairReferences,
    files: StoredBatchSave["files"] = [],
    after = false,
  ): Promise<void> {
    for (const path of references.missingPaths) {
      const absolute = await resolveWriteSafePath(
        this.vaultRoot,
        validateMutationPath(path),
      );
      if (await optionalStatus(absolute))
        throw new ChangeError("confirmation_stale");
    }
    for (const target of references.targets) {
      const absolute = await resolveWriteSafePath(
        this.vaultRoot,
        validateMutationPath(target.path),
      );
      const current = await hashFile(absolute);
      const rewritten = files.find((file) => file.path === target.path);
      const expected =
        after && rewritten ? rewritten.afterRevision : target.revision;
      if (
        current !== expected &&
        (after || !rewritten || current !== rewritten.afterRevision)
      )
        throw new ChangeError("confirmation_stale");
    }
  }

  async saveTexts(input: BatchSaveTextInput): Promise<ChangeResult> {
    await this.mutationBarrier?.();
    return this.runMutation(async () => {
      const fingerprint = requestFingerprint({ kind: "batch_save", input });
      const replay = this.replay(input.operationId, fingerprint);
      if (replay) return replay;
      this.assertNewOperation(input.operationId);
      let prepared: Awaited<ReturnType<ChangeCoordinator["prepareBatchSave"]>>;
      if (input.confirmationId) {
        const confirmation = this.saveConfirmations.get(input.confirmationId);
        this.saveConfirmations.delete(input.confirmationId);
        if (
          !confirmation ||
          confirmation.actor !== input.actor ||
          confirmation.client !== input.client ||
          JSON.stringify(confirmation.items) !== JSON.stringify(input.items)
        )
          throw new ChangeError("confirmation_invalid");
        if (confirmation.expiresAtMs <= this.now().getTime())
          throw new ChangeError("confirmation_expired");
        prepared = confirmation.prepared;
      } else
        prepared = await this.prepareBatchSave(input.items, input.authoredAt);
      for (const [index, change] of prepared.changes.entries()) {
        const format = prepared.formats[index];
        if (!format) throw new ChangeError("unsupported_encoding");
        await this.revisionStore.captureBytes(
          encodeEditableText(change.before, format),
        );
        await this.revisionStore.captureBytes(
          encodeEditableText(change.after, format),
        );
      }
      return this.startBatchSave(
        input,
        prepared.files,
        prepared.observedAt,
        fingerprint,
        prepared.warnings,
        undefined,
        undefined,
        prepared.timestampEstimates,
      );
    });
  }

  async previewSaveTexts(
    input: Omit<BatchSaveTextInput, "operationId" | "confirmationId">,
  ) {
    return this.runMutation(async () => {
      const prepared = await this.prepareBatchSave(
        input.items,
        input.authoredAt,
      );
      const now = this.now().getTime();
      for (const [id, value] of this.saveConfirmations)
        if (value.expiresAtMs <= now) this.saveConfirmations.delete(id);
      const confirmationId = randomUUID();
      const expiresAtMs = now + 5 * 60_000;
      this.saveConfirmations.set(confirmationId, {
        actor: input.actor,
        client: input.client,
        items: input.items.map((item) => ({ ...item })),
        prepared,
        expiresAtMs,
      });
      return {
        confirmationId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        files: prepared.changes,
        warnings: prepared.warnings,
      };
    });
  }

  private async prepareBatchSave(
    items: BatchSaveTextInput["items"],
    authoredAt?: string,
  ) {
    const observedAt = this.now();
    const files: StoredBatchSave["files"] = [];
    const formats: TextFormat[] = [];
    const changes: Array<{
      path: string;
      baseRevision: string;
      revision: string;
      before: string;
      after: string;
      beforeSize: number;
      afterSize: number;
    }> = [];
    const warnings = new Set<string>();
    const paths = new Set<string>();
    const timestampEstimates: Array<
      TimestampRepairPreview["estimates"][number] & { path: string }
    > = [];
    if (items.length === 0) throw new ChangeError("invalid_vault_path");
    for (const item of items) {
      const path = validateMutationPath(item.path);
      if (paths.has(path)) throw new ChangeError("invalid_vault_path");
      paths.add(path);
      const current = await this.readEditable(path);
      if (current.revision !== item.baseRevision)
        throw new ChangeError("revision_conflict");
      const normalized = normalizeNewlines(
        item.content,
        current.format.newline,
      );
      const managed =
        normalized === current.content
          ? {
              content: current.content,
              warning: isMarkdownPath(path)
                ? applyManagedTimestamps(
                    current.content,
                    observedAt,
                    current.format.newline,
                  ).warning
                : undefined,
            }
          : isMarkdownPath(path)
            ? saveMarkdown(
                normalized,
                current.content,
                observedAt,
                current.format.newline,
                current.createdAtEstimate?.value,
                authoredAt,
              )
            : { content: normalized };
      if (managed.warning) warnings.add(managed.warning);
      if (
        normalized !== current.content &&
        !managed.warning &&
        current.createdAtEstimate
      )
        timestampEstimates.push({ path, ...current.createdAtEstimate });
      const afterBytes = encodeEditableText(managed.content, current.format);
      formats.push(current.format);
      files.push({
        path,
        beforeRevision: current.revision,
        afterRevision: hashBytes(afterBytes),
      });
      changes.push({
        path,
        baseRevision: current.revision,
        revision: hashBytes(afterBytes),
        before: current.content,
        after: managed.content,
        beforeSize: encodeEditableText(current.content, current.format)
          .byteLength,
        afterSize: afterBytes.byteLength,
      });
    }
    return {
      files,
      formats,
      changes,
      observedAt: observedAt.toISOString(),
      warnings: [...warnings],
      timestampEstimates,
    };
  }

  private async startBatchSave(
    input: AuditInput,
    files: StoredBatchSave["files"],
    observedAt: string,
    fingerprint: string,
    warnings: string[],
    undoneOperationId?: string,
    references?: LinkRepairReferences,
    timestampEstimates: Array<
      TimestampRepairPreview["estimates"][number] & { path: string }
    > = [],
  ): Promise<ChangeResult> {
    for (const file of files) {
      const absolute = await resolveWriteSafePath(
        this.vaultRoot,
        validateMutationPath(file.path),
      );
      if ((await hashFile(absolute)) !== file.beforeRevision)
        throw new ChangeError("revision_conflict");
    }
    for (const file of files)
      this.ledger.recordExternalRevision(
        file.path,
        file.beforeRevision,
        observedAt,
        "baseline",
      );
    const first = files[0];
    if (!first) throw new ChangeError("invalid_vault_path");
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: undoneOperationId ? "undo" : "batch_save",
      path: first.path,
      replayed: false,
      warnings,
      savedEntries: files.map((file) => ({
        path: file.path,
        revision: file.afterRevision,
      })),
      ...(undoneOperationId ? { undoneOperationId } : {}),
    };
    const operation: StoredOperation = {
      ...input,
      kind: result.kind,
      observedAt,
      requestFingerprint: fingerprint,
      payload: {
        batchSave: {
          version: 1,
          phase: "applying",
          files,
          ...(references ? { references } : {}),
        },
        result,
        ...(timestampEstimates.length ? { timestampEstimates } : {}),
      },
      state: "pending",
      warnings,
    };
    this.ledger.recordPending(operation);
    return this.finishBatchSave(operation);
  }

  private async finishBatchSave(
    operation: StoredOperation,
    recovering = false,
  ): Promise<ChangeResult> {
    const batch = parseStoredBatchSave(operation.payload.batchSave);
    if (!batch) throw new ChangeError("operation_id_conflict");
    const write = async (
      file: StoredBatchSave["files"][number],
      index: number,
      rollback: boolean,
    ) => {
      const absolute = await resolveWriteSafePath(
        this.vaultRoot,
        validateMutationPath(file.path),
      );
      const expected = rollback ? file.afterRevision : file.beforeRevision;
      const desired = rollback ? file.beforeRevision : file.afterRevision;
      const tempPath = join(
        dirname(absolute),
        `.slate-tmp-${operationToken(operation.operationId)}-save-${index}${rollback ? "-rollback" : ""}`,
      );
      if (recovering && (await optionalStatus(tempPath))) {
        if ((await hashFile(tempPath)) !== desired)
          throw new ChangeError("operation_id_conflict");
        await rm(tempPath);
        await syncDirectory(dirname(tempPath));
      }
      const revision = await hashFile(absolute);
      if (revision === desired) return;
      if (revision !== expected) {
        if (rollback) return; // Preserve edits that were not written by this operation.
        throw new ChangeError("revision_conflict");
      }
      const bytes = await this.revisionStore.readBytes(desired);
      try {
        await writeAtomicFile(absolute, tempPath, bytes, {
          expectedRevision: expected,
          ...(rollback
            ? {}
            : {
                onTempSynced: this.writeFileTempSyncedBarrier,
                onDestinationReplaced: this.writeFileDestinationReplacedBarrier,
              }),
        });
      } catch (error) {
        if (rollback && error instanceof AtomicWriteCommittedError)
          await syncDirectory(dirname(absolute));
        else throw error;
      }
    };
    const rollback = async () => {
      this.ledger.updatePendingPayload(operation.operationId, {
        ...operation.payload,
        batchSave: { ...batch, phase: "rollback_pending" },
      });
      let failed = false;
      for (const [reverseIndex, file] of [...batch.files].reverse().entries()) {
        try {
          await write(file, batch.files.length - 1 - reverseIndex, true);
        } catch {
          failed = true;
        }
      }
      await this.markFailed(
        operation.operationId,
        failed ? "conflict" : "rolled_back",
      );
    };
    if (batch.phase === "rollback_pending") {
      await rollback();
      throw new ChangeError("revision_conflict");
    }
    try {
      if (batch.references)
        await this.assertLinkRepairReferences(batch.references, batch.files);
      // Recovery may observe our before or after bytes, but must reject foreign changes.
      for (const file of batch.files) {
        const absolute = await resolveWriteSafePath(
          this.vaultRoot,
          validateMutationPath(file.path),
        );
        const revision = await hashFile(absolute);
        if (revision !== file.beforeRevision && revision !== file.afterRevision)
          throw new ChangeError("revision_conflict");
        await this.revisionStore.readBytes(file.beforeRevision);
        await this.revisionStore.readBytes(file.afterRevision);
      }
      for (const [index, file] of batch.files.entries())
        await write(file, index, false);
      for (const file of batch.files) {
        const absolute = await resolveWriteSafePath(
          this.vaultRoot,
          validateMutationPath(file.path),
        );
        if ((await hashFile(absolute)) !== file.afterRevision)
          throw new ChangeError("revision_conflict");
      }
      const result = operation.payload.result as ChangeResult;
      if (batch.references)
        await this.assertLinkRepairReferences(
          batch.references,
          batch.files,
          true,
        );
      this.ledger.complete(
        operation.operationId,
        result,
        batch.files.map((file) => ({
          path: file.path,
          revision: file.afterRevision,
          frontmatterSource: file.frontmatterSource,
          actor: operation.actor,
          client: operation.client,
          observedAt: operation.observedAt,
        })),
      );
      return result;
    } catch (error) {
      await rollback();
      return toChangeError(error);
    }
  }

  async recoverBatchSave(
    operation: StoredOperation,
  ): Promise<"completed" | "rolled_back" | "conflict"> {
    return this.runMutation(async () => {
      try {
        await this.finishBatchSave(operation, true);
        return "completed";
      } catch {
        const state = this.ledger.getOperation(operation.operationId)?.state;
        if (state === "rolled_back") return "rolled_back";
        if (state === "conflict") return "conflict";
        await this.markFailed(operation.operationId, "conflict");
        return "conflict";
      }
    });
  }

  async migrateTimestampsToJst(
    input: AuditInput & { path: string; baseRevision: string },
  ): Promise<ChangeResult> {
    await this.mutationBarrier?.();
    return this.runMutation(async () => {
      const fingerprint = requestFingerprint({
        kind: "timestamp_migration",
        input,
      });
      const replay = this.replay(input.operationId, fingerprint);
      if (replay) return replay;
      this.assertNewOperation(input.operationId);
      const path = validateMutationPath(input.path);
      if (!isMarkdownPath(path)) throw new ChangeError("unsupported_file_type");
      const current = await this.readEditable(path);
      if (current.revision !== input.baseRevision)
        throw new ChangeError("revision_conflict");
      const content = migrateManagedTimestampsToJst(
        current.content,
        current.format.newline,
      );
      return this.writeFileChange({
        input,
        kind: "save",
        path,
        baseRevision: input.baseRevision,
        bytes: encodeEditableText(content, current.format),
        content,
        warnings: [],
        observedAt: this.now(),
        requestFingerprint: fingerprint,
      });
    });
  }

  async previewTimestampRepair(
    input: TimestampRepairPreviewInput,
  ): Promise<TimestampRepairPreview> {
    return this.runMutation(async () => {
      const path = validateMutationPath(input.path);
      if (!isMarkdownPath(path)) throw new ChangeError("unsupported_file_type");
      const current = await this.readEditable(path);
      if (current.revision !== input.baseRevision)
        throw new ChangeError("revision_conflict");
      const status = await this.timestampRepairStatus(path, current.revision);
      const parts = splitFrontmatter(current.content);
      const document = parts ? parseDocument(parts.yaml) : undefined;
      if (
        (document &&
          (document.errors.length > 0 || !isMap(document.contents))) ||
        (!parts &&
          /^---[ \t]*(?:\r?\n|$)/.test(current.content.replace(/^\ufeff/, "")))
      ) {
        throw new ChangeError("invalid_frontmatter");
      }
      const estimates: TimestampRepairPreview["estimates"] = [];
      if (!document?.has("created_at")) {
        estimates.push(this.estimateCreatedAt(path, status));
      }
      if (!document?.has("updated_at"))
        estimates.push({
          field: "updated_at",
          value: status.mtime.toISOString(),
          source: "filesystem_mtime",
        });
      if (estimates.length === 0)
        throw new ChangeError("timestamp_repair_not_needed");
      const line = current.format.newline === "crlf" ? "\r\n" : "\n";
      // Append absent keys to the source mapping so existing YAML literals stay intact.
      let content: string;
      if (
        parts &&
        document &&
        isMap(document.contents) &&
        document.contents.flow
      ) {
        for (const estimate of estimates)
          document.set(estimate.field, estimate.value);
        content = `${parts.bom}---${line}${normalizeNewlines(document.toString(), current.format.newline)}---${line}${parts.body}`;
      } else if (parts) {
        const range = document?.contents?.range;
        const start = range?.[0] ?? 0;
        const indent =
          parts.yaml
            .slice(parts.yaml.lastIndexOf("\n", start - 1) + 1, start)
            .match(/^[ ]*/)?.[0] ?? "";
        const additions = estimates
          .map(
            (estimate) =>
              `${indent}${estimate.field}: ${estimate.value}${line}`,
          )
          .join("");
        const withoutBom = current.content.slice(parts.bom.length);
        const opening = withoutBom.match(/^---[ \t]*(?:\r?\n|$)/)?.[0] ?? "";
        const offset =
          parts.bom.length + opening.length + (range?.[2] ?? parts.yaml.length);
        content = `${current.content.slice(0, offset)}${additions}${current.content.slice(offset)}`;
      } else {
        const bom = current.content.startsWith("\ufeff") ? "\ufeff" : "";
        content = `${bom}---${line}${estimates.map((estimate) => `${estimate.field}: ${estimate.value}${line}`).join("")}---${line}${current.content.slice(bom.length)}`;
      }
      const time = this.now().getTime();
      for (const [id, confirmation] of this.timestampRepairConfirmations) {
        if (time >= confirmation.expiresAtMs)
          this.timestampRepairConfirmations.delete(id);
      }
      const expiresAtMs = time + 5 * 60_000;
      const preview: TimestampRepairPreview = {
        path,
        baseRevision: current.revision,
        confirmationId: randomUUID(),
        expiresAt: new Date(expiresAtMs).toISOString(),
        content,
        estimates,
      };
      this.timestampRepairConfirmations.set(preview.confirmationId, {
        input: { ...input, path },
        preview,
        format: current.format,
        metadata: this.timestampRepairMetadata(status),
        expiresAtMs,
      });
      return preview;
    });
  }

  async repairTimestamps(input: TimestampRepairInput): Promise<ChangeResult> {
    await this.mutationBarrier?.();
    return this.runMutation(async () => {
      const fingerprint = requestFingerprint({
        kind: "timestamp_repair",
        input,
      });
      const replay = this.replay(input.operationId, fingerprint);
      if (replay) return replay;
      this.assertNewOperation(input.operationId);
      const confirmation = this.timestampRepairConfirmations.get(
        input.confirmationId,
      );
      this.timestampRepairConfirmations.delete(input.confirmationId);
      if (!confirmation) throw new ChangeError("confirmation_invalid");
      if (this.now().getTime() >= confirmation.expiresAtMs)
        throw new ChangeError("confirmation_expired");
      const expected = confirmation.input;
      if (
        expected.actor !== input.actor ||
        expected.client !== input.client ||
        expected.path !== input.path ||
        expected.baseRevision !== input.baseRevision
      )
        throw new ChangeError("confirmation_invalid");
      const status = await this.timestampRepairStatus(
        input.path,
        input.baseRevision,
      ).catch((error) => {
        if (
          error instanceof ChangeError &&
          (error.code === "revision_conflict" ||
            error.code === "vault_path_not_found")
        )
          throw new ChangeError("confirmation_stale");
        throw error;
      });
      if (this.timestampRepairMetadata(status) !== confirmation.metadata)
        throw new ChangeError("confirmation_stale");
      return this.writeFileChange({
        input,
        kind: "save",
        path: input.path,
        baseRevision: input.baseRevision,
        bytes: encodeEditableText(
          confirmation.preview.content,
          confirmation.format,
        ),
        content: confirmation.preview.content,
        warnings: [],
        observedAt: this.now(),
        requestFingerprint: fingerprint,
        payload: { timestampEstimates: confirmation.preview.estimates },
      });
    });
  }

  private timestampRepairMetadata(status: Stats): string {
    return JSON.stringify([
      status.dev,
      status.ino,
      status.size,
      status.mtimeMs,
      status.birthtimeMs,
    ]);
  }

  private estimateCreatedAt(
    path: string,
    status: Stats,
  ): TimestampRepairPreview["estimates"][number] {
    let value = status.mtime.toISOString();
    let source: TimestampRepairPreview["estimates"][number]["source"] =
      "filesystem_mtime";
    if (status.birthtimeMs > 0 && status.birthtimeMs <= status.mtimeMs) {
      value = status.birthtime.toISOString();
      source = "filesystem_birthtime";
    } else {
      const observation = this.ledger
        .listRevisions(path)
        .map((record) => Date.parse(record.observedAt))
        .filter((date) => Number.isFinite(date) && date <= status.mtimeMs)
        .sort((a, b) => a - b)[0];
      if (observation !== undefined) {
        value = new Date(observation).toISOString();
        source = "earliest_retained_observation";
      }
    }
    return { field: "created_at", value, source };
  }

  private async timestampRepairStatus(
    path: string,
    revision: string,
  ): Promise<Stats> {
    const absolute = await this.resolveExisting(path);
    const handle = await open(
      absolute,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    ).catch(toChangeError);
    try {
      const status = await handle.stat();
      if (!status.isFile()) throw new ChangeError("unsupported_entry_type");
      if ((await hashOpenFile(handle)) !== revision)
        throw new ChangeError("revision_conflict");
      return status;
    } finally {
      await handle.close();
    }
  }

  async normalizeExternalRevision(record: RevisionRecord): Promise<void> {
    if (!isMarkdownPath(record.path)) return;
    await this.runMutation(async () => {
      try {
        const current = await this.readEditable(record.path);
        if (current.revision !== record.revision) return;
        const frontmatter = splitFrontmatter(current.content);
        if (!frontmatter) return;
        const document = parseDocument(frontmatter.yaml);
        if (
          document.errors.length > 0 ||
          !isMap(document.contents) ||
          !document.has("created_at") ||
          !document.has("updated_at")
        )
          return;
        const input: SaveTextInput = {
          operationId: `external-timestamp-${randomUUID()}`,
          path: record.path,
          baseRevision: record.revision,
          content: current.content,
          actor: "external",
          client: "watcher",
        };
        const observedAt = this.now();
        const managed = applyManagedTimestamps(
          current.content,
          observedAt,
          current.format.newline,
        );
        await this.writeFileChange({
          input,
          kind: "save",
          path: record.path,
          baseRevision: record.revision,
          bytes: encodeEditableText(managed.content, current.format),
          content: managed.content,
          warnings: [],
          observedAt,
          requestFingerprint: requestFingerprint({ kind: "save", input }),
        });
      } catch (error) {
        if (
          error instanceof ChangeError &&
          (error.code === "revision_conflict" ||
            error.code === "unsupported_encoding" ||
            error.code === "invalid_vault_path" ||
            error.code === "vault_path_not_found")
        )
          return;
        throw error;
      }
    });
  }

  async listRevisions(path: string) {
    const records = this.ledger.listRevisions(validateVaultPath(path));
    return {
      revisions: await Promise.all(
        records.map(async (record) => ({
          ...record,
          available: await this.revisionStore.has(record.revision),
        })),
      ),
    };
  }

  async openRevisionContent(path: string, revision: string) {
    validateVaultPath(path);
    if (!this.ledger.hasRevision(path, revision))
      throw new ChangeError("revision_not_found");
    if (!(await this.revisionStore.has(revision)))
      throw new ChangeError("revision_content_unavailable");
    return this.revisionStore.openContent(revision);
  }

  async readRevision(
    path: string,
    revision: string,
    maxReadBytes = this.reader.maxReadBytes,
  ) {
    const content = await this.openRevisionContent(path, revision);
    const record = this.ledger
      .listRevisions(path)
      .find((record) => record.revision === revision);
    const metadata = {
      revision,
      size: content.size,
      updatedAt: record?.observedAt,
    };
    const mediaType = Bun.file(path).type || "application/octet-stream";
    try {
      if (content.size > Math.min(this.reader.maxReadBytes, maxReadBytes))
        return {
          ...metadata,
          kind: "binary" as const,
          mediaType,
          reason: "file_too_large" as const,
        };
      if (
        /^(image|audio|video)\//.test(mediaType) ||
        mediaType === "application/pdf"
      )
        return { ...metadata, kind: "binary" as const, mediaType };
      const decoded = decodeEditableText(
        new Uint8Array(await new Response(content.stream()).arrayBuffer()),
      );
      if (!decoded.editable)
        return {
          ...metadata,
          kind: "binary" as const,
          mediaType,
          reason: decoded.reason,
        };
      return {
        ...metadata,
        ...decoded,
        kind: "text" as const,
        content: decoded.text,
        ...(!timestampFrontmatterSource(decoded.text)
          ? { frontmatterSource: this.ledger.frontmatterSource(path, revision) }
          : {}),
        warning:
          content.size > this.reader.largeFileBytes
            ? ("large_file" as const)
            : undefined,
      };
    } finally {
      await content.close();
    }
  }

  async restoreRevision(input: RestoreRevisionInput): Promise<ChangeResult> {
    return this.runMutation(async () => {
      const fingerprint = requestFingerprint({
        kind: "restore_revision",
        input,
      });
      const replay = this.replay(input.operationId, fingerprint);
      if (replay) return replay;
      this.assertNewOperation(input.operationId);
      const content = await this.openRevisionContent(
        input.path,
        input.revision,
      );
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(
          await new Response(content.stream()).arrayBuffer(),
        );
      } finally {
        await content.close();
      }
      return this.writeFileChange({
        input,
        kind: "restore_revision",
        path: input.path,
        frontmatterSource: this.ledger.frontmatterSource(
          input.path,
          input.revision,
        ),
        bytes,
        baseRevision: input.baseRevision,
        warnings: [],
        observedAt: this.now(),
        requestFingerprint: fingerprint,
      });
    });
  }

  async createFile(input: CreateFileInput): Promise<ChangeResult> {
    return this.runMutation(() => this.createFileLocked(input));
  }

  async uploadFile(input: UploadFileInput): Promise<ChangeResult> {
    return this.runMutation(() => this.uploadFileLocked(input));
  }

  async uploadBatchFile(
    input: AuditInput & {
      path: string;
      exactPath?: boolean;
      stream: ReadableStream<Uint8Array>;
    },
  ): Promise<ChangeResult> {
    const { stream, path, ...request } = input;
    validateMutationPath(path);
    return this.revisionStore.withStagedUpload(stream, (staged) =>
      this.runMutation(() =>
        this.uploadFilesLocked(
          {
            ...request,
            items: [{ path, content: staged.content }],
          },
          staged,
        ),
      ),
    );
  }

  async uploadFiles(input: BatchUploadInput): Promise<ChangeResult> {
    return this.runMutation(() => this.uploadFilesLocked(input));
  }

  async createDirectory(input: CreateDirectoryInput): Promise<ChangeResult> {
    return this.runMutation(() => this.createDirectoryLocked(input));
  }

  async moveEntry(input: MoveEntryInput): Promise<ChangeResult> {
    return this.runMutation(() => this.moveEntryLocked(input));
  }

  async moveEntries(input: BatchMoveInput): Promise<ChangeResult> {
    return this.runMutation(() => this.moveEntriesLocked(input));
  }

  async previewMoveEntries(
    input: BatchMovePreviewInput,
  ): Promise<BatchMovePreview> {
    return this.runMutation(async () => {
      const prepared = await this.prepareBatchMovePlan(input);
      const currentTimeMs = this.now().getTime();
      for (const [id, confirmation] of this.batchMoveConfirmations) {
        if (currentTimeMs >= confirmation.expiresAtMs) {
          this.batchMoveConfirmations.delete(id);
        }
      }
      const confirmationId = randomUUID();
      const expiresAtMs = currentTimeMs + 5 * 60 * 1_000;
      this.batchMoveConfirmations.set(confirmationId, {
        preparedLinks: {
          linkPlan: prepared.linkPlan,
          linkPlanInputs: prepared.linkPlanInputs,
        },
        actor: input.actor,
        client: input.client,
        moves: prepared.moves,
        fingerprint: prepared.fingerprint,
        expiresAtMs,
      });
      return {
        confirmationId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        moves: prepared.moves,
        files: prepared.linkPlan.files.map(({ path, movedPath, rewrites }) => ({
          path,
          movedPath,
          rewrites,
        })),
        totalOccurrences: prepared.linkPlan.totalOccurrences,
      };
    });
  }

  async previewMove(input: MovePreviewInput): Promise<MovePreview> {
    return this.runMutation(async () => {
      const sourcePath = validateMutationPath(input.sourcePath);
      const destinationPath = validateMutationPath(input.destinationPath);
      const prepared = await this.prepareMovePlan({
        ...input,
        sourcePath,
        destinationPath,
      });
      const currentTimeMs = this.now().getTime();
      for (const [id, confirmation] of this.moveConfirmations) {
        if (currentTimeMs >= confirmation.expiresAtMs) {
          this.moveConfirmations.delete(id);
        }
      }
      const confirmationId = randomUUID();
      const expiresAtMs = currentTimeMs + 5 * 60 * 1_000;
      this.moveConfirmations.set(confirmationId, {
        preparedLinks: {
          linkPlan: prepared.linkPlan,
          linkPlanInputs: prepared.linkPlanInputs,
        },
        actor: input.actor,
        client: input.client,
        sourcePath,
        destinationPath,
        fingerprint: prepared.fingerprint,
        expiresAtMs,
      });
      return {
        confirmationId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        sourcePath,
        destinationPath,
        files: prepared.linkPlan.files.map(({ path, movedPath, rewrites }) => ({
          path,
          movedPath,
          rewrites,
        })),
        totalOccurrences: prepared.linkPlan.totalOccurrences,
      };
    });
  }

  async duplicateEntry(input: DuplicateEntryInput): Promise<ChangeResult> {
    return this.runMutation(() => this.duplicateEntryLocked(input));
  }

  async duplicateEntries(input: BatchDuplicateInput): Promise<ChangeResult> {
    return this.runMutation(() => this.duplicateEntriesLocked(input));
  }

  async previewDuplicateEntries(
    input: Omit<BatchDuplicateInput, "operationId" | "confirmationId">,
  ) {
    return this.runMutation(async () => {
      const items = await this.prepareDuplicateItems(input.items);
      const revisions: string[] = [];
      for (const item of items) {
        const source = await this.resolveExistingEntry(item.sourcePath);
        revisions.push(
          (await lstat(source)).isDirectory()
            ? await directoryTreeRevision(source, true)
            : await hashFileOrSymlink(source),
        );
      }
      const now = this.now().getTime();
      for (const [id, value] of this.duplicateConfirmations)
        if (value.expiresAtMs <= now) this.duplicateConfirmations.delete(id);
      const confirmationId = randomUUID();
      const expiresAtMs = now + 5 * 60_000;
      this.duplicateConfirmations.set(confirmationId, {
        actor: input.actor,
        client: input.client,
        items,
        revisions,
        expiresAtMs,
      });
      return {
        confirmationId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        items: items.map((item, index) => ({
          ...item,
          baseRevision: revisions[index],
        })),
      };
    });
  }

  async trashEntry(input: TrashEntryInput): Promise<ChangeResult> {
    return this.runMutation(() => this.trashEntryLocked(input));
  }

  async trashOwnedEntry(
    input: TrashEntryInput,
    parentOperationId: string,
  ): Promise<ChangeResult> {
    return this.runMutation(() =>
      this.trashEntryLocked(input, parentOperationId),
    );
  }

  async trashEntries(input: BatchTrashInput): Promise<ChangeResult> {
    return this.runMutation(() => this.trashEntriesLocked(input));
  }

  async previewTrashEntries(
    input: Omit<BatchTrashInput, "operationId" | "confirmationId">,
  ) {
    return this.runMutation(async () => {
      const items = await this.prepareTrashItems(input.items);
      const now = this.now().getTime();
      for (const [id, confirmation] of this.trashConfirmations)
        if (confirmation.expiresAtMs <= now) this.trashConfirmations.delete(id);
      const confirmationId = randomUUID();
      const expiresAtMs = now + 5 * 60_000;
      this.trashConfirmations.set(confirmationId, {
        actor: input.actor,
        client: input.client,
        items,
        expiresAtMs,
      });
      return {
        confirmationId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        items,
      };
    });
  }

  private async conflictDiscardSnapshot(operationIds: string[]) {
    if (
      !operationIds.length ||
      new Set(operationIds).size !== operationIds.length
    )
      throw new ChangeError("confirmation_invalid");
    const all = this.ledger.listOperations();
    for (const id of operationIds) {
      const operation = all.find((item) => item.operationId === id);
      if (
        operation?.state !== "conflict" ||
        operation.payload.conflictDiscardedBy
      )
        throw new ChangeError("confirmation_stale");
    }
    const records = all.filter((operation) =>
      operationIds.some(
        (id) =>
          operation.operationId === id ||
          operation.operationId.startsWith(`${id}:`),
      ),
    );
    const paths = new Set<string>();
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) collect(item);
      } else if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
          if (
            [
              "path",
              "sourcePath",
              "destinationPath",
              "movedPath",
              "originalPath",
            ].includes(key) &&
            typeof child === "string"
          )
            paths.add(validateMutationPath(child));
          else if (typeof child === "object") collect(child);
        }
      }
    };
    for (const operation of records) collect(operation);
    const targets = [];
    for (const path of [...paths].sort()) {
      try {
        const absolute = await this.resolveExistingEntry(path);
        const status = await lstat(absolute);
        targets.push({
          path,
          revision: status.isDirectory()
            ? await directoryTreeRevision(absolute, true)
            : await hashFileOrSymlink(absolute),
        });
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" &&
          !(
            error instanceof VaultError && error.code === "vault_path_not_found"
          ) &&
          !(
            error instanceof ChangeError &&
            error.code === "vault_path_not_found"
          )
        )
          throw error;
        targets.push({ path, revision: null });
      }
    }
    return {
      targets,
      fingerprint: hashBytes(Buffer.from(JSON.stringify({ records, targets }))),
    };
  }

  async previewDiscardConflicts(input: {
    actor: string;
    client: string;
    operationIds: string[];
  }) {
    return this.runMutation(async () => {
      const snapshot = await this.conflictDiscardSnapshot(input.operationIds);
      const now = this.now().getTime();
      for (const [id, confirmation] of this.discardConfirmations)
        if (confirmation.expiresAtMs <= now)
          this.discardConfirmations.delete(id);
      const confirmationId = randomUUID();
      const expiresAtMs = now + 5 * 60_000;
      this.discardConfirmations.set(confirmationId, {
        ...input,
        fingerprint: snapshot.fingerprint,
        expiresAtMs,
      });
      return {
        confirmationId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        operationIds: input.operationIds,
        targets: snapshot.targets,
        preservesVaultAndRecoveryContent: true,
      };
    });
  }

  async discardConflicts(
    input: AuditInput & { confirmationId: string },
  ): Promise<ChangeResult> {
    return this.runMutation(async () => {
      const fingerprint = requestFingerprint({
        kind: "discard_conflict",
        input,
      });
      const replay = this.replay(input.operationId, fingerprint);
      if (replay) return replay;
      this.assertNewOperation(input.operationId);
      const confirmation = this.discardConfirmations.get(input.confirmationId);
      this.discardConfirmations.delete(input.confirmationId);
      if (
        !confirmation ||
        confirmation.actor !== input.actor ||
        confirmation.client !== input.client
      )
        throw new ChangeError("confirmation_invalid");
      if (confirmation.expiresAtMs <= this.now().getTime())
        throw new ChangeError("confirmation_expired");
      const snapshot = await this.conflictDiscardSnapshot(
        confirmation.operationIds,
      );
      if (snapshot.fingerprint !== confirmation.fingerprint)
        throw new ChangeError("confirmation_stale");
      const result: ChangeResult = {
        operationId: input.operationId,
        kind: "discard_conflict",
        path: snapshot.targets[0]?.path ?? "",
        replayed: false,
        warnings: [],
        discardedOperationIds: confirmation.operationIds,
      };
      this.ledger.discardConflicts(
        {
          ...input,
          kind: "discard_conflict",
          observedAt: this.now().toISOString(),
          requestFingerprint: fingerprint,
        },
        confirmation.operationIds,
        result,
      );
      return result;
    });
  }

  async listTrash(): Promise<{ items: TrashItem[] }> {
    return this.runMutation(() => this.listTrashLocked());
  }

  async restoreTrash(input: RestoreTrashInput): Promise<ChangeResult> {
    return this.runMutation(() => this.restoreTrashLocked(input));
  }

  async restoreOwnedTrash(
    input: RestoreTrashInput,
    parentOperationId: string,
  ): Promise<ChangeResult> {
    return this.runMutation(() =>
      this.restoreTrashLocked(input, parentOperationId),
    );
  }

  async purgeTrash(input: PurgeTrashInput): Promise<ChangeResult> {
    return this.runMutation(() => this.purgeTrashLocked(input));
  }

  async undoOperation(input: UndoOperationInput): Promise<ChangeResult> {
    return this.runMutation(() => this.undoOperationLocked(input));
  }

  async undoBatchChild(
    input: UndoOperationInput,
    batchParentOperationId: string,
  ): Promise<ChangeResult> {
    return this.runMutation(() =>
      this.undoOperationLocked(input, batchParentOperationId),
    );
  }

  async redoBatchUndoChild(
    input: UndoOperationInput,
    batchUndoOperationId: string,
  ): Promise<ChangeResult> {
    return this.runMutation(() =>
      this.redoBatchUndoChildLocked(input, batchUndoOperationId),
    );
  }

  async passRecoveryLinkWriteBarrier(
    kind: "move" | "undo",
    index: number,
  ): Promise<void> {
    await this.recoveryLinkWriteBarrier?.(kind, index);
  }

  async passLinkDestinationReplacedBarrier(
    kind: "move" | "undo",
    index: number,
    recovery: boolean,
  ): Promise<void> {
    await this.linkDestinationReplacedBarrier?.(kind, index, recovery);
  }

  private async saveTextLocked(input: SaveTextInput): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "save", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const path = validateMutationPath(input.path);
    const current = await this.readEditable(path);
    const stale = current.revision !== input.baseRevision;
    if (stale && input.autoMerge !== true) {
      throw new ChangeError("revision_conflict");
    }
    if (
      input.frontmatterSource !== undefined &&
      timestampFrontmatterSource(input.frontmatterSource) !==
        input.frontmatterSource
    )
      throw new ChangeError("invalid_frontmatter");
    const preserveIncompleteFrontmatter =
      isMarkdownPath(path) && input.frontmatterSource !== undefined;
    const frontmatterSource = isMarkdownPath(path)
      ? (timestampFrontmatterSource(current.content) ??
        this.ledger.frontmatterSource(path, current.revision) ??
        input.frontmatterSource)
      : undefined;
    const observedAt = this.now();
    const normalize = (
      content: string,
      preserveIncomplete = preserveIncompleteFrontmatter,
    ) => {
      const normalized = normalizeNewlines(content, current.format.newline);
      return isMarkdownPath(path)
        ? saveMarkdown(
            normalized,
            frontmatterSource ?? current.content,
            observedAt,
            current.format.newline,
            current.createdAtEstimate?.value,
            input.authoredAt,
            preserveIncomplete,
          )
        : { content: normalized };
    };
    let unchanged =
      !stale &&
      normalizeNewlines(input.content, current.format.newline) ===
        current.content;
    const managed = unchanged
      ? {
          content: current.content,
          warning: isMarkdownPath(path)
            ? applyManagedTimestamps(
                current.content,
                observedAt,
                current.format.newline,
                true,
                { preserveIncompleteFrontmatter },
              ).warning
            : undefined,
        }
      : normalize(input.content);
    if (stale) {
      const base = await this.readRevision(path, input.baseRevision).catch(
        (error) => {
          if (
            error instanceof ChangeError &&
            (error.code === "revision_not_found" ||
              error.code === "revision_content_unavailable")
          ) {
            throw new ChangeError("revision_conflict");
          }
          throw error;
        },
      );
      if (base.kind !== "text") throw new ChangeError("revision_conflict");
      const normalizedBase = normalize(
        base.content,
        base.frontmatterSource !== undefined,
      );
      const normalizedCurrent = normalize(
        current.content,
        this.ledger.frontmatterSource(path, current.revision) !== undefined,
      );
      if (
        managed.warning ||
        normalizedBase.warning ||
        normalizedCurrent.warning
      ) {
        throw new ChangeError("revision_conflict");
      }
      const merged = mergeText(
        normalizedBase.content,
        managed.content,
        normalizedCurrent.content,
      );
      if (merged === null) throw new ChangeError("revision_conflict");
      unchanged = merged === normalizedCurrent.content;
      managed.content = unchanged ? current.content : merged;
    }
    const bytes = encodeEditableText(managed.content, current.format);
    return this.writeFileChange({
      input,
      kind: "save",
      path,
      bytes,
      baseRevision: current.revision,
      content: managed.content,
      ...(frontmatterSource !== undefined &&
      !timestampFrontmatterSource(managed.content)
        ? { frontmatterSource }
        : {}),
      merged: stale,
      warnings: managed.warning ? [managed.warning] : [],
      observedAt,
      requestFingerprint: fingerprint,
      ...(!unchanged && !managed.warning && current.createdAtEstimate
        ? { payload: { timestampEstimates: [current.createdAtEstimate] } }
        : {}),
    });
  }

  private async createFileLocked(
    input: CreateFileInput,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "create_file", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const path = validateMutationPath(input.path);
    const extension = extname(path).toLowerCase();
    if (!isMarkdownPath(path) && ![".html", ".htm"].includes(extension)) {
      throw new ChangeError("unsupported_file_type");
    }
    const destination = await this.resolveNewDestination(path);
    if (
      input.frontmatterSource !== undefined &&
      timestampFrontmatterSource(input.frontmatterSource) !==
        input.frontmatterSource
    )
      throw new ChangeError("invalid_frontmatter");
    const observedAt = this.now();
    const managed = isMarkdownPath(path)
      ? applyManagedTimestamps(
          input.content ?? "",
          input.authoredAt ?? observedAt,
          "lf",
          true,
          {
            createdAtSource: input.frontmatterSource,
            preserveIncompleteFrontmatter:
              input.frontmatterSource !== undefined,
          },
        )
      : { content: input.content ?? "" };
    const bytes = new TextEncoder().encode(managed.content);
    return this.writeFileChange({
      input,
      kind: "create_file",
      path,
      bytes,
      content: managed.content,
      ...(isMarkdownPath(path) &&
      input.frontmatterSource !== undefined &&
      !timestampFrontmatterSource(managed.content)
        ? { frontmatterSource: input.frontmatterSource }
        : {}),
      warnings: managed.warning ? [managed.warning] : [],
      observedAt,
      destination,
      replaceExisting: false,
      requestFingerprint: fingerprint,
    });
  }

  private async createDirectoryLocked(
    input: CreateDirectoryInput,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "create_directory", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const path = validateMutationPath(input.path);
    const destination = await this.resolveNewDestination(path);
    const observedAt = this.now().toISOString();
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "create_directory",
      path,
      replayed: false,
      warnings: [],
    };
    this.ledger.recordPending({
      ...input,
      kind: "create_directory",
      destinationPath: path,
      observedAt,
      requestFingerprint: fingerprint,
      payload: { result },
    });
    try {
      await mkdir(destination);
    } catch (error) {
      if (pathChanged(error)) {
        await this.markFailed(input.operationId, "conflict");
        throw new ChangeError("revision_conflict");
      }
      if (isWriteRefused(error))
        await this.markFailed(input.operationId, "rolled_back");
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        await this.markFailed(input.operationId, "conflict");
        throw new ChangeError("destination_exists");
      }
      throw error;
    }
    await syncDirectory(dirname(destination));
    await this.createDirectoryCommitBarrier?.();
    result.revision = await this.checkPublished(input.operationId, () =>
      directoryTreeRevision(destination),
    );
    if (result.revision !== EMPTY_DIRECTORY_TREE_REVISION) {
      await this.markFailed(input.operationId, "conflict");
      throw new ChangeError("revision_conflict");
    }
    this.ledger.updatePendingPayload(input.operationId, { result });
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async uploadFileLocked(
    input: UploadFileInput,
    batchParentOperationId?: string,
    expectedContentRevision?: string,
    staged?: StagedUpload,
  ): Promise<ChangeResult> {
    const intendedRevision =
      expectedContentRevision ?? hashBytes(input.content);
    const fingerprint = requestFingerprint(
      { kind: "upload", input },
      () => intendedRevision,
    );
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const requestedPath = validateMutationPath(input.path);
    const requestedName = basename(requestedPath);
    if (isExplorerExcludedName(requestedName)) {
      throw new ChangeError("invalid_vault_path");
    }
    const directory = dirname(requestedPath).split(sep).join("/");
    const parentPath = directory === "." ? "" : directory;
    const parent = parentPath
      ? await this.resolveExisting(parentPath)
      : await this.resolveVaultRoot();
    if (!(await lstat(parent)).isDirectory()) {
      throw new ChangeError("vault_path_not_found");
    }

    const requestedExtension =
      extname(requestedPath).toLocaleLowerCase("en-US");
    let uploadCommitBarrierPassed = false;
    const passUploadCommitBarrier = async () => {
      if (uploadCommitBarrierPassed) return;
      uploadCommitBarrierPassed = true;
      await this.uploadCommitBarrier?.();
    };
    const entries = await readdir(parent, { withFileTypes: true });
    for (const entry of entries) {
      if (
        input.deduplicate === false ||
        input.exactPath === true ||
        !entry.isFile() ||
        entry.name.startsWith(".slate-tmp-") ||
        extname(entry.name).toLocaleLowerCase("en-US") !== requestedExtension
      ) {
        continue;
      }
      const existingPath = parentPath
        ? `${parentPath}/${entry.name}`
        : entry.name;
      let existing: Awaited<ReturnType<VaultReader["readRaw"]>>;
      try {
        existing = await this.reader.readRaw(existingPath);
      } catch (error) {
        if (
          error instanceof VaultError &&
          error.code === "vault_path_not_found"
        ) {
          continue;
        }
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (existing.revision !== intendedRevision) continue;
      await passUploadCommitBarrier();
      try {
        existing = await this.reader.readRaw(existingPath);
      } catch (error) {
        if (
          (error instanceof VaultError &&
            error.code === "vault_path_not_found") ||
          (error as NodeJS.ErrnoException).code === "ENOENT"
        ) {
          break;
        }
        throw error;
      }
      if (existing.revision !== intendedRevision) break;
      const observedAt = this.now().toISOString();
      const result: ChangeResult = {
        operationId: input.operationId,
        kind: "upload",
        path: existingPath,
        revision: existing.revision,
        updatedAt: existing.updatedAt,
        replayed: false,
        warnings: ["asset_reused"],
      };
      this.ledger.recordPending({
        operationId: input.operationId,
        actor: input.actor,
        client: input.client,
        kind: "upload",
        sourcePath: requestedPath,
        destinationPath: existingPath,
        intendedRevision,
        observedAt,
        requestFingerprint: fingerprint,
        payload: { result, uploadReused: true, batchParentOperationId },
      });
      this.ledger.complete(input.operationId, result, {
        path: existingPath,
        revision: existing.revision,
        actor: input.actor,
        client: input.client,
        observedAt,
      });
      return result;
    }

    const extension = extname(requestedName);
    const stem = basename(requestedName, extension);
    const occupied = new Set(
      entries.map((entry) =>
        entry.name.normalize("NFC").toLocaleLowerCase("en-US"),
      ),
    );
    let destinationName = requestedName;
    if (
      input.exactPath &&
      occupied.has(requestedName.normalize("NFC").toLocaleLowerCase("en-US"))
    )
      throw new ChangeError("destination_exists");
    for (
      let suffix = 2;
      occupied.has(destinationName.normalize("NFC").toLocaleLowerCase("en-US"));
      suffix += 1
    ) {
      destinationName = `${stem}-${suffix}${extension}`;
    }
    const path = parentPath
      ? `${parentPath}/${destinationName}`
      : destinationName;
    await passUploadCommitBarrier();
    const observedAt = this.now();
    return this.writeFileChange({
      input,
      kind: "upload",
      path,
      bytes: input.content,
      warnings: [],
      observedAt,
      destination: await resolveWriteSafePath(this.vaultRoot, path),
      replaceExisting: false,
      requestFingerprint: fingerprint,
      payload: { batchParentOperationId },
      expectedContentRevision: intendedRevision,
      staged,
    });
  }

  private async uploadFilesLocked(
    request: BatchUploadInput,
    staged?: StagedUpload,
  ): Promise<ChangeResult> {
    const input = {
      ...request,
      items: request.items.map((item) => ({ ...item })),
    };
    const contentRevisions: string[] = [];
    const fingerprint = requestFingerprint(
      { kind: "batch_upload", input },
      (bytes) => {
        const revision = staged?.revision ?? hashBytes(bytes);
        contentRevisions.push(revision);
        return revision;
      },
    );
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    if (input.items.length === 0) {
      throw new ChangeError("invalid_vault_path");
    }
    if (input.exactPath) {
      const requested = new Set<string>();
      for (const item of input.items) {
        const path = validateMutationPath(item.path);
        const parentPath = dirname(path) === "." ? "" : dirname(path);
        const parent = parentPath
          ? await this.resolveExisting(parentPath)
          : await this.resolveVaultRoot();
        const name = basename(path).normalize("NFC").toLocaleLowerCase("en-US");
        const foldedPath = path.normalize("NFC").toLocaleLowerCase("en-US");
        if (
          requested.has(foldedPath) ||
          (await readdir(parent)).some(
            (entry) =>
              entry.normalize("NFC").toLocaleLowerCase("en-US") === name,
          )
        )
          throw new ChangeError("destination_exists");
        requested.add(foldedPath);
      }
    }
    const childOperationIds = input.items.map(
      (_, index) => `${input.operationId}:upload:${index}`,
    );
    for (const childOperationId of childOperationIds) {
      this.assertNewOperation(childOperationId);
    }
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "batch_upload",
      path: input.items[0]?.path ?? "",
      replayed: false,
      warnings: [],
      uploadedEntries: [],
    };
    const batchUpload = {
      version: 1,
      phase: "uploads_pending",
      items: input.items.map((item, index) => ({
        path: item.path,
        revision: contentRevisions[index],
      })),
      childOperationIds,
      rollbackOperationIds: childOperationIds.map(
        (_, index) => `${input.operationId}:rollback:${index}`,
      ),
    };
    this.ledger.recordPending({
      ...input,
      kind: "batch_upload",
      observedAt: this.now().toISOString(),
      requestFingerprint: fingerprint,
      payload: { result, batchUpload },
    });
    const completedChildOperationIds: string[] = [];
    try {
      for (const [index, item] of input.items.entries()) {
        const child = await this.uploadFileLocked(
          {
            operationId: childOperationIds[index] ?? "",
            actor: input.actor,
            client: input.client,
            path: item.path,
            content: item.content,
            deduplicate: false,
            exactPath: input.exactPath,
          },
          input.operationId,
          contentRevisions[index],
          staged,
        );
        completedChildOperationIds.push(child.operationId);
        result.uploadedEntries?.push({
          path: child.path,
          revision: child.revision ?? "",
        });
        await this.batchUploadChildCompletedBarrier?.(index);
      }
    } catch (error) {
      this.ledger.updatePendingPayload(input.operationId, {
        result,
        batchUpload: { ...batchUpload, phase: "rollback_pending" },
      });
      const failedChild = this.ledger.getOperation(
        childOperationIds[completedChildOperationIds.length] ?? "",
      );
      let rolledBack =
        !failedChild ||
        failedChild.state === "rolled_back" ||
        failedChild.state === "completed";
      const rollbackTargets =
        failedChild?.state === "completed"
          ? [...completedChildOperationIds, failedChild.operationId]
          : completedChildOperationIds;
      for (const targetOperationId of [...rollbackTargets].reverse()) {
        const index = childOperationIds.indexOf(targetOperationId);
        try {
          await this.undoOperationLocked(
            {
              operationId: `${input.operationId}:rollback:${index}`,
              actor: input.actor,
              client: input.client,
              targetOperationId,
            },
            input.operationId,
          );
        } catch {
          rolledBack = false;
        }
      }
      if (rolledBack) {
        await this.markFailed(input.operationId, "rolled_back");
        return toChangeError(error);
      }
      await this.markFailed(input.operationId, "conflict");
      throw new ChangeError("batch_upload_partial");
    }
    this.ledger.updatePendingPayload(input.operationId, {
      result,
      batchUpload: { ...batchUpload, phase: "uploads_complete" },
    });
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async moveEntriesLocked(
    input: BatchMoveInput,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "batch_move", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const confirmation = input.confirmationId
      ? this.batchMoveConfirmations.get(input.confirmationId)
      : undefined;
    if (input.confirmationId) {
      this.batchMoveConfirmations.delete(input.confirmationId);
    }
    if (!confirmation) {
      throw new ChangeError(
        input.confirmationId ? "confirmation_invalid" : "confirmation_required",
      );
    }
    if (this.now().getTime() >= confirmation.expiresAtMs) {
      throw new ChangeError("confirmation_expired");
    }
    const prepared = await this.prepareBatchMovePlan(
      input,
      confirmation.preparedLinks,
    );
    if (
      confirmation.actor !== input.actor ||
      confirmation.client !== input.client ||
      JSON.stringify(confirmation.moves) !== JSON.stringify(prepared.moves)
    ) {
      throw new ChangeError("confirmation_invalid");
    }
    if (confirmation.fingerprint !== prepared.fingerprint) {
      throw new ChangeError("confirmation_stale");
    }
    const childOperationIds = prepared.moves.map(
      (_, index) => `${input.operationId}:move:${index}`,
    );
    for (const childOperationId of childOperationIds) {
      this.assertNewOperation(childOperationId);
    }
    const observedAt = this.now().toISOString();
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "batch_move",
      path: prepared.moves[0]?.destinationPath ?? "",
      destinationPath: prepared.moves[0]?.destinationPath,
      replayed: false,
      warnings: [],
      movedEntries: prepared.moves,
      updatedLinkFiles: prepared.linkPlan.files.length,
      updatedLinkOccurrences: prepared.linkPlan.totalOccurrences,
    };
    const batchMove = {
      version: 1,
      phase: "moves_pending",
      moves: prepared.moves,
      childOperationIds,
      sourceTreeEntries: prepared.sourceTreeEntries,
    };
    this.ledger.recordPending({
      ...input,
      kind: "batch_move",
      observedAt,
      requestFingerprint: fingerprint,
      payload: { result, batchMove },
    });
    const completed: string[] = [];
    const warnings = new Set<string>();
    try {
      for (const [index, move] of prepared.moves.entries()) {
        const childInput: MoveEntryInput = {
          operationId: childOperationIds[index] ?? "",
          actor: input.actor,
          client: input.client,
          sourcePath: move.sourcePath,
          destinationPath: move.destinationPath,
        };
        const isLast = index === prepared.moves.length - 1;
        const priorMoves = prepared.moves.slice(0, index);
        const movePriorPath = (path: string) =>
          priorMoves.reduce(
            (currentPath, priorMove) =>
              movedSnapshotPath(
                currentPath,
                priorMove.sourcePath,
                priorMove.destinationPath,
              ),
            path,
          );
        const adjustedEntrySnapshot = prepared.entrySnapshot.map(
          ([type, path]) => [type, movePriorPath(path)] as const,
        );
        const adjustedMarkdownSnapshot = prepared.markdownSnapshot.map(
          ([path, revision]) => [movePriorPath(path), revision] as const,
        );
        let adjustedFiles: PreparedLinkRewrite[] = [];
        if (isLast) {
          const finalFiles = await Promise.all(
            prepared.files.map(async (file) => {
              const path = movePriorPath(file.path);
              const current = await this.readEditable(path);
              return {
                ...file,
                path,
                movedPath: prepared.moves.reduce(
                  (currentPath, batchMoveItem) =>
                    movedSnapshotPath(
                      currentPath,
                      batchMoveItem.sourcePath,
                      batchMoveItem.destinationPath,
                    ),
                  file.path,
                ),
                revision: current.revision,
                format: current.format,
              };
            }),
          );
          adjustedFiles = finalFiles;
        }
        const childPrepared: PreparedMovePlan = {
          fingerprint: prepared.fingerprint,
          sourceRevision: prepared.sourceRevisions[index]?.[1],
          linkPlan: {
            sourcePath: move.sourcePath,
            destinationPath: move.destinationPath,
            files: adjustedFiles,
            totalOccurrences: isLast ? prepared.linkPlan.totalOccurrences : 0,
          },
          files: adjustedFiles,
          entrySnapshot: adjustedEntrySnapshot,
          markdownSnapshot: adjustedMarkdownSnapshot,
        };
        const childResult = await this.moveEntryLocked(
          childInput,
          childPrepared,
          {
            skipPreparedSnapshotChecks: !isLast,
            batchParentOperationId: input.operationId,
          },
        );
        completed.push(childResult.operationId);
        for (const warning of childResult.warnings) warnings.add(warning);
      }
    } catch (error) {
      this.ledger.updatePendingPayload(input.operationId, {
        result,
        batchMove: { ...batchMove, phase: "rollback_pending" },
      });
      const failedChildOperationId = childOperationIds[completed.length];
      const failedChild = failedChildOperationId
        ? this.ledger.getOperation(failedChildOperationId)
        : undefined;
      let rolledBack =
        failedChild === undefined || failedChild.state === "rolled_back";
      const rollbackTargets =
        failedChild?.state === "completed"
          ? [...completed, failedChild.operationId]
          : completed;
      for (const targetOperationId of [...rollbackTargets].reverse()) {
        const childIndex = childOperationIds.indexOf(targetOperationId);
        try {
          await this.undoOperationLocked(
            {
              operationId: `${input.operationId}:rollback:${childIndex}`,
              actor: input.actor,
              client: input.client,
              targetOperationId,
            },
            input.operationId,
          );
        } catch {
          rolledBack = false;
        }
      }
      if (rolledBack) {
        await this.markFailed(input.operationId, "rolled_back");
        return toChangeError(error);
      }
      await this.markFailed(input.operationId, "conflict");
      throw new ChangeError("batch_move_partial");
    }
    await this.batchMoveChildrenCompletedBarrier?.();
    const updatedLinks: NonNullable<ChangeResult["updatedLinks"]> = [];
    for (const path of prepared.linkPlan.files
      .map((file) => file.movedPath)
      .sort()) {
      try {
        const current = await this.reader.readRaw(path);
        updatedLinks.push({ path, revision: current.revision });
      } catch (error) {
        if (
          !(error instanceof VaultError) ||
          error.code !== "vault_path_not_found"
        )
          throw error;
        await this.assertVaultPresent();
      }
    }
    result.warnings = [...warnings];
    result.updatedLinks = updatedLinks;
    const storedBatchMove = parseStoredBatchMove(batchMove);
    if (!storedBatchMove) throw new ChangeError("vault_unavailable");
    const completedSourceRevisions = completedBatchMoveRevisions(
      storedBatchMove,
      childOperationIds.map((id) => this.ledger.getOperation(id)),
    );
    this.ledger.updatePendingPayload(input.operationId, {
      result,
      batchMove: {
        ...batchMove,
        phase: "moves_complete",
        ...(completedSourceRevisions ? { completedSourceRevisions } : {}),
      },
    });
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async moveEntryLocked(
    input: MoveEntryInput,
    confirmedPrepared?: PreparedMovePlan,
    options: {
      skipPreparedSnapshotChecks?: boolean;
      batchParentOperationId?: string;
    } = {},
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "move", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const sourcePath = validateMutationPath(input.sourcePath);
    const destinationPath = validateMutationPath(input.destinationPath);
    const prepared =
      confirmedPrepared ??
      (await this.confirmMovePlan({
        ...input,
        sourcePath,
        destinationPath,
      }));
    const source = await this.resolveExistingEntry(sourcePath);
    const sourceStatus = await lstat(source);
    if (
      sourceStatus.isDirectory() &&
      isStrictDescendant(destinationPath, sourcePath)
    ) {
      throw new ChangeError("invalid_vault_path");
    }
    const destination = await this.resolveNewDestination(
      destinationPath,
      source,
    );
    let fileRevision: string | undefined;
    if (sourceStatus.isFile() || sourceStatus.isSymbolicLink()) {
      fileRevision = await hashFileOrSymlink(source);
      if (
        fileRevision !== prepared.sourceRevision ||
        (input.baseRevision && input.baseRevision !== fileRevision)
      ) {
        throw new ChangeError("revision_conflict");
      }
    } else if (sourceStatus.isDirectory()) {
      if (
        (await directoryTreeRevision(source, true)) !== prepared.sourceRevision
      ) {
        throw new ChangeError("confirmation_stale");
      }
    } else {
      throw new ChangeError("unsupported_entry_type");
    }
    const observedAt = this.now().toISOString();
    let stagedLinks: Array<
      StagedLinkUpdate & Pick<PreparedLinkRewrite, "timestampEstimate">
    >;
    try {
      stagedLinks = await this.stageMovedLinks(
        prepared.files,
        input.operationId,
        observedAt,
      );
      await this.moveLinksStagedBarrier?.();
      if (!options.skipPreparedSnapshotChecks) {
        await this.assertPreparedMoveSnapshot(prepared);
      }
    } catch (error) {
      await this.removeStagedLinkData(input.operationId);
      throw error;
    }
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "move",
      path: destinationPath,
      destinationPath,
      originalPath: sourcePath,
      revision: fileRevision,
      replayed: false,
      warnings: [],
      updatedLinkFiles: prepared.files.length,
      updatedLinkOccurrences: prepared.linkPlan.totalOccurrences,
    };
    const linkMove = {
      version: 1,
      phase: "move_pending",
      files: stagedLinks.map(
        ({ timestampEstimate: _timestampEstimate, ...file }) => file,
      ),
      totalOccurrences: prepared.linkPlan.totalOccurrences,
      sourceRevision: prepared.sourceRevision,
      entrySnapshot: prepared.entrySnapshot,
      markdownSnapshot: prepared.markdownSnapshot,
    };
    const timestampEstimates = stagedLinks.flatMap((file) =>
      file.timestampEstimate
        ? [{ path: file.movedPath, ...file.timestampEstimate }]
        : [],
    );
    this.ledger.recordPending({
      ...input,
      kind: "move",
      sourcePath,
      destinationPath,
      baseRevision: fileRevision,
      intendedRevision: fileRevision,
      observedAt,
      requestFingerprint: fingerprint,
      payload: {
        result,
        sourceIdentity: { dev: sourceStatus.dev, ino: sourceStatus.ino },
        linkMove,
        ...(timestampEstimates.length ? { timestampEstimates } : {}),
        ...(options.batchParentOperationId
          ? { batchParentOperationId: options.batchParentOperationId }
          : {}),
      },
    });
    let moved = false;
    const writtenLinks: WrittenLinkUpdate[] = [];
    try {
      await renameNoReplaceAndSync(source, destination, {
        afterMove: this.moveAfterCommitBarrier,
        afterSourceCheck: this.moveSourceCommitBarrier,
        beforeCommit: this.moveCommitBarrier,
        expectedRevision: fileRevision,
        treeRevision: (path) => directoryTreeRevision(path, true),
        expectedTreeRevision: sourceStatus.isDirectory()
          ? prepared.sourceRevision
          : undefined,
        expectedSource: {
          dev: sourceStatus.dev,
          ino: sourceStatus.ino,
        },
      });
      moved = true;
      this.ledger.updatePendingPayload(input.operationId, {
        result,
        sourceIdentity: { dev: sourceStatus.dev, ino: sourceStatus.ino },
        linkMove: { ...linkMove, phase: "links_pending" },
        ...(timestampEstimates.length ? { timestampEstimates } : {}),
        ...(options.batchParentOperationId
          ? { batchParentOperationId: options.batchParentOperationId }
          : {}),
      });
      await this.writeStagedMovedLinks(
        stagedLinks,
        input.operationId,
        writtenLinks,
      );
      if (!options.skipPreparedSnapshotChecks) {
        await this.assertPreparedMoveSnapshot(prepared, {
          sourcePath,
          destinationPath,
          writtenLinks,
        });
      }
    } catch (error) {
      if (moved) {
        this.ledger.updatePendingPayload(input.operationId, {
          result,
          sourceIdentity: { dev: sourceStatus.dev, ino: sourceStatus.ino },
          linkMove: { ...linkMove, phase: "rollback_pending" },
          ...(timestampEstimates.length ? { timestampEstimates } : {}),
          ...(options.batchParentOperationId
            ? { batchParentOperationId: options.batchParentOperationId }
            : {}),
        });
        const rolledBack = await this.rollbackMovedLinks(
          writtenLinks,
          source,
          destination,
          input.operationId,
        );
        await this.markFailed(
          input.operationId,
          rolledBack ? "rolled_back" : "conflict",
        );
      }
      if (!moved)
        return this.failRename(input.operationId, error, source, destination);
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new ChangeError("destination_exists");
      return toChangeError(error);
    }
    const movedSourceUpdate = writtenLinks.find(
      (link) => link.movedPath === destinationPath,
    );
    if (movedSourceUpdate) result.revision = movedSourceUpdate.afterRevision;
    const warnings = new Set(result.warnings);
    for (const link of writtenLinks) {
      if (link.warning) warnings.add(link.warning);
    }
    result.warnings = [...warnings];
    result.updatedLinks = writtenLinks.map((link) => ({
      path: link.movedPath,
      revision: link.afterRevision,
    }));
    const completedSourceRevision =
      sourceStatus.isFile() || sourceStatus.isSymbolicLink()
        ? (result.revision ?? fileRevision)
        : await this.checkPublished(input.operationId, () =>
            directoryTreeRevision(destination, true),
          );
    this.ledger.updatePendingPayload(input.operationId, {
      result,
      sourceIdentity: { dev: sourceStatus.dev, ino: sourceStatus.ino },
      linkMove: {
        ...linkMove,
        phase: "links_complete",
        completedSourceRevision,
      },
      ...(timestampEstimates.length ? { timestampEstimates } : {}),
      ...(options.batchParentOperationId
        ? { batchParentOperationId: options.batchParentOperationId }
        : {}),
    });
    const revisions = new Map<
      string,
      Omit<import("../storage/ledger").RevisionRecord, "operationId">
    >();
    if (fileRevision) {
      revisions.set(destinationPath, {
        path: destinationPath,
        revision: result.revision ?? fileRevision,
        actor: input.actor,
        client: input.client,
        observedAt,
      });
    }
    for (const link of writtenLinks) {
      revisions.set(link.movedPath, {
        path: link.movedPath,
        revision: link.afterRevision,
        actor: input.actor,
        client: input.client,
        observedAt,
      });
    }
    await this.completePublishedEntry(
      input,
      result,
      observedAt,
      [...revisions.values()],
      completedSourceRevision,
    );
    return result;
  }

  private async confirmMovePlan(
    input: MoveEntryInput & { sourcePath: string; destinationPath: string },
  ): Promise<PreparedMovePlan> {
    const confirmation = input.confirmationId
      ? this.moveConfirmations.get(input.confirmationId)
      : undefined;
    if (input.confirmationId)
      this.moveConfirmations.delete(input.confirmationId);
    if (input.confirmationId && !confirmation) {
      throw new ChangeError("confirmation_invalid");
    }
    if (confirmation) {
      if (this.now().getTime() >= confirmation.expiresAtMs) {
        throw new ChangeError("confirmation_expired");
      }
      if (
        confirmation.actor !== input.actor ||
        confirmation.client !== input.client ||
        confirmation.sourcePath !== input.sourcePath ||
        confirmation.destinationPath !== input.destinationPath
      ) {
        throw new ChangeError("confirmation_invalid");
      }
    }
    const prepared = await this.prepareMovePlan(
      input,
      confirmation?.preparedLinks,
    );
    if (confirmation && confirmation.fingerprint !== prepared.fingerprint) {
      throw new ChangeError("confirmation_stale");
    }
    if (!confirmation && prepared.linkPlan.totalOccurrences > 0) {
      throw new ChangeError("confirmation_required");
    }
    return prepared;
  }

  private async undoOperationLocked(
    input: UndoOperationInput,
    authorizedBatchParentOperationId?: string,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "undo", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const target = this.ledger.getOperation(input.targetOperationId);
    if (target?.state === "completed" && target.kind === "batch_save") {
      const batch = parseStoredBatchSave(target.payload.batchSave);
      if (!batch) throw new ChangeError("operation_not_undoable");
      for (const file of batch.files)
        await this.revisionStore.readBytes(file.beforeRevision);
      return this.startBatchSave(
        input,
        batch.files.map((file) => ({
          path: file.path,
          beforeRevision: file.afterRevision,
          afterRevision: file.beforeRevision,
          frontmatterSource: this.ledger.frontmatterSource(
            file.path,
            file.beforeRevision,
          ),
        })),
        this.now().toISOString(),
        fingerprint,
        [],
        target.operationId,
      );
    }
    if (
      target?.state === "completed" &&
      (target.kind === "save" || target.kind === "restore_revision")
    ) {
      if (
        !target.destinationPath ||
        !target.baseRevision ||
        !target.intendedRevision ||
        !(await this.revisionStore.has(target.baseRevision))
      )
        throw new ChangeError("operation_not_undoable");
      return this.writeFileChange({
        input,
        kind: "undo",
        path: validateMutationPath(target.destinationPath),
        frontmatterSource: this.ledger.frontmatterSource(
          target.destinationPath,
          target.baseRevision,
        ),
        bytes: await this.revisionStore.readBytes(target.baseRevision),
        baseRevision: target.intendedRevision,
        warnings: [],
        observedAt: this.now(),
        requestFingerprint: fingerprint,
        undoneOperationId: target.operationId,
        payload: { revisionUndo: true },
      });
    }
    const batchParentOperationId = target?.payload.batchParentOperationId;
    if (
      typeof batchParentOperationId === "string" &&
      batchParentOperationId !== authorizedBatchParentOperationId
    ) {
      throw new ChangeError("operation_not_undoable");
    }
    if (target?.state === "completed" && target.kind === "batch_move") {
      return this.undoBatchMoveLocked(input, target, fingerprint);
    }
    if (target?.state === "completed" && target.kind === "batch_upload") {
      return this.undoBatchUploadLocked(input, target, fingerprint);
    }
    if (target?.state === "completed" && target.kind === "batch_duplicate") {
      return this.undoBatchDuplicateLocked(input, target, fingerprint);
    }
    if (target?.state === "completed" && target.kind === "batch_trash") {
      return this.undoBatchTrashLocked(input, target, fingerprint);
    }
    if (
      target?.state === "completed" &&
      (target.kind === "create_file" ||
        target.kind === "create_directory" ||
        target.kind === "duplicate" ||
        target.kind === "restore" ||
        (target.kind === "upload" && target.payload.uploadReused !== true))
    ) {
      return this.undoCreatedEntryLocked(input, target, fingerprint);
    }
    if (target?.state === "completed" && target.kind === "trash") {
      return this.undoTrashOperationLocked(input, target, fingerprint);
    }
    if (
      target?.state !== "completed" ||
      target.kind !== "move" ||
      !target.sourcePath ||
      !target.destinationPath
    ) {
      throw new ChangeError("operation_not_undoable");
    }
    const sourcePath = validateMutationPath(target.destinationPath);
    const destinationPath = validateMutationPath(target.sourcePath);
    const source = await this.resolveExistingEntry(sourcePath);
    const sourceStatus = await lstat(source);
    const destination = await this.resolveNewDestination(
      destinationPath,
      source,
    );
    const storedLinkMove = parseStagedLinkMove(target.payload.linkMove);
    const linkMove =
      storedLinkMove ??
      (target.intendedRevision
        ? {
            phase: "links_complete" as const,
            files: [],
            completedSourceRevision: target.intendedRevision,
          }
        : undefined);
    if (!linkMove?.completedSourceRevision) {
      throw new ChangeError("operation_not_undoable");
    }
    let currentSourceRevision: string;
    if (sourceStatus.isFile() || sourceStatus.isSymbolicLink()) {
      currentSourceRevision = await hashFileOrSymlink(source);
    } else if (sourceStatus.isDirectory()) {
      currentSourceRevision = await directoryTreeRevision(source, true);
    } else {
      throw new ChangeError("unsupported_entry_type");
    }
    if (currentSourceRevision !== linkMove.completedSourceRevision) {
      throw new ChangeError("revision_conflict");
    }

    const staged = await Promise.all(
      linkMove.files.map(async (file) => {
        const absolute = await resolveWriteSafePath(
          this.vaultRoot,
          file.movedPath,
        );
        if ((await hashFile(absolute)) !== file.afterRevision) {
          throw new ChangeError("revision_conflict");
        }
        const [beforeBytes, afterBytes] = await Promise.all([
          this.readStagedBytes(file.beforeStatePath, file.beforeRevision),
          this.readStagedBytes(file.afterStatePath, file.afterRevision),
        ]);
        return { file, beforeBytes, afterBytes };
      }),
    );
    const observedAt = this.now().toISOString();
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "undo",
      path: destinationPath,
      destinationPath,
      originalPath: sourcePath,
      undoneOperationId: target.operationId,
      revision: target.intendedRevision,
      replayed: false,
      warnings: [],
      updatedLinkFiles: linkMove.files.length,
      updatedLinkOccurrences:
        typeof (target.payload.linkMove as Record<string, unknown> | undefined)
          ?.totalOccurrences === "number"
          ? ((target.payload.linkMove as Record<string, unknown>)
              .totalOccurrences as number)
          : 0,
    };
    const undoMove = {
      version: 1,
      phase: "move_pending",
      targetOperationId: target.operationId,
      completedSourceRevision: linkMove.completedSourceRevision,
      files: linkMove.files,
      result,
      sourceIdentity: { dev: sourceStatus.dev, ino: sourceStatus.ino },
    };
    this.ledger.recordPending({
      ...input,
      kind: "undo",
      sourcePath,
      destinationPath,
      baseRevision: currentSourceRevision,
      intendedRevision: target.intendedRevision,
      observedAt,
      requestFingerprint: fingerprint,
      payload: { undoMove },
    });
    let moved = false;
    const written: typeof staged = [];
    try {
      await renameNoReplaceAndSync(source, destination, {
        expectedRevision:
          sourceStatus.isFile() || sourceStatus.isSymbolicLink()
            ? currentSourceRevision
            : undefined,
        treeRevision: (path) => directoryTreeRevision(path, true),
        expectedTreeRevision: sourceStatus.isDirectory()
          ? currentSourceRevision
          : undefined,
        expectedSource: { dev: sourceStatus.dev, ino: sourceStatus.ino },
      });
      moved = true;
      this.ledger.updatePendingPayload(input.operationId, {
        undoMove: { ...undoMove, phase: "links_pending" },
      });
      for (const [index, item] of staged.entries()) {
        const absolute = await resolveWriteSafePath(
          this.vaultRoot,
          item.file.path,
        );
        if ((await hashFile(absolute)) !== item.file.afterRevision) {
          throw new ChangeError("revision_conflict");
        }
        try {
          await writeAtomicFile(
            absolute,
            join(
              dirname(absolute),
              `.slate-tmp-${operationToken(input.operationId)}-undo-${index}`,
            ),
            item.beforeBytes,
            {
              expectedRevision: item.file.afterRevision,
              onDestinationReplaced: () =>
                this.passLinkDestinationReplacedBarrier("undo", index, false),
            },
          );
        } catch (error) {
          if (error instanceof AtomicWriteCommittedError) written.push(item);
          throw error;
        }
        written.push(item);
      }
    } catch (error) {
      if (moved) {
        this.ledger.updatePendingPayload(input.operationId, {
          undoMove: { ...undoMove, phase: "rollback_pending" },
        });
        const rolledBack = await this.rollbackUndoMove(
          written,
          source,
          destination,
          input.operationId,
        );
        await this.markFailed(
          input.operationId,
          rolledBack ? "rolled_back" : "conflict",
        );
      } else
        return this.failRename(input.operationId, error, source, destination);
      return toChangeError(error);
    }
    this.ledger.updatePendingPayload(input.operationId, {
      undoMove: { ...undoMove, phase: "links_complete" },
    });
    result.updatedLinks = staged.map((item) => ({
      path: item.file.path,
      revision: item.file.beforeRevision,
    }));
    const revisions = new Map<
      string,
      Omit<import("../storage/ledger").RevisionRecord, "operationId">
    >();
    if (target.intendedRevision) {
      revisions.set(destinationPath, {
        path: destinationPath,
        revision: target.intendedRevision,
        actor: input.actor,
        client: input.client,
        observedAt,
      });
    }
    for (const item of staged) {
      revisions.set(item.file.path, {
        path: item.file.path,
        revision: item.file.beforeRevision,
        actor: input.actor,
        client: input.client,
        observedAt,
      });
    }
    await this.completePublishedEntry(input, result, observedAt, [
      ...revisions.values(),
    ]);
    return result;
  }

  private async undoCreatedEntryLocked(
    input: UndoOperationInput,
    target: StoredOperation,
    fingerprint: string,
  ): Promise<ChangeResult> {
    const path = target.destinationPath
      ? validateMutationPath(target.destinationPath)
      : undefined;
    const revision =
      typeof target.result?.revision === "string"
        ? target.result.revision
        : (target.intendedRevision ??
          (typeof target.payload.duplicateTreeRevision === "string"
            ? target.payload.duplicateTreeRevision
            : undefined));
    if (!path || !revision) {
      throw new ChangeError("operation_not_undoable");
    }
    const inverseOperationId = `${input.operationId}:inverse`;
    this.assertNewOperation(inverseOperationId);
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "undo",
      path,
      undoneOperationId: target.operationId,
      replayed: false,
      warnings: [],
    };
    const operationUndo = {
      version: 1,
      phase: "inverse_pending",
      targetOperationId: target.operationId,
      inverseOperationId,
      inverseKind: "trash",
      result,
    };
    this.ledger.recordPending({
      ...input,
      kind: "undo",
      sourcePath: path,
      baseRevision: revision,
      observedAt: this.now().toISOString(),
      requestFingerprint: fingerprint,
      payload: { operationUndo },
    });
    let inverse: ChangeResult;
    try {
      inverse = await this.trashEntryLocked(
        {
          operationId: inverseOperationId,
          actor: input.actor,
          client: input.client,
          path,
          baseRevision: revision,
        },
        input.operationId,
      );
    } catch (error) {
      await this.settleFailedOperationUndo(
        input.operationId,
        inverseOperationId,
      );
      throw error;
    }
    Object.assign(result, {
      trashId: inverse.trashId,
      originalPath: inverse.originalPath,
      revision: inverse.revision,
      updatedAt: inverse.updatedAt,
      warnings: inverse.warnings,
    });
    this.ledger.updatePendingPayload(input.operationId, {
      operationUndo: {
        ...operationUndo,
        phase: "inverse_complete",
        result,
      },
    });
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async undoTrashOperationLocked(
    input: UndoOperationInput,
    target: StoredOperation,
    fingerprint: string,
  ): Promise<ChangeResult> {
    const trashId =
      typeof target.result?.trashId === "string"
        ? target.result.trashId
        : undefined;
    const path =
      typeof target.result?.originalPath === "string"
        ? validateMutationPath(target.result.originalPath)
        : undefined;
    const revision =
      typeof target.result?.revision === "string"
        ? target.result.revision
        : target.intendedRevision;
    if (!trashId || !path || !revision) {
      throw new ChangeError("operation_not_undoable");
    }
    const inverseOperationId = `${input.operationId}:inverse`;
    this.assertNewOperation(inverseOperationId);
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "undo",
      path,
      destinationPath: path,
      undoneOperationId: target.operationId,
      replayed: false,
      warnings: [],
    };
    const operationUndo = {
      version: 1,
      phase: "inverse_pending",
      targetOperationId: target.operationId,
      inverseOperationId,
      inverseKind: "restore",
      result,
    };
    this.ledger.recordPending({
      ...input,
      kind: "undo",
      sourcePath: target.trashPath,
      destinationPath: path,
      baseRevision: revision,
      observedAt: this.now().toISOString(),
      requestFingerprint: fingerprint,
      payload: { operationUndo },
    });
    let inverse: ChangeResult;
    try {
      inverse = await this.restoreTrashLocked(
        {
          operationId: inverseOperationId,
          actor: input.actor,
          client: input.client,
          trashId,
          baseRevision: revision,
          destinationPath: path,
        },
        input.operationId,
      );
    } catch (error) {
      await this.settleFailedOperationUndo(
        input.operationId,
        inverseOperationId,
      );
      throw error;
    }
    Object.assign(result, {
      destinationPath: inverse.destinationPath,
      revision: inverse.revision,
      updatedAt: inverse.updatedAt,
      warnings: inverse.warnings,
    });
    this.ledger.updatePendingPayload(input.operationId, {
      operationUndo: {
        ...operationUndo,
        phase: "inverse_complete",
        result,
      },
    });
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async settleFailedOperationUndo(
    operationId: string,
    inverseOperationId: string,
  ): Promise<void> {
    const inverse = this.ledger.getOperation(inverseOperationId);
    if (!inverse || inverse.state === "rolled_back") {
      await this.markFailed(operationId, "rolled_back");
    } else if (inverse.state === "conflict") {
      await this.markFailed(operationId, "conflict");
    }
  }

  private async assertMoveOperationUndoable(
    target: StoredOperation,
    expectedSourceRevision?: string,
  ): Promise<void> {
    if (
      target.state !== "completed" ||
      target.kind !== "move" ||
      !target.sourcePath ||
      !target.destinationPath
    ) {
      throw new ChangeError("operation_not_undoable");
    }
    const sourcePath = validateMutationPath(target.destinationPath);
    const destinationPath = validateMutationPath(target.sourcePath);
    const source = await this.resolveExistingEntry(sourcePath);
    const sourceStatus = await lstat(source);
    await this.resolveNewDestination(destinationPath, source);
    const storedLinkMove = parseStagedLinkMove(target.payload.linkMove);
    const linkMove =
      storedLinkMove ??
      (target.intendedRevision
        ? {
            phase: "links_complete" as const,
            files: [],
            completedSourceRevision: target.intendedRevision,
          }
        : undefined);
    if (!linkMove?.completedSourceRevision) {
      throw new ChangeError("operation_not_undoable");
    }
    const currentSourceRevision =
      sourceStatus.isFile() || sourceStatus.isSymbolicLink()
        ? await hashFileOrSymlink(source)
        : sourceStatus.isDirectory()
          ? await directoryTreeRevision(source, true)
          : undefined;
    if (!currentSourceRevision) {
      throw new ChangeError("unsupported_entry_type");
    }
    if (
      currentSourceRevision !==
      (expectedSourceRevision ?? linkMove.completedSourceRevision)
    ) {
      throw new ChangeError("revision_conflict");
    }
    for (const file of linkMove.files) {
      const absolute = await resolveWriteSafePath(
        this.vaultRoot,
        file.movedPath,
      );
      if ((await hashFile(absolute)) !== file.afterRevision) {
        throw new ChangeError("revision_conflict");
      }
      await this.readStagedBytes(file.beforeStatePath, file.beforeRevision);
      await this.readStagedBytes(file.afterStatePath, file.afterRevision);
    }
  }

  private async undoBatchMoveLocked(
    input: UndoOperationInput,
    target: StoredOperation,
    fingerprint: string,
  ): Promise<ChangeResult> {
    const batch = parseStoredBatchMove(target.payload.batchMove);
    if (
      batch?.phase !== "moves_complete" ||
      batch.completedSourceRevisions?.length !== batch.childOperationIds.length
    ) {
      throw new ChangeError("operation_not_undoable");
    }
    const childTargets = batch.childOperationIds.map((id) =>
      this.ledger.getOperation(id),
    );
    if (childTargets.some((child) => !child)) {
      throw new ChangeError("operation_not_undoable");
    }
    for (const [index, child] of childTargets.entries()) {
      await this.assertMoveOperationUndoable(
        child as StoredOperation,
        batch.completedSourceRevisions[index],
      );
    }
    const childUndoOperationIds = batch.childOperationIds.map(
      (_, index) => `${input.operationId}:undo:${index}`,
    );
    for (const childUndoOperationId of childUndoOperationIds) {
      this.assertNewOperation(childUndoOperationId);
    }
    const reversedMoves = batch.moves.map((move) => ({
      sourcePath: move.destinationPath,
      destinationPath: move.sourcePath,
    }));
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "undo",
      path: batch.moves[0]?.sourcePath ?? "",
      destinationPath: batch.moves[0]?.sourcePath,
      originalPath: batch.moves[0]?.destinationPath,
      undoneOperationId: target.operationId,
      replayed: false,
      warnings: [],
      movedEntries: reversedMoves,
      updatedLinkFiles: target.result?.updatedLinkFiles as number | undefined,
      updatedLinkOccurrences: target.result?.updatedLinkOccurrences as
        | number
        | undefined,
    };
    const batchUndo = {
      version: 1,
      phase: "undos_pending",
      targetOperationId: target.operationId,
      childTargetOperationIds: batch.childOperationIds,
      childUndoOperationIds,
      result,
    };
    this.ledger.recordPending({
      ...input,
      kind: "undo",
      observedAt: this.now().toISOString(),
      requestFingerprint: fingerprint,
      payload: { batchUndo },
    });
    const warnings = new Set<string>();
    const updatedLinks = new Map<string, string>();
    try {
      for (let index = childTargets.length - 1; index >= 0; index -= 1) {
        const child = childTargets[index] as StoredOperation;
        const childResult = await this.undoOperationLocked(
          {
            operationId: childUndoOperationIds[index] ?? "",
            actor: input.actor,
            client: input.client,
            targetOperationId: child.operationId,
          },
          target.operationId,
        );
        for (const warning of childResult.warnings) warnings.add(warning);
        for (const updated of childResult.updatedLinks ?? []) {
          const finalPath = reversedMoves.reduce(
            (path, move) =>
              movedSnapshotPath(path, move.sourcePath, move.destinationPath),
            updated.path,
          );
          updatedLinks.set(finalPath, updated.revision);
        }
        await this.batchUndoChildCompletedBarrier?.(index);
      }
    } catch (error) {
      const rollingBack: StoredBatchUndo = {
        ...batchUndo,
        phase: "rollback_pending",
      };
      this.ledger.updatePendingPayload(input.operationId, {
        batchUndo: { ...rollingBack, version: 1 },
      });
      const rolledBack = await this.rollbackCompletedBatchUndoChildren(
        input,
        rollingBack,
      );
      if (rolledBack) {
        await this.markFailed(input.operationId, "rolled_back");
        return toChangeError(error);
      }
      await this.markFailed(input.operationId, "conflict");
      throw new ChangeError("batch_undo_partial");
    }
    result.warnings = [...warnings];
    result.updatedLinks = [...updatedLinks]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([path, revision]) => ({ path, revision }));
    this.ledger.updatePendingPayload(input.operationId, {
      batchUndo: { ...batchUndo, phase: "undos_complete", result },
    });
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async undoBatchDuplicateLocked(
    input: UndoOperationInput,
    target: StoredOperation,
    fingerprint: string,
  ): Promise<ChangeResult> {
    const batch = parseStoredBatchDuplicate(target.payload.batchDuplicate);
    if (batch?.phase !== "duplicates_complete") {
      throw new ChangeError("operation_not_undoable");
    }
    const childTargets = batch.childOperationIds.map((id) =>
      this.ledger.getOperation(id),
    );
    if (
      new Set(batch.childOperationIds).size !==
        batch.childOperationIds.length ||
      childTargets.some(
        (child, index) =>
          child?.state !== "completed" ||
          child.kind !== "duplicate" ||
          child.payload.batchParentOperationId !== target.operationId ||
          child.sourcePath !== batch.items[index]?.sourcePath ||
          child.destinationPath !== batch.items[index]?.destinationPath,
      )
    ) {
      throw new ChangeError("operation_not_undoable");
    }
    const childUndoOperationIds = batch.childOperationIds.map(
      (_, index) => `${input.operationId}:undo:${index}`,
    );
    for (const [index, child] of childTargets.entries()) {
      const operation = child as StoredOperation;
      const path = operation.destinationPath;
      const revision =
        typeof operation.result?.revision === "string"
          ? operation.result.revision
          : typeof operation.payload.duplicateTreeRevision === "string"
            ? operation.payload.duplicateTreeRevision
            : undefined;
      if (!path || !revision) {
        throw new ChangeError("operation_not_undoable");
      }
      const absolute = await this.resolveExistingEntry(path);
      const status = await lstat(absolute);
      const currentRevision =
        status.isFile() || status.isSymbolicLink()
          ? await hashFileOrSymlink(absolute)
          : status.isDirectory()
            ? await directoryTreeRevision(absolute, true)
            : undefined;
      if (!currentRevision || currentRevision !== revision) {
        throw new ChangeError("revision_conflict");
      }
      this.assertNewOperation(childUndoOperationIds[index] ?? "");
      this.assertNewOperation(`${childUndoOperationIds[index]}:inverse`);
    }
    return this.undoBatchChildrenLocked(
      input,
      fingerprint,
      batch.items[0]?.destinationPath ?? "",
      batch.childOperationIds,
      childUndoOperationIds,
    );
  }

  private async undoBatchUploadLocked(
    input: UndoOperationInput,
    target: StoredOperation,
    fingerprint: string,
  ): Promise<ChangeResult> {
    const batch = parseStoredBatchUpload(target.payload.batchUpload);
    if (batch?.phase !== "uploads_complete") {
      throw new ChangeError("operation_not_undoable");
    }
    const childTargets = batch.childOperationIds.map((id) =>
      this.ledger.getOperation(id),
    );
    if (
      new Set(batch.childOperationIds).size !==
        batch.childOperationIds.length ||
      childTargets.some(
        (child, index) =>
          child?.state !== "completed" ||
          child.kind !== "upload" ||
          child.payload.uploadReused === true ||
          child.payload.batchParentOperationId !== target.operationId ||
          child.sourcePath !== batch.items[index]?.path ||
          child.intendedRevision !== batch.items[index]?.revision,
      )
    ) {
      throw new ChangeError("operation_not_undoable");
    }
    const childUndoOperationIds = batch.childOperationIds.map(
      (_, index) => `${input.operationId}:undo:${index}`,
    );
    for (const [index, child] of childTargets.entries()) {
      const operation = child as StoredOperation;
      const path = operation.destinationPath;
      const revision = operation.result?.revision;
      if (
        typeof path !== "string" ||
        typeof revision !== "string" ||
        revision !== batch.items[index]?.revision
      ) {
        throw new ChangeError("operation_not_undoable");
      }
      const absolute = await this.resolveExisting(path);
      const status = await lstat(absolute);
      if (!status.isFile() || (await hashFile(absolute)) !== revision) {
        throw new ChangeError("revision_conflict");
      }
      this.assertNewOperation(childUndoOperationIds[index] ?? "");
      this.assertNewOperation(`${childUndoOperationIds[index]}:inverse`);
    }
    return this.undoBatchChildrenLocked(
      input,
      fingerprint,
      batch.items[0]?.path ?? "",
      batch.childOperationIds,
      childUndoOperationIds,
    );
  }

  private async undoBatchTrashLocked(
    input: UndoOperationInput,
    target: StoredOperation,
    fingerprint: string,
  ): Promise<ChangeResult> {
    const batch = parseStoredBatchTrash(target.payload.batchTrash);
    if (batch?.phase !== "trash_complete") {
      throw new ChangeError("operation_not_undoable");
    }
    const childTargets = batch.childOperationIds.map((id) =>
      this.ledger.getOperation(id),
    );
    if (
      new Set(batch.childOperationIds).size !==
        batch.childOperationIds.length ||
      childTargets.some(
        (child, index) =>
          child?.state !== "completed" ||
          child.kind !== "trash" ||
          child.payload.batchParentOperationId !== target.operationId ||
          child.sourcePath !== batch.items[index]?.path,
      )
    ) {
      throw new ChangeError("operation_not_undoable");
    }
    const childUndoOperationIds = batch.childOperationIds.map(
      (_, index) => `${input.operationId}:undo:${index}`,
    );
    for (const childUndoOperationId of childUndoOperationIds) {
      this.assertNewOperation(childUndoOperationId);
    }
    for (const [index, child] of childTargets.entries()) {
      const childResult = child?.result;
      const trashId = childResult?.trashId;
      const originalPath = childResult?.originalPath;
      const revision = childResult?.revision;
      if (
        typeof trashId !== "string" ||
        typeof originalPath !== "string" ||
        typeof revision !== "string" ||
        originalPath !== batch.items[index]?.path ||
        (batch.items[index]?.baseRevision !== undefined &&
          revision !== batch.items[index]?.baseRevision)
      ) {
        throw new ChangeError("operation_not_undoable");
      }
      const inverseOperationId = `${childUndoOperationIds[index]}:inverse`;
      this.assertNewOperation(inverseOperationId);
      await this.prepareTrashRestore({
        operationId: inverseOperationId,
        actor: input.actor,
        client: input.client,
        trashId,
        baseRevision: revision,
        destinationPath: originalPath,
      });
    }
    return this.undoBatchChildrenLocked(
      input,
      fingerprint,
      batch.items[0]?.path ?? "",
      batch.childOperationIds,
      childUndoOperationIds,
    );
  }

  private async undoBatchChildrenLocked(
    input: UndoOperationInput,
    fingerprint: string,
    path: string,
    childTargetOperationIds: string[],
    childUndoOperationIds: string[],
  ): Promise<ChangeResult> {
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "undo",
      path,
      undoneOperationId: input.targetOperationId,
      replayed: false,
      warnings: [],
    };
    const batchUndo: StoredBatchUndo = {
      phase: "undos_pending",
      targetOperationId: input.targetOperationId,
      childTargetOperationIds,
      childUndoOperationIds,
      result,
    };
    this.ledger.recordPending({
      ...input,
      kind: "undo",
      observedAt: this.now().toISOString(),
      requestFingerprint: fingerprint,
      payload: { batchUndo: { ...batchUndo, version: 1 } },
    });
    const warnings = new Set<string>();
    try {
      for (
        let index = childTargetOperationIds.length - 1;
        index >= 0;
        index -= 1
      ) {
        const childResult = await this.undoOperationLocked(
          {
            operationId: childUndoOperationIds[index],
            actor: input.actor,
            client: input.client,
            targetOperationId: childTargetOperationIds[index],
          },
          input.targetOperationId,
        );
        for (const warning of childResult.warnings) warnings.add(warning);
        await this.batchUndoChildCompletedBarrier?.(index);
      }
    } catch {
      this.ledger.updatePendingPayload(input.operationId, {
        batchUndo: {
          ...batchUndo,
          version: 1,
          phase: "rollback_pending",
        },
      });
      await this.markFailed(input.operationId, "conflict");
      throw new ChangeError("batch_undo_partial");
    }
    result.warnings = [...warnings];
    this.ledger.updatePendingPayload(input.operationId, {
      batchUndo: {
        ...batchUndo,
        version: 1,
        phase: "undos_complete",
        result,
      },
    });
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async redoBatchUndoChildLocked(
    input: UndoOperationInput,
    batchUndoOperationId: string,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "undo", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const childUndo = this.ledger.getOperation(input.targetOperationId);
    const completedUndo = childUndo
      ? parseStagedUndoMove(childUndo.payload.undoMove)
      : undefined;
    const target = completedUndo
      ? this.ledger.getOperation(completedUndo.targetOperationId)
      : undefined;
    if (
      childUndo?.state !== "completed" ||
      childUndo.kind !== "undo" ||
      completedUndo?.phase !== "links_complete" ||
      target?.state !== "completed" ||
      target.kind !== "move" ||
      !target.sourcePath ||
      !target.destinationPath
    ) {
      throw new ChangeError("operation_not_undoable");
    }
    const sourcePath = validateMutationPath(target.sourcePath);
    const destinationPath = validateMutationPath(target.destinationPath);
    const source = await this.resolveExistingEntry(sourcePath);
    const sourceStatus = await lstat(source);
    const destination = await this.resolveNewDestination(
      destinationPath,
      source,
    );
    const currentSourceRevision =
      sourceStatus.isFile() || sourceStatus.isSymbolicLink()
        ? await hashFileOrSymlink(source)
        : sourceStatus.isDirectory()
          ? await directoryTreeRevision(source, true)
          : undefined;
    if (!currentSourceRevision) {
      throw new ChangeError("unsupported_entry_type");
    }
    const targetMove = parseStagedLinkMove(target.payload.linkMove);
    if (
      !targetMove?.sourceRevision ||
      currentSourceRevision !== targetMove.sourceRevision
    ) {
      throw new ChangeError("revision_conflict");
    }
    const files = completedUndo.files.map((file) => ({
      path: file.movedPath,
      movedPath: file.path,
      beforeRevision: file.afterRevision,
      afterRevision: file.beforeRevision,
      beforeStatePath: file.afterStatePath,
      afterStatePath: file.beforeStatePath,
      ...(file.frontmatterSource !== undefined
        ? { frontmatterSource: file.frontmatterSource }
        : {}),
      ...(file.warning ? { warning: file.warning } : {}),
    }));
    const staged = await Promise.all(
      files.map(async (file) => {
        const currentPath = await resolveWriteSafePath(
          this.vaultRoot,
          file.movedPath,
        );
        if ((await hashFile(currentPath)) !== file.afterRevision) {
          throw new ChangeError("revision_conflict");
        }
        const [beforeBytes, afterBytes] = await Promise.all([
          this.readStagedBytes(file.beforeStatePath, file.beforeRevision),
          this.readStagedBytes(file.afterStatePath, file.afterRevision),
        ]);
        return { file, beforeBytes, afterBytes };
      }),
    );
    const observedAt = this.now().toISOString();
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "undo",
      path: destinationPath,
      destinationPath,
      originalPath: sourcePath,
      undoneOperationId: childUndo.operationId,
      revision: targetMove.completedSourceRevision,
      replayed: false,
      warnings: [],
      updatedLinkFiles: files.length,
      updatedLinkOccurrences: 0,
    };
    const undoMove = {
      version: 1,
      phase: "move_pending",
      targetOperationId: childUndo.operationId,
      completedSourceRevision: currentSourceRevision,
      files,
      result,
      sourceIdentity: { dev: sourceStatus.dev, ino: sourceStatus.ino },
    };
    this.ledger.recordPending({
      ...input,
      kind: "undo",
      sourcePath,
      destinationPath,
      baseRevision: currentSourceRevision,
      intendedRevision: result.revision,
      observedAt,
      requestFingerprint: fingerprint,
      payload: { undoMove, batchParentOperationId: batchUndoOperationId },
    });
    let moved = false;
    const written: typeof staged = [];
    try {
      await renameNoReplaceAndSync(source, destination, {
        expectedRevision:
          sourceStatus.isFile() || sourceStatus.isSymbolicLink()
            ? currentSourceRevision
            : undefined,
        treeRevision: (path) => directoryTreeRevision(path, true),
        expectedTreeRevision: sourceStatus.isDirectory()
          ? currentSourceRevision
          : undefined,
        expectedSource: { dev: sourceStatus.dev, ino: sourceStatus.ino },
      });
      moved = true;
      this.ledger.updatePendingPayload(input.operationId, {
        undoMove: { ...undoMove, phase: "links_pending" },
        batchParentOperationId: batchUndoOperationId,
      });
      for (const [index, item] of staged.entries()) {
        const absolute = await resolveWriteSafePath(
          this.vaultRoot,
          item.file.path,
        );
        try {
          await writeAtomicFile(
            absolute,
            join(
              dirname(absolute),
              `.slate-tmp-${operationToken(input.operationId)}-undo-${index}`,
            ),
            item.beforeBytes,
            {
              expectedRevision: item.file.afterRevision,
              onDestinationReplaced: () =>
                this.passLinkDestinationReplacedBarrier("undo", index, false),
            },
          );
        } catch (error) {
          if (error instanceof AtomicWriteCommittedError) written.push(item);
          throw error;
        }
        written.push(item);
      }
    } catch (error) {
      if (moved) {
        this.ledger.updatePendingPayload(input.operationId, {
          undoMove: { ...undoMove, phase: "rollback_pending" },
          batchParentOperationId: batchUndoOperationId,
        });
        const rolledBack = await this.rollbackUndoMove(
          written,
          source,
          destination,
          input.operationId,
        );
        await this.markFailed(
          input.operationId,
          rolledBack ? "rolled_back" : "conflict",
        );
      } else
        return this.failRename(input.operationId, error, source, destination);
      return toChangeError(error);
    }
    result.updatedLinks = files.map((file) => ({
      path: file.path,
      revision: file.beforeRevision,
    }));
    this.ledger.updatePendingPayload(input.operationId, {
      undoMove: { ...undoMove, phase: "links_complete" },
      batchParentOperationId: batchUndoOperationId,
    });
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async rollbackCompletedBatchUndoChildren(
    input: Pick<UndoOperationInput, "operationId" | "actor" | "client">,
    batchUndo: StoredBatchUndo,
  ): Promise<boolean> {
    let rolledBack = true;
    for (const [
      index,
      childUndoOperationId,
    ] of batchUndo.childUndoOperationIds.entries()) {
      const childUndo = this.ledger.getOperation(childUndoOperationId);
      if (!childUndo) continue;
      if (childUndo.state === "rolled_back") continue;
      if (childUndo.state !== "completed") {
        rolledBack = false;
        continue;
      }
      const rollbackOperationId = `${input.operationId}:rollback:${index}`;
      const existingRollback = this.ledger.getOperation(rollbackOperationId);
      if (existingRollback?.state === "completed") continue;
      if (existingRollback) {
        rolledBack = false;
        continue;
      }
      try {
        await this.redoBatchUndoChildLocked(
          {
            operationId: rollbackOperationId,
            actor: input.actor,
            client: input.client,
            targetOperationId: childUndoOperationId,
          },
          input.operationId,
        );
      } catch {
        rolledBack = false;
      }
    }
    return rolledBack;
  }

  private async readStagedBytes(
    path: string,
    revision: string,
  ): Promise<Uint8Array> {
    const absolute = await resolveWriteSafePath(this.stateRoot, path);
    const bytes = new Uint8Array(await readFile(absolute));
    if (hashBytes(bytes) !== revision) {
      throw new ChangeError("vault_unavailable");
    }
    return bytes;
  }

  private async rollbackUndoMove(
    written: ReadonlyArray<{
      file: StagedLinkUpdate;
      afterBytes: Uint8Array;
    }>,
    source: string,
    destination: string,
    operationId: string,
  ): Promise<boolean> {
    try {
      for (const { index, item } of written
        .map((item, index) => ({ index, item }))
        .reverse()) {
        const absolute = await resolveWriteSafePath(
          this.vaultRoot,
          item.file.path,
        );
        if ((await hashFile(absolute)) !== item.file.beforeRevision)
          return false;
        try {
          await writeAtomicFile(
            absolute,
            join(
              dirname(absolute),
              `.slate-tmp-${operationToken(operationId)}-undo-rollback-${index}`,
            ),
            item.afterBytes,
            {
              expectedRevision: item.file.beforeRevision,
              onDestinationReplaced: () =>
                this.passLinkDestinationReplacedBarrier("undo", index, false),
            },
          );
        } catch (error) {
          if (!(error instanceof AtomicWriteCommittedError)) throw error;
          await syncDirectory(dirname(absolute));
        }
      }
      const sourceStatus = await lstat(destination);
      await renameNoReplaceAndSync(destination, source, {
        expectedSource: { dev: sourceStatus.dev, ino: sourceStatus.ino },
      });
      return true;
    } catch {
      return false;
    }
  }

  private async prepareBatchMovePlan(
    input: BatchMovePreviewInput,
    previous?: BatchMoveConfirmation["preparedLinks"],
  ): Promise<PreparedBatchMovePlan> {
    if (!Array.isArray(input.moves) || input.moves.length < 1) {
      throw new ChangeError("invalid_vault_path");
    }
    const moves = input.moves.map((move) => ({
      sourcePath: validateMutationPath(move.sourcePath),
      destinationPath: validateMutationPath(move.destinationPath),
      ...(move.baseRevision ? { baseRevision: move.baseRevision } : {}),
    }));
    for (const [index, move] of moves.entries()) {
      const sourceKey = move.sourcePath
        .normalize("NFC")
        .toLocaleLowerCase("en-US");
      const destinationKey = move.destinationPath
        .normalize("NFC")
        .toLocaleLowerCase("en-US");
      if (sourceKey === destinationKey) {
        throw new ChangeError("invalid_vault_path");
      }
      for (const [otherIndex, other] of moves.entries()) {
        if (index === otherIndex) continue;
        const otherSourceKey = other.sourcePath
          .normalize("NFC")
          .toLocaleLowerCase("en-US");
        const otherDestinationKey = other.destinationPath
          .normalize("NFC")
          .toLocaleLowerCase("en-US");
        if (
          sourceKey === otherSourceKey ||
          destinationKey === otherDestinationKey ||
          isStrictDescendant(move.sourcePath, other.sourcePath) ||
          isStrictDescendant(move.destinationPath, other.destinationPath) ||
          isStrictDescendant(move.destinationPath, other.sourcePath) ||
          destinationKey === otherSourceKey
        ) {
          throw new ChangeError("invalid_vault_path");
        }
      }
    }

    const sourceRevisions: Array<readonly [string, string]> = [];
    const sourceTreeEntries: Array<DirectoryTreeSnapshotEntry[] | null> = [];
    for (const move of moves) {
      const source = await this.resolveExistingEntry(move.sourcePath);
      const status = await lstat(source);
      if (
        status.isDirectory() &&
        isStrictDescendant(move.destinationPath, move.sourcePath)
      ) {
        throw new ChangeError("invalid_vault_path");
      }
      await this.resolveNewDestination(move.destinationPath, source);
      let sourceRevision: string;
      if (status.isFile() || status.isSymbolicLink()) {
        sourceRevision = await hashFileOrSymlink(source);
        sourceTreeEntries.push(null);
        if (move.baseRevision && move.baseRevision !== sourceRevision) {
          throw new ChangeError("revision_conflict");
        }
      } else if (status.isDirectory()) {
        const snapshot = await directoryTreeSnapshot(source, true);
        sourceRevision = snapshot.revision;
        sourceTreeEntries.push(snapshot.entries);
        if (
          move.baseRevision &&
          !matchesDirectoryRevision(move.baseRevision, snapshot)
        )
          throw new ChangeError("revision_conflict");
      } else {
        throw new ChangeError("unsupported_entry_type");
      }
      sourceRevisions.push([move.sourcePath, sourceRevision]);
    }

    const autoUpdateLinks = this.ledger.getAutoUpdateLinks();
    const entries = await this.reader.listTree((path, directory) => {
      if (autoUpdateLinks && (directory || isReferenceSourcePath(path)))
        throw new ChangeError("reference_analysis_incomplete");
    });
    const existingPaths = new Set(
      entries
        .filter((entry) => entry.type !== "directory")
        .map((entry) => entry.path),
    );
    const { sources, metadata } = autoUpdateLinks
      ? await this.linkRepairSources(entries)
      : {
          sources: [],
          metadata: new Map<string, { revision: string; format: TextFormat }>(),
        };
    const markdownSnapshot: Array<readonly [string, string]> = [...metadata]
      .filter(([path]) => isMarkdownPath(path))
      .map(([path, details]) => [path, details.revision]);
    assertOfflineMoveReferences(input, autoUpdateLinks, markdownSnapshot);
    const linkPlanInputs = createHash("sha256")
      .update(
        JSON.stringify([
          autoUpdateLinks,
          moves,
          [...existingPaths],
          [...metadata].map(([path, details]) => [path, details.revision]),
        ]),
      )
      .digest("hex");
    let linkPlan: DocumentLinkMovesPlan;
    try {
      linkPlan =
        previous?.linkPlanInputs === linkPlanInputs
          ? previous.linkPlan
          : planDocumentLinkMoves({ moves, existingPaths, sources });
    } catch (error) {
      if (error instanceof UnsafeWikiTargetError) {
        throw new ChangeError("reference_analysis_incomplete");
      }
      throw error;
    }
    const files = linkPlan.files.map((file) => {
      const details = metadata.get(file.path);
      if (!details) throw new ChangeError("reference_analysis_incomplete");
      return { ...file, ...details };
    });
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          "slate-batch-move-preview-v1",
          autoUpdateLinks,
          moves,
          sourceRevisions,
          files.map(({ path, movedPath, revision, rewrittenSource }) => [
            path,
            movedPath,
            revision,
            rewrittenSource,
          ]),
        ]),
      )
      .digest("hex");
    return {
      fingerprint,
      linkPlanInputs,
      moves,
      sourceRevisions,
      sourceTreeEntries,
      linkPlan,
      files,
      entrySnapshot: entries.map((entry) => [entry.type, entry.path]),
      markdownSnapshot,
    };
  }

  private async prepareMovePlan(
    input: MovePreviewInput & { sourcePath: string; destinationPath: string },
    previous?: MoveConfirmation["preparedLinks"],
  ): Promise<PreparedMovePlan> {
    const source = await this.resolveExistingEntry(input.sourcePath);
    const sourceStatus = await lstat(source);
    if (
      sourceStatus.isDirectory() &&
      isStrictDescendant(input.destinationPath, input.sourcePath)
    ) {
      throw new ChangeError("invalid_vault_path");
    }
    await this.resolveNewDestination(input.destinationPath, source);
    let sourceRevision: string;
    if (sourceStatus.isFile() || sourceStatus.isSymbolicLink()) {
      sourceRevision = await hashFileOrSymlink(source);
      if (input.baseRevision && input.baseRevision !== sourceRevision) {
        throw new ChangeError("revision_conflict");
      }
    } else if (sourceStatus.isDirectory()) {
      try {
        const snapshot = await directoryTreeSnapshot(source, true);
        sourceRevision = snapshot.revision;
        if (
          input.baseRevision &&
          !matchesDirectoryRevision(input.baseRevision, snapshot)
        )
          throw new ChangeError("revision_conflict");
      } catch (error) {
        return toChangeError(error);
      }
    } else {
      throw new ChangeError("unsupported_entry_type");
    }

    const autoUpdateLinks = this.ledger.getAutoUpdateLinks();
    const entries = await this.reader.listTree((path, directory) => {
      if (autoUpdateLinks && (directory || isReferenceSourcePath(path)))
        throw new ChangeError("reference_analysis_incomplete");
    });
    const existingPaths = new Set(
      entries
        .filter((entry) => entry.type !== "directory")
        .map((entry) => entry.path),
    );
    const { sources, metadata } = autoUpdateLinks
      ? await this.linkRepairSources(entries)
      : {
          sources: [],
          metadata: new Map<string, { revision: string; format: TextFormat }>(),
        };
    const markdownSnapshot: Array<readonly [string, string]> = [...metadata]
      .filter(([path]) => isMarkdownPath(path))
      .map(([path, details]) => [path, details.revision]);
    assertOfflineMoveReferences(input, autoUpdateLinks, markdownSnapshot);
    const linkPlanInputs = createHash("sha256")
      .update(
        JSON.stringify([
          autoUpdateLinks,
          [input.sourcePath, input.destinationPath],
          [...existingPaths],
          [...metadata].map(([path, details]) => [path, details.revision]),
        ]),
      )
      .digest("hex");
    let linkPlan: DocumentLinkMovePlan;
    try {
      linkPlan =
        previous?.linkPlanInputs === linkPlanInputs
          ? previous.linkPlan
          : planDocumentLinkMove({
              sourcePath: input.sourcePath,
              destinationPath: input.destinationPath,
              existingPaths,
              sources,
            });
    } catch (error) {
      if (error instanceof UnsafeWikiTargetError) {
        throw new ChangeError("reference_analysis_incomplete");
      }
      throw error;
    }
    const files = linkPlan.files.map((file) => {
      const details = metadata.get(file.path);
      if (!details) throw new ChangeError("reference_analysis_incomplete");
      return { ...file, ...details };
    });
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          "slate-move-preview-v1",
          autoUpdateLinks,
          input.sourcePath,
          input.destinationPath,
          sourceRevision,
          files.map(({ path, movedPath, revision, rewrittenSource }) => [
            path,
            movedPath,
            revision,
            rewrittenSource,
          ]),
        ]),
      )
      .digest("hex");
    return {
      fingerprint,
      linkPlanInputs,
      sourceRevision,
      linkPlan,
      files,
      entrySnapshot: entries.map((entry) => [entry.type, entry.path]),
      markdownSnapshot,
    };
  }

  private async assertPreparedMoveSnapshot(
    prepared: PreparedMovePlan,
    moved?: {
      sourcePath: string;
      destinationPath: string;
      writtenLinks: readonly WrittenLinkUpdate[];
    },
  ): Promise<void> {
    await this.moveSnapshotValidationBarrier?.();
    try {
      const entries = await this.reader.listTree();
      const compareSnapshotEntry = (
        left: readonly [string, string],
        right: readonly [string, string],
      ) => left[1].localeCompare(right[1]) || left[0].localeCompare(right[0]);
      const expectedEntries = prepared.entrySnapshot
        .map(
          ([type, path]) =>
            [
              type,
              moved
                ? movedSnapshotPath(
                    path,
                    moved.sourcePath,
                    moved.destinationPath,
                  )
                : path,
            ] as const,
        )
        .sort(compareSnapshotEntry);
      const entrySnapshot = entries
        .map((entry) => [entry.type, entry.path] as const)
        .sort(compareSnapshotEntry);
      if (JSON.stringify(entrySnapshot) !== JSON.stringify(expectedEntries)) {
        throw new ChangeError("confirmation_stale");
      }
      const writtenRevisions = new Map(
        moved?.writtenLinks.map((link) => [link.movedPath, link.afterRevision]),
      );
      const revisions: Array<readonly [string, string]> = [];
      const expectedRevisions: Array<readonly [string, string]> = [];
      for (
        let index = 0;
        index < prepared.markdownSnapshot.length;
        index += 32
      ) {
        const batch = prepared.markdownSnapshot
          .slice(index, index + 32)
          .map(([path, revision]) => {
            const currentPath = moved
              ? movedSnapshotPath(path, moved.sourcePath, moved.destinationPath)
              : path;
            return [
              currentPath,
              writtenRevisions.get(currentPath) ?? revision,
            ] as const;
          });
        const actual = await Promise.allSettled(
          batch.map(
            async ([path]) =>
              [path, await hashFile(await this.resolveExisting(path))] as const,
          ),
        );
        for (const result of actual) {
          if (result.status !== "fulfilled") throw result.reason;
          revisions.push(result.value);
        }
        expectedRevisions.push(...batch);
      }
      if (JSON.stringify(revisions) !== JSON.stringify(expectedRevisions)) {
        throw new ChangeError("confirmation_stale");
      }
    } catch (error) {
      if (error instanceof ChangeError) throw error;
      throw new ChangeError("confirmation_stale");
    }
  }

  private async stageMovedLinks(
    files: readonly PreparedLinkRewrite[],
    operationId: string,
    observedAt: string,
  ): Promise<
    Array<StagedLinkUpdate & Pick<PreparedLinkRewrite, "timestampEstimate">>
  > {
    if (files.length === 0) return [];
    const stateRoot = await resolveWriteSafeRoot(this.stateRoot);
    const dataRoot = await resolveWriteSafePath(stateRoot, "operation-data");
    if (!(await optionalStatus(dataRoot))) {
      await mkdir(dataRoot);
      await syncDirectory(stateRoot);
    }
    if (!(await lstat(dataRoot)).isDirectory()) {
      throw new ChangeError("vault_unavailable");
    }
    const operationStatePath = `operation-data/${operationToken(operationId)}`;
    const operationRoot = await resolveWriteSafePath(
      stateRoot,
      operationStatePath,
    );
    let operationRootOwned = false;
    try {
      await mkdir(operationRoot);
      operationRootOwned = true;
      await syncDirectory(dataRoot);
      const staged: Array<
        StagedLinkUpdate & Pick<PreparedLinkRewrite, "timestampEstimate">
      > = [];
      for (let offset = 0; offset < files.length; offset += 8) {
        const results = await Promise.allSettled(
          files.slice(offset, offset + 8).map(async (file, position) => {
            const index = offset + position;
            const current = await this.readEditable(file.path);
            if (current.revision !== file.revision) {
              throw new ChangeError("confirmation_stale");
            }
            const frontmatterSource = !timestampFrontmatterSource(
              current.content,
            )
              ? this.ledger.frontmatterSource(file.path, current.revision)
              : undefined;
            const managed = saveMarkdown(
              file.rewrittenSource,
              frontmatterSource ?? current.content,
              new Date(observedAt),
              current.format.newline,
              current.createdAtEstimate?.value,
              undefined,
              frontmatterSource !== undefined,
            );
            const beforeBytes = encodeEditableText(
              current.content,
              current.format,
            );
            const afterBytes = encodeEditableText(
              managed.content,
              current.format,
            );
            const afterRevision = hashBytes(afterBytes);
            await this.revisionStore.captureBytes(beforeBytes);
            await this.revisionStore.captureBytes(afterBytes);
            this.ledger.recordExternalRevision(
              file.path,
              current.revision,
              observedAt,
              "baseline",
            );
            const beforeStatePath = `${operationStatePath}/${index}.before`;
            const afterStatePath = `${operationStatePath}/${index}.after`;
            const beforePath = await resolveWriteSafePath(
              stateRoot,
              beforeStatePath,
            );
            const afterPath = await resolveWriteSafePath(
              stateRoot,
              afterStatePath,
            );
            await writeAtomicFile(
              beforePath,
              join(operationRoot, `.slate-tmp-${index}-before`),
              beforeBytes,
              { replaceExisting: false },
            );
            await writeAtomicFile(
              afterPath,
              join(operationRoot, `.slate-tmp-${index}-after`),
              afterBytes,
              { replaceExisting: false },
            );
            return {
              path: file.path,
              movedPath: file.movedPath,
              beforeRevision: current.revision,
              afterRevision,
              beforeStatePath,
              afterStatePath,
              warning: managed.warning,
              ...(frontmatterSource !== undefined ? { frontmatterSource } : {}),
              ...(!managed.warning && current.createdAtEstimate
                ? { timestampEstimate: current.createdAtEstimate }
                : {}),
            };
          }),
        );
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
          staged.push(result.value);
        }
      }
      return staged;
    } catch (error) {
      if (operationRootOwned) {
        await rm(operationRoot, { recursive: true, force: true });
        await syncDirectory(dataRoot);
      }
      throw error;
    }
  }

  private async removeStagedLinkData(operationId: string): Promise<void> {
    const stateRoot = await resolveWriteSafeRoot(this.stateRoot);
    const dataRoot = await resolveWriteSafePath(stateRoot, "operation-data");
    const operationRoot = await resolveWriteSafePath(
      stateRoot,
      `operation-data/${operationToken(operationId)}`,
    );
    await rm(operationRoot, { recursive: true, force: true });
    if (await optionalStatus(dataRoot)) await syncDirectory(dataRoot);
  }

  private async writeStagedMovedLinks(
    links: readonly StagedLinkUpdate[],
    operationId: string,
    written: WrittenLinkUpdate[],
  ): Promise<void> {
    for (const [index, link] of links.entries()) {
      await this.moveLinkWriteBarrier?.(index);
      const absolute = await resolveWriteSafePath(
        this.vaultRoot,
        link.movedPath,
      );
      if ((await hashFile(absolute)) !== link.beforeRevision) {
        throw new ChangeError("confirmation_stale");
      }
      const afterPath = await resolveWriteSafePath(
        this.stateRoot,
        link.afterStatePath,
      );
      const afterBytes = new Uint8Array(await readFile(afterPath));
      if (hashBytes(afterBytes) !== link.afterRevision) {
        throw new ChangeError("vault_unavailable");
      }
      try {
        await writeAtomicFile(
          absolute,
          join(
            dirname(absolute),
            `.slate-tmp-${operationToken(operationId)}-link-${index}`,
          ),
          afterBytes,
          {
            expectedRevision: link.beforeRevision,
            onDestinationReplaced: () =>
              this.passLinkDestinationReplacedBarrier("move", index, false),
          },
        );
      } catch (error) {
        if (error instanceof AtomicWriteCommittedError) {
          written.push({ ...link, absolute });
        }
        throw error;
      }
      written.push({ ...link, absolute });
    }
  }

  private async rollbackMovedLinks(
    links: readonly WrittenLinkUpdate[],
    source: string,
    destination: string,
    operationId: string,
  ): Promise<boolean> {
    try {
      for (const { index, link } of links
        .map((link, index) => ({ index, link }))
        .reverse()) {
        if ((await hashFile(link.absolute)) !== link.afterRevision)
          return false;
        const beforePath = await resolveWriteSafePath(
          this.stateRoot,
          link.beforeStatePath,
        );
        const beforeBytes = new Uint8Array(await readFile(beforePath));
        if (hashBytes(beforeBytes) !== link.beforeRevision) return false;
        try {
          await writeAtomicFile(
            link.absolute,
            join(
              dirname(link.absolute),
              `.slate-tmp-${operationToken(operationId)}-link-rollback-${index}`,
            ),
            beforeBytes,
            {
              expectedRevision: link.afterRevision,
              onDestinationReplaced: () =>
                this.passLinkDestinationReplacedBarrier("move", index, false),
            },
          );
        } catch (error) {
          if (!(error instanceof AtomicWriteCommittedError)) throw error;
          await syncDirectory(dirname(link.absolute));
        }
      }
      const destinationStatus = await lstat(destination);
      await renameNoReplaceAndSync(destination, source, {
        expectedSource: {
          dev: destinationStatus.dev,
          ino: destinationStatus.ino,
        },
      });
      return true;
    } catch {
      return false;
    }
  }

  private async prepareDuplicateItems(requested: BatchDuplicateItem[]) {
    if (requested.length === 0) {
      throw new ChangeError("invalid_vault_path");
    }
    const items = requested.map((item) => ({
      sourcePath: validateMutationPath(item.sourcePath),
      destinationPath: validateMutationPath(item.destinationPath),
    }));
    for (const [index, item] of items.entries()) {
      for (const [otherIndex, other] of items.entries()) {
        if (index === otherIndex) continue;
        if (
          item.sourcePath === other.sourcePath ||
          item.destinationPath.normalize("NFC").toLocaleLowerCase("en-US") ===
            other.destinationPath.normalize("NFC").toLocaleLowerCase("en-US") ||
          isStrictDescendant(item.sourcePath, other.sourcePath) ||
          isStrictDescendant(other.sourcePath, item.sourcePath) ||
          isStrictDescendant(item.destinationPath, other.destinationPath) ||
          isStrictDescendant(other.destinationPath, item.destinationPath)
        ) {
          throw new ChangeError("invalid_vault_path");
        }
      }
      const snapshot = requested[index]?.snapshot;
      if (snapshot) validateCopySnapshot(snapshot);
      const source = snapshot
        ? undefined
        : await this.resolveExistingEntry(item.sourcePath);
      const status = source ? await lstat(source) : undefined;
      if (
        !snapshot &&
        !status?.isFile() &&
        !status?.isDirectory() &&
        !status?.isSymbolicLink()
      ) {
        throw new ChangeError("unsupported_entry_type");
      }
      if (
        (snapshot?.[0]?.kind === "directory" || status?.isDirectory()) &&
        isStrictDescendant(item.destinationPath, item.sourcePath)
      ) {
        throw new ChangeError("invalid_vault_path");
      }
      await this.resolveNewDestination(item.destinationPath);
    }
    return items;
  }

  private async duplicateEntriesLocked(
    input: BatchDuplicateInput,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "batch_duplicate", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const confirmation = input.confirmationId
      ? this.duplicateConfirmations.get(input.confirmationId)
      : undefined;
    if (input.confirmationId) {
      this.duplicateConfirmations.delete(input.confirmationId);
      if (
        !confirmation ||
        confirmation.actor !== input.actor ||
        confirmation.client !== input.client ||
        JSON.stringify(confirmation.items) !== JSON.stringify(input.items)
      )
        throw new ChangeError("confirmation_invalid");
      if (confirmation.expiresAtMs <= this.now().getTime())
        throw new ChangeError("confirmation_expired");
    }
    const items = await this.prepareDuplicateItems(input.items);
    if (confirmation)
      for (const [index, item] of items.entries()) {
        const source = await this.resolveExistingEntry(item.sourcePath);
        const revision = (await lstat(source)).isDirectory()
          ? await directoryTreeRevision(source, true)
          : await hashFileOrSymlink(source);
        if (revision !== confirmation.revisions[index])
          throw new ChangeError("confirmation_stale");
      }
    const childOperationIds = items.map(
      (_, index) => `${input.operationId}:duplicate:${index}`,
    );
    const rollbackOperationIds = items.map(
      (_, index) => `${input.operationId}:rollback:${index}`,
    );
    for (const operationId of [...childOperationIds, ...rollbackOperationIds]) {
      this.assertNewOperation(operationId);
    }
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "batch_duplicate",
      path: items[0]?.destinationPath ?? "",
      replayed: false,
      warnings: [],
      duplicatedEntries: items,
    };
    const batchDuplicate = {
      version: 1,
      phase: "duplicates_pending",
      items,
      childOperationIds,
      rollbackOperationIds,
    };
    this.ledger.recordPending({
      ...input,
      kind: "batch_duplicate",
      observedAt: this.now().toISOString(),
      requestFingerprint: fingerprint,
      payload: { result, batchDuplicate },
    });
    const completed: string[] = [];
    const warnings = new Set<string>();
    try {
      for (const [index, item] of items.entries()) {
        const child = await this.duplicateEntryLocked(
          {
            operationId: childOperationIds[index] ?? "",
            actor: input.actor,
            client: input.client,
            ...item,
            snapshot: input.items[index]?.snapshot,
            authoredAt: input.authoredAt,
          },
          input.operationId,
          confirmation?.revisions[index],
        );
        completed.push(child.operationId);
        for (const warning of child.warnings) warnings.add(warning);
        await this.batchDuplicateChildCompletedBarrier?.(index);
      }
    } catch (error) {
      this.ledger.updatePendingPayload(input.operationId, {
        result,
        batchDuplicate: { ...batchDuplicate, phase: "rollback_pending" },
      });
      const failedChild = this.ledger.getOperation(
        childOperationIds[completed.length] ?? "",
      );
      let rolledBack =
        !failedChild ||
        failedChild.state === "rolled_back" ||
        failedChild.state === "completed";
      const rollbackTargets =
        failedChild?.state === "completed"
          ? [...completed, failedChild.operationId]
          : completed;
      for (const targetOperationId of [...rollbackTargets].reverse()) {
        const index = childOperationIds.indexOf(targetOperationId);
        try {
          await this.undoOperationLocked(
            {
              operationId: rollbackOperationIds[index] ?? "",
              actor: input.actor,
              client: input.client,
              targetOperationId,
            },
            input.operationId,
          );
        } catch {
          rolledBack = false;
        }
      }
      if (rolledBack) {
        await this.markFailed(input.operationId, "rolled_back");
        return toChangeError(error);
      }
      await this.markFailed(input.operationId, "conflict");
      throw new ChangeError("batch_duplicate_partial");
    }
    result.warnings = [...warnings];
    this.ledger.updatePendingPayload(input.operationId, {
      result,
      batchDuplicate: { ...batchDuplicate, phase: "duplicates_complete" },
    });
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async duplicateEntryLocked(
    input: DuplicateEntryInput,
    batchParentOperationId?: string,
    expectedSourceRevision?: string,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "duplicate", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const sourcePath = validateMutationPath(input.sourcePath);
    const destinationPath = validateMutationPath(input.destinationPath);
    if (input.snapshot) validateCopySnapshot(input.snapshot);
    const source = input.snapshot
      ? join(this.vaultRoot, sourcePath)
      : await this.resolveExistingEntry(sourcePath);
    const sourceStatus = input.snapshot ? undefined : await lstat(source);
    if (
      input.snapshot ||
      sourceStatus?.isDirectory() ||
      sourceStatus?.isSymbolicLink()
    ) {
      if (
        (input.snapshot?.[0]?.kind === "directory" ||
          sourceStatus?.isDirectory()) &&
        isStrictDescendant(destinationPath, sourcePath)
      ) {
        throw new ChangeError("invalid_vault_path");
      }
      return this.duplicateEntryByCopyLocked({
        input,
        source,
        sourcePath,
        destinationPath,
        requestFingerprint: fingerprint,
        batchParentOperationId,
        expectedSourceRevision,
      });
    }
    if (!sourceStatus?.isFile()) {
      throw new ChangeError("unsupported_entry_type");
    }
    const destination = await this.resolveNewDestination(destinationPath);
    await this.duplicateFileReadBarrier?.();
    let sourceHandle: Awaited<ReturnType<typeof open>> | undefined;
    let raw: Uint8Array;
    try {
      sourceHandle = await open(
        source,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      const stableStatus = await sourceHandle.stat();
      if (
        stableStatus.dev !== sourceStatus.dev ||
        stableStatus.ino !== sourceStatus.ino
      ) {
        throw new AtomicPathChangedError();
      }
      raw = new Uint8Array(await sourceHandle.readFile());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") {
        throw new ChangeError("symlink_unsupported");
      }
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ChangeError("revision_conflict");
      }
      return toChangeError(error);
    } finally {
      await sourceHandle?.close().catch(() => {});
    }
    const observedAt = this.now();
    if (expectedSourceRevision && hashBytes(raw) !== expectedSourceRevision)
      throw new ChangeError("confirmation_stale");
    let bytes: Uint8Array<ArrayBufferLike> = raw;
    let content: string | undefined;
    let frontmatterSource: string | undefined;
    let warnings: string[] = [];
    if (isMarkdownPath(sourcePath)) {
      const decoded = decodeEditableText(raw);
      if (!decoded.editable) throw new ChangeError("unsupported_encoding");
      const sourceFrame = !timestampFrontmatterSource(decoded.text)
        ? this.ledger.frontmatterSource(sourcePath, hashBytes(raw))
        : undefined;
      const duplicated = duplicateMarkdown(
        sourceFrame ?? normalizeNewlines(decoded.text, decoded.newline),
        input.authoredAt ?? observedAt,
        decoded.newline,
      );
      frontmatterSource = sourceFrame ? duplicated.content : undefined;
      content = sourceFrame ? decoded.text : duplicated.content;
      warnings = sourceFrame
        ? ["invalid_frontmatter"]
        : duplicated.warning
          ? [duplicated.warning]
          : [];
      bytes = encodeEditableText(content, decoded);
    }
    return this.writeFileChange({
      input,
      kind: "duplicate",
      path: destinationPath,
      sourcePath,
      bytes,
      content,
      frontmatterSource,
      warnings,
      observedAt,
      destination,
      replaceExisting: false,
      requestFingerprint: fingerprint,
      payload: { batchParentOperationId },
    });
  }

  private async duplicateEntryByCopyLocked(options: {
    input: DuplicateEntryInput;
    source: string;
    sourcePath: string;
    destinationPath: string;
    requestFingerprint: string;
    batchParentOperationId?: string;
    expectedSourceRevision?: string;
  }): Promise<ChangeResult> {
    const destination = await this.resolveNewDestination(
      options.destinationPath,
    );
    const observedAt = this.now();
    const warnings = new Set<string>();
    const revisionFrontmatterSources: Array<{
      path: string;
      revision: string;
      frontmatterSource: string;
    }> = (options.input.snapshot ?? []).flatMap((entry) => {
      if (entry.kind !== "file" || entry.frontmatterSource === undefined)
        return [];
      const bytes = Buffer.from(entry.contentBase64, "base64");
      const decoded = decodeEditableText(bytes);
      if (!decoded.editable || timestampFrontmatterSource(decoded.text))
        return [];
      return [
        {
          path: entry.path
            ? `${options.destinationPath}/${entry.path}`
            : options.destinationPath,
          revision: hashBytes(bytes),
          frontmatterSource: entry.frontmatterSource,
        },
      ];
    });
    const result: ChangeResult = {
      operationId: options.input.operationId,
      kind: "duplicate",
      path: options.destinationPath,
      replayed: false,
      warnings: [],
    };
    const pendingPayload = {
      duplicateByCopy: true,
      duplicatePhase: "copy_pending",
      destinationOwned: false,
      result,
      ...(options.batchParentOperationId
        ? { batchParentOperationId: options.batchParentOperationId }
        : {}),
    };
    this.ledger.recordPending({
      ...options.input,
      kind: "duplicate",
      sourcePath: options.sourcePath,
      destinationPath: options.destinationPath,
      observedAt: observedAt.toISOString(),
      requestFingerprint: options.requestFingerprint,
      payload: pendingPayload,
    });

    let destinationOwned = false;
    let confirmationStale = false;
    try {
      for (const entry of options.input.snapshot ?? [])
        if (entry.kind === "file")
          await this.revisionStore.captureBytes(
            Buffer.from(entry.contentBase64, "base64"),
          );
      await this.duplicateCommitBarrier?.();
      const copied = await copyEntryDurable(
        options.source,
        destination,
        async () => {
          destinationOwned = true;
          this.ledger.updatePendingPayload(options.input.operationId, {
            duplicateByCopy: true,
            duplicatePhase: "final_copy",
            destinationOwned: true,
            result,
            ...(options.batchParentOperationId
              ? { batchParentOperationId: options.batchParentOperationId }
              : {}),
          });
          await this.duplicateDestinationOwnedBarrier?.();
        },
        {
          snapshot: options.input.snapshot,
          captureSourceRevision: options.expectedSourceRevision !== undefined,
          transformFile: async ({ read, relativePath: copiedPath }) => {
            if (!isMarkdownPath(copiedPath)) return undefined;
            const raw = await read();
            const decoded = decodeEditableText(raw);
            if (!decoded.editable) {
              throw new ChangeError("unsupported_encoding");
            }
            const sourceFrame = !timestampFrontmatterSource(decoded.text)
              ? this.ledger.frontmatterSource(
                  `${options.sourcePath}/${copiedPath}`,
                  hashBytes(raw),
                )
              : undefined;
            const duplicated = duplicateMarkdown(
              sourceFrame ?? normalizeNewlines(decoded.text, decoded.newline),
              options.input.authoredAt ?? observedAt,
              decoded.newline,
            );
            if (sourceFrame) {
              revisionFrontmatterSources.push({
                path: `${options.destinationPath}/${copiedPath}`,
                revision: hashBytes(raw),
                frontmatterSource: duplicated.content,
              });
              warnings.add("invalid_frontmatter");
              return raw;
            }
            if (duplicated.warning) warnings.add(duplicated.warning);
            return encodeEditableText(duplicated.content, decoded);
          },
        },
      );
      result.warnings = [...warnings];
      const treeRevision = copied.treeRevision ?? copied.revision;
      if (!treeRevision) throw new ChangeError("revision_conflict");
      const destinationStatus = await lstat(destination);
      const actualRevision = destinationStatus.isDirectory()
        ? await directoryTreeRevision(destination, true)
        : await hashFileOrSymlink(destination);
      if (actualRevision !== treeRevision) {
        throw new ChangeError("revision_conflict");
      }
      confirmationStale =
        options.expectedSourceRevision !== undefined &&
        copied.sourceRevision !== options.expectedSourceRevision;
      result.revision = treeRevision;
      const rootSource = revisionFrontmatterSources.find(
        (entry) =>
          entry.path === options.destinationPath &&
          entry.revision === treeRevision,
      );
      if (rootSource) result.frontmatterSource = rootSource.frontmatterSource;
      this.ledger.updatePendingPayload(options.input.operationId, {
        duplicateByCopy: true,
        duplicatePhase: "final_ready",
        revisionFrontmatterSources,
        duplicateTreeRevision: treeRevision,
        destinationOwned: true,
        result,
        ...(options.batchParentOperationId
          ? { batchParentOperationId: options.batchParentOperationId }
          : {}),
      });
    } catch (error) {
      const collision =
        (error instanceof ChangeError && error.code === "destination_exists") ||
        ["EEXIST", "ENOTEMPTY"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        );
      if (
        pathChanged(error) &&
        !destinationOwned &&
        !(await existsAfterPathChange(destination))
      ) {
        await this.markFailed(options.input.operationId, "conflict");
        throw new ChangeError("revision_conflict");
      }
      if (destinationOwned || collision) {
        await this.markFailed(options.input.operationId, "conflict");
      } else if (
        isWriteRefused(error) &&
        !(await optionalStatus(destination))
      ) {
        await this.markFailed(options.input.operationId, "rolled_back");
      }
      if (collision) {
        throw new ChangeError(
          destinationOwned ? "revision_conflict" : "destination_exists",
        );
      }
      return toChangeError(error);
    }
    if (confirmationStale && options.batchParentOperationId) {
      const parent = this.ledger.getOperation(options.batchParentOperationId);
      const batch = parseStoredBatchDuplicate(parent?.payload.batchDuplicate);
      if (!parent || !batch) throw new ChangeError("vault_unavailable");
      this.ledger.updatePendingPayload(parent.operationId, {
        ...parent.payload,
        batchDuplicate: { ...batch, version: 1, phase: "rollback_pending" },
      });
    }
    await this.completePublishedEntry(
      options.input,
      result,
      observedAt.toISOString(),
    );
    if (confirmationStale) throw new ChangeError("confirmation_stale");
    return result;
  }

  private async trashEntryLocked(
    input: TrashEntryInput,
    batchParentOperationId?: string,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "trash", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const path = validateMutationPath(input.path);
    const source = await this.resolveExistingEntry(path);
    const sourceStatus = await lstat(source);
    let fileRevision: string | undefined;
    let treeRevision: string | undefined;
    let matchesRequest: boolean;
    const sourceFiles: Array<{ path: string; revision: string }> = [];
    if (sourceStatus.isFile() || sourceStatus.isSymbolicLink()) {
      fileRevision = await hashFileOrSymlink(source);
      matchesRequest =
        !input.baseRevision || input.baseRevision === fileRevision;
      if (sourceStatus.isFile())
        sourceFiles.push({ path, revision: fileRevision });
    } else if (sourceStatus.isDirectory()) {
      const snapshot = await directoryTreeSnapshot(source, true);
      treeRevision = snapshot.revision;
      for (const [relativePath, kind, revision] of snapshot.entries)
        if (kind === "file" && revision)
          sourceFiles.push({ path: `${path}/${relativePath}`, revision });
      matchesRequest =
        !input.baseRevision ||
        matchesDirectoryRevision(input.baseRevision, snapshot);
    } else {
      throw new ChangeError("unsupported_entry_type");
    }
    const sourceRevision = fileRevision ?? treeRevision;
    if (!sourceRevision || !matchesRequest)
      throw new ChangeError("revision_conflict");
    const trashId = `${operationToken(input.operationId)}-${basename(path)}`;
    const trashRoot = await this.resolveTrashRoot();
    const destination = join(trashRoot, trashId);
    if (await optionalStatus(destination)) {
      throw new ChangeError("destination_exists");
    }
    await mkdir(trashRoot, { recursive: true });
    const verifiedTrashRoot = await this.resolveTrashRoot();
    if (verifiedTrashRoot !== trashRoot) {
      throw new ChangeError("symlink_unsupported");
    }
    const revisionFrontmatterSources = sourceFiles.flatMap((file) => {
      const frontmatterSource = this.ledger.frontmatterSource(
        file.path,
        file.revision,
      );
      return frontmatterSource === undefined
        ? []
        : [{ ...file, frontmatterSource }];
    });
    const observedAt = this.now().toISOString();
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "trash",
      path,
      originalPath: path,
      trashId,
      revision: sourceRevision,
      replayed: false,
      warnings: [],
    };
    this.ledger.recordPending({
      ...input,
      kind: "trash",
      sourcePath: path,
      trashPath: `trash/${trashId}`,
      baseRevision: sourceRevision,
      intendedRevision: sourceRevision,
      observedAt,
      requestFingerprint: fingerprint,
      payload: {
        result,
        trashPhase: "move_pending",
        ...(revisionFrontmatterSources.length
          ? { revisionFrontmatterSources }
          : {}),
        sourceIdentity: { dev: sourceStatus.dev, ino: sourceStatus.ino },
        ...(batchParentOperationId ? { batchParentOperationId } : {}),
      },
    });
    try {
      if (this.forceTrashCopyFallback) {
        throw Object.assign(new Error("cross_device_move"), { code: "EXDEV" });
      }
      await renameNoReplaceAndSync(source, destination, {
        beforeCommit: this.trashCommitBarrier,
        expectedRevision: fileRevision,
        expectedTreeRevision: treeRevision,
        treeRevision: (path) => directoryTreeRevision(path, true),
        expectedSource: { dev: sourceStatus.dev, ino: sourceStatus.ino },
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EXDEV") {
        return this.trashByCopyLocked({
          parentOperationId: batchParentOperationId,
          destination,
          fileRevision,
          input,
          result,
          source,
          sourceRevision,
          sourceStatus,
        });
      }
      await this.markFailed(input.operationId, "conflict");
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ChangeError("destination_exists");
      }
      return toChangeError(error);
    }
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async prepareTrashItems(
    requested: BatchTrashItem[],
  ): Promise<BatchTrashItem[]> {
    if (requested.length === 0) {
      throw new ChangeError("invalid_vault_path");
    }
    const items = requested.map((item) => ({
      ...item,
      path: validateMutationPath(item.path),
    }));
    for (const [index, item] of items.entries()) {
      if (
        items.some(
          (other, otherIndex) =>
            otherIndex !== index &&
            (item.path === other.path ||
              isStrictDescendant(item.path, other.path) ||
              isStrictDescendant(other.path, item.path)),
        )
      ) {
        throw new ChangeError("invalid_vault_path");
      }
      const source = await this.resolveExistingEntry(item.path);
      const sourceStatus = await lstat(source);
      let sourceRevision: string | undefined;
      let matchesRequest = !item.baseRevision;
      if (sourceStatus.isFile() || sourceStatus.isSymbolicLink()) {
        sourceRevision = await hashFileOrSymlink(source);
        matchesRequest ||= item.baseRevision === sourceRevision;
      } else if (sourceStatus.isDirectory()) {
        const snapshot = await directoryTreeSnapshot(source, true);
        sourceRevision = snapshot.revision;
        if (item.baseRevision)
          matchesRequest = matchesDirectoryRevision(
            item.baseRevision,
            snapshot,
          );
      }
      if (!sourceRevision || !matchesRequest)
        throw new ChangeError("revision_conflict");
      item.baseRevision = sourceRevision;
    }
    return items;
  }

  private async trashEntriesLocked(
    input: BatchTrashInput,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "batch_trash", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    if (input.confirmationId) {
      const confirmation = this.trashConfirmations.get(input.confirmationId);
      this.trashConfirmations.delete(input.confirmationId);
      if (
        !confirmation ||
        confirmation.actor !== input.actor ||
        confirmation.client !== input.client ||
        JSON.stringify(confirmation.items) !== JSON.stringify(input.items)
      )
        throw new ChangeError("confirmation_invalid");
      if (confirmation.expiresAtMs <= this.now().getTime())
        throw new ChangeError("confirmation_expired");
    }
    const items = await this.prepareTrashItems(input.items);
    const childOperationIds = items.map(
      (_, index) => `${input.operationId}:trash:${index}`,
    );
    for (const childOperationId of childOperationIds) {
      this.assertNewOperation(childOperationId);
    }
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "batch_trash",
      path: items[0]?.path ?? "",
      replayed: false,
      warnings: [],
      trashedEntries: [],
    };
    const batchTrash = {
      version: 1,
      phase: "trash_pending",
      items,
      childOperationIds,
      restoreOperationIds: childOperationIds.map(
        (_, index) => `${input.operationId}:rollback:${index}`,
      ),
    };
    this.ledger.recordPending({
      ...input,
      kind: "batch_trash",
      observedAt: this.now().toISOString(),
      requestFingerprint: fingerprint,
      payload: { result, batchTrash },
    });
    const completed: ChangeResult[] = [];
    try {
      for (const [index, item] of items.entries()) {
        const child = await this.trashEntryLocked(
          {
            ...input,
            operationId: childOperationIds[index] ?? "",
            path: item.path,
            baseRevision: item.baseRevision,
          },
          input.operationId,
        );
        completed.push(child);
        await this.batchTrashChildCompletedBarrier?.(index);
      }
    } catch (error) {
      this.ledger.updatePendingPayload(input.operationId, {
        result,
        batchTrash: { ...batchTrash, phase: "rollback_pending" },
      });
      await this.assertVaultPresent();
      let rolledBack = true;
      for (let index = childOperationIds.length - 1; index >= 0; index -= 1) {
        const childOperationId = childOperationIds[index] ?? "";
        const child = this.ledger.getOperation(childOperationId);
        if (!child || child.state === "rolled_back") continue;
        if (
          child.state === "conflict" &&
          (await this.batchTrashChildHasNoEffect(child))
        ) {
          continue;
        }
        if (child.state !== "completed" && child.state !== "pending") {
          rolledBack = false;
          continue;
        }
        if (
          child.state === "pending" &&
          (await this.batchTrashChildHasNoEffect(child))
        ) {
          await this.markFailed(childOperationId, "rolled_back");
          continue;
        }
        const trashed = (child.result ?? child.payload.result) as
          | ChangeResult
          | undefined;
        if (!trashed?.trashId || !trashed.revision || !trashed.originalPath) {
          rolledBack = false;
          continue;
        }
        if (child.state === "pending") {
          // Only a finished move can be restored. A copy interrupted before verification may be empty.
          const phase = child.payload.trashPhase;
          if (
            !child.trashPath ||
            !child.sourcePath ||
            (phase !== "move_pending" && phase !== "source_removed") ||
            (await optionalStatus(
              await resolveVaultEntryPath(this.vaultRoot, child.sourcePath),
            ))
          )
            throw error;
          const path = await resolveVaultEntryPath(
            this.stateRoot,
            child.trashPath,
          );
          const revision = (await lstat(path)).isDirectory()
            ? await directoryTreeRevision(path, true)
            : await hashFileOrSymlink(path);
          if (revision !== trashed.revision) throw error;
          await this.assertVaultPresent();
          this.ledger.complete(childOperationId, trashed);
        }
        const restoreOperationId = batchTrash.restoreOperationIds[index] ?? "";
        const restore = this.ledger.getOperation(restoreOperationId);
        if (restore?.state === "completed") continue;
        if (restore) {
          rolledBack = false;
          continue;
        }
        try {
          await this.restoreTrashLocked({
            operationId: restoreOperationId,
            actor: input.actor,
            client: input.client,
            trashId: trashed.trashId,
            baseRevision: trashed.revision,
            destinationPath: trashed.originalPath,
          });
        } catch {
          rolledBack = false;
        }
      }
      if (rolledBack) {
        await this.markFailed(input.operationId, "rolled_back");
        return toChangeError(error);
      }
      await this.markFailed(input.operationId, "conflict");
      throw new ChangeError("batch_trash_partial");
    }
    result.trashedEntries = completed.map((entry) => ({
      trashId: entry.trashId ?? "",
      originalPath: entry.originalPath ?? entry.path,
      revision: entry.revision ?? "",
    }));
    this.ledger.updatePendingPayload(input.operationId, {
      result,
      batchTrash: { ...batchTrash, phase: "trash_complete" },
    });
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async batchTrashChildHasNoEffect(
    child: StoredOperation,
  ): Promise<boolean> {
    if (!child.sourcePath || !child.trashPath) return false;
    try {
      const [source, destination] = await Promise.all([
        resolveWriteSafePath(this.vaultRoot, child.sourcePath),
        resolveWriteSafePath(this.stateRoot, child.trashPath),
      ]);
      const [sourceStatus, destinationStatus] = await Promise.all([
        optionalStatus(source),
        optionalStatus(destination),
      ]);
      if (!sourceStatus || destinationStatus) return false;
      if (typeof child.payload.tombstonePath !== "string") return true;
      const tombstone = await resolveWriteSafePath(
        this.vaultRoot,
        child.payload.tombstonePath,
      );
      return !(await optionalStatus(tombstone));
    } catch {
      return false;
    }
  }

  private async trashByCopyLocked(options: {
    destination: string;
    fileRevision?: string;
    input: TrashEntryInput;
    parentOperationId?: string;
    result: ChangeResult;
    source: string;
    sourceRevision: string;
    sourceStatus: Stats;
  }): Promise<ChangeResult> {
    const sourceIdentity = {
      dev: options.sourceStatus.dev,
      ino: options.sourceStatus.ino,
    };
    const tombstone = join(
      dirname(options.source),
      `.slate-tmp-trash-${operationToken(options.input.operationId)}`,
    );
    let copiedRevision: string | undefined;
    const revisionFrontmatterSources = this.ledger.getOperation(
      options.input.operationId,
    )?.payload.revisionFrontmatterSources;
    const ownership = {
      ...(options.parentOperationId
        ? { batchParentOperationId: options.parentOperationId }
        : {}),
      ...(revisionFrontmatterSources ? { revisionFrontmatterSources } : {}),
    };
    this.ledger.updatePendingPayload(options.input.operationId, {
      ...ownership,
      result: options.result,
      trashPhase: "copy_pending",
      sourceIdentity,
    });
    try {
      const copied = await copyEntryDurable(
        options.source,
        options.destination,
        () => {
          this.ledger.updatePendingPayload(options.input.operationId, {
            ...ownership,
            result: options.result,
            trashPhase: "copy_in_progress",
            destinationOwned: true,
            sourceIdentity,
          });
        },
      );
      copiedRevision = options.fileRevision ?? copied.treeRevision;
      if (!copiedRevision || copiedRevision !== options.sourceRevision) {
        throw new ChangeError("revision_conflict");
      }
      const destinationRevision = options.fileRevision
        ? await hashFileOrSymlink(options.destination)
        : await directoryTreeRevision(options.destination, true);
      if (destinationRevision !== copiedRevision) {
        throw new ChangeError("revision_conflict");
      }
      if (await optionalStatus(tombstone)) {
        throw new ChangeError("destination_exists");
      }
      this.ledger.updatePendingPayload(options.input.operationId, {
        ...ownership,
        result: options.result,
        trashPhase: "copy_ready",
        copiedRevision,
        destinationOwned: true,
        sourceIdentity,
        tombstonePath: relativePath(this.vaultRoot, tombstone),
      });
      await this.trashCopyReadyBarrier?.();
      await renameNoReplaceAndSync(options.source, tombstone, {
        expectedRevision: options.fileRevision,
        expectedTreeRevision: options.sourceStatus.isDirectory()
          ? options.sourceRevision
          : undefined,
        expectedSource: sourceIdentity,
        treeRevision: (path) => directoryTreeRevision(path, true),
      });
      const tombstoneRevision = options.fileRevision
        ? await hashFileOrSymlink(tombstone)
        : await directoryTreeRevision(tombstone, true);
      if (tombstoneRevision !== copiedRevision) {
        await renameNoReplaceAndSync(tombstone, options.source, {
          expectedSource: sourceIdentity,
        }).catch(() => {});
        throw new ChangeError("revision_conflict");
      }
      this.ledger.updatePendingPayload(options.input.operationId, {
        ...ownership,
        result: options.result,
        trashPhase: "source_staged",
        copiedRevision,
        destinationOwned: true,
        sourceIdentity,
        tombstonePath: relativePath(this.vaultRoot, tombstone),
      });
    } catch (error) {
      await this.markFailed(options.input.operationId, "conflict");
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ChangeError("destination_exists");
      }
      return toChangeError(error);
    }
    if (!copiedRevision) throw new ChangeError("revision_conflict");
    this.ledger.updatePendingPayload(options.input.operationId, {
      ...ownership,
      result: options.result,
      trashPhase: "purge_in_progress",
      copiedRevision,
      destinationOwned: true,
      sourceIdentity,
      tombstonePath: relativePath(this.vaultRoot, tombstone),
    });
    try {
      await removeStagedEntry(
        tombstone,
        options.source,
        sourceIdentity,
        options.sourceStatus.isDirectory(),
        options.sourceRevision,
      );
    } catch (error) {
      if (error instanceof AtomicPathChangedError)
        await this.markFailed(options.input.operationId, "conflict");
      return toChangeError(error);
    }
    this.ledger.updatePendingPayload(options.input.operationId, {
      ...ownership,
      result: options.result,
      trashPhase: "source_removed",
      copiedRevision,
      destinationOwned: true,
      sourceIdentity,
      tombstonePath: relativePath(this.vaultRoot, tombstone),
    });
    this.ledger.complete(options.input.operationId, options.result);
    return options.result;
  }

  private async listTrashLocked(): Promise<{ items: TrashItem[] }> {
    const trashRoot = await this.resolveTrashRoot();
    const rootStatus = await optionalStatus(trashRoot);
    if (!rootStatus) return { items: [] };
    const operations = this.ledger.listOperations();
    const items: TrashItem[] = [];
    const entries = await readdir(trashRoot, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".slate-tmp-")) continue;
      const path = join(trashRoot, entry.name);
      const status = await lstat(path);
      const operation = activeTrashOperation(operations, entry.name);
      let type: TrashItem["type"] = "unsupported";
      let revision: string | undefined;
      if (status.isFile()) {
        type = "file";
        revision = await hashFile(path);
      } else if (status.isSymbolicLink()) {
        type = "symlink";
        revision = await hashFileOrSymlink(path);
      } else if (status.isDirectory()) {
        const snapshot = await trashDirectoryRevision(path, true);
        type = snapshot.unsupported ? "unsupported" : "directory";
        revision = snapshot.revision;
      }
      items.push({
        trashId: entry.name,
        originalPath: operation?.sourcePath,
        trashedAt: operation?.observedAt,
        type,
        size: status.isFile() ? status.size : undefined,
        revision,
      });
    }
    return { items };
  }

  private async restoreTrashLocked(
    input: RestoreTrashInput,
    parentOperationId?: string,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "restore", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const {
      trashId,
      originalPath,
      destinationPath,
      source,
      sourceStatus,
      destination,
      sourceRevision,
      revisionFrontmatterSources,
    } = await this.prepareTrashRestore(input);
    const observedAt = this.now().toISOString();
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "restore",
      path: destinationPath,
      destinationPath,
      originalPath,
      trashId,
      revision: sourceRevision,
      replayed: false,
      warnings: [],
    };
    const sourceIdentity = { dev: sourceStatus.dev, ino: sourceStatus.ino };
    const tombstoneName = `.slate-tmp-restore-${operationToken(input.operationId)}`;
    this.ledger.recordPending({
      ...input,
      kind: "restore",
      sourcePath: originalPath,
      destinationPath,
      trashPath: `trash/${trashId}`,
      tempPath: `trash/${tombstoneName}`,
      intendedRevision: sourceRevision,
      observedAt,
      requestFingerprint: fingerprint,
      payload: {
        result,
        restorePhase: "move_pending",
        ...(revisionFrontmatterSources.length
          ? { revisionFrontmatterSources }
          : {}),
        sourceIdentity,
        sourceIsDirectory: sourceStatus.isDirectory(),
        ...(parentOperationId
          ? { batchParentOperationId: parentOperationId }
          : {}),
      },
    });
    try {
      if (this.forceRestoreCopyFallback) {
        throw Object.assign(new Error("cross_device_move"), { code: "EXDEV" });
      }
      await renameNoReplaceAndSync(source, destination, {
        expectedRevision:
          sourceStatus.isFile() || sourceStatus.isSymbolicLink()
            ? sourceRevision
            : undefined,
        expectedTreeRevision: sourceStatus.isDirectory()
          ? sourceRevision
          : undefined,
        expectedSource: sourceIdentity,
        treeRevision: (path) => directoryTreeRevision(path, true),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EXDEV") {
        return this.restoreByCopyLocked({
          destination,
          input,
          parentOperationId,
          result,
          source,
          sourceRevision,
          sourceStatus,
          tombstoneName,
          trashRoot: await this.resolveTrashRoot(),
        });
      }
      await this.markFailed(input.operationId, "conflict");
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ChangeError("destination_exists");
      }
      return toChangeError(error);
    }
    await this.completePublishedEntry(input, result, observedAt);
    return result;
  }

  private async checkPublished<T>(
    operationId: string,
    check: () => Promise<T>,
  ): Promise<T> {
    try {
      return await check();
    } catch (error) {
      if (
        error instanceof VaultError ||
        error instanceof CopyEntryError ||
        pathChanged(error) ||
        (error instanceof ChangeError && error.code === "revision_conflict")
      ) {
        await this.markFailed(operationId, "conflict");
        throw new ChangeError("revision_conflict");
      }
      throw error;
    }
  }

  async completePublishedEntry(
    ...args: Parameters<ChangeCoordinator["recordPublishedEntry"]>
  ): Promise<void> {
    return this.checkPublished(args[0].operationId, () =>
      this.recordPublishedEntry(...args),
    );
  }

  private async recordPublishedEntry(
    input: AuditInput,
    result: ChangeResult,
    observedAt: string,
    additionalRevisions: Array<
      Omit<import("../storage/ledger").RevisionRecord, "operationId">
    > = [],
    expectedRevision = result.revision,
  ): Promise<void> {
    const destination = await resolveVaultEntryPath(
      this.vaultRoot,
      result.path,
    );
    const status = await lstat(destination);
    const entries: Array<{ path: string; revision: string; file: boolean }> = [
      ...(expectedRevision
        ? [
            {
              path: result.path,
              revision: expectedRevision,
              file: status.isFile(),
            },
          ]
        : []),
    ];
    if (status.isDirectory()) {
      const snapshot = await directoryTreeSnapshot(destination, true);
      if (expectedRevision && snapshot.revision !== expectedRevision)
        throw new ChangeError("revision_conflict");
      for (const [path, kind, revision] of snapshot.entries) {
        if (revision)
          entries.push({
            path: `${result.path}/${path}`,
            revision,
            file: kind === "file",
          });
      }
    }
    for (const entry of entries) {
      if (!entry.file || (await this.revisionStore.has(entry.revision)))
        continue;
      const content = await this.reader.openContent(entry.path);
      try {
        if (content.revision !== entry.revision)
          throw new ChangeError("revision_conflict");
        await this.revisionStore.captureStream(
          entry.revision,
          content.stream(),
        );
      } finally {
        await content.close();
      }
    }
    const operation = this.ledger.getOperation(input.operationId);
    const inheritedSourcePath =
      operation && ["move", "undo"].includes(operation.kind)
        ? operation.sourcePath
        : undefined;
    const sourceFor = (path: string, revision: string) => {
      const stored = operation?.payload.revisionFrontmatterSources;
      if (Array.isArray(stored)) {
        const entry = stored.find(
          (entry) => entry.path === path && entry.revision === revision,
        );
        if (typeof entry?.frontmatterSource === "string")
          return entry.frontmatterSource;
      }
      const linkFiles =
        parseStagedLinkMove(operation?.payload.linkMove)?.files ??
        parseStagedUndoMove(operation?.payload.undoMove)?.files;
      const link = linkFiles?.find(
        (file) =>
          (file.movedPath === path && file.afterRevision === revision) ||
          (file.path === path && file.beforeRevision === revision),
      );
      if (link?.frontmatterSource !== undefined) return link.frontmatterSource;
      if (!inheritedSourcePath) return undefined;
      const sourcePath =
        path === result.path || isStrictDescendant(path, result.path)
          ? inheritedSourcePath + path.slice(result.path.length)
          : path;
      return this.ledger.frontmatterSource(sourcePath, revision);
    };
    const rootSource = result.revision
      ? sourceFor(result.path, result.revision)
      : undefined;
    if (rootSource !== undefined) result.frontmatterSource = rootSource;
    this.ledger.complete(input.operationId, result, [
      ...new Map([
        ...entries.map(
          ({ path, revision }) =>
            [
              path,
              {
                path,
                revision,
                frontmatterSource: sourceFor(path, revision),
                actor: input.actor,
                client: input.client,
                observedAt,
              },
            ] as const,
        ),
        ...additionalRevisions.map(
          (record) =>
            [
              record.path,
              {
                ...record,
                frontmatterSource:
                  record.frontmatterSource ??
                  sourceFor(record.path, record.revision),
              },
            ] as const,
        ),
      ]).values(),
    ]);
  }

  private async prepareTrashRestore(input: RestoreTrashInput): Promise<{
    trashId: string;
    originalPath: string | undefined;
    destinationPath: string;
    source: string;
    sourceStatus: Stats;
    destination: string;
    sourceRevision: string;
    revisionFrontmatterSources: Array<{
      path: string;
      revision: string;
      frontmatterSource: string;
    }>;
  }> {
    const trashId = validateTrashId(input.trashId);
    const trashOperation = activeTrashOperation(
      this.ledger.listOperations(),
      trashId,
    );
    const originalPath = trashOperation?.sourcePath;
    if (!input.destinationPath && !originalPath) {
      throw new ChangeError("vault_path_not_found");
    }
    const destinationPath = validateMutationPath(
      input.destinationPath ?? originalPath ?? "",
    );
    const trashRoot = await this.resolveTrashRoot();
    const source = await resolveVaultEntryPath(trashRoot, trashId);
    const sourceStatus = await optionalStatus(source);
    if (!sourceStatus) throw new ChangeError("vault_path_not_found");
    if (
      !sourceStatus.isFile() &&
      !sourceStatus.isDirectory() &&
      !sourceStatus.isSymbolicLink()
    ) {
      throw new ChangeError("unsupported_entry_type");
    }
    const destination = await this.resolveNewDestination(destinationPath);
    const sourceSnapshot = sourceStatus.isDirectory()
      ? await trashDirectoryRevision(source, true)
      : undefined;
    if (sourceSnapshot?.unsupported) {
      throw new ChangeError("unsupported_entry_type");
    }
    const sourceRevision =
      sourceStatus.isFile() || sourceStatus.isSymbolicLink()
        ? await hashFileOrSymlink(source)
        : sourceSnapshot?.revision;
    if (!sourceRevision) throw new ChangeError("revision_conflict");
    if (sourceRevision !== input.baseRevision) {
      throw new ChangeError("revision_conflict");
    }
    const storedSources = trashOperation?.payload.revisionFrontmatterSources;
    const revisionFrontmatterSources =
      Array.isArray(storedSources) && originalPath
        ? storedSources
            .filter(
              (entry) =>
                entry &&
                typeof entry.path === "string" &&
                typeof entry.revision === "string" &&
                typeof entry.frontmatterSource === "string" &&
                (entry.path === originalPath ||
                  isStrictDescendant(entry.path, originalPath)),
            )
            .map((entry) => ({
              ...entry,
              path: destinationPath + entry.path.slice(originalPath.length),
            }))
        : [];
    return {
      revisionFrontmatterSources,
      trashId,
      originalPath,
      destinationPath,
      source,
      sourceStatus,
      destination,
      sourceRevision,
    };
  }

  private async restoreByCopyLocked(options: {
    destination: string;
    input: RestoreTrashInput;
    parentOperationId?: string;
    result: ChangeResult;
    source: string;
    sourceRevision: string;
    sourceStatus: Stats;
    tombstoneName: string;
    trashRoot: string;
  }): Promise<ChangeResult> {
    const sourceIdentity = {
      dev: options.sourceStatus.dev,
      ino: options.sourceStatus.ino,
    };
    const tombstone = join(options.trashRoot, options.tombstoneName);
    let destinationIdentity: { dev: number; ino: number } | undefined;
    const revisionFrontmatterSources = this.ledger.getOperation(
      options.input.operationId,
    )?.payload.revisionFrontmatterSources;
    const ownership = {
      ...(options.parentOperationId
        ? { batchParentOperationId: options.parentOperationId }
        : {}),
      ...(revisionFrontmatterSources ? { revisionFrontmatterSources } : {}),
    };
    this.ledger.updatePendingPayload(options.input.operationId, {
      ...ownership,
      result: options.result,
      restorePhase: "copy_pending",
      sourceIdentity,
      sourceIsDirectory: options.sourceStatus.isDirectory(),
    });
    try {
      const copied = await copyEntryDurable(
        options.source,
        options.destination,
        async () => {
          const destinationStatus = await lstat(options.destination);
          destinationIdentity = {
            dev: destinationStatus.dev,
            ino: destinationStatus.ino,
          };
          this.ledger.updatePendingPayload(options.input.operationId, {
            ...ownership,
            result: options.result,
            restorePhase: "copy_in_progress",
            destinationOwned: true,
            destinationIdentity,
            sourceIdentity,
            sourceIsDirectory: options.sourceStatus.isDirectory(),
          });
        },
      );
      const copiedRevision =
        options.sourceStatus.isFile() || options.sourceStatus.isSymbolicLink()
          ? options.sourceRevision
          : copied.treeRevision;
      if (!copiedRevision || copiedRevision !== options.sourceRevision) {
        throw new ChangeError("revision_conflict");
      }
      const destinationRevision =
        options.sourceStatus.isFile() || options.sourceStatus.isSymbolicLink()
          ? await hashFileOrSymlink(options.destination)
          : await directoryTreeRevision(options.destination, true);
      if (destinationRevision !== copiedRevision || !destinationIdentity) {
        throw new ChangeError("revision_conflict");
      }
      this.ledger.updatePendingPayload(options.input.operationId, {
        ...ownership,
        result: options.result,
        restorePhase: "copy_ready",
        copiedRevision,
        destinationOwned: true,
        destinationIdentity,
        sourceIdentity,
        sourceIsDirectory: options.sourceStatus.isDirectory(),
      });
      await renameNoReplaceAndSync(options.source, tombstone, {
        expectedRevision:
          options.sourceStatus.isFile() || options.sourceStatus.isSymbolicLink()
            ? options.sourceRevision
            : undefined,
        expectedTreeRevision: options.sourceStatus.isDirectory()
          ? options.sourceRevision
          : undefined,
        expectedSource: sourceIdentity,
        treeRevision: (path) => directoryTreeRevision(path, true),
      });
      this.ledger.updatePendingPayload(options.input.operationId, {
        ...ownership,
        result: options.result,
        restorePhase: "source_staged",
        copiedRevision,
        destinationOwned: true,
        destinationIdentity,
        sourceIdentity,
        sourceIsDirectory: options.sourceStatus.isDirectory(),
      });
      this.ledger.updatePendingPayload(options.input.operationId, {
        ...ownership,
        result: options.result,
        restorePhase: "purge_in_progress",
        copiedRevision,
        destinationOwned: true,
        destinationIdentity,
        sourceIdentity,
        sourceIsDirectory: options.sourceStatus.isDirectory(),
      });
      await removeStagedEntry(
        tombstone,
        options.source,
        sourceIdentity,
        options.sourceStatus.isDirectory(),
        options.sourceRevision,
      );
      this.ledger.updatePendingPayload(options.input.operationId, {
        ...ownership,
        result: options.result,
        restorePhase: "source_removed",
        copiedRevision,
        destinationOwned: true,
        destinationIdentity,
        sourceIdentity,
        sourceIsDirectory: options.sourceStatus.isDirectory(),
      });
    } catch (error) {
      if (
        this.ledger.getOperation(options.input.operationId)?.payload
          .restorePhase === "purge_in_progress" &&
        !(error instanceof AtomicPathChangedError)
      )
        throw error;
      await this.markFailed(options.input.operationId, "conflict");
      if (
        ["EEXIST", "ENOTEMPTY"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      ) {
        throw new ChangeError("destination_exists");
      }
      return toChangeError(error);
    }
    await this.completePublishedEntry(
      options.input,
      options.result,
      this.now().toISOString(),
    );
    return options.result;
  }

  private async purgeTrashLocked(
    input: PurgeTrashInput,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "purge", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const trashId = validateTrashId(input.trashId);
    const trashRoot = await this.resolveTrashRoot();
    const source = await resolveVaultEntryPath(trashRoot, trashId);
    const sourceStatus = await optionalStatus(source);
    if (!sourceStatus) throw new ChangeError("vault_path_not_found");
    if (
      !sourceStatus.isFile() &&
      !sourceStatus.isDirectory() &&
      !sourceStatus.isSymbolicLink()
    ) {
      throw new ChangeError("unsupported_entry_type");
    }
    const trashOperation = activeTrashOperation(
      this.ledger.listOperations(),
      trashId,
    );
    const originalPath = trashOperation?.sourcePath;
    const directorySnapshot = sourceStatus.isDirectory()
      ? await trashDirectoryRevision(source, true)
      : undefined;
    const sourceRevision =
      sourceStatus.isFile() || sourceStatus.isSymbolicLink()
        ? await hashFileOrSymlink(source)
        : directorySnapshot?.revision;
    if (!sourceRevision) throw new ChangeError("revision_conflict");
    if (sourceRevision !== input.baseRevision) {
      throw new ChangeError("revision_conflict");
    }
    const sourceIdentity = { dev: sourceStatus.dev, ino: sourceStatus.ino };
    const purgeRevisionScheme = directorySnapshot?.unsupported
      ? "trash-tree-v1"
      : undefined;
    const tombstoneName = `.slate-tmp-purge-${operationToken(input.operationId)}`;
    const tombstone = join(trashRoot, tombstoneName);
    if (await optionalStatus(tombstone)) {
      throw new ChangeError("destination_exists");
    }
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "purge",
      path: originalPath ?? trashId,
      originalPath,
      trashId,
      revision: sourceRevision,
      replayed: false,
      warnings: [],
    };
    this.ledger.recordPending({
      ...input,
      kind: "purge",
      sourcePath: originalPath,
      trashPath: `trash/${trashId}`,
      tempPath: `trash/${tombstoneName}`,
      intendedRevision: sourceRevision,
      observedAt: this.now().toISOString(),
      requestFingerprint: fingerprint,
      payload: {
        result,
        purgePhase: "stage_pending",
        purgeRevisionScheme,
        sourceIdentity,
        sourceIsDirectory: sourceStatus.isDirectory(),
      },
    });
    try {
      await renameNoReplaceAndSync(source, tombstone, {
        expectedRevision:
          sourceStatus.isFile() || sourceStatus.isSymbolicLink()
            ? sourceRevision
            : undefined,
        expectedTreeRevision: sourceStatus.isDirectory()
          ? sourceRevision
          : undefined,
        expectedSource: sourceIdentity,
        treeRevision: sourceStatus.isDirectory()
          ? async (path) => (await trashDirectoryRevision(path, true)).revision
          : undefined,
      });
      this.ledger.updatePendingPayload(input.operationId, {
        result,
        purgePhase: "purge_in_progress",
        purgeRevisionScheme,
        sourceIdentity,
        sourceIsDirectory: sourceStatus.isDirectory(),
      });
      await removeStagedEntry(
        tombstone,
        source,
        sourceIdentity,
        sourceStatus.isDirectory(),
        sourceRevision,
      );
      this.ledger.updatePendingPayload(input.operationId, {
        result,
        purgePhase: "source_removed",
        purgeRevisionScheme,
        sourceIdentity,
        sourceIsDirectory: sourceStatus.isDirectory(),
      });
    } catch (error) {
      if (
        this.ledger.getOperation(input.operationId)?.payload.purgePhase ===
        "stage_pending"
      )
        return this.failRename(input.operationId, error, source, tombstone);
      if (error instanceof AtomicPathChangedError)
        await this.markFailed(input.operationId, "conflict");
      return toChangeError(error);
    }
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private replay(
    operationId: string,
    fingerprint: string,
  ): ChangeResult | undefined {
    const operation = this.ledger.getOperation(operationId);
    if (!operation) return undefined;
    if (operation.requestFingerprint !== fingerprint) {
      throw new ChangeError("operation_id_conflict");
    }
    if (operation.state === "conflict") {
      if (operation.kind === "batch_duplicate") {
        throw new ChangeError("batch_duplicate_partial");
      }
      if (operation.kind === "batch_upload") {
        throw new ChangeError("batch_upload_partial");
      }
      if (operation.kind === "batch_move") {
        throw new ChangeError("batch_move_partial");
      }
      if (parseStoredBatchTrash(operation.payload.batchTrash)) {
        throw new ChangeError("batch_trash_partial");
      }
      if (parseStoredBatchUndo(operation.payload.batchUndo)) {
        throw new ChangeError("batch_undo_partial");
      }
    }
    if (operation.state === "pending") {
      throw new ChangeError("operation_pending");
    }
    if (operation.state !== "completed" || !operation.result) {
      throw new ChangeError("operation_id_conflict");
    }
    return { ...(operation.result as ChangeResult), replayed: true };
  }

  async assertVaultPresent(): Promise<void> {
    const root = await optionalStatus(this.vaultRoot);
    if (!root?.isDirectory()) throw new Error("vault_unavailable");
  }

  async markFailed(
    operationId: string,
    state: "conflict" | "rolled_back",
  ): Promise<void> {
    // A disconnected share can make every path look deleted. Keep the operation pending for recovery.
    await this.assertVaultPresent();
    if (state === "conflict") this.ledger.markConflict(operationId);
    else this.ledger.markRolledBack(operationId);
  }

  private async failRename(
    operationId: string,
    error: unknown,
    source: string,
    destination: string,
  ): Promise<never> {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (
      error instanceof RenameRefusedError ||
      (isWriteRefused(error) &&
        (await optionalStatus(source)) &&
        !(await optionalStatus(destination)))
    )
      await this.markFailed(operationId, "rolled_back");
    else if (pathChanged(error) || code === "EEXIST") {
      await this.markFailed(operationId, "conflict");
      throw new ChangeError(
        code === "EEXIST" ? "destination_exists" : "revision_conflict",
      );
    }
    return toChangeError(error);
  }

  private async resumePending(): Promise<void> {
    if (!this.recoveryWorker || !this.needsRecovery) return;
    try {
      await recoverPendingChanges(this.recoveryWorker);
    } catch (cause) {
      throw new ChangeError("operation_pending", { cause });
    }
    if (this.ledger.listPending().length)
      throw new ChangeError("operation_pending");
    this.needsRecovery = false;
    this.onMutation?.();
  }

  private runMutation<T>(operation: () => Promise<T>): Promise<T> {
    return this.runExclusive(async () => {
      await this.resumePending();
      try {
        return await operation();
      } finally {
        if (this.recoveryWorker)
          this.needsRecovery = this.ledger.listPending().length > 0;
        this.onMutation?.();
      }
    });
  }

  private async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = Promise.all([this.mutationTail, this.readTail]);
    this.mutationTail = new Promise<void>((resolveRelease) => {
      release = resolveRelease;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private assertNewOperation(operationId: string): void {
    if (!operationId) throw new ChangeError("invalid_operation_id");
    if (this.ledger.getOperation(operationId)) {
      throw new ChangeError("operation_id_conflict");
    }
  }

  private async resolveExisting(path: string): Promise<string> {
    try {
      return await resolveExistingVaultPath(this.vaultRoot, path);
    } catch (error) {
      return toChangeError(error);
    }
  }

  private async resolveExistingEntry(path: string): Promise<string> {
    try {
      const entry = await resolveVaultEntryPath(this.vaultRoot, path);
      if (!(await optionalStatus(entry)))
        throw new ChangeError("vault_path_not_found");
      return entry;
    } catch (error) {
      return toChangeError(error);
    }
  }

  private async resolveNewDestination(
    path: string,
    allowedCollision?: string,
  ): Promise<string> {
    const segments = path.split("/");
    const name = segments.pop();
    if (!name) throw new ChangeError("invalid_vault_path");
    const parentPath = segments.join("/");
    const parent = parentPath
      ? await this.resolveExisting(parentPath)
      : await this.resolveVaultRoot();
    if (!(await lstat(parent)).isDirectory()) {
      throw new ChangeError("vault_path_not_found");
    }
    for (const entry of await readdir(parent)) {
      const candidate = join(parent, entry);
      if (
        entry.normalize("NFC").toLocaleLowerCase("en-US") ===
          name.normalize("NFC").toLocaleLowerCase("en-US") &&
        resolve(candidate) !== resolve(allowedCollision ?? "")
      ) {
        throw new ChangeError("destination_exists");
      }
    }
    const destination = join(parent, name);
    try {
      await optionalStatus(destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG")
        throw new ChangeError("invalid_vault_path");
      throw error;
    }
    return destination;
  }

  private async resolveVaultRoot(): Promise<string> {
    try {
      const vaultRoot = await resolveWriteSafeRoot(this.vaultRoot);
      const status = await optionalStatus(vaultRoot);
      if (!status) throw new ChangeError("vault_path_not_found");
      if (!status.isDirectory()) throw new ChangeError("vault_unavailable");
      return vaultRoot;
    } catch (error) {
      return toChangeError(error);
    }
  }

  private async resolveTrashRoot(): Promise<string> {
    try {
      const stateRoot = await resolveWriteSafeRoot(this.stateRoot);
      const stateStatus = await optionalStatus(stateRoot);
      if (!stateStatus?.isDirectory()) {
        throw new ChangeError("vault_unavailable");
      }
      const trashRoot = await resolveWriteSafePath(stateRoot, "trash");
      const trashStatus = await optionalStatus(trashRoot);
      if (trashStatus && !trashStatus.isDirectory()) {
        throw new ChangeError("vault_unavailable");
      }
      return trashRoot;
    } catch (error) {
      return toChangeError(error);
    }
  }

  private async readEditable(path: string): Promise<{
    revision: string;
    format: TextFormat;
    content: string;
    createdAtEstimate?: TimestampRepairPreview["estimates"][number];
  }> {
    try {
      const current = await this.reader.read(path);
      if (current.kind !== "text") {
        throw new ChangeError("unsupported_encoding");
      }
      const parts = isMarkdownPath(path)
        ? splitFrontmatter(current.content)
        : undefined;
      const document = parts ? parseDocument(parts.yaml) : undefined;
      const needsCreatedAt =
        isMarkdownPath(path) &&
        (!document ||
          document.errors.length > 0 ||
          !isMap(document.contents) ||
          !document.has("created_at"));
      return {
        revision: current.revision,
        content: current.content,
        ...(needsCreatedAt
          ? {
              createdAtEstimate: this.estimateCreatedAt(
                path,
                await lstat(await this.resolveExisting(path)),
              ),
            }
          : {}),
        format: {
          encoding: current.encoding,
          bom: current.bom,
          newline: current.newline,
        },
      };
    } catch (error) {
      return toChangeError(error);
    }
  }

  private async writeFileChange(options: {
    input: AuditInput;
    kind:
      | "save"
      | "restore_revision"
      | "undo"
      | "create_file"
      | "upload"
      | "duplicate";
    undoneOperationId?: string;
    path: string;
    sourcePath?: string;
    bytes: Uint8Array;
    baseRevision?: string;
    content?: string;
    frontmatterSource?: string;
    warnings: string[];
    merged?: boolean;
    observedAt: Date;
    destination?: string;
    replaceExisting?: boolean;
    requestFingerprint: string;
    expectedContentRevision?: string;
    staged?: StagedUpload;
    payload?: Record<string, unknown>;
  }): Promise<ChangeResult> {
    const destination =
      options.destination ??
      (await resolveWriteSafePath(this.vaultRoot, options.path));
    const tempPath = join(
      dirname(destination),
      `.slate-tmp-${operationToken(options.input.operationId)}`,
    );
    if (options.baseRevision && options.replaceExisting !== false) {
      const before = await this.reader
        .openContent(options.path)
        .catch(toChangeError);
      try {
        if (before.revision !== options.baseRevision)
          throw new ChangeError("revision_conflict");
        await this.revisionStore.captureStream(
          before.revision,
          before.stream(),
        );
        this.ledger.recordExternalRevision(
          options.path,
          before.revision,
          options.observedAt.toISOString(),
          "baseline",
        );
      } finally {
        await before.close();
      }
    }
    const intendedRevision = options.staged
      ? options.staged.revision
      : await this.revisionStore.captureBytes(
          options.bytes,
          options.expectedContentRevision,
        );
    if (options.staged) await options.staged.publish();
    const observedAt = options.observedAt.toISOString();
    const result: ChangeResult = {
      operationId: options.input.operationId,
      kind: options.kind,
      undoneOperationId: options.undoneOperationId,
      path: options.path,
      revision: intendedRevision,
      content: options.content,
      ...(options.frontmatterSource !== undefined
        ? { frontmatterSource: options.frontmatterSource }
        : {}),
      ...(options.merged ? { merged: true } : {}),
      replayed: false,
      warnings: options.warnings,
    };
    this.ledger.recordPending({
      ...options.input,
      kind: options.kind,
      sourcePath: options.sourcePath ?? options.path,
      destinationPath: options.path,
      tempPath: relativePath(this.vaultRoot, tempPath),
      baseRevision: options.baseRevision,
      intendedRevision,
      actor: options.input.actor,
      client: options.input.client,
      observedAt,
      requestFingerprint: options.requestFingerprint,
      payload: { ...options.payload, result },
    });
    let written: Awaited<ReturnType<typeof writeAtomicFile>>;
    try {
      written = await writeAtomicFile(destination, tempPath, options.bytes, {
        expectedRevision:
          options.replaceExisting === false ? undefined : options.baseRevision,
        onDestinationReplaced: this.writeFileDestinationReplacedBarrier,
        onTempSynced: this.writeFileTempSyncedBarrier,
        replaceExisting: options.replaceExisting,
      });
    } catch (error) {
      if (
        options.replaceExisting === false &&
        (error as NodeJS.ErrnoException).code === "EEXIST"
      ) {
        await this.markFailed(options.input.operationId, "conflict");
        throw new ChangeError("destination_exists");
      }
      if (pathChanged(error)) {
        const current = await existsAfterPathChange(destination);
        if (current && !(error instanceof AtomicPathChangedError)) throw error;
        if (
          options.baseRevision &&
          !current &&
          (await existsAfterPathChange(`${tempPath}.previous`))
        )
          throw error;
        await this.markFailed(options.input.operationId, "conflict");
        throw new ChangeError("revision_conflict");
      }
      if (
        (isWriteRefused(error) || error instanceof RenameRefusedError) &&
        !(await optionalStatus(tempPath)) &&
        !(await optionalStatus(`${tempPath}.previous`)) &&
        (options.replaceExisting === false
          ? !(await optionalStatus(destination))
          : (await hashFile(destination)) === options.baseRevision)
      ) {
        await this.markFailed(options.input.operationId, "rolled_back");
      }
      throw error;
    }
    result.updatedAt = written.updatedAt;
    this.ledger.complete(options.input.operationId, result, {
      path: options.path,
      revision: intendedRevision,
      actor: options.input.actor,
      client: options.input.client,
      observedAt,
    });
    return result;
  }
}
