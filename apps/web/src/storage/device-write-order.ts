import type {
  LocalPendingOperationRecord,
  PendingOperationRecord,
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
  const stored = await transaction.store.get("deviceWriteOrder");
  const next = (stored?.key === "deviceWriteOrder" ? stored.value : 0) + 1;
  await transaction.store.put({ key: "deviceWriteOrder", value: next });
  await transaction.done;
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

/** The queued operations that wrote a file or folder at `path` on the device, in no order. */
export function queuedWritesAt(
  operations: readonly PendingOperationRecord[],
  path: string,
): LocalPendingOperationRecord[] {
  return operations.filter(
    (operation): operation is LocalPendingOperationRecord =>
      !operation.serverRequest &&
      !operation.upload?.request &&
      !operation.trash &&
      (operation.path === path ||
        Boolean(operation.upload?.files?.some((file) => file.path === path))),
  );
}
