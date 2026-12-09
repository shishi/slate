import type { ReferenceSource } from "../../../../shared/asset-references";
import {
  type DirectoryContentEntry,
  serializeDirectoryContent,
} from "../../../../shared/directory-content";
import { indexDocumentLinks } from "../../../../shared/document-references";
import { planDocumentLinkMoves } from "../../../../shared/link-maintenance";
import { hasMarkdownExtension } from "../../../../shared/markdown-path";
import { ApiError } from "../api/client";
import type {
  MovePreviewResponse,
  OperationResult,
  VaultFileResponse,
} from "../api/generated";
import type { BrowserApi } from "../app";
import {
  type BrowserMutationGate,
  pendingUploadBlocksPath,
} from "../storage/browser-mutation";
import {
  ByteSnapshotCapture,
  type ByteSnapshotId,
  type ByteSnapshotRef,
  deviceCopySnapshot,
  isByteSnapshotRef,
  putMoveIntent,
  readByteSnapshot,
  writeAtomically,
} from "../storage/byte-snapshots";
import {
  type LocalPendingOperationRecord,
  type MoveIntentMove,
  type MoveIntentRecord,
  moveIntentMoves,
  type ReplicaRecord,
  type SlateDatabase,
} from "../storage/database";
import type { LocalVault } from "../storage/local-vault";
import { operationId, sha256Digest } from "../ui/browser-crypto";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const atOrBelow = (path: string, root: string) =>
  path === root || path.startsWith(`${root}/`);
