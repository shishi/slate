import { normalizeNewlines } from "../../../../shared/frontmatter";
import { encodeEditableText } from "../../../../shared/text-codec";
import type { BrowserApi } from "../app";
import type { BrowserMutationGate } from "../storage/browser-mutation";
import {
  ByteSnapshotCapture,
  type ByteSnapshotRef,
  isByteSnapshotRef,
  putMoveIntent,
  readByteSnapshot,
} from "../storage/byte-snapshots";
import {
  type LocalPendingOperationRecord,
  type MoveIntentRecord,
  moveIntentMoves,
  type ReplicaRecord,
  type SlateDatabase,
} from "../storage/database";
import type { LocalVault } from "../storage/local-vault";
import { operationId } from "../ui/browser-crypto";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type RecoveryEntry = NonNullable<
  NonNullable<
    MoveIntentRecord<Uint8Array | ByteSnapshotRef>["offline"]
  >["recovery"]
>["entries"][number];
const atOrBelow = (path: string, root: string) =>
  path === root || path.startsWith(`${root}/`);

async function storedBytes(
  database: SlateDatabase,
  content: Uint8Array | ByteSnapshotRef,
): Promise<Uint8Array> {
  if (!isByteSnapshotRef(content)) return content;
  const bytes = await readByteSnapshot(database, content);
  if (!bytes) throw new Error("offline_file_unavailable");
  return bytes;
}

