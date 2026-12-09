import type {
  LocalPendingOperationRecord,
  PendingOperationRecord,
  SlateDatabase,
} from "./database";

/**
 * A record that changed the device's files. Queued writes and offline moves share
 * one sequence of positions for the order they did so in; a larger position
 * changed the files later. A record stored before positions were kept has none.
 */
export type DeviceWrite = { readonly deviceWriteOrder?: number };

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
 * The record among `writes` that changed the device last. `"unknown"` when their
 * positions cannot say: one has none, or two share the last one. Clock times are
 * no substitute, since two records can share one and a clock can be set back.
 */
export function lastDeviceWrite<Write extends DeviceWrite>(
  writes: readonly Write[],
): Write | "unknown" | undefined {
  if (writes.length < 2) return writes[0];
  let last: Write | undefined;
  let tied = false;
  for (const write of writes) {
    if (write.deviceWriteOrder === undefined) return "unknown";
    const lastOrder = last?.deviceWriteOrder ?? Number.NEGATIVE_INFINITY;
    if (write.deviceWriteOrder > lastOrder) {
      last = write;
      tied = false;
    } else if (write.deviceWriteOrder === lastOrder) tied = true;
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
