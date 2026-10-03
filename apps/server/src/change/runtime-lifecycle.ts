import { Database } from "bun:sqlite";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { resolveWriteSafePath } from "../domain/path-policy";
import { Ledger } from "../storage/ledger";
import { assertStateRootOutsideVaultCanonical } from "./change-coordinator";

type RuntimeResources = {
  server?: { stop: () => Promise<void> | void };
  watcher?: { close: () => Promise<void> };
  ledger?: { close: () => void };
};

export async function acquireStateLease(
  stateRoot: string,
): Promise<() => void> {
  const path = await resolveWriteSafePath(stateRoot, ".slate-runtime.sqlite");
  const lease = new Database(path, { create: true });
  try {
    // A separate SQLite transaction covers filesystem writes as well as ledger writes.
    // SQLite releases the lock on process death; no stale PID files need removing.
    lease.exec(
      "PRAGMA journal_mode = DELETE; PRAGMA user_version = 1; BEGIN EXCLUSIVE",
    );
    return () => lease.close(false);
  } catch (error) {
    lease.close(false);
    if ((error as { code?: string }).code === "SQLITE_BUSY")
      throw new Error("runtime_in_use", { cause: error });
    throw error;
  }
}

export async function openRuntimeLedger(
  vaultRoot: string,
  stateRoot: string,
): Promise<Ledger> {
  await assertStateRootOutsideVaultCanonical(vaultRoot, stateRoot);
  await mkdir(stateRoot, { recursive: true });
  const release = await acquireStateLease(stateRoot);
  try {
    for (const marker of [
      ".slate-restore-pending.json",
      ".slate-tmp-restore-marker",
    ]) {
      try {
        await lstat(join(stateRoot, marker));
        throw new Error("restore_incomplete");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return Ledger.open(join(stateRoot, "ledger.sqlite"), release);
  } catch (error) {
    release();
    throw error;
  }
}

export function createRuntimeStop(
  resources: RuntimeResources,
): () => Promise<void> {
  let stopping: Promise<void> | undefined;
  return () => {
    stopping ??= (async () => {
      try {
        await resources.server?.stop();
      } finally {
        try {
          await resources.watcher?.close();
        } finally {
          resources.ledger?.close();
        }
      }
    })();
    return stopping;
  };
}
