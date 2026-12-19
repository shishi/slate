import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreBackup } from "../src/backup";
import { openRuntimeLedger } from "../src/change/runtime-lifecycle";
import type { Ledger } from "../src/storage/ledger";
import { LEDGER_SCHEMA, LEDGER_SCHEMA_VERSION } from "../src/storage/schema";

for (const failure of [false, true])
  test(`backs up legacy state before ${failure ? "rolling back a failed" : "committing a"} schema migration`, async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-migration-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const databasePath = join(stateRoot, "ledger.sqlite");
    let restoredVault = `${vaultRoot}-restored`;
    let restoredState = `${stateRoot}-restored`;
    let recoveryCommand: string | undefined;
    let ledger: Ledger | undefined;
    try {
      await mkdir(vaultRoot);
      await mkdir(stateRoot);
      await writeFile(join(vaultRoot, "note.md"), "vault data");
      await mkdir(join(stateRoot, "history"));
      await writeFile(
        join(stateRoot, "history/retained.bin"),
        Buffer.from([0, 255, 1]),
      );
      const legacy = new Database(databasePath, { create: true });
      try {
        legacy.exec(LEDGER_SCHEMA.replace("  request_fingerprint TEXT,", ""));
        legacy.exec(
          "UPDATE asset_settings SET asset_directory = 'media'; DROP INDEX revisions_path_id;",
        );
        if (failure)
          legacy.exec(
            "CREATE TRIGGER fail_migration BEFORE INSERT ON asset_settings BEGIN SELECT RAISE(ABORT, 'migration_fixture_failure'); END;",
          );
      } finally {
        legacy.close(false);
      }
      if (failure) {
        const locale = process.env.LC_ALL;
        process.env.LC_ALL = "en_US.UTF-8";
        await expect(
          openRuntimeLedger(vaultRoot, stateRoot)
            .then((value) => {
              ledger = value;
            })
            .catch((error) => {
              recoveryCommand = error.message
                .split("\n")
                .find((line: string) =>
                  line.startsWith(
                    "Restore without overwriting existing data: ",
                  ),
                )
                ?.replace("Restore without overwriting existing data: ", "");
              throw error;
            }),
        ).rejects.toThrow("migration_failed");
        if (locale === undefined) delete process.env.LC_ALL;
        else process.env.LC_ALL = locale;
      } else {
        ledger = await openRuntimeLedger(vaultRoot, stateRoot);
        expect(ledger.getAssetDirectory()).toBe("media");
        ledger.close();
      }
      const backupParent = join(stateRoot, ".slate-migration-backups");
      const names = await readdir(backupParent);
      expect(names).toHaveLength(1);
      const backup = join(backupParent, names[0] ?? "");
      if (failure) {
        restoredVault = `${backup}-vault`;
        restoredState = `${backup}-state`;
      }
      const database = new Database(databasePath, { readonly: true });
      try {
        expect(
          database
            .query<{ user_version: number }, []>("PRAGMA user_version")
            .get()?.user_version,
        ).toBe(failure ? 0 : LEDGER_SCHEMA_VERSION);
        expect(
          database
            .query<{ name: string }, []>("PRAGMA table_info(operations)")
            .all()
            .some((column) => column.name === "request_fingerprint"),
        ).toBe(!failure);
        expect(
          database
            .query(
              "SELECT name FROM sqlite_master WHERE name = 'revisions_path_id'",
            )
            .get() !== null,
        ).toBe(!failure);
      } finally {
        database.close(false);
      }
      if (failure) {
        expect(recoveryCommand).toBeDefined();
        for (const command of [
          recoveryCommand ?? "",
          (recoveryCommand ?? "").replace(/ --dry-run$/, ""),
        ]) {
          const restore = Bun.spawn(["bash", "-c", command], {
            stdout: "pipe",
            stderr: "pipe",
          });
          expect(await restore.exited).toBe(0);
          expect(
            JSON.parse(await new Response(restore.stdout).text()).status,
          ).toBe(command.endsWith("--dry-run") ? "validated" : "completed");
        }
      } else await restoreBackup(backup, restoredVault, restoredState);
      expect(await readFile(join(restoredVault, "note.md"), "utf8")).toBe(
        "vault data",
      );
      expect(
        await readFile(join(restoredState, "history/retained.bin")),
      ).toEqual(Buffer.from([0, 255, 1]));
      const beforeMigration = new Database(
        join(restoredState, "ledger.sqlite"),
        { readonly: true },
      );
      try {
        expect(
          beforeMigration
            .query<{ user_version: number }, []>("PRAGMA user_version")
            .get()?.user_version,
        ).toBe(0);
        expect(
          beforeMigration
            .query<{ name: string }, []>("PRAGMA table_info(operations)")
            .all()
            .some((column) => column.name === "request_fingerprint"),
        ).toBe(false);
        expect(
          beforeMigration
            .query<{ asset_directory: string }, []>(
              "SELECT asset_directory FROM asset_settings",
            )
            .get()?.asset_directory,
        ).toBe("media");
      } finally {
        beforeMigration.close(false);
      }
      if (!failure) {
        ledger = await openRuntimeLedger(vaultRoot, stateRoot);
        ledger.close();
        expect(await readdir(backupParent)).toHaveLength(1);
      }
    } finally {
      ledger?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

test("explains a failed migration in the language of the locale", async () => {
  const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG };
  const messageFor = async (locale: string) => {
    const root = await mkdtemp(join(tmpdir(), "slate-migration-language-"));
    try {
      await mkdir(join(root, "vault"));
      await mkdir(join(root, "state"));
      const legacy = new Database(join(root, "state/ledger.sqlite"), {
        create: true,
      });
      try {
        legacy.exec(LEDGER_SCHEMA.replace("  request_fingerprint TEXT,", ""));
        legacy.exec(
          "CREATE TRIGGER fail_migration BEFORE INSERT ON asset_settings BEGIN SELECT RAISE(ABORT, 'migration_fixture_failure'); END; DROP INDEX revisions_path_id;",
        );
      } finally {
        legacy.close(false);
      }
      process.env.LC_ALL = locale;
      return await openRuntimeLedger(
        join(root, "vault"),
        join(root, "state"),
      ).then(
        () => "",
        (error: Error) => error.message,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  try {
    const japanese = await messageFor("ja_JP.UTF-8");
    const english = await messageFor("en_US.UTF-8");
    expect(japanese).toContain("migration_failed");
    expect(japanese).toContain("移行前バックアップ: ");
    expect(japanese).toContain("既存データを上書きしない復元: ");
    expect(english).toContain("migration_failed");
    expect(english).toContain("Backup before the migration: ");
    expect(english).toContain("Restore without overwriting existing data: ");
    expect(english).not.toMatch(/[\u3040-\u30ff\u3400-\u9fff]/);
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});
