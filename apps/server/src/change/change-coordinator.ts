import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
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
  CopyEntryError,
  copyEntryDurable,
  renameAndSync,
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

export type ChangeResult = Record<string, unknown> & {
  operationId: string;
  kind: OperationKind;
  path: string;
  replayed: boolean;
  warnings: string[];
  revision?: string;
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

function operationToken(operationId: string): string {
  return createHash("sha256").update(operationId).digest("hex").slice(0, 24);
}

function normalizeNewlines(content: string, newline: "lf" | "crlf"): string {
  const lf = content.replace(/\r\n/g, "\n");
  return newline === "crlf" ? lf.replace(/\n/g, "\r\n") : lf;
}

function toChangeError(error: unknown): never {
  if (error instanceof ChangeError) throw error;
  if (error instanceof VaultError) throw new ChangeError(error.code);
  if (error instanceof CopyEntryError) throw new ChangeError(error.code);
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
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(options: ChangeCoordinatorOptions) {
    assertStateRootOutsideVault(options.vaultRoot, options.stateRoot);
    this.vaultRoot = resolve(options.vaultRoot);
    this.stateRoot = resolve(options.stateRoot);
    this.ledger = options.ledger;
    this.reader = new VaultReader(this.vaultRoot);
    this.now = options.now ?? (() => new Date());
    this.mutationBarrier = options.mutationBarrier;
  }

  async saveText(input: SaveTextInput): Promise<ChangeResult> {
    await this.mutationBarrier?.();
    return this.runMutation(() => this.saveTextLocked(input));
  }

  async createFile(input: CreateFileInput): Promise<ChangeResult> {
    return this.runMutation(() => this.createFileLocked(input));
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
    const replay = this.replay(input.operationId);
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
    });
  }

  private async createFileLocked(
    input: CreateFileInput,
  ): Promise<ChangeResult> {
    const replay = this.replay(input.operationId);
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
    });
  }

  private async createDirectoryLocked(
    input: CreateDirectoryInput,
  ): Promise<ChangeResult> {
    const replay = this.replay(input.operationId);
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
      payload: { result },
    });
    await mkdir(destination);
    await syncDirectory(dirname(destination));
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private async moveEntryLocked(input: MoveEntryInput): Promise<ChangeResult> {
    const replay = this.replay(input.operationId);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const sourcePath = validateMutationPath(input.sourcePath);
    const destinationPath = validateMutationPath(input.destinationPath);
    const source = await this.resolveExisting(sourcePath);
    const sourceStatus = await lstat(source);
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
      payload: { result },
    });
    await renameAndSync(source, destination);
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
    const replay = this.replay(input.operationId);
    if (replay) return replay;
    this.assertNewOperation(input.operationId);
    const sourcePath = validateMutationPath(input.sourcePath);
    const destinationPath = validateMutationPath(input.destinationPath);
    const source = await this.resolveExisting(sourcePath);
    if (!(await lstat(source)).isFile()) {
      throw new ChangeError("unsupported_entry_type");
    }
    const destination = await this.resolveNewDestination(destinationPath);
    const raw = new Uint8Array(await readFile(source));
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
    });
  }

  private async trashEntryLocked(
    input: TrashEntryInput,
  ): Promise<ChangeResult> {
    const replay = this.replay(input.operationId);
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
    const stageName = `.slate-trash-stage-${operationToken(input.operationId)}`;
    const stage = join(trashRoot, stageName);
    if ((await optionalStatus(destination)) || (await optionalStatus(stage))) {
      throw new ChangeError("destination_exists");
    }
    const trashStagePath = `trash/${stageName}`;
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
      payload: {
        result,
        trashPhase: "copy_pending",
        trashStagePath,
        stageOwned: false,
      },
    });
    await mkdir(trashRoot, { recursive: true });
    const verifiedTrashRoot = await this.resolveTrashRoot();
    if (verifiedTrashRoot !== trashRoot) {
      throw new ChangeError("symlink_unsupported");
    }
    let stageOwned = false;
    try {
      await copyEntryDurable(source, stage, () => {
        stageOwned = true;
        this.ledger.updatePendingPayload(input.operationId, {
          result,
          trashPhase: "copy_pending",
          trashStagePath,
          stageOwned: true,
        });
      });
      await renameAndSync(stage, destination);
      if (
        fileRevision &&
        hashBytes(new Uint8Array(await readFile(destination))) !== fileRevision
      ) {
        throw new ChangeError("revision_conflict");
      }
      this.ledger.updatePendingPayload(input.operationId, {
        result,
        trashPhase: "final_owned",
        trashStagePath,
        stageOwned: true,
      });
      await rm(source, { recursive: sourceStatus.isDirectory() });
      await syncDirectory(dirname(source));
    } catch (error) {
      if (stageOwned) {
        await rm(stage, { force: true, recursive: true }).catch(() => {});
      }
      return toChangeError(error);
    }
    this.ledger.complete(input.operationId, result);
    return result;
  }

  private replay(operationId: string): ChangeResult | undefined {
    const completed = this.ledger.completedResult<ChangeResult>(operationId);
    return completed ? { ...completed, replayed: true } : undefined;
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
    kind: "save" | "create_file" | "duplicate";
    path: string;
    sourcePath?: string;
    bytes: Uint8Array;
    baseRevision?: string;
    content?: string;
    warnings: string[];
    observedAt: Date;
    destination?: string;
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
      payload: { result },
    });
    await writeAtomicFile(destination, tempPath, options.bytes);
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
