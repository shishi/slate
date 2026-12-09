import type {
  LocalPendingOperationRecord,
  MoveIntentRecord,
  PendingOperationRecord,
  SettingRecord,
  SlateDatabase,
} from "./database";

/**
 * A record that changed the device's files. Queued writes and offline moves share
 * one sequence of positions for the order they did so in; a larger position
 * changed the files later. Only a record stored before positions were kept has
 * none, and it changed the files before every record that has one.
 */
export type DeviceWrite = { readonly deviceWriteOrder?: number };

/** A `DeviceWrite` as this version stores it: always with its position. */
export type PositionedDeviceWrite = { readonly deviceWriteOrder: number };

/**
 * Takes the next position in the sequence. Call it under the mutation gate, just
 * before the record's change reaches the device, so positions follow that order.
 */
export async function nextDeviceWriteOrder(
  database: SlateDatabase,
): Promise<number> {
  const transaction = database.transaction("settings", "readwrite");
  const next = await advanceDeviceWriteOrder(transaction.store);
  await transaction.done;
  return next;
}

export async function advanceDeviceWriteOrder(store: {
  get(key: string): Promise<SettingRecord | undefined>;
  put(record: SettingRecord): Promise<string>;
}): Promise<number> {
  const stored = await store.get("deviceWriteOrder");
  const next = (stored?.key === "deviceWriteOrder" ? stored.value : 0) + 1;
  await store.put({ key: "deviceWriteOrder", value: next });
  return next;
}

/**
 * The record among `writes` that changed the device last: the one with the
 * highest position, or the only one. `"unknown"` when the positions cannot say:
 * none of several records has one, or two share the highest. Clock times are no
 * substitute, since two records can share one and a clock can be set back.
 */
export function lastDeviceWrite<Write extends DeviceWrite>(
  writes: readonly Write[],
): Write | "unknown" | undefined {
  // A record without a position precedes every record that has one.
  const position = (write: Write | undefined) =>
    write?.deviceWriteOrder ?? Number.NEGATIVE_INFINITY;
  let last: Write | undefined;
  let tied = false;
  for (const write of writes) {
    if (!last || position(write) > position(last)) {
      last = write;
      tied = false;
    } else if (position(write) === position(last)) tied = true;
  }
  return tied ? "unknown" : last;
}

export function compareMoveOrder(
  left: MoveIntentRecord,
  right: MoveIntentRecord,
): number {
  return (
    (left.deviceWriteOrder ?? 0) - (right.deviceWriteOrder ?? 0) ||
    left.createdAt - right.createdAt ||
    left.operationId.localeCompare(right.operationId)
  );
}

/** Older moves have no shared sequence number but recorded which local writes they observed. */
export function writesBeforeMove(
  pending: readonly PendingOperationRecord[],
  move: MoveIntentRecord,
): LocalPendingOperationRecord[] {
  const dependencies = new Set(
    move.offline?.dependencies?.map((entry) => entry.operationId),
  );
  return pending.filter(
    (operation): operation is LocalPendingOperationRecord =>
      !operation.serverRequest &&
      !operation.upload?.request &&
      (dependencies.has(operation.operationId) ||
        (move.deviceWriteOrder !== undefined &&
          (operation.deviceWriteOrder ?? 0) < move.deviceWriteOrder)),
  );
}

type LocalWrite = LocalPendingOperationRecord | MoveIntentRecord;
export type LastDeviceWrite = LocalWrite | "unknown" | undefined;

/** Local revisions include the operation ID. Match the exact spelling, including IDs containing colons. */
function revisionOwners(writes: Iterable<LocalWrite>) {
  const owners = new Map<string, string | null>();
  for (const write of writes) {
    const paths =
      "mappings" in write
        ? (write.offline?.entries.map((entry) => entry.destinationPath) ?? [])
        : (write.upload?.files?.map((file) => file.path) ?? [write.path]);
    for (const path of paths) {
      const revisions = [
        `local-create:${write.operationId}:${encodeURIComponent(path)}`,
      ];
      if (
        "path" in write &&
        (write.createFile || write.createDirectory || write.upload) &&
        write.baseRevision.startsWith("local-")
      )
        revisions.push(write.baseRevision);
      for (const revision of revisions) {
        const key = `${path}\0${revision}`;
        const prior = owners.get(key);
        owners.set(
          key,
          prior === undefined || prior === write.operationId
            ? write.operationId
            : null,
        );
      }
    }
  }
  return (write: LocalPendingOperationRecord) => {
    const owner = owners.get(`${write.path}\0${write.baseRevision}`);
    return owner === write.operationId ? undefined : owner;
  };
}

export function indexDeviceWrites(
  operations: readonly PendingOperationRecord[],
  moves: readonly MoveIntentRecord[],
) {
  const byPath = new Map<string, LocalWrite[]>();
  const writes = new Map<string, LocalWrite>();
  function add(path: string, write: LocalWrite) {
    const group = byPath.get(path);
    if (group) group.push(write);
    else byPath.set(path, [write]);
    writes.set(write.operationId, write);
  }
  for (const write of operations) {
    if (write.serverRequest || write.upload?.request || write.trash) continue;
    add(write.path, write);
    for (const file of write.upload?.files ?? [])
      if (file.path !== write.path) add(file.path, write);
  }
  for (const move of moves)
    if (move.offline?.applied)
      for (const entry of move.offline.entries)
        add(entry.destinationPath, move);

  let ownerOfBase: ReturnType<typeof revisionOwners> | undefined;
  const predecessors = (write: LocalWrite) => {
    if ("mappings" in write)
      return (
        write.offline?.dependencies?.map(
          (dependency) => dependency.operationId,
        ) ?? []
      );
    ownerOfBase ??= revisionOwners(writes.values());
    const owner = ownerOfBase(write);
    return owner ? [owner] : [];
  };

  function lastAt(path: string): LastDeviceWrite {
    const candidates = byPath.get(path) ?? [];
    const last = lastDeviceWrite(candidates);
    if (
      last !== "unknown" ||
      candidates.some((write) => write.deviceWriteOrder !== undefined)
    )
      return last;

    // A dependency can pass through a different path when a file moves away and back.
    const earlier = new Set<string>();
    const stack = candidates.flatMap(predecessors);
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      if (earlier.has(id)) continue;
      earlier.add(id);
      const write = writes.get(id);
      if (write) stack.push(...predecessors(write));
    }
    const latest = candidates.filter(
      (write) => !earlier.has(write.operationId),
    );
    return latest.length === 1 ? latest[0] : "unknown";
  }
  return { paths: byPath.keys(), lastAt };
}

/** Keep the given order for independent writes. Apply each local base before its dependents. */
export function orderByLocalBase<T extends LocalPendingOperationRecord>(
  writes: T[],
): T[] {
  const byId = new Map(writes.map((write) => [write.operationId, write]));
  const ownerOfBase = revisionOwners(writes);
  const ordered = new Set<T>();
  for (const write of writes) {
    let current: T | undefined = write;
    const chain = new Set<T>();
    while (current && !ordered.has(current) && !chain.has(current)) {
      chain.add(current);
      const owner = ownerOfBase(current);
      current = owner ? byId.get(owner) : undefined;
    }
    for (const predecessor of [...chain].reverse()) ordered.add(predecessor);
  }
  return [...ordered];
}
