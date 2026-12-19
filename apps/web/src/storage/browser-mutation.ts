import type { StoreNames } from "idb";
import {
  type ByteSnapshotCapture,
  byteSnapshotOwnerStores,
  collectUnreferencedByteSnapshots,
  isSameSnapshot,
  pendingByteSnapshotRefs,
  writeAtomically,
} from "./byte-snapshots";
import { equalBytes } from "./bytes";
import type {
  DraftMutationClaim,
  LocalPendingOperationRecord,
  MoveIntentRecord,
  MutationClaim,
  PendingMutationClaim,
  PendingOperationRecord,
  PendingUpload,
  ReplicaRecord,
  SlateDatabase,
  SlateDatabaseSchema,
} from "./database";
import { moveIntentMoves } from "./database";
import type { DraftSnapshot } from "./draft-queue";

const mutationLockName = "slate-browser-mutation";
let fallbackTail: Promise<void> = Promise.resolve();

export type BrowserMutationGate = {
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
};

export class MutationPathError extends Error {
  constructor(
    readonly code:
      | "move_reconciliation_pending"
      | "move_reconciliation_conflict"
      | "stale_mutation_path",
  ) {
    super(code);
  }
}

function availableLockManager(): LockManager | undefined {
  return typeof navigator === "undefined" ? undefined : navigator.locks;
}

