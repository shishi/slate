import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm } from "node:fs/promises";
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
import { VaultError } from "../domain/errors";
import { applyManagedTimestamps } from "../domain/frontmatter";
import {
  assertWriteRootsSeparated,
  resolveExistingVaultPath,
  resolveWriteSafePath,
  resolveWriteSafeRoot,
  validateVaultPath,
} from "../domain/path-policy";
import {
  decodeEditableText,
  encodeEditableText,
  type TextFormat,
} from "../domain/text-codec";
import type { Ledger, OperationKind } from "../storage/ledger";
import { VaultReader } from "../vault/vault-reader";
import {
  AtomicPathChangedError,
  CopyEntryError,
  copyEntryDurable,
  directoryTreeRevision,
  hashOpenFile,
  renameNoReplaceAndSync,
  syncDirectory,
  writeAtomicFile,
} from "./atomic-file";

export type ChangeErrorCode =
  | "destination_exists"
  | "invalid_operation_id"
  | "invalid_vault_path"
  | "operation_id_conflict"
  | "revision_conflict"
  | "symlink_unsupported"
  | "unsupported_encoding"
  | "unsupported_entry_type"
  | "unsupported_file_type"
  | "vault_path_not_found"
  | "vault_unavailable";

export class ChangeError extends Error {
  constructor(readonly code: ChangeErrorCode) {
    super(code);
    this.name = "ChangeError";
  }
}

type AuditInput = {
  operationId: string;
  actor: string;
  client: string;
};

export type SaveTextInput = AuditInput & {
  path: string;
  baseRevision: string;
  content: string;
};

export type CreateFileInput = AuditInput & {
  path: string;
  content?: string;
};

export type UploadFileInput = AuditInput & {
  path: string;
  content: Uint8Array;
  deduplicate?: boolean;
};

export type CreateDirectoryInput = AuditInput & { path: string };

export type MoveEntryInput = AuditInput & {
  sourcePath: string;
  destinationPath: string;
  baseRevision?: string;
};

export type DuplicateEntryInput = AuditInput & {
  sourcePath: string;
  destinationPath: string;
};

export type TrashEntryInput = AuditInput & {
  path: string;
  baseRevision?: string;
};

type MutationRequest =
  | { kind: "save"; input: SaveTextInput }
  | { kind: "create_file"; input: CreateFileInput }
  | { kind: "upload"; input: UploadFileInput }
  | { kind: "create_directory"; input: CreateDirectoryInput }
  | { kind: "move"; input: MoveEntryInput }
  | { kind: "duplicate"; input: DuplicateEntryInput }
  | { kind: "trash"; input: TrashEntryInput };

export type ChangeResult = Record<string, unknown> & {
  operationId: string;
  kind: OperationKind;
  path: string;
  replayed: boolean;
  warnings: string[];
  revision?: string;
  updatedAt?: string;
  content?: string;
  destinationPath?: string;
  originalPath?: string;
  trashId?: string;
};