/** Save copies before retiring an ambiguous local move; replay every request after a lost response. */
export async function recoverOfflineMoves(
  remote: BrowserApi,
  database: SlateDatabase,
  vault: LocalVault,
  gate: BrowserMutationGate,
  destinationPath: string,
  publishTree: (
    tree: Awaited<ReturnType<BrowserApi["getTree"]>>,
  ) => Promise<void>,
  signal?: AbortSignal,
): Promise<{ path: string }> {
  const snapshot = await gate.runExclusive(async () => {
    const capture = new ByteSnapshotCapture();
    const intents = (await database.getAll("moveIntents"))
      .filter((intent) => intent.offline?.applied)
      .sort((left, right) => left.createdAt - right.createdAt);
    const owner =
      intents.find((intent) => intent.offline?.recovery) ??
      intents.find((intent) => intent.status === "conflict");
    if (!owner?.offline) throw new Error("move_recovery_unavailable");
    let recovery = owner.offline.recovery;
    if (recovery && recovery.destinationPath !== destinationPath)
      throw new Error("move_recovery_destination_locked");
    if (!recovery) {
      if (
        !destinationPath ||
        destinationPath.includes("/") ||
        destinationPath === "." ||
        destinationPath === ".."
      )
        throw new Error("invalid_vault_path");
      if (
        intents.some((intent) =>
          moveIntentMoves(intent).some(
            (move) =>
              atOrBelow(move.sourcePath, destinationPath) ||
              atOrBelow(move.destinationPath, destinationPath),
          ),
        )
      )
        throw new Error("invalid_vault_path");
      const tree = await remote.getTree(undefined, signal);
      if (
        tree.entries.some(
          (entry) => entry.path.toLowerCase() === destinationPath.toLowerCase(),
        )
      )
        throw new Error("vault_path_already_exists");
      recovery = {
        operationId: operationId(),
        destinationPath,
        entries: [],
        moveOperationIds: intents.map((intent) => intent.operationId),
        pendingOperationIds: [],
        drafts: [],
        conflicts: [],
        replicaPaths: [],
        generation: 0,
      };
    }
    // New entries hold bytes until the owner is stored; earlier ones refer to snapshots.
    const entries = new Map<string, RecoveryEntry>(
      recovery.entries.map((entry) => [entry.path, entry]),
    );
    const add = (
      path: string,
      entryType: "file" | "directory" | "symlink",
      content?: Uint8Array | ByteSnapshotRef,
      linkTarget?: string,
    ) => {
      const parts = path.split("/");
      for (let index = 1; index < parts.length; index++) {
        const parent = parts.slice(0, index).join("/");
        if (!entries.has(parent))
          entries.set(parent, { path: parent, entryType: "directory" });
      }
      entries.set(path, { path, entryType, content, linkTarget });
    };
    const replicas = await database.getAll("replica");
    const metadata = new Map<string, ReplicaRecord>();
    for (const intent of intents)
      for (const entry of intent.offline?.entries ?? []) {
        metadata.set(entry.replica.path, entry.replica);
        metadata.set(entry.destinationPath, entry.replica);
      }
    for (const replica of replicas) metadata.set(replica.path, replica);
    const bytes = (path: string, content: Uint8Array) => {
      const format = metadata.get(path)?.textFormat;
      return format
        ? encodeEditableText(
            normalizeNewlines(decoder.decode(content), format.newline),
            format,
          )
        : content;
    };
    const addReplica = async (
      prefix: string,
      replica: ReplicaRecord,
      content?: Uint8Array | ByteSnapshotRef,
    ) => {
      const path = `${prefix}/${replica.path}`;
      if (replica.entryType === "directory") add(path, "directory");
      else if (replica.entryType === "symlink")
        add(
          path,
          "symlink",
          replica.linkTargetBytes ?? encoder.encode(replica.linkTarget),
          replica.linkTarget,
        );
      else if (content)
        add(
          path,
          "file",
          replica.textFormat
            ? encodeEditableText(
                normalizeNewlines(
                  decoder.decode(await storedBytes(database, content)),
                  replica.textFormat.newline,
                ),
                replica.textFormat,
              )
            : content,
        );
      else throw new Error("offline_file_unavailable");
    };
    const touched = (path: string) =>
      intents.some(
        (intent) =>
          moveIntentMoves(intent).some(
            (move) =>
              atOrBelow(path, move.sourcePath) ||
              atOrBelow(path, move.destinationPath),
          ) ||
          intent.offline?.entries.some(
            (entry) =>
              path === entry.replica.path || path === entry.destinationPath,
          ),
      );
    if (!owner.offline.recovery) {
      for (const [index, intent] of intents.entries())
        for (const entry of intent.offline?.entries ?? [])
          await addReplica(
            `${destinationPath}/before/${index + 1}`,
            entry.replica,
            entry.content,
          );
      for (const replica of replicas.filter((replica) =>
        touched(replica.path),
      )) {
        await addReplica(
          `${destinationPath}/local`,
          replica,
          replica.entryType === "file"
            ? await capture.readVaultFile(vault, replica.path)
            : undefined,
        );
        recovery.replicaPaths.push(replica.path);
      }
    }
    const dependencyIds = new Set(
      intents.flatMap(
        (intent) =>
          intent.offline?.dependencies?.map(
            (dependency) => dependency.operationId,
          ) ?? [],
      ),
    );
    const pending = (await database.getAll("pendingOperations"))
      .filter(
        (operation): operation is LocalPendingOperationRecord =>
          !operation.serverRequest,
      )
      .filter(
        (operation) =>
          dependencyIds.has(operation.operationId) ||
          (
            operation.trash?.items.map((item) => item.path) ??
            operation.upload?.files?.map((file) => file.path) ?? [
              operation.path,
            ]
          ).some(touched),
      );
    const newPending = pending.filter(
      (operation) =>
        !recovery.pendingOperationIds.includes(operation.operationId),
    );
    const drafts = (await database.getAll("drafts")).filter((draft) =>
      touched(draft.path),
    );
    const newDrafts = drafts.filter(
      (draft) =>
        !recovery.drafts.some(
          (saved) =>
            saved.path === draft.path &&
            saved.revision === draft.revision &&
            saved.updatedAt === draft.updatedAt &&
            saved.content === draft.content,
        ),
    );
    const conflicts = (await database.getAll("conflicts")).filter((conflict) =>
      touched(conflict.path),
    );
    const newConflicts = conflicts.filter(
      (conflict) =>
        !recovery.conflicts.some(
          (saved) =>
            saved.operationId === conflict.operationId &&
            saved.localValue === conflict.localValue,
        ),
    );
    const group = `${destinationPath}/pending/${recovery.generation + 1}`;
    for (const [index, operation] of newPending.entries()) {
      const prefix = `${group}/operations/${index + 1}`;
      if (operation.trash)
        for (const item of operation.trash.items)
          await addReplica(prefix, item.replica, item.content);
      else if (operation.upload)
        for (const file of operation.upload.files ?? [
          { ...operation.upload, path: operation.path },
        ])
          add(
            `${prefix}/${file.path}`,
            "entryType" in file ? (file.entryType ?? "file") : "file",
            file.content,
            "linkTarget" in file ? file.linkTarget : undefined,
          );
      else if (operation.createDirectory)
        add(`${prefix}/${operation.path}`, "directory");
      else
        add(
          `${prefix}/${operation.path}`,
          "file",
          bytes(
            operation.path,
            encoder.encode(operation.resolvedContent ?? operation.content),
          ),
        );
      recovery.pendingOperationIds.push(operation.operationId);
    }
    for (const draft of newDrafts)
      add(
        `${group}/drafts/${draft.path}`,
        "file",
        bytes(draft.path, encoder.encode(draft.content)),
      );
    for (const [index, conflict] of newConflicts.entries()) {
      const prefix = `${group}/conflicts/${index + 1}`;
      if (conflict.trash)
        for (const item of conflict.trash.items)
          await addReplica(prefix, item.replica, item.content);
      else
        add(
          `${prefix}/${conflict.path}`,
          "file",
          conflict.localBytes ??
            conflict.upload?.content ??
            bytes(conflict.path, encoder.encode(conflict.localValue)),
        );
    }
    if (newPending.length || newDrafts.length || newConflicts.length)
      recovery.generation++;
    recovery.drafts = drafts;
    recovery.conflicts = conflicts;
    recovery.replicaPaths = [
      ...new Set([
        ...recovery.replicaPaths,
        ...replicas
          .filter((replica) => touched(replica.path))
          .map((replica) => replica.path),
      ]),
    ];
    const stored = await putMoveIntent(
      database,
      {
        ...owner,
        offline: {
          ...owner.offline,
          recovery: { ...recovery, entries: [...entries.values()] },
        },
      },
      capture,
    );
    if (!stored.offline?.recovery) throw new Error("move_recovery_unavailable");
    return {
      owner: stored,
      recovery: stored.offline.recovery,
      metadata,
      touched,
      pending,
      drafts,
      conflicts,
      replicas,
      dependencyIds,
    };
  });
  const { owner, recovery, metadata, touched, dependencyIds } = snapshot;
  for (const [index, entry] of recovery.entries.entries()) {
    signal?.throwIfAborted();
    const audit = {
      operationId: `${recovery.operationId}:${index}`,
      actor: owner.actor,
      client: owner.client,
    };
    if (entry.entryType === "directory")
      await remote.createDirectory({ ...audit, path: entry.path }, signal);
    else if (entry.entryType === "file") {
      if (!remote.uploadFile || !entry.content)
        throw new Error("upload_unavailable");
      await remote.uploadFile(
        {
          ...audit,
          path: entry.path,
          exactPath: "true",
          content: new Blob([
            (await storedBytes(database, entry.content)).slice().buffer,
          ]),
        },
        signal,
      );
    } else {
      let binary = "";
      const raw = entry.content
        ? await storedBytes(database, entry.content)
        : new Uint8Array();
      for (let offset = 0; offset < raw.length; offset += 8192)
        binary += String.fromCharCode(...raw.subarray(offset, offset + 8192));
      await remote.duplicateEntry(
        {
          ...audit,
          sourcePath: owner.sourcePath,
          destinationPath: entry.path,
          snapshot: [
            {
              path: "",
              kind: "symlink",
              target: entry.linkTarget ?? "",
              targetBase64: btoa(binary),
            },
          ],
        },
        signal,
      );
    }
  }
  const tree = await remote.getTree(undefined, signal);
  return gate.runExclusive(async () => {
    signal?.throwIfAborted();
    const currentPending = (await database.getAll("pendingOperations"))
      .filter(
        (operation): operation is LocalPendingOperationRecord =>
          !operation.serverRequest,
      )
      .filter(
        (operation) =>
          dependencyIds.has(operation.operationId) ||
          (
            operation.trash?.items.map((item) => item.path) ??
            operation.upload?.files?.map((file) => file.path) ?? [
              operation.path,
            ]
          ).some(touched),
      );
    const currentDrafts = (await database.getAll("drafts")).filter((draft) =>
      touched(draft.path),
    );
    const currentConflicts = (await database.getAll("conflicts")).filter(
      (conflict) => touched(conflict.path),
    );
    const currentReplicas = (await database.getAll("replica")).filter(
      (replica) => touched(replica.path),
    );
    if (
      JSON.stringify(currentPending) !== JSON.stringify(snapshot.pending) ||
      JSON.stringify(currentDrafts) !== JSON.stringify(snapshot.drafts) ||
      JSON.stringify(currentConflicts) !== JSON.stringify(snapshot.conflicts) ||
      JSON.stringify(currentReplicas) !==
        JSON.stringify(
          snapshot.replicas.filter((replica) => touched(replica.path)),
        )
    )
      throw new Error("move_recovery_changed");
    await publishTree(tree);
    for (const path of recovery.replicaPaths)
      if (metadata.get(path)?.entryType === "file") await vault.remove(path);
    const transaction = database.transaction(
      [
        "moveIntents",
        "pendingOperations",
        "drafts",
        "conflicts",
        "replica",
        "settings",
      ],
      "readwrite",
    );
    for (const operationId of recovery.moveOperationIds)
      await transaction.objectStore("moveIntents").delete(operationId);
    for (const operationId of recovery.pendingOperationIds)
      await transaction.objectStore("pendingOperations").delete(operationId);
    for (const draft of recovery.drafts)
      await transaction.objectStore("drafts").delete(draft.path);
    for (const conflict of recovery.conflicts)
      await transaction.objectStore("conflicts").delete(conflict.operationId);
    for (const path of recovery.replicaPaths)
      await transaction.objectStore("replica").delete(path);
    for (const entry of tree.entries.filter((entry) => touched(entry.path))) {
      await transaction.objectStore("replica").put({
        path: entry.path,
        entryType: entry.type,
        kind: "metadata",
        revision: entry.revision ?? "metadata",
        size: entry.size ?? 0,
        hidden: entry.hidden,
        lastAccessed: Date.now(),
        synced: true,
        onlineOnly: entry.type === "file",
        linkTarget: entry.linkTarget,
        ...(entry.linkTargetBase64
          ? {
              linkTargetBytes: Uint8Array.from(
                atob(entry.linkTargetBase64),
                (character) => character.charCodeAt(0),
              ),
            }
          : {}),
      });
    }
    for (const record of await transaction.objectStore("settings").getAll()) {
      if (
        !record.key.startsWith("mutationClaim:") ||
        typeof record.value !== "object" ||
        !("kind" in record.value)
      )
        continue;
      if (
        !touched(record.value.effectivePath) &&
        !touched(record.value.requestedPath)
      )
        continue;
      await transaction.objectStore("settings").put({
        key: `mutationClaim:${record.key.slice("mutationClaim:".length)}`,
        value: {
          ...record.value,
          moveIntentId: undefined,
          errorCode: "stale_mutation_path",
        },
      });
    }
    const epoch = await transaction
      .objectStore("settings")
      .get("mutationEpoch");
    await transaction.objectStore("settings").put({
      key: "mutationEpoch",
      value: typeof epoch?.value === "number" ? epoch.value + 1 : 1,
    });
    await transaction.done;
    return { path: destinationPath };
  });
}
