import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pickEnvironmentLanguage } from "../../../../shared/language";
import { loadConfig, type ServerConfig } from "../config";
import {
  resolveWriteSafePath,
  resolveWriteSafeRoot,
} from "../domain/path-policy";
import { Ledger } from "../storage/ledger";
import { RevisionStore } from "../storage/revision-store";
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
  config?: ServerConfig,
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
    await new RevisionStore(stateRoot).discardInterruptedUploads();
    const databasePath = await resolveWriteSafePath(stateRoot, "ledger.sqlite");
    let backup: string | undefined;
    if (Ledger.needsMigration(databasePath)) {
      const parent = await resolveWriteSafeRoot(
        join(stateRoot, ".slate-migration-backups"),
      );
      await mkdir(parent, { recursive: true, mode: 0o700 });
      backup = join(parent, randomUUID());
      const { createBackupWhileLocked } = await import("../backup");
      await createBackupWhileLocked(
        config ??
          loadConfig({
            ...process.env,
            SLATE_VAULT_ROOT: vaultRoot,
            SLATE_STATE_ROOT: stateRoot,
          }),
        backup,
      );
    }
    try {
      return Ledger.open(databasePath, release);
    } catch (error) {
      if (!backup) throw error;
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      const cli = process.argv[1]?.endsWith(".js")
        ? join(dirname(process.argv[1]), "backup-cli.js")
        : join(import.meta.dir, "../backup-cli.ts");
      const restoreVault = join(dirname(backup), `${basename(backup)}-vault`);
      const restoreState = join(dirname(backup), `${basename(backup)}-state`);
      const reason = error instanceof Error ? error.message : "database_error";
      const restoreCommand = `${quote(process.execPath)} ${quote(cli)} restore --input ${quote(backup)} --vault-root ${quote(restoreVault)} --state-root ${quote(restoreState)} --dry-run`;
      throw new Error(
        pickEnvironmentLanguage(process.env) === "ja"
          ? `migration_failed: ${reason}\n移行前バックアップ: ${backup}\n既存データを上書きしない復元: ${restoreCommand}\n確認後は --dry-run を外して復元し、元のバージョンで復元先を指定して起動できます。`
          : `migration_failed: ${reason}\nBackup before the migration: ${backup}\nRestore without overwriting existing data: ${restoreCommand}\nAfter checking, run it again without --dry-run to restore, then start the original version with the restored folders.`,
        { cause: error },
      );
    }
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