export function createBrowserMutationGate(
  lockManager = availableLockManager(),
): BrowserMutationGate {
  if (lockManager) {
    return {
      runExclusive: (operation) =>
        lockManager.request(mutationLockName, { mode: "exclusive" }, operation),
    };
  }
  return {
    runExclusive: async (operation) => {
      const previous = fallbackTail;
      let release!: () => void;
      fallbackTail = new Promise<void>((resolve) => {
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

export type MutationPathResolution = {
  path: string;
  error?: MutationPathError;
  moveIntentId?: string;
};

function byCreatedAt(left: MoveIntentRecord, right: MoveIntentRecord): number {
  return (
    left.createdAt - right.createdAt ||
    left.operationId.localeCompare(right.operationId)
  );
}

function isPathAtOrBelow(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

export function pendingUploadBlocksPath(
  operation: PendingOperationRecord,
  path: string,
  entryType?: ReplicaRecord["entryType"],
): boolean {
  if (operation.serverRequest) {
    return operation.serverRequest.paths.some(
      (root) => isPathAtOrBelow(root, path) || isPathAtOrBelow(path, root),
    );
  }
  const request = operation.upload?.request;
  if (!request) return false;
  const requested =
    request.kind === "upload"
      ? [request.path]
      : request.names.map((name) =>
          request.parentPath ? `${request.parentPath}/${name}` : name,
        );
  return requested.some((target) => {
    const parent = target.split("/").slice(0, -1).join("/");
    if (isPathAtOrBelow(parent, path)) return true;
    if (
      entryType !== "file" ||
      path.split("/").slice(0, -1).join("/") !== parent
    )
      return false;
    const name = (path.split("/").at(-1) ?? "")
      .normalize("NFC")
      .toLocaleLowerCase("en-US");
    const wanted = (target.split("/").at(-1) ?? "")
      .normalize("NFC")
      .toLocaleLowerCase("en-US");
    const extension = (value: string) =>
      value.lastIndexOf(".") > 0 ? value.slice(value.lastIndexOf(".")) : "";
    if (
      request.kind === "upload" &&
      request.deduplicate !== "false" &&
      request.exactPath !== "true"
    )
      return (
        !name.startsWith(".slate-tmp-") && extension(name) === extension(wanted)
      );
    if (name === wanted) return true;
    if (request.exactPath === true || request.exactPath === "true")
      return false;
    const suffix = extension(wanted);
    const stem = suffix ? wanted.slice(0, -suffix.length) : wanted;
    const numbered =
      name.startsWith(`${stem}-`) && (!suffix || name.endsWith(suffix))
        ? name.slice(stem.length + 1, suffix ? -suffix.length : undefined)
        : "";
    return /^\d+$/.test(numbered) && Number(numbered) >= 2;
  });
}

function movedPath(path: string, source: string, destination: string): string {
  return path === source
    ? destination
    : `${destination}${path.slice(source.length)}`;
}

function resolveActiveMove(
  intent: MoveIntentRecord,
  path: string,
): MutationPathResolution | undefined {
  if (intent.status === "completed") return undefined;
  const move = moveIntentMoves(intent).find(({ sourcePath }) =>
    isPathAtOrBelow(path, sourcePath),
  );
  if (!move) return undefined;
  return {
    path: movedPath(path, move.sourcePath, move.destinationPath),
    ...(intent.offline?.applied
      ? {}
      : {
          error: new MutationPathError(
            intent.status === "moving"
              ? "move_reconciliation_pending"
              : "move_reconciliation_conflict",
          ),
        }),
    moveIntentId: intent.operationId,
  };
}

function resolveFromRecords(
  intents: MoveIntentRecord[],
  replicas: ReplicaRecord[],
  path: string,
  baseRevision?: string,
): MutationPathResolution {
  let resolved = path;
  let moveIntentId: string | undefined;
  for (const intent of intents.sort(byCreatedAt)) {
    const active = resolveActiveMove(intent, resolved);
    if (active) {
      if (active.error) return active;
      resolved = active.path;
      moveIntentId = active.moveIntentId;
      continue;
    }
    const mapping = intent.mappings.find(
      (candidate) =>
        candidate.sourcePath === resolved &&
        candidate.baseRevision === baseRevision,
    );
    if (!mapping) continue;
    if (replicas.some((replica) => replica.path === resolved)) continue;
    resolved = mapping.destinationPath;
    moveIntentId = intent.operationId;
  }
  return { path: resolved, moveIntentId };
}

function stalePathError(
  epoch: number,
  replicas: ReplicaRecord[],
  resolution: MutationPathResolution,
  path: string,
  baseRevision?: string,
): MutationPathError | undefined {
  if (
    epoch > 0 &&
    baseRevision !== undefined &&
    !resolution.moveIntentId &&
    !replicas.some((replica) => replica.path === path)
  ) {
    return new MutationPathError("stale_mutation_path");
  }
  return resolution.error;
}

async function retireRecreatedCompletedMappings(
  intents: MoveIntentRecord[],
  replicas: ReplicaRecord[],
  store: {
    delete(key: string): Promise<unknown>;
    put(value: MoveIntentRecord): Promise<unknown>;
  },
): Promise<MoveIntentRecord[]> {
  const retained: MoveIntentRecord[] = [];
  for (const intent of intents) {
    if (intent.status !== "completed") {
      retained.push(intent);
      continue;
    }
    const mappings = intent.mappings.filter(
      (mapping) =>
        !replicas.some((replica) => replica.path === mapping.sourcePath),
    );
    if (mappings.length === intent.mappings.length) {
      retained.push(intent);
      continue;
    }
    if (mappings.length === 0) {
      await store.delete(intent.operationId);
      continue;
    }
    const next = { ...intent, mappings };
    await store.put(next);
    retained.push(next);
  }
  return retained;
}

export async function resolveMutationPath(
  database: SlateDatabase,
  path: string,
  baseRevision?: string,
): Promise<MutationPathResolution> {
  const [intents, replicas] = await Promise.all([
    database.getAll("moveIntents"),
    database.getAll("replica"),
  ]);
  return resolveFromRecords(intents, replicas, path, baseRevision);
}

function legacyClaimKey(claimId: string): `mutationClaim:${string}` {
  return `mutationClaim:${claimId}`;
}

function draftClaimId(path: string): string {
  return `draft:${encodeURIComponent(path)}`;
}

function draftClaimKey(path: string): `mutationClaim:${string}` {
  return `mutationClaim:draft:${encodeURIComponent(path)}`;
}

function draftGenerationKey(path: string): `mutationClaimGeneration:${string}` {
  return `mutationClaimGeneration:${encodeURIComponent(path)}`;
}

function pendingClaimKey(claimId: string): `mutationClaim:${string}` {
  return `mutationClaim:pending:${encodeURIComponent(claimId)}`;
}

export async function registerDraftMutationClaim(
  database: SlateDatabase,
  snapshot: DraftSnapshot,
): Promise<DraftMutationClaim> {
  const claimId = draftClaimId(snapshot.path);
  const transaction = database.transaction(
    ["settings", "moveIntents", "replica", "undoIntents"],
    "readwrite",
  );
  const settings = transaction.objectStore("settings");
  const key = draftClaimKey(snapshot.path);
  const generationKey = draftGenerationKey(snapshot.path);
  const [existing, generationRecord, intents, replicas, epochRecord] =
    await Promise.all([
      settings.get(key),
      settings.get(generationKey),
      transaction.objectStore("moveIntents").getAll(),
      transaction.objectStore("replica").getAll(),
      settings.get("mutationEpoch"),
    ]);
  const storedGeneration = generationRecord
    ? typeof generationRecord.value === "number" &&
      Number.isSafeInteger(generationRecord.value) &&
      generationRecord.value >= 0
      ? generationRecord.value
      : Number.MAX_SAFE_INTEGER
    : 0;
  const rawClaimGeneration =
    existing &&
    typeof existing.value === "object" &&
    "kind" in existing.value &&
    existing.value.kind === "draft"
      ? existing.value.generation
      : undefined;
  const claimGeneration =
    rawClaimGeneration === undefined
      ? 0
      : typeof rawClaimGeneration === "number" &&
          Number.isSafeInteger(rawClaimGeneration) &&
          rawClaimGeneration >= 0
        ? rawClaimGeneration
        : Number.MAX_SAFE_INTEGER;
  const currentGeneration = Math.max(storedGeneration, claimGeneration);
  if (currentGeneration >= Number.MAX_SAFE_INTEGER) {
    await transaction.done;
    throw new Error("mutation_claim_generation_exhausted");
  }
  const generation = currentGeneration + 1;
  if (
    existing &&
    typeof existing.value === "object" &&
    "kind" in existing.value &&
    existing.value.kind === "pending"
  ) {
    const namespacedKey = pendingClaimKey(existing.value.claimId);
    const namespaced = await settings.get(namespacedKey);
    if (
      namespaced &&
      (typeof namespaced.value !== "object" ||
        !("kind" in namespaced.value) ||
        namespaced.value.kind !== "pending")
    ) {
      throw new Error("mutation_claim_kind_mismatch");
    }
    if (!namespaced) {
      await settings.put({ key: namespacedKey, value: existing.value });
    }
  }
  const activeIntents = await retireRecreatedCompletedMappings(
    intents,
    replicas,
    transaction.objectStore("moveIntents"),
  );
  const resolution = resolveFromRecords(
    activeIntents,
    replicas,
    snapshot.path,
    snapshot.baseRevision,
  );
  const undoIntents = await transaction.objectStore("undoIntents").getAll();
  const blockedUndo = undoIntents.some(
    (intent) =>
      !intent.paths ||
      intent.paths.some((root) => isPathAtOrBelow(snapshot.path, root)),
  );
  const error = blockedUndo
    ? new MutationPathError("stale_mutation_path")
    : stalePathError(
        typeof epochRecord?.value === "number" ? epochRecord.value : 0,
        replicas,
        resolution,
        snapshot.path,
        snapshot.baseRevision,
      );
  const claim: DraftMutationClaim = {
    claimId,
    kind: "draft",
    generation,
    requestedPath: snapshot.path,
    effectivePath: resolution.path,
    baseRevision: snapshot.baseRevision,
    moveIntentId: resolution.moveIntentId,
    errorCode: error?.code,
    payload: snapshot,
  };
  await settings.put({ key: generationKey, value: generation });
  await settings.put({ key, value: claim });
  await transaction.done;
  return claim;
}

/** Writes the claim together with the snapshots `capture` added, or neither; an existing claim is kept as is. */
export async function registerPendingMutationClaim(
  database: SlateDatabase,
  operation: LocalPendingOperationRecord,
  capture?: ByteSnapshotCapture,
  submittedDraftId?: string,
): Promise<PendingMutationClaim> {
  const claimId = operation.operationId;
  const checkLegacyDraft =
    submittedDraftId === undefined &&
    !operation.upload &&
    !operation.createDirectory &&
    !operation.createFile &&
    !operation.trash;
  // Only a claim that stores bytes or reuses a stored reference takes the
  // snapshot store, so a text save never waits behind a large snapshot read.
  const stores: StoreNames<SlateDatabaseSchema>[] = [
    "settings",
    "moveIntents",
    "replica",
    "pendingOperations",
    "conflicts",
    "undoIntents",
    ...(checkLegacyDraft ? (["drafts"] as const) : []),
    ...(capture?.touchesSnapshots
      ? (["byteSnapshots", "fileContents"] as const)
      : []),
  ];
  return writeAtomically(database, stores, async (transaction) => {
    const settings = transaction.objectStore("settings");
    const key = pendingClaimKey(claimId);
    const [
      existing,
      legacy,
      intents,
      replicas,
      epochRecord,
      pending,
      conflicts,
    ] = await Promise.all([
      settings.get(key),
      settings.get(legacyClaimKey(claimId)),
      transaction.objectStore("moveIntents").getAll(),
      transaction.objectStore("replica").getAll(),
      settings.get("mutationEpoch"),
      transaction.objectStore("pendingOperations").getAll(),
      transaction.objectStore("conflicts").getAll(),
    ]);
    if (
      existing &&
      typeof existing.value === "object" &&
      "kind" in existing.value
    ) {
      if (existing.value.kind !== "pending") {
        throw new Error("mutation_claim_kind_mismatch");
      }
      return existing.value;
    }
    if (
      legacy &&
      typeof legacy.value === "object" &&
      "kind" in legacy.value &&
      legacy.value.kind === "pending"
    ) {
      await settings.put({ key, value: legacy.value });
      await settings.delete(legacy.key);
      return legacy.value;
    }
    const activeIntents = await retireRecreatedCompletedMappings(
      intents,
      replicas,
      transaction.objectStore("moveIntents"),
    );
    const resolution = resolveFromRecords(
      activeIntents,
      replicas,
      operation.path,
      operation.baseRevision,
    );
    const undoIntents = await transaction.objectStore("undoIntents").getAll();
    const blockedUndo = undoIntents.some(
      (intent) =>
        !intent.paths ||
        intent.paths.some((root) => isPathAtOrBelow(operation.path, root)),
    );
    const error = blockedUndo
      ? new MutationPathError("stale_mutation_path")
      : stalePathError(
          typeof epochRecord?.value === "number" ? epochRecord.value : 0,
          replicas,
          resolution,
          operation.path,
          operation.createFile || operation.createDirectory || operation.upload
            ? undefined
            : operation.baseRevision,
        );
    const hasPriorLocalSave = [...pending, ...conflicts].some(
      (record) =>
        !record.upload?.request &&
        !record.serverRequest &&
        record.operationId !== operation.operationId &&
        record.path === resolution.path,
    );
    const draft = checkLegacyDraft
      ? await transaction.objectStore("drafts").get(resolution.path)
      : undefined;
    const submittedDraft =
      submittedDraftId !== undefined
        ? { draftId: submittedDraftId }
        : draft &&
            !draft.draftId &&
            draft.content === operation.content &&
            (!draft.baseRevision ||
              draft.baseRevision === operation.baseRevision) &&
            draft.authoredAt === operation.authoredAt &&
            draft.frontmatterSource === operation.frontmatterSource
          ? { revision: draft.revision, updatedAt: draft.updatedAt }
          : undefined;
    const claim: PendingMutationClaim = {
      ...(submittedDraft ? { submittedDraft } : {}),
      claimId,
      kind: "pending",
      requestedPath: operation.path,
      effectivePath: resolution.path,
      baseRevision: operation.baseRevision,
      moveIntentId: resolution.moveIntentId,
      errorCode: error?.code,
      payload:
        operation.autoMerge === true && hasPriorLocalSave
          ? { ...operation, autoMerge: false }
          : operation,
    };
    if (capture?.touchesSnapshots) await capture.addTo(transaction);
    await settings.put({ key, value: claim });
    return claim;
  });
}

export async function readMutationClaim(
  database: SlateDatabase,
  claimId: string,
  kind: MutationClaim["kind"],
): Promise<MutationClaim | undefined> {
  if (kind === "draft") {
    const record = await database.get("settings", legacyClaimKey(claimId));
    return record &&
      typeof record.value === "object" &&
      "kind" in record.value &&
      record.value.kind === "draft"
      ? record.value
      : undefined;
  }
  const record = await database.get("settings", pendingClaimKey(claimId));
  if (
    record &&
    typeof record.value === "object" &&
    "kind" in record.value &&
    record.value.kind === "pending"
  ) {
    return record.value;
  }
  const legacy = await database.get("settings", legacyClaimKey(claimId));
  return legacy &&
    typeof legacy.value === "object" &&
    "kind" in legacy.value &&
    legacy.value.kind === "pending"
    ? legacy.value
    : undefined;
}

export async function listStaleMutationClaims(
  database: SlateDatabase,
): Promise<MutationClaim[]> {
  return (await database.getAll("settings")).flatMap((record) =>
    record.key.startsWith("mutationClaim:") &&
    typeof record.value === "object" &&
    "kind" in record.value &&
    record.value.errorCode === "stale_mutation_path"
      ? [record.value]
      : [],
  );
}

export function isSameUploadWith<Bytes>(
  left: PendingUpload<Bytes> | undefined,
  right: PendingUpload<Bytes> | undefined,
  sameBytes: (left: Bytes, right: Bytes) => boolean,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.actor === right.actor &&
    left.client === right.client &&
    left.attachment === right.attachment &&
    JSON.stringify(left.request) === JSON.stringify(right.request) &&
    left.offlineRequestDigest === right.offlineRequestDigest &&
    JSON.stringify(left.offlineRequest) ===
      JSON.stringify(right.offlineRequest) &&
    left.copy === right.copy &&
    (left.copyItems?.length ?? 0) === (right.copyItems?.length ?? 0) &&
    (left.copyItems ?? []).every(
      (item, index) =>
        item.sourcePath === right.copyItems?.[index]?.sourcePath &&
        item.destinationPath === right.copyItems?.[index]?.destinationPath,
    ) &&
    left.mediaType === right.mediaType &&
    left.textFormat?.encoding === right.textFormat?.encoding &&
    left.textFormat?.bom === right.textFormat?.bom &&
    left.textFormat?.newline === right.textFormat?.newline &&
    sameBytes(left.content, right.content) &&
    (left.files?.length ?? 0) === (right.files?.length ?? 0) &&
    (left.files ?? []).every((file, index) => {
      const other = right.files?.[index];
      return (
        other &&
        file.path === other.path &&
        file.mediaType === other.mediaType &&
        file.frontmatterSource === other.frontmatterSource &&
        file.entryType === other.entryType &&
        file.linkTarget === other.linkTarget &&
        file.textFormat?.encoding === other.textFormat?.encoding &&
        file.textFormat?.bom === other.textFormat?.bom &&
        file.textFormat?.newline === other.textFormat?.newline &&
        ((file.content === left.content && other.content === right.content) ||
          sameBytes(file.content, other.content))
      );
    })
  );
}

/** Stored uploads are the same when they refer to the same snapshots; snapshots are never rewritten. */
export function isSameUpload(
  left: PendingUpload | undefined,
  right: PendingUpload | undefined,
): boolean {
  return isSameUploadWith(left, right, isSameSnapshot);
}

/** Compares uploads by content, for input that has not been stored yet. */
export function isSameUploadContent(
  left: PendingUpload<Uint8Array> | undefined,
  right: PendingUpload<Uint8Array> | undefined,
): boolean {
  return isSameUploadWith(left, right, equalBytes);
}

export function isSameTrash(
  left: LocalPendingOperationRecord["trash"],
  right: LocalPendingOperationRecord["trash"],
): boolean {
  return isSameTrashWith(left, right, isSameSnapshot);
}

export function isSameTrashWith<Bytes>(
  left: LocalPendingOperationRecord<Bytes>["trash"],
  right: LocalPendingOperationRecord<Bytes>["trash"],
  sameBytes: (left: Bytes, right: Bytes) => boolean,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.actor === right.actor &&
    left.client === right.client &&
    left.batch === right.batch &&
    JSON.stringify(left.roots) === JSON.stringify(right.roots) &&
    left.items.length === right.items.length &&
    left.items.every((item, index) => {
      const other = right.items[index];
      return (
        other &&
        item.path === other.path &&
        item.baseRevision === other.baseRevision &&
        item.pendingOperationId === other.pendingOperationId &&
        JSON.stringify(item.replica) === JSON.stringify(other.replica) &&
        sameBytes(item.content, other.content)
      );
    })
  );
}

export function isSamePendingOperation(
  left: PendingOperationRecord,
  right: PendingOperationRecord | undefined,
): boolean {
  return Boolean(
    right &&
      right.operationId === left.operationId &&
      right.path === left.path &&
      right.baseRevision === left.baseRevision &&
      right.content === left.content &&
      right.frontmatterSource === left.frontmatterSource &&
      right.createFile?.actor === left.createFile?.actor &&
      right.createFile?.contentOmitted === left.createFile?.contentOmitted &&
      right.createFile?.client === left.createFile?.client &&
      right.createDirectory?.actor === left.createDirectory?.actor &&
      right.createDirectory?.client === left.createDirectory?.client &&
      isSameUpload(left.upload, right.upload) &&
      isSameTrash(left.trash, right.trash) &&
      right.createdAt === left.createdAt &&
      (right.autoMerge === true) === (left.autoMerge === true) &&
      right.confirmationRequired === left.confirmationRequired,
  );
}

function isSamePendingClaim(
  left: PendingMutationClaim,
  right: PendingMutationClaim,
): boolean {
  return (
    left.claimId === right.claimId &&
    left.kind === right.kind &&
    left.requestedPath === right.requestedPath &&
    left.effectivePath === right.effectivePath &&
    left.baseRevision === right.baseRevision &&
    left.moveIntentId === right.moveIntentId &&
    left.errorCode === right.errorCode &&
    isSamePendingOperation(left.payload, right.payload)
  );
}

function sameDraftGenerationOrLegacyIdentity(
  left: DraftMutationClaim,
  right: DraftMutationClaim,
): boolean {
  return typeof left.generation === "number" ||
    typeof right.generation === "number"
    ? left.generation === right.generation
    : left.payload.updatedAt === right.payload.updatedAt &&
        left.payload.revision === right.payload.revision;
}

export async function consumeMutationClaim(
  database: SlateDatabase,
  claim: MutationClaim,
  options: {
    relatedOperationId?: string;
    retirePendingOperation?: boolean;
  } = {},
): Promise<void> {
  const released =
    claim.kind === "pending"
      ? pendingByteSnapshotRefs(claim.payload).map((ref) => ref.byteSnapshotId)
      : [];
  const transaction = database.transaction(
    released.length > 0
      ? [...byteSnapshotOwnerStores]
      : ["settings", "moveIntents", "pendingOperations"],
    "readwrite",
  );
  const settings = transaction.objectStore("settings");
  let key =
    claim.kind === "draft"
      ? legacyClaimKey(claim.claimId)
      : pendingClaimKey(claim.claimId);
  let current = await settings.get(key);
  if (
    claim.kind === "pending" &&
    (!current ||
      typeof current.value !== "object" ||
      !("kind" in current.value) ||
      current.value.kind !== "pending")
  ) {
    key = legacyClaimKey(claim.claimId);
    current = await settings.get(key);
  }
  const canConsume =
    current &&
    typeof current.value === "object" &&
    "kind" in current.value &&
    current.value.kind === claim.kind &&
    (claim.kind === "pending"
      ? current.value.kind === "pending" &&
        isSamePendingClaim(current.value, claim)
      : current.value.kind === "draft" &&
        sameDraftGenerationOrLegacyIdentity(current.value, claim));
  if (options.relatedOperationId) {
    await settings.delete(
      `syncOperationOutcome:${encodeURIComponent(options.relatedOperationId)}`,
    );
  }
  if (!canConsume) {
    await transaction.done;
    return;
  }
  await settings.delete(key);
  if (options.retirePendingOperation && claim.kind === "pending") {
    const pendingOperations = transaction.objectStore("pendingOperations");
    const currentPending = await pendingOperations.get(
      claim.payload.operationId,
    );
    if (isSamePendingOperation(claim.payload, currentPending)) {
      await pendingOperations.delete(claim.payload.operationId);
    }
  }
  if (claim.moveIntentId) {
    const moveIntents = transaction.objectStore("moveIntents");
    const intent = await moveIntents.get(claim.moveIntentId);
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
  }
  // Every path that drops a pending claim ends here, so its bytes go with the
  // last owner whether the claim became a pending operation or was abandoned.
  if (released.length > 0)
    await collectUnreferencedByteSnapshots(transaction, released);
  await transaction.done;
}