const mappedPath = (path: string, moves: MoveIntentMove[]) => {
  const move = moves.find((move) => atOrBelow(path, move.sourcePath));
  return move
    ? `${move.destinationPath}${path.slice(move.sourcePath.length)}`
    : path;
};
const filesFingerprint = (files: MovePreviewResponse["files"]) =>
  JSON.stringify(
    [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  );

async function directoryRevision(
  root: string,
  replicas: ReplicaRecord[],
): Promise<string> {
  const descendants: DirectoryContentEntry[] = replicas
    .filter((entry) => entry.path.startsWith(`${root}/`))
    .map((entry) =>
      entry.entryType === "directory"
        ? [entry.path.slice(root.length + 1), "directory"]
        : [
            entry.path.slice(root.length + 1),
            entry.entryType === "symlink" ? "symlink" : "file",
            entry.revision,
          ],
    );
  return `tree-v1:${await sha256Digest(encoder.encode(serializeDirectoryContent(descendants)))}`;
}

/** An intent whose entries may still hold bytes read from the device copy. */
type PreparedMoveIntent = MoveIntentRecord<Uint8Array | ByteSnapshotRef>;

async function entryBytes(
  database: SlateDatabase,
  content: Uint8Array | ByteSnapshotRef,
  known?: ReadonlyMap<ByteSnapshotId, Uint8Array>,
): Promise<Uint8Array> {
  if (!isByteSnapshotRef(content)) return content;
  const bytes =
    known?.get(content.byteSnapshotId) ??
    (await readByteSnapshot(database, content));
  if (!bytes) throw new Error("offline_move_unavailable");
  return bytes;
}

/** Persists the original bytes before publishing an optimistic move. */
export class OfflineMoves {
  readonly #confirmations = new Map<
    string,
    { intent: PreparedMoveIntent; expiresAt: number }
  >();
  constructor(
    readonly remote: BrowserApi,
    readonly database: SlateDatabase,
    readonly vault: LocalVault,
    readonly gate: BrowserMutationGate,
    readonly observe: (
      intent: MoveIntentRecord | undefined,
      confirmed?: boolean,
    ) => void,
  ) {}

  async #assertNoWork(
    paths: string[],
    allowed = new Set<string>(),
  ): Promise<void> {
    const [drafts, pending, conflicts, settings] = await Promise.all([
      this.database.getAll("drafts"),
      this.database.getAll("pendingOperations"),
      this.database.getAll("conflicts"),
      this.database.getAll("settings"),
    ]);
    const workPaths = [
      ...drafts.map((item) => item.path),
      ...pending
        .filter(
          (item): item is LocalPendingOperationRecord =>
            !item.upload?.request &&
            !item.serverRequest &&
            !allowed.has(item.operationId),
        )
        .flatMap(
          (item) =>
            item.trash?.items.map((item) => item.path) ??
            item.upload?.files?.map((item) => item.path) ?? [item.path],
        ),
      ...conflicts
        .filter(
          (item) =>
            !item.upload?.request &&
            !item.serverRequest &&
            !allowed.has(item.operationId),
        )
        .map((item) => item.path),
      ...settings.flatMap((item) =>
        item.key.startsWith("mutationClaim:") &&
        typeof item.value === "object" &&
        "kind" in item.value
          ? [item.value.effectivePath, item.value.requestedPath]
          : [],
      ),
    ];
    const replicas = await this.database.getAll("replica");
    if (
      workPaths.some((path) => paths.some((root) => atOrBelow(path, root))) ||
      pending.some((operation) =>
        paths.some((path) =>
          pendingUploadBlocksPath(
            operation,
            path,
            replicas.find((replica) => replica.path === path)?.entryType,
          ),
        ),
      )
    )
      throw new Error("move_blocked_by_unsynced_work");
  }

  async #prepare(
    actor: string,
    client: string,
    moves: MoveIntentMove[],
  ): Promise<PreparedMoveIntent> {
    const intents = await this.database.getAll("moveIntents");
    const activeMoves = intents.filter(
      (intent) => intent.status !== "completed",
    );
    if (
      activeMoves.some(
        (intent) => !intent.offline?.applied || intent.status === "conflict",
      )
    )
      throw new Error("move_reconciliation_pending");
    const replicas = await this.database.getAll("replica");
    const mode = await this.database.get("settings", "autoUpdateLinks");
    if (mode?.key !== "autoUpdateLinks")
      throw new Error("offline_move_unavailable");
    const pending = (await this.database.getAll("pendingOperations")).filter(
      (operation): operation is LocalPendingOperationRecord =>
        !operation.upload?.request && !operation.serverRequest,
    );
    const relevantPath = (path: string) =>
      moves.some(
        (move) =>
          atOrBelow(path, move.sourcePath) ||
          (replicas.some(
            (entry) => entry.path === path && entry.entryType === "directory",
          ) &&
            atOrBelow(move.sourcePath, path)) ||
          (move.destinationPath.includes("/") &&
            atOrBelow(
              move.destinationPath.split("/").slice(0, -1).join("/"),
              path,
            )),
      ) ||
      (mode.value && hasMarkdownExtension(path));
    const dependencies = pending
      .filter(
        (operation) =>
          !operation.trash &&
          (
            operation.upload?.files?.map((file) => file.path) ?? [
              operation.path,
            ]
          ).some(relevantPath),
      )
      .map((operation) => ({
        operationId: operation.operationId,
        paths: operation.upload?.files?.map((file) => file.path) ?? [
          operation.path,
        ],
      }));
    for (const intent of activeMoves) {
      const paths =
        intent.offline?.entries.map((entry) => entry.destinationPath) ?? [];
      if (paths.some(relevantPath))
        dependencies.push({ operationId: intent.operationId, paths });
    }
    const allowed = new Set(
      dependencies.map((dependency) => dependency.operationId),
    );
    const dependentPath = (path: string) =>
      dependencies.some((dependency) => dependency.paths.includes(path));
    const canonicalMoves: MoveIntentMove[] = [];
    for (const move of moves) {
      const source = replicas.find((entry) => entry.path === move.sourcePath);
      const parent = move.destinationPath.split("/").slice(0, -1).join("/");
      if (
        !source ||
        (!source.synced && !dependentPath(source.path)) ||
        source.onlineOnly ||
        !move.destinationPath ||
        move.destinationPath
          .split("/")
          .some(
            (part) =>
              !part || part === "." || part === ".." || part.includes("\\"),
          ) ||
        atOrBelow(move.destinationPath, move.sourcePath) ||
        replicas.some(
          (entry) =>
            entry.path.toLowerCase() === move.destinationPath.toLowerCase(),
        ) ||
        (parent &&
          !replicas.some(
            (entry) => entry.path === parent && entry.entryType === "directory",
          ))
      )
        throw new Error("offline_move_unavailable");
      if (
        moves.some(
          (other) =>
            other !== move &&
            (atOrBelow(move.sourcePath, other.sourcePath) ||
              atOrBelow(move.destinationPath, other.destinationPath)),
        )
      )
        throw new Error("offline_move_unavailable");
      let baseRevision = source.revision;
      if (source.entryType === "directory")
        baseRevision = await directoryRevision(source.path, replicas);
      if (move.baseRevision && move.baseRevision !== baseRevision)
        throw new Error("revision_conflict");
      canonicalMoves.push({ ...move, baseRevision });
    }
    await this.#assertNoWork(
      moves.map((move) => move.sourcePath),
      allowed,
    );
    const sources: ReferenceSource[] = [];
    const referenceRevisions: Record<string, string> = {};
    if (mode.value) {
      const references = replicas.filter(
        (replica) =>
          replica.entryType === "file" && hasMarkdownExtension(replica.path),
      );
      for (let offset = 0; offset < references.length; offset += 32) {
        const batch = references.slice(offset, offset + 32);
        const contents = await Promise.allSettled(
          batch.map((replica) => this.vault.read(replica.path)),
        );
        for (const [index, replica] of batch.entries()) {
          const result = contents[index];
          if (result.status === "rejected") throw result.reason;
          const content = result.value;
          if (
            (!replica.synced && !dependentPath(replica.path)) ||
            replica.onlineOnly ||
            !content ||
            !replica.textFormat
          )
            throw new Error("offline_move_unavailable");
          sources.push({
            kind: "markdown",
            path: replica.path,
            source: decoder.decode(content),
          });
          referenceRevisions[replica.path] = replica.revision;
        }
      }
      await this.#assertNoWork(
        references.map((replica) => replica.path),
        allowed,
      );
    }
    const existingPaths = new Set(
      replicas
        .filter((entry) => entry.entryType !== "directory")
        .map((entry) => entry.path),
    );
    indexDocumentLinks(sources, existingPaths, () => {
      throw new Error("offline_move_unavailable");
    });
    const plan = planDocumentLinkMoves({
      moves: canonicalMoves,
      existingPaths,
      sources,
    });
    const latestWrites = new Map<string, LocalPendingOperationRecord>();
    for (const operation of [...pending].sort(
      (left, right) => left.createdAt - right.createdAt,
    ))
      if (!operation.trash)
        for (const path of operation.upload?.files?.map(
          (file) => file.path,
        ) ?? [operation.path])
          latestWrites.set(path, operation);
    const entries: NonNullable<PreparedMoveIntent["offline"]>["entries"] = [];
    for (const replica of replicas) {
      const destinationPath = mappedPath(replica.path, canonicalMoves);
      const rewrite = plan.files.find((file) => file.path === replica.path);
      if (
        destinationPath === replica.path &&
        !rewrite &&
        !(
          mode.value &&
          hasMarkdownExtension(replica.path) &&
          dependentPath(replica.path)
        )
      )
        continue;
      const content =
        replica.entryType === "file"
          ? ((await deviceCopySnapshot(
              this.database,
              latestWrites.get(replica.path),
              intents,
              replica.path,
            )) ?? (await this.vault.read(replica.path)))
          : undefined;
      if (
        (!replica.synced && !dependentPath(replica.path)) ||
        replica.onlineOnly ||
        (replica.entryType === "file" && !content)
      )
        throw new Error("offline_move_unavailable");
      entries.push({
        replica,
        destinationPath,
        content,
        ...(rewrite ? { rewrittenContent: rewrite.rewrittenSource } : {}),
      });
    }
    const first = canonicalMoves[0];
    if (!first) throw new Error("move_requires_entries");
    return {
      operationId: "",
      actor,
      client,
      ...first,
      moves: canonicalMoves,
      status: "queued",
      createdAt: Math.max(
        Date.now(),
        ...activeMoves.map((intent) => intent.createdAt + 1),
      ),
      mappings: entries
        .filter(
          (entry) =>
            entry.replica.entryType === "file" &&
            (entry.destinationPath !== entry.replica.path ||
              entry.rewrittenContent !== undefined ||
              dependentPath(entry.replica.path)),
        )
        .map((entry) => ({
          sourcePath: entry.replica.path,
          destinationPath: entry.destinationPath,
          baseRevision: entry.replica.revision,
        })),
      offline: {
        autoUpdateLinks: mode.value,
        referenceRevisions,
        previewFiles: plan.files.map(({ path, movedPath, rewrites }) => ({
          path,
          movedPath,
          rewrites,
        })),
        ...(dependencies.length ? { dependencies } : {}),
        entries,
      },
    };
  }

  preview(
    actor: string,
    client: string,
    moves: MoveIntentMove[],
    batch: boolean,
  ) {
    return this.gate.runExclusive(async () => {
      const intent = await this.#prepare(actor, client, moves);
      if (!batch) intent.moves = undefined;
      const confirmationId = `offline-move:${operationId()}`;
      const expiresAt = Date.now() + 5 * 60 * 1000;
      for (const [id, confirmation] of this.#confirmations)
        if (confirmation.expiresAt < Date.now()) this.#confirmations.delete(id);
      this.#confirmations.set(confirmationId, { intent, expiresAt });
      const files = intent.offline?.previewFiles ?? [];
      return {
        confirmationId,
        expiresAt: new Date(expiresAt).toISOString(),
        sourcePath: intent.sourcePath,
        destinationPath: intent.destinationPath,
        moves: moveIntentMoves(intent),
        files,
        totalOccurrences: files.reduce(
          (total, file) =>
            total +
            file.rewrites.reduce(
              (sum, rewrite) => sum + rewrite.occurrences,
              0,
            ),
          0,
        ),
      };
    });
  }

  confirm(
    request:
      | Parameters<BrowserApi["moveEntry"]>[0]
      | Parameters<BrowserApi["moveEntries"]>[0],
  ): Promise<OperationResult & { queued: true }> {
    return this.gate.runExclusive(async () => {
      const confirmation = this.#confirmations.get(
        request.confirmationId ?? "",
      );
      this.#confirmations.delete(request.confirmationId ?? "");
      if (!confirmation || confirmation.expiresAt < Date.now())
        throw new Error("confirmation_expired");
      const intent = confirmation.intent;
      const requestedMoves = "moves" in request ? request.moves : [request];
      if (
        intent.actor !== request.actor ||
        intent.client !== request.client ||
        requestedMoves.length !== moveIntentMoves(intent).length ||
        requestedMoves.some(
          (move, index) =>
            move.sourcePath !== moveIntentMoves(intent)[index].sourcePath ||
            move.destinationPath !==
              moveIntentMoves(intent)[index].destinationPath,
        )
      )
        throw new Error("confirmation_stale");
      const fresh = await this.#prepare(
        intent.actor,
        intent.client,
        moveIntentMoves(intent),
      );
      const snapshot = async (offline: PreparedMoveIntent["offline"]) =>
        JSON.stringify(
          offline && {
            ...offline,
            entries: await Promise.all(
              offline.entries.map(async (entry) => ({
                ...entry,
                // A snapshot is never rewritten, so its ID stands for its bytes.
                content:
                  entry.content === undefined
                    ? undefined
                    : isByteSnapshotRef(entry.content)
                      ? entry.content.byteSnapshotId
                      : await sha256Digest(entry.content),
              })),
            ),
          },
          (key, value) => (key === "lastAccessed" ? undefined : value),
        );
      if ((await snapshot(fresh.offline)) !== (await snapshot(intent.offline)))
        throw new ApiError(409, "confirmation_stale");
      intent.operationId = request.operationId;
      // The bytes read for the move are stored once; applying reuses them from memory.
      const capture = new ByteSnapshotCapture();
      const stored = await putMoveIntent(this.database, intent, capture);
      await this.#apply(stored, capture.bytes);
      this.observe(stored);
      return {
        operationId: intent.operationId,
        kind: intent.moves ? "batch_move" : "move",
        path: intent.destinationPath,
        revision: (await this.database.get("replica", intent.destinationPath))
          ?.revision,
        replayed: false,
        warnings: [],
        queued: true,
      };
    });
  }

  async #apply(
    intent: MoveIntentRecord,
    known?: ReadonlyMap<ByteSnapshotId, Uint8Array>,
  ): Promise<void> {
    const offline = intent.offline;
    if (!offline) return;
    const laterPaths = new Set(
      offline.applied
        ? (await this.database.getAll("moveIntents")).flatMap((later) =>
            later.createdAt > intent.createdAt
              ? (later.offline?.entries.map((entry) => entry.replica.path) ??
                [])
              : [],
          )
        : [],
    );
    for (const entry of offline.entries) {
      if (!entry.content) continue;
      if (offline.applied) {
        if (!(await this.database.get("replica", entry.destinationPath)))
          continue;
        if (
          laterPaths.has(entry.destinationPath) ||
          (await this.vault.read(entry.destinationPath))
        )
          continue;
      }
      await this.vault.write(
        entry.destinationPath,
        entry.rewrittenContent === undefined
          ? await entryBytes(this.database, entry.content, known)
          : encoder.encode(entry.rewrittenContent),
      );
    }
    if (!offline.applied) {
      const transaction = this.database.transaction(
        ["replica", "settings", "moveIntents"],
        "readwrite",
      );
      for (const entry of offline.entries) {
        const revision =
          entry.rewrittenContent === undefined &&
          !(
            entry.replica.entryType === "file" &&
            offline.dependencies?.some((dependency) =>
              dependency.paths.includes(entry.replica.path),
            )
          )
            ? entry.replica.revision
            : `local-create:${intent.operationId}:${encodeURIComponent(entry.destinationPath)}`;
        await transaction.objectStore("replica").put({
          ...entry.replica,
          path: entry.destinationPath,
          revision,
          synced: false,
        });
        if (entry.destinationPath !== entry.replica.path)
          await transaction.objectStore("replica").delete(entry.replica.path);
      }
      offline.applied = true;
      await transaction.objectStore("moveIntents").put(intent);
      const epoch = await transaction
        .objectStore("settings")
        .get("mutationEpoch");
      await transaction.objectStore("settings").put({
        key: "mutationEpoch",
        value: typeof epoch?.value === "number" ? epoch.value + 1 : 1,
      });
      await transaction.done;
    }
    for (const entry of offline.entries)
      if (
        entry.replica.entryType === "file" &&
        entry.destinationPath !== entry.replica.path &&
        !(await this.database.get("replica", entry.replica.path))
      )
        await this.vault.remove(entry.replica.path);
  }

  async reconcile(localOnly = false): Promise<void> {
    await this.gate.runExclusive(async () => {
      const ordered = (await this.database.getAll("moveIntents")).sort(
        (left, right) =>
          left.createdAt - right.createdAt ||
          left.operationId.localeCompare(right.operationId),
      );
      for (const record of ordered) {
        let intent = await this.database.get("moveIntents", record.operationId);
        if (!intent) continue;
        if (!intent.offline) continue;
        const offline = intent.offline;
        await this.#apply(intent);
        this.observe(intent);
        if (localOnly || intent.status === "conflict") continue;
        if (offline.dependencies?.length && !offline.dependenciesReady) {
          const pending = (
            await this.database.getAll("pendingOperations")
          ).filter(
            (operation): operation is LocalPendingOperationRecord =>
              !operation.upload?.request && !operation.serverRequest,
          );
          const moves = await this.database.getAll("moveIntents");
          if (
            offline.dependencies.some((dependency) =>
              [...pending, ...moves].some(
                (operation) => operation.operationId === dependency.operationId,
              ),
            )
          )
            continue;
          if (
            offline.dependencies.some(
              (dependency) =>
                !offline.completedDependencies?.includes(
                  dependency.operationId,
                ),
            )
          ) {
            intent = {
              ...intent,
              status: "conflict",
              offline: { ...offline, rejected: true },
            };
            await this.database.put("moveIntents", intent);
            this.observe(intent);
            continue;
          }
          if (!(await this.#prepareAfterDependencies(intent))) {
            this.observe(intent);
            continue;
          }
        }
        if (intent.status === "queued") {
          try {
            const guard = {
              actor: intent.actor,
              client: intent.client,
              referenceRevisions: intent.offline.referenceRevisions,
              autoUpdateLinks: intent.offline.autoUpdateLinks,
            };
            const preview = intent.moves
              ? await this.remote.previewMoveEntries({
                  ...guard,
                  moves: intent.moves,
                })
              : await this.remote.previewMove({
                  ...guard,
                  sourcePath: intent.sourcePath,
                  destinationPath: intent.destinationPath,
                  baseRevision: intent.baseRevision,
                });
            if (
              filesFingerprint(preview.files) !==
              filesFingerprint(intent.offline.previewFiles)
            )
              throw new ApiError(409, "confirmation_stale");
            intent = {
              ...intent,
              confirmationId: preview.confirmationId,
              status: "moving",
            };
            await this.database.put("moveIntents", intent);
          } catch (error) {
            if (!(error instanceof ApiError) || error.status >= 500)
              throw error;
            intent = {
              ...intent,
              status: "conflict",
              offline: { ...offline, rejected: true },
            };
            await this.database.put("moveIntents", intent);
            this.observe(intent);
            continue;
          }
        }
        let result: OperationResult;
        try {
          result = intent.moves
            ? await this.remote.moveEntries({
                operationId: intent.operationId,
                actor: intent.actor,
                client: intent.client,
                moves: intent.moves,
                confirmationId: intent.confirmationId,
              })
            : await this.remote.moveEntry({
                operationId: intent.operationId,
                actor: intent.actor,
                client: intent.client,
                sourcePath: intent.sourcePath,
                destinationPath: intent.destinationPath,
                baseRevision: intent.baseRevision,
                confirmationId: intent.confirmationId,
              });
          // Keep the exact remote request until canonical link revisions are published.
          await this.#complete(intent, result);
        } catch (error) {
          if (
            error instanceof ApiError &&
            ["confirmation_expired", "confirmation_invalid"].includes(
              error.code,
            )
          ) {
            await this.database.put("moveIntents", {
              ...intent,
              status: "queued",
              confirmationId: undefined,
            });
            continue;
          }
          if (
            (!(error instanceof ApiError) || error.status >= 500) &&
            !(
              error instanceof Error &&
              error.message === "canonical_content_unverified"
            )
          )
            throw error;
          await this.database.put("moveIntents", {
            ...intent,
            status: "conflict",
          });
          this.observe({ ...intent, status: "conflict" });
        }
      }
      const remaining = (await this.database.getAll("moveIntents"))
        .filter((intent) => intent.offline)
        .sort((left, right) => left.createdAt - right.createdAt);
      const visible =
        remaining.find((intent) => intent.status === "conflict") ??
        remaining.at(-1);
      if (visible) this.observe(visible);
    });
  }

  async #prepareAfterDependencies(intent: MoveIntentRecord): Promise<boolean> {
    const offline = intent.offline;
    if (!offline) return false;
    const moves = moveIntentMoves(intent);
    for (const move of moves) {
      const source = offline.entries.find(
        (entry) => entry.replica.path === move.sourcePath,
      );
      if (!source) throw new Error("offline_move_unavailable");
      let revision = source.replica.revision;
      if (source.replica.entryType === "directory")
        revision = await directoryRevision(
          move.sourcePath,
          offline.entries.map((entry) => entry.replica),
        );
      move.baseRevision = revision;
    }
    if (intent.moves) intent.moves = moves;
    else intent.baseRevision = moves[0]?.baseRevision;
    const sources: ReferenceSource[] = [];
    if (offline.autoUpdateLinks)
      for (const path of Object.keys(offline.referenceRevisions)) {
        const original = offline.entries.find(
          (entry) => entry.replica.path === path,
        )?.content;
        const content = original
          ? await entryBytes(this.database, original)
          : await this.vault.read(path);
        if (!content) throw new Error("offline_move_unavailable");
        sources.push({
          kind: "markdown",
          path,
          source: decoder.decode(content),
        });
      }
    const replicas = await this.database.getAll("replica");
    const destinationPaths = new Set(
      offline.entries.map((entry) => entry.destinationPath),
    );
    const existingPaths = new Set([
      ...replicas
        .filter(
          (entry) =>
            entry.entryType !== "directory" &&
            !destinationPaths.has(entry.path),
        )
        .map((entry) => entry.path),
      ...offline.entries
        .filter((entry) => entry.replica.entryType !== "directory")
        .map((entry) => entry.replica.path),
    ]);
    const plan = planDocumentLinkMoves({ moves, existingPaths, sources });
    const files = plan.files.map(({ path, movedPath, rewrites }) => ({
      path,
      movedPath,
      rewrites,
    }));
    if (filesFingerprint(files) !== filesFingerprint(offline.previewFiles)) {
      intent.status = "conflict";
      offline.rejected = true;
      await this.database.put("moveIntents", intent);
      return false;
    }
    const pending = (await this.database.getAll("pendingOperations")).filter(
      (operation): operation is LocalPendingOperationRecord =>
        !operation.upload?.request && !operation.serverRequest,
    );
    const drafts = await this.database.getAll("drafts");
    const edited = new Set([
      ...pending.map((operation) => operation.path),
      ...drafts.map((draft) => draft.path),
      ...(await this.database.getAll("moveIntents")).flatMap((later) =>
        later.createdAt > intent.createdAt
          ? (later.offline?.entries.map((entry) => entry.replica.path) ?? [])
          : [],
      ),
    ]);
    for (const entry of offline.entries) {
      const rewritten = plan.files.find(
        (file) => file.path === entry.replica.path,
      );
      entry.rewrittenContent = rewritten?.rewrittenSource;
      if (entry.content && !edited.has(entry.destinationPath))
        await this.vault.write(
          entry.destinationPath,
          rewritten
            ? encoder.encode(rewritten.rewrittenSource)
            : await entryBytes(this.database, entry.content),
        );
    }
    offline.dependenciesReady = true;
    await this.database.put("moveIntents", intent);
    return true;
  }

  async #complete(
    intent: MoveIntentRecord,
    result: OperationResult,
  ): Promise<void> {
    const offline = intent.offline;
    if (!offline) return;
    const pending = (await this.database.getAll("pendingOperations")).filter(
      (operation): operation is LocalPendingOperationRecord =>
        !operation.upload?.request && !operation.serverRequest,
    );
    const drafts = await this.database.getAll("drafts");
    const settings = await this.database.getAll("settings");
    const dependents = (await this.database.getAll("moveIntents")).filter(
      (later) =>
        later.offline?.dependencies?.some(
          (dependency) => dependency.operationId === intent.operationId,
        ),
    );
    const edited = new Set([
      ...pending.map((item) => item.path),
      ...drafts.map((item) => item.path),
      ...dependents.flatMap(
        (later) =>
          later.offline?.entries.map((entry) => entry.replica.path) ?? [],
      ),
      ...settings.flatMap((item) =>
        item.key.startsWith("mutationClaim:") &&
        typeof item.value === "object" &&
        "kind" in item.value
          ? [item.value.effectivePath]
          : [],
      ),
    ]);
    const canonical = new Map<string, VaultFileResponse>();
    for (const updated of result.updatedLinks ?? []) {
      const file = await this.remote.readFile(updated.path);
      if (file.kind !== "text" || file.revision !== updated.revision)
        throw new Error("canonical_content_unverified");
      canonical.set(updated.path, file);
      if (!edited.has(updated.path))
        await this.vault.write(updated.path, encoder.encode(file.content));
    }
    await writeAtomically(
      this.database,
      [
        "replica",
        "settings",
        "moveIntents",
        "pendingOperations",
        "byteSnapshots",
      ],
      async (transaction) => {
        // Bytes the move already stored keep their snapshot; converted text gets a new one.
        const capture = new ByteSnapshotCapture();
        for (const queued of pending) {
          if (!queued.trash) continue;
          let changed = false;
          for (const item of queued.trash.items) {
            if (item.pendingOperationId !== intent.operationId) continue;
            const entry = offline.entries.find(
              (entry) => entry.destinationPath === item.path,
            );
            if (!entry) continue;
            const updated = canonical.get(item.path);
            item.confirmed = {
              revision: updated?.revision ?? entry.replica.revision,
              content: capture.ref(
                entry.replica.entryType === "directory"
                  ? new Uint8Array()
                  : entry.replica.entryType === "symlink"
                    ? (entry.replica.linkTargetBytes ??
                      encoder.encode(entry.replica.linkTarget))
                    : updated
                      ? encoder.encode(updated.content)
                      : entry.rewrittenContent === undefined
                        ? (entry.content ?? item.content)
                        : encoder.encode(entry.rewrittenContent),
              ),
            };
            changed = true;
          }
          if (changed)
            await transaction.objectStore("pendingOperations").put(queued);
        }
        for (const entry of offline.entries) {
          const current = await transaction
            .objectStore("replica")
            .get(entry.destinationPath);
          const updated = canonical.get(entry.destinationPath);
          const revision = updated?.revision ?? entry.replica.revision;
          if (
            entry.rewrittenContent !== undefined ||
            (entry.replica.entryType === "file" &&
              offline.dependencies?.some((dependency) =>
                dependency.paths.includes(entry.replica.path),
              ))
          )
            await transaction.objectStore("settings").put({
              key: `createdRevision:local-create:${intent.operationId}:${encodeURIComponent(entry.destinationPath)}`,
              value: revision,
            });
          if (
            current &&
            !dependents.some((later) =>
              later.offline?.entries.some(
                (item) => item.replica.path === entry.destinationPath,
              ),
            )
          )
            await transaction.objectStore("replica").put({
              ...current,
              revision,
              synced: !edited.has(entry.destinationPath),
              size: updated?.size ?? current.size,
            });
          for (const dependent of dependents) {
            const child = dependent.offline?.entries.find(
              (item) => item.replica.path === entry.destinationPath,
            );
            if (!child) continue;
            child.replica = { ...child.replica, revision, synced: true };
            const content = updated
              ? encoder.encode(updated.content)
              : entry.rewrittenContent === undefined
                ? entry.content
                : encoder.encode(entry.rewrittenContent);
            child.content = content && capture.ref(content);
            if (
              dependent.offline &&
              entry.destinationPath in dependent.offline.referenceRevisions
            )
              dependent.offline.referenceRevisions[entry.destinationPath] =
                revision;
          }
        }
        for (const dependent of dependents) {
          if (!dependent.offline) continue;
          dependent.offline.completedDependencies = [
            ...new Set([
              ...(dependent.offline.completedDependencies ?? []),
              intent.operationId,
            ]),
          ];
          await transaction.objectStore("moveIntents").put(dependent);
        }
        await capture.addTo(transaction);
        const epoch = await transaction
          .objectStore("settings")
          .get("mutationEpoch");
        await transaction.objectStore("settings").put({
          key: "mutationEpoch",
          value: typeof epoch?.value === "number" ? epoch.value + 1 : 1,
        });
        await transaction.objectStore("moveIntents").delete(intent.operationId);
      },
    );
    this.observe({ ...intent, result, status: "completed" }, true);
  }

  async cancel(operationId: string): Promise<boolean> {
    return this.gate.runExclusive(async () => {
      const intent = await this.database.get("moveIntents", operationId);
      if (!intent?.offline) return false;
      if (
        (await this.database.getAll("moveIntents")).some((later) =>
          later.offline?.dependencies?.some(
            (dependency) => dependency.operationId === operationId,
          ),
        )
      )
        throw new Error("move_reconciliation_pending");
      if (intent.status !== "queued" && !intent.offline.rejected)
        throw new Error("move_reconciliation_pending");
      await this.#assertNoWork(
        intent.offline.entries.map((entry) => entry.destinationPath),
        new Set(
          intent.offline.dependencies?.map(
            (dependency) => dependency.operationId,
          ),
        ),
      );
      for (const entry of intent.offline.entries)
        if (entry.content)
          await this.vault.write(
            entry.replica.path,
            await entryBytes(this.database, entry.content),
          );
      const transaction = this.database.transaction(
        ["replica", "settings", "moveIntents"],
        "readwrite",
      );
      for (const entry of intent.offline.entries) {
        await transaction.objectStore("replica").put(entry.replica);
        if (entry.destinationPath !== entry.replica.path)
          await transaction
            .objectStore("replica")
            .delete(entry.destinationPath);
      }
      const epoch = await transaction
        .objectStore("settings")
        .get("mutationEpoch");
      await transaction.objectStore("settings").put({
        key: "mutationEpoch",
        value: typeof epoch?.value === "number" ? epoch.value + 1 : 1,
      });
      await transaction.objectStore("moveIntents").delete(operationId);
      await transaction.done;
      for (const entry of intent.offline.entries)
        if (
          entry.replica.entryType === "file" &&
          entry.destinationPath !== entry.replica.path
        )
          await this.vault.remove(entry.destinationPath);
      const remaining = (await this.database.getAll("moveIntents"))
        .filter((item) => item.offline?.applied)
        .sort((left, right) => left.createdAt - right.createdAt);
      this.observe(remaining.at(-1));
      return true;
    });
  }

  async contains(path: string): Promise<boolean> {
    return (await this.database.getAll("moveIntents")).some(
      (intent) =>
        intent.offline?.applied &&
        intent.offline.entries.some((entry) => entry.destinationPath === path),
    );
  }

  async readFile(path: string): Promise<VaultFileResponse | undefined> {
    const intents = await this.database.getAll("moveIntents");
    const original = intents
      .filter((intent) => intent.offline && !intent.offline.applied)
      .flatMap((intent) => intent.offline?.entries ?? [])
      .find((entry) => entry.replica.path === path);
    if (
      !original &&
      !intents.some(
        (intent) =>
          intent.offline?.applied &&
          intent.offline.entries.some(
            (entry) => entry.destinationPath === path,
          ),
      )
    )
      return undefined;
    const replica =
      original?.replica ?? (await this.database.get("replica", path));
    if (!replica) return undefined;
    if (replica.entryType === "symlink")
      return {
        kind: "symlink",
        revision: replica.revision,
        linkTarget: replica.linkTarget ?? "",
        size: replica.size,
      };
    if (replica.kind === "binary" || replica.kind === "other")
      return {
        kind: "binary",
        revision: replica.revision,
        size: replica.size,
        mediaType: replica.mediaType ?? "application/octet-stream",
      };
    const content = original?.content
      ? await entryBytes(this.database, original.content)
      : await this.vault.read(path);
    if (!content || !replica.textFormat) return undefined;
    return {
      kind: "text",
      content: decoder.decode(content),
      frontmatterSource: replica.frontmatterSource,
      revision: replica.revision,
      size: replica.size,
      ...replica.textFormat,
    };
  }
}