export type ChangeCoordinatorOptions = {
  vaultRoot: string;
  stateRoot: string;
  ledger: Ledger;
  now?: () => Date;
  mutationBarrier?: () => Promise<void>;
  uploadCommitBarrier?: () => Promise<void>;
  moveCommitBarrier?: () => Promise<void>;
  moveSourceCommitBarrier?: () => Promise<void>;
  moveAfterCommitBarrier?: () => Promise<void>;
  trashCommitBarrier?: () => Promise<void>;
  trashCopyReadyBarrier?: () => Promise<void>;
  forceTrashCopyFallback?: boolean;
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

function includesControlCharacter(value: string): boolean {
  return [...value].some(
    (character) => (character.codePointAt(0) ?? 0) <= 0x1f,
  );
}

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

function operationToken(operationId: string): string {
  return createHash("sha256").update(operationId).digest("hex").slice(0, 24);
}

function requestFingerprint(request: MutationRequest): string {
  const { kind, input } = request;
  const fields: Array<readonly [string, string, string | boolean | null]> = [
    ["kind", "string", kind],
    ["operationId", "string", input.operationId],
    ["actor", "string", input.actor],
    ["client", "string", input.client],
  ];
  switch (kind) {
    case "save":
      fields.push(
        ["path", "string", input.path],
        ["baseRevision", "string", input.baseRevision],
        ["content", "string", input.content],
      );
      break;
    case "create_file":
      fields.push(
        ["path", "string", input.path],
        ["content", "string|null", input.content ?? null],
      );
      break;
    case "upload":
      fields.push(
        ["path", "string", input.path],
        ["contentSha256", "string", hashBytes(input.content)],
        ["deduplicate", "boolean", input.deduplicate !== false],
      );
      break;
    case "create_directory":
      fields.push(["path", "string", input.path]);
      break;
    case "move":
      fields.push(
        ["sourcePath", "string", input.sourcePath],
        ["destinationPath", "string", input.destinationPath],
        ["baseRevision", "string|null", input.baseRevision ?? null],
      );
      break;
    case "duplicate":
      fields.push(
        ["sourcePath", "string", input.sourcePath],
        ["destinationPath", "string", input.destinationPath],
      );
      break;
    case "trash":
      fields.push(
        ["path", "string", input.path],
        ["baseRevision", "string|null", input.baseRevision ?? null],
      );
      break;
  }
  return createHash("sha256")
    .update(JSON.stringify(["slate-mutation-request-v1", ...fields]))
    .digest("hex");
}

function normalizeNewlines(content: string, newline: "lf" | "crlf"): string {
  const lf = content.replace(/\r\n/g, "\n");
  return newline === "crlf" ? lf.replace(/\n/g, "\r\n") : lf;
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

function validateMutationPath(path: string): string {
  let safePath: string;
  try {
    safePath = validateVaultPath(path);
  } catch (error) {
    return toChangeError(error);
  }
  for (const segment of safePath.split("/")) {
    if (
      reservedCharacters.test(segment) ||
      includesControlCharacter(segment) ||
      /[. ]$/.test(segment) ||
      deviceBasename.test(segment)
    ) {
      throw new ChangeError("invalid_vault_path");
    }
  }
  return safePath;
}

function isExplorerExcludedName(name: string): boolean {
  return (
    name === ".git" ||
    name === ".DS_Store" ||
    name === "Thumbs.db" ||
    name.endsWith(".swp") ||
    name.endsWith("~") ||
    name.startsWith(".slate-tmp-")
  );
}

function isStrictDescendant(path: string, ancestor: string): boolean {
  return path.startsWith(`${ancestor}/`);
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

function splitFrontmatter(
  source: string,
): { bom: string; yaml: string; body: string } | undefined {
  const bom = source.startsWith("\ufeff") ? "\ufeff" : "";
  const withoutBom = source.slice(bom.length);
  const opening = withoutBom.match(/^---[ \t]*(?:\r?\n|$)/);
  if (!opening) return undefined;
  const yamlStart = opening[0].length;
  const remaining = withoutBom.slice(yamlStart);
  const closing = remaining.match(/^---[ \t]*(?:\r?\n|$)/m);
  if (!closing || closing.index === undefined) return undefined;
  return {
    bom,
    yaml: remaining.slice(0, closing.index),
    body: withoutBom.slice(yamlStart + closing.index + closing[0].length),
  };
}

function duplicateMarkdown(
  source: string,
  observedAt: Date,
  newline: "lf" | "crlf",
): { content: string; warning?: "invalid_frontmatter" } {
  const existing = splitFrontmatter(source);
  if (!existing) return applyManagedTimestamps(source, observedAt, newline);
  const document = parseDocument(existing.yaml);
  if (document.errors.length > 0 || !isMap(document.contents)) {
    return { content: source, warning: "invalid_frontmatter" };
  }
  const timestamp = observedAt.toISOString();
  document.set("created_at", timestamp);
  document.set("updated_at", timestamp);
  const line = newline === "crlf" ? "\r\n" : "\n";
  const yaml = normalizeNewlines(document.toString(), newline);
  return {
    content: `${existing.bom}---${line}${yaml}---${line}${existing.body}`,
  };
}

function saveMarkdown(
  requested: string,
  current: string,
  observedAt: Date,
  newline: "lf" | "crlf",
): { content: string; warning?: "invalid_frontmatter" } {
  const managed = applyManagedTimestamps(requested, observedAt, newline);
  if (managed.warning) return managed;
  const managedParts = splitFrontmatter(managed.content);
  if (!managedParts) return managed;

  let existingCreatedAt: { present: true; value: unknown } | undefined;
  const currentParts = splitFrontmatter(current);
  if (currentParts) {
    const currentDocument = parseDocument(currentParts.yaml);
    if (
      currentDocument.errors.length === 0 &&
      isMap(currentDocument.contents) &&
      currentDocument.has("created_at")
    ) {
      existingCreatedAt = {
        present: true,
        value: currentDocument.get("created_at"),
      };
    }
  }

  const document = parseDocument(managedParts.yaml);
  if (document.errors.length > 0 || !isMap(document.contents)) return managed;
  document.set(
    "created_at",
    existingCreatedAt?.present
      ? existingCreatedAt.value
      : observedAt.toISOString(),
  );
  const line = newline === "crlf" ? "\r\n" : "\n";
  const yaml = normalizeNewlines(document.toString(), newline);
  return {
    content: `${managedParts.bom}---${line}${yaml}---${line}${managedParts.body}`,
  };
}

export class ChangeCoordinator {
  readonly vaultRoot: string;
  readonly stateRoot: string;
  readonly ledger: Ledger;
  private readonly reader: VaultReader;
  private readonly now: () => Date;
  private readonly mutationBarrier?: () => Promise<void>;
  private readonly uploadCommitBarrier?: () => Promise<void>;
  private readonly moveCommitBarrier?: () => Promise<void>;
  private readonly moveSourceCommitBarrier?: () => Promise<void>;
  private readonly moveAfterCommitBarrier?: () => Promise<void>;
  private readonly trashCommitBarrier?: () => Promise<void>;
  private readonly trashCopyReadyBarrier?: () => Promise<void>;
  private readonly forceTrashCopyFallback: boolean;
  private readonly duplicateFileReadBarrier?: () => Promise<void>;
  private readonly duplicateCommitBarrier?: () => Promise<void>;
  private readonly duplicateDestinationOwnedBarrier?: () => Promise<void>;
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(options: ChangeCoordinatorOptions) {
    assertStateRootOutsideVault(options.vaultRoot, options.stateRoot);
    this.vaultRoot = resolve(options.vaultRoot);
    this.stateRoot = resolve(options.stateRoot);
    this.ledger = options.ledger;
    this.reader = new VaultReader(this.vaultRoot);
    this.now = options.now ?? (() => new Date());
    this.mutationBarrier = options.mutationBarrier;
    this.uploadCommitBarrier = options.uploadCommitBarrier;
    this.moveCommitBarrier = options.moveCommitBarrier;
    this.moveSourceCommitBarrier = options.moveSourceCommitBarrier;
    this.moveAfterCommitBarrier = options.moveAfterCommitBarrier;
    this.trashCommitBarrier = options.trashCommitBarrier;
    this.trashCopyReadyBarrier = options.trashCopyReadyBarrier;
    this.forceTrashCopyFallback = options.forceTrashCopyFallback ?? false;
    this.duplicateFileReadBarrier = options.duplicateFileReadBarrier;
    this.duplicateCommitBarrier = options.duplicateCommitBarrier;
    this.duplicateDestinationOwnedBarrier =
      options.duplicateDestinationOwnedBarrier;
  }

  async saveText(input: SaveTextInput): Promise<ChangeResult> {
    await this.mutationBarrier?.();
    return this.runMutation(() => this.saveTextLocked(input));
  }

  async createFile(input: CreateFileInput): Promise<ChangeResult> {
    return this.runMutation(() => this.createFileLocked(input));
  }

  async uploadFile(input: UploadFileInput): Promise<ChangeResult> {
    return this.runMutation(() => this.uploadFileLocked(input));
  }

  async createDirectory(input: CreateDirectoryInput): Promise<ChangeResult> {
    return this.runMutation(() => this.createDirectoryLocked(input));
  }

  async moveEntry(input: MoveEntryInput): Promise<ChangeResult> {
    return this.runMutation(() => this.moveEntryLocked(input));
  }

  async duplicateEntry(input: DuplicateEntryInput): Promise<ChangeResult> {
    return this.runMutation(() => this.duplicateEntryLocked(input));
  }

  async trashEntry(input: TrashEntryInput): Promise<ChangeResult> {
    return this.runMutation(() => this.trashEntryLocked(input));
  }

  private async saveTextLocked(input: SaveTextInput): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "save", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const path = validateMutationPath(input.path);
    const current = await this.readEditable(path);
    if (current.revision !== input.baseRevision) {
      throw new ChangeError("revision_conflict");
    }
    const observedAt = this.now();
    const normalized = normalizeNewlines(input.content, current.format.newline);
    const managed =
      extname(path).toLowerCase() === ".md"
        ? saveMarkdown(
            normalized,
            current.content,
            observedAt,
            current.format.newline,
          )
        : { content: normalized };
    const bytes = encodeEditableText(managed.content, current.format);
    return this.writeFileChange({
      input,
      kind: "save",
      path,
      bytes,
      baseRevision: current.revision,
      content: managed.content,
      warnings: managed.warning ? [managed.warning] : [],
      observedAt,
      requestFingerprint: fingerprint,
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
    if (![".md", ".html", ".htm"].includes(extension)) {
      throw new ChangeError("unsupported_file_type");
    }
    const destination = await this.resolveNewDestination(path);
    const observedAt = this.now();
    const managed =
      extension === ".md"
        ? applyManagedTimestamps(input.content ?? "", observedAt, "lf")
        : { content: input.content ?? "" };
    const bytes = new TextEncoder().encode(managed.content);
    return this.writeFileChange({
      input,
      kind: "create_file",
      path,
      bytes,
      content: managed.content,
      warnings: managed.warning ? [managed.warning] : [],
      observedAt,
      destination,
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
    await mkdir(destination);
    await syncDirectory(dirname(destination));
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async uploadFileLocked(
    input: UploadFileInput,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "upload", input });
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

    const intendedRevision = hashBytes(input.content);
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
        payload: { result, uploadReused: true },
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
      entries.map((entry) => entry.name.toLocaleLowerCase("en-US")),
    );
    let destinationName = requestedName;
    for (
      let suffix = 2;
      occupied.has(destinationName.toLocaleLowerCase("en-US"));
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
    });
  }

  private async moveEntryLocked(input: MoveEntryInput): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "move", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const sourcePath = validateMutationPath(input.sourcePath);
    const destinationPath = validateMutationPath(input.destinationPath);
    const source = await this.resolveExisting(sourcePath);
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
    if (sourceStatus.isFile()) {
      fileRevision = (await this.reader.readRaw(sourcePath)).revision;
      if (input.baseRevision && input.baseRevision !== fileRevision) {
        throw new ChangeError("revision_conflict");
      }
    } else if (!sourceStatus.isDirectory()) {
      throw new ChangeError("unsupported_entry_type");
    }
    const observedAt = this.now().toISOString();
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "move",
      path: destinationPath,
      destinationPath,
      originalPath: sourcePath,
      revision: fileRevision,
      replayed: false,
      warnings: [],
    };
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
      },
    });
    try {
      await renameNoReplaceAndSync(source, destination, {
        afterMove: this.moveAfterCommitBarrier,
        afterSourceCheck: this.moveSourceCommitBarrier,
        beforeCommit: this.moveCommitBarrier,
        expectedRevision: fileRevision,
        expectedSource: {
          dev: sourceStatus.dev,
          ino: sourceStatus.ino,
        },
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        this.ledger.markConflict(input.operationId);
        throw new ChangeError("destination_exists");
      }
      if (error instanceof AtomicPathChangedError) {
        this.ledger.markConflict(input.operationId);
      }
      return toChangeError(error);
    }
    this.ledger.complete(
      input.operationId,
      result,
      fileRevision
        ? {
            path: destinationPath,
            revision: fileRevision,
            actor: input.actor,
            client: input.client,
            observedAt,
          }
        : undefined,
    );
    return result;
  }

  private async duplicateEntryLocked(
    input: DuplicateEntryInput,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "duplicate", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const sourcePath = validateMutationPath(input.sourcePath);
    const destinationPath = validateMutationPath(input.destinationPath);
    const source = await this.resolveExisting(sourcePath);
    const sourceStatus = await lstat(source);
    if (sourceStatus.isDirectory()) {
      if (isStrictDescendant(destinationPath, sourcePath)) {
        throw new ChangeError("invalid_vault_path");
      }
      return this.duplicateDirectoryLocked({
        input,
        source,
        sourcePath,
        destinationPath,
        requestFingerprint: fingerprint,
      });
    }
    if (!sourceStatus.isFile()) {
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
    let bytes: Uint8Array<ArrayBufferLike> = raw;
    let content: string | undefined;
    let warnings: string[] = [];
    if (extname(sourcePath).toLowerCase() === ".md") {
      const decoded = decodeEditableText(raw);
      if (!decoded.editable) throw new ChangeError("unsupported_encoding");
      const duplicated = duplicateMarkdown(
        normalizeNewlines(decoded.text, decoded.newline),
        observedAt,
        decoded.newline,
      );
      content = duplicated.content;
      warnings = duplicated.warning ? [duplicated.warning] : [];
      bytes = encodeEditableText(content, decoded);
    }
    return this.writeFileChange({
      input,
      kind: "duplicate",
      path: destinationPath,
      sourcePath,
      bytes,
      content,
      warnings,
      observedAt,
      destination,
      requestFingerprint: fingerprint,
    });
  }

  private async duplicateDirectoryLocked(options: {
    input: DuplicateEntryInput;
    source: string;
    sourcePath: string;
    destinationPath: string;
    requestFingerprint: string;
  }): Promise<ChangeResult> {
    const destination = await this.resolveNewDestination(
      options.destinationPath,
    );
    const observedAt = this.now();
    const warnings = new Set<string>();
    const result: ChangeResult = {
      operationId: options.input.operationId,
      kind: "duplicate",
      path: options.destinationPath,
      replayed: false,
      warnings: [],
    };
    const pendingPayload = {
      duplicateDirectory: true,
      duplicatePhase: "copy_pending",
      destinationOwned: false,
      result,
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
    try {
      await this.duplicateCommitBarrier?.();
      const copied = await copyEntryDurable(
        options.source,
        destination,
        async () => {
          destinationOwned = true;
          this.ledger.updatePendingPayload(options.input.operationId, {
            duplicateDirectory: true,
            duplicatePhase: "final_copy",
            destinationOwned: true,
            result,
          });
          await this.duplicateDestinationOwnedBarrier?.();
        },
        {
          transformFile: async ({ read, relativePath: copiedPath }) => {
            if (extname(copiedPath).toLowerCase() !== ".md") return undefined;
            const raw = await read();
            const decoded = decodeEditableText(raw);
            if (!decoded.editable) {
              throw new ChangeError("unsupported_encoding");
            }
            const duplicated = duplicateMarkdown(
              normalizeNewlines(decoded.text, decoded.newline),
              observedAt,
              decoded.newline,
            );
            if (duplicated.warning) warnings.add(duplicated.warning);
            return encodeEditableText(duplicated.content, decoded);
          },
        },
      );
      result.warnings = [...warnings];
      const treeRevision = copied.treeRevision;
      if (!treeRevision) throw new ChangeError("revision_conflict");
      if ((await directoryTreeRevision(destination)) !== treeRevision) {
        throw new ChangeError("revision_conflict");
      }
      this.ledger.updatePendingPayload(options.input.operationId, {
        duplicateDirectory: true,
        duplicatePhase: "final_ready",
        duplicateTreeRevision: treeRevision,
        destinationOwned: true,
        result,
      });
    } catch (error) {
      if (destinationOwned) {
        this.ledger.markConflict(options.input.operationId);
      }
      if (
        (error instanceof ChangeError && error.code === "destination_exists") ||
        ["EEXIST", "ENOTEMPTY"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      ) {
        this.ledger.markConflict(options.input.operationId);
        throw new ChangeError("destination_exists");
      }
      return toChangeError(error);
    }
    this.ledger.complete(options.input.operationId, result);
    return result;
  }

  private async trashEntryLocked(
    input: TrashEntryInput,
  ): Promise<ChangeResult> {
    const fingerprint = requestFingerprint({ kind: "trash", input });
    const replay = this.replay(input.operationId, fingerprint);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const path = validateMutationPath(input.path);
    const source = await this.resolveExisting(path);
    const sourceStatus = await lstat(source);
    let fileRevision: string | undefined;
    if (sourceStatus.isFile()) {
      fileRevision = (await this.reader.readRaw(path)).revision;
      if (input.baseRevision && input.baseRevision !== fileRevision) {
        throw new ChangeError("revision_conflict");
      }
    } else if (!sourceStatus.isDirectory()) {
      throw new ChangeError("unsupported_entry_type");
    }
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
    const observedAt = this.now().toISOString();
    const result: ChangeResult = {
      operationId: input.operationId,
      kind: "trash",
      path,
      originalPath: path,
      trashId,
      revision: fileRevision,
      replayed: false,
      warnings: [],
    };
    this.ledger.recordPending({
      ...input,
      kind: "trash",
      sourcePath: path,
      trashPath: `trash/${trashId}`,
      baseRevision: fileRevision,
      intendedRevision: fileRevision,
      observedAt,
      requestFingerprint: fingerprint,
      payload: {
        result,
        trashPhase: "move_pending",
        sourceIdentity: { dev: sourceStatus.dev, ino: sourceStatus.ino },
      },
    });
    try {
      if (this.forceTrashCopyFallback) {
        throw Object.assign(new Error("cross_device_move"), { code: "EXDEV" });
      }
      await renameNoReplaceAndSync(source, destination, {
        beforeCommit: this.trashCommitBarrier,
        expectedRevision: fileRevision,
        expectedSource: { dev: sourceStatus.dev, ino: sourceStatus.ino },
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EXDEV") {
        return this.trashByCopyLocked({
          destination,
          fileRevision,
          input,
          result,
          source,
          sourceStatus,
        });
      }
      this.ledger.markConflict(input.operationId);
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ChangeError("destination_exists");
      }
      return toChangeError(error);
    }
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async trashByCopyLocked(options: {
    destination: string;
    fileRevision?: string;
    input: TrashEntryInput;
    result: ChangeResult;
    source: string;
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
    this.ledger.updatePendingPayload(options.input.operationId, {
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
            result: options.result,
            trashPhase: "copy_in_progress",
            destinationOwned: true,
            sourceIdentity,
          });
        },
      );
      copiedRevision = options.fileRevision ?? copied.treeRevision;
      if (!copiedRevision) throw new ChangeError("revision_conflict");
      const destinationRevision = options.fileRevision
        ? await hashFile(options.destination)
        : await directoryTreeRevision(options.destination);
      if (destinationRevision !== copiedRevision) {
        throw new ChangeError("revision_conflict");
      }
      if (await optionalStatus(tombstone)) {
        throw new ChangeError("destination_exists");
      }
      this.ledger.updatePendingPayload(options.input.operationId, {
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
        expectedSource: sourceIdentity,
      });
      const tombstoneRevision = options.fileRevision
        ? await hashFile(tombstone)
        : await directoryTreeRevision(tombstone);
      if (tombstoneRevision !== copiedRevision) {
        await renameNoReplaceAndSync(tombstone, options.source, {
          expectedSource: sourceIdentity,
        }).catch(() => {});
        throw new ChangeError("revision_conflict");
      }
      this.ledger.updatePendingPayload(options.input.operationId, {
        result: options.result,
        trashPhase: "source_staged",
        copiedRevision,
        destinationOwned: true,
        sourceIdentity,
        tombstonePath: relativePath(this.vaultRoot, tombstone),
      });
    } catch (error) {
      this.ledger.markConflict(options.input.operationId);
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ChangeError("destination_exists");
      }
      return toChangeError(error);
    }
    if (!copiedRevision) throw new ChangeError("revision_conflict");
    this.ledger.updatePendingPayload(options.input.operationId, {
      result: options.result,
      trashPhase: "purge_in_progress",
      copiedRevision,
      destinationOwned: true,
      sourceIdentity,
      tombstonePath: relativePath(this.vaultRoot, tombstone),
    });
    await rm(tombstone, {
      recursive: options.sourceStatus.isDirectory(),
    });
    await syncDirectory(dirname(tombstone));
    this.ledger.updatePendingPayload(options.input.operationId, {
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

  private replay(
    operationId: string,
    fingerprint: string,
  ): ChangeResult | undefined {
    const operation = this.ledger.getOperation(operationId);
    if (!operation) return undefined;
    if (
      operation.state !== "completed" ||
      operation.requestFingerprint !== fingerprint ||
      !operation.result
    ) {
      throw new ChangeError("operation_id_conflict");
    }
    return { ...(operation.result as ChangeResult), replayed: true };
  }

  private async runMutation<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.mutationTail;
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
        entry.toLocaleLowerCase("en-US") === name.toLocaleLowerCase("en-US") &&
        resolve(candidate) !== resolve(allowedCollision ?? "")
      ) {
        throw new ChangeError("destination_exists");
      }
    }
    return join(parent, name);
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
  }> {
    try {
      const current = await this.reader.read(path);
      if (current.kind !== "text") {
        throw new ChangeError("unsupported_encoding");
      }
      return {
        revision: current.revision,
        content: current.content,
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
    kind: "save" | "create_file" | "upload" | "duplicate";
    path: string;
    sourcePath?: string;
    bytes: Uint8Array;
    baseRevision?: string;
    content?: string;
    warnings: string[];
    observedAt: Date;
    destination?: string;
    replaceExisting?: boolean;
    requestFingerprint: string;
  }): Promise<ChangeResult> {
    const destination =
      options.destination ??
      (await resolveWriteSafePath(this.vaultRoot, options.path));
    const tempPath = join(
      dirname(destination),
      `.slate-tmp-${operationToken(options.input.operationId)}`,
    );
    const intendedRevision = hashBytes(options.bytes);
    const observedAt = options.observedAt.toISOString();
    const result: ChangeResult = {
      operationId: options.input.operationId,
      kind: options.kind,
      path: options.path,
      revision: intendedRevision,
      content: options.content,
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
      payload: { result },
    });
    let written: Awaited<ReturnType<typeof writeAtomicFile>>;
    try {
      written = await writeAtomicFile(destination, tempPath, options.bytes, {
        replaceExisting: options.replaceExisting,
      });
    } catch (error) {
      if (
        options.replaceExisting === false &&
        (error as NodeJS.ErrnoException).code === "EEXIST"
      ) {
        this.ledger.markConflict(options.input.operationId);
        throw new ChangeError("destination_exists");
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
