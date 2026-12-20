import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportTiming } from "../../../shared/test-timing";
import { createBackup, restoreBackup } from "../src/backup";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import { openRuntimeLedger } from "../src/change/runtime-lifecycle";
import type { Ledger } from "../src/storage/ledger";

test("backs up and restores 671 files", async () => {
  const root = await mkdtemp(join(tmpdir(), "slate-backup-bulk-"));
  const vaultRoot = join(root, "vault");
  const stateRoot = join(root, "state");
  await mkdir(vaultRoot);
  (await openRuntimeLedger(vaultRoot, stateRoot)).close();
  try {
    const hashes = new Map<string, string>();
    for (let index = 0; index < 671; index++) {
      const path = `${index}.${index < 324 ? "md" : "bin"}`;
      const bytes = Buffer.alloc(index < 324 ? 7_000 : 133_000, index % 256);
      await writeFile(join(vaultRoot, path), bytes);
      hashes.set(path, createHash("sha256").update(bytes).digest("hex"));
    }
    const backup = join(root, "backup");
    const started = performance.now();
    await createBackup(
      {
        vaultRoot,
        stateRoot,
        host: "127.0.0.1",
        port: 8787,
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      },
      backup,
    );
    const backupMs = performance.now() - started;
    const restoreStarted = performance.now();
    await restoreBackup(
      backup,
      join(root, "restored-vault"),
      join(root, "restored-state"),
    );
    const restoreMs = performance.now() - restoreStarted;
    for (const [path, expected] of hashes) {
      expect(
        createHash("sha256")
          .update(await readFile(join(root, "restored-vault", path)))
          .digest("hex"),
      ).toBe(expected);
    }
    reportTiming("backup 671 files", backupMs, 10_000);
    reportTiming("restore 671 files", restoreMs, 10_000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("resumes a restore after state publication and blocks runtime startup until Vault is ready", async () => {
  const root = await mkdtemp(join(tmpdir(), "slate-backup-resume-"));
  const vaultRoot = join(root, "vault");
  const stateRoot = join(root, "state");
  const backup = join(root, "backup");
  const newVault = join(root, "restored-vault");
  const newState = join(root, "restored-state");
  let recovered: Ledger | undefined;
  try {
    await mkdir(vaultRoot);
    await writeFile(join(vaultRoot, "file.txt"), "retained content");
    (await openRuntimeLedger(vaultRoot, stateRoot)).close();
    await createBackup(
      {
        vaultRoot,
        stateRoot,
        host: "127.0.0.1",
        port: 8787,
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      },
      backup,
    );
    // A process can stop after publishing complete state but before publishing Vault.
    await cp(join(backup, "state"), newState, {
      recursive: true,
      preserveTimestamps: true,
    });
    const digest = (
      await readFile(join(backup, "manifest.sha256"), "utf8")
    ).trim();
    await writeFile(
      join(newState, ".slate-restore-pending.json"),
      JSON.stringify({ digest, vaultRoot: newVault }),
    );
    await expect(openRuntimeLedger(newVault, newState)).rejects.toThrow(
      "restore_incomplete",
    );
    await restoreBackup(backup, newVault, newState, true);
    expect(await Bun.file(join(newVault, "file.txt")).exists()).toBe(false);
    await restoreBackup(backup, newVault, newState);
    recovered = await openRuntimeLedger(newVault, newState);
    expect(recovered.health().open).toBe(true);
    expect(await readFile(join(newVault, "file.txt"), "utf8")).toBe(
      "retained content",
    );
  } finally {
    recovered?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("backs up and restores Vault bytes, SQLite settings, history, Trash and symlink entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "slate-backup-roundtrip-"));
  const vaultRoot = join(root, "vault");
  const stateRoot = join(root, "state");
  await mkdir(vaultRoot);
  const ledger = await openRuntimeLedger(vaultRoot, stateRoot);
  const config = {
    vaultRoot,
    stateRoot,
    host: "127.0.0.1",
    port: 8787,
    allowedOrigin: "http://localhost:5173",
    version: "0.1.0",
  };
  const backup = join(root, "backup");
  let restored: Ledger | undefined;
  try {
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const audit = { actor: "backup-test", client: "test" };
    const created = await coordinator.createFile({
      ...audit,
      operationId: "create",
      path: "note.md",
      content: "Original note",
    });
    await coordinator.saveText({
      ...audit,
      operationId: "save",
      path: "note.md",
      baseRevision: created.revision ?? "",
      content: "Changed note",
    });
    const bytes = Buffer.from([255, 254, 65, 0, 13, 0, 10, 0]);
    await writeFile(join(vaultRoot, "utf16.txt"), bytes);
    const trashed = await coordinator.trashEntry({
      ...audit,
      operationId: "trash",
      path: "note.md",
    });
    await symlink("../../outside.md", join(vaultRoot, "alias.md"));
    ledger.setServerSettings({
      assetDirectory: "media/assets",
      autoUpdateLinks: false,
    });
    await expect(createBackup(config, backup)).rejects.toThrow(
      "runtime_in_use",
    );
    ledger.close();
    const backupCommand = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "../src/backup-cli.ts"),
        "backup",
        "--output",
        backup,
      ],
      {
        env: {
          ...process.env,
          SLATE_VAULT_ROOT: vaultRoot,
          SLATE_STATE_ROOT: stateRoot,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await backupCommand.exited).toBe(0);
    expect(
      JSON.parse(await new Response(backupCommand.stdout).text()).status,
    ).toBe("completed");
    const newVault = join(root, "restored-vault");
    const newState = join(root, "restored-state");
    const dryRun = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "../src/backup-cli.ts"),
        "restore",
        "--input",
        backup,
        "--vault-root",
        newVault,
        "--state-root",
        newState,
        "--dry-run",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(await dryRun.exited).toBe(0);
    expect(JSON.parse(await new Response(dryRun.stdout).text())).toMatchObject({
      status: "validated",
    });
    expect(await Bun.file(join(newState, "ledger.sqlite")).exists()).toBe(
      false,
    );
    await restoreBackup(backup, newVault, newState);
    expect(await readFile(join(newVault, "utf16.txt"))).toEqual(bytes);
    expect(await readlink(join(newVault, "alias.md"))).toBe("../../outside.md");
    restored = await openRuntimeLedger(newVault, newState);
    expect(restored.getAssetDirectory()).toBe("media/assets");
    expect(restored.getAutoUpdateLinks()).toBe(false);
    expect(restored.listRevisions("note.md")).toHaveLength(2);
    const restoredCoordinator = new ChangeCoordinator({
      vaultRoot: newVault,
      stateRoot: newState,
      ledger: restored,
    });
    expect((await restoredCoordinator.listTrash()).items).toHaveLength(1);
    await restoredCoordinator.restoreTrash({
      ...audit,
      operationId: "restore",
      trashId: trashed.trashId ?? "",
      baseRevision: trashed.revision ?? "",
    });
    expect(await Bun.file(join(newVault, "note.md")).text()).toContain(
      "Changed note",
    );
    await restoredCoordinator.restoreRevision({
      ...audit,
      operationId: "history",
      path: "note.md",
      revision: created.revision ?? "",
      baseRevision: trashed.revision ?? "",
    });
    expect(await Bun.file(join(newVault, "note.md")).text()).toContain(
      "Original note",
    );
    await expect(restoreBackup(backup, newVault, newState)).rejects.toThrow(
      "restore_destination_exists",
    );
  } finally {
    restored?.close();
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects damaged backup bytes before dry-run or restore can change destinations", async () => {
  const root = await mkdtemp(join(tmpdir(), "slate-backup-corrupt-"));
  const vaultRoot = join(root, "vault");
  const stateRoot = join(root, "state");
  const backup = join(root, "backup");
  await mkdir(vaultRoot);
  const ledger = await openRuntimeLedger(vaultRoot, stateRoot);
  ledger.close();
  try {
    await writeFile(join(vaultRoot, "file.bin"), "original");
    await createBackup(
      {
        vaultRoot,
        stateRoot,
        host: "127.0.0.1",
        port: 8787,
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      },
      backup,
    );
    await writeFile(join(backup, "vault/file.bin"), "damaged");
    for (const dryRun of [true, false])
      await expect(
        restoreBackup(
          backup,
          join(root, "new-vault"),
          join(root, "new-state"),
          dryRun,
        ),
      ).rejects.toThrow("backup_checksum_mismatch");
    expect(await Bun.file(join(root, "new-state/ledger.sqlite")).exists()).toBe(
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function backupCommand(root: string) {
  return async (
    env: Record<string, string>,
    args = ["backup", "--output", join(root, "existing")],
  ) => {
    const command = Bun.spawn(
      ["bun", join(import.meta.dir, "../src/backup-cli.ts"), ...args],
      {
        env: {
          PATH: process.env.PATH ?? "",
          SLATE_VAULT_ROOT: join(root, "vault"),
          SLATE_STATE_ROOT: join(root, "state"),
          ...env,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const exitCode = await command.exited;
    return {
      exitCode,
      stdout: await new Response(command.stdout).text(),
      stderr: (await new Response(command.stderr).text()).trim(),
    };
  };
}

test("prints backup command errors in the language of the locale", async () => {
  const root = await mkdtemp(join(tmpdir(), "slate-backup-language-"));
  try {
    await mkdir(join(root, "vault"));
    await mkdir(join(root, "state"));
    await mkdir(join(root, "existing"));
    const run = backupCommand(root);
    const japanese = await run({ LANG: "ja_JP.UTF-8" });
    const english = await run({ LANG: "en_US.UTF-8" });
    const unset = await run({});
    const overridden = await run({ LANG: "ja_JP.UTF-8", LC_ALL: "C" });
    expect(japanese.stderr).toBe(
      "バックアップ先は未作成のディレクトリーを指定してください。",
    );
    expect(english.stderr).toBe(
      "Specify a backup destination that does not exist yet.",
    );
    expect(unset.stderr).toBe(english.stderr);
    expect(overridden.stderr).toBe(english.stderr);
    for (const result of [japanese, english, unset, overridden]) {
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
    }
    const syntax =
      "backup --output PATH | restore --input PATH --vault-root PATH --state-root PATH [--dry-run]";
    const missing = ["restore", "--input", join(root, "existing")];
    expect((await run({ LANG: "ja_JP.UTF-8" }, missing)).stderr).toBe(
      `使い方: ${syntax}`,
    );
    expect((await run({}, missing)).stderr).toBe(`usage: ${syntax}`);
    for (const [extra, ja, en] of [
      [
        "--bogus",
        "使えない引数です: --bogus",
        "This argument is not supported: --bogus",
      ],
      [
        "/tmp/O'Brien's\nnotes",
        "使えない引数です: /tmp/O'Brien's\nnotes",
        "This argument is not supported: /tmp/O'Brien's\nnotes",
      ],
      [
        "--vault-root",
        "値の指定が正しくありません: --vault-root",
        "The value of this option is missing or not valid: --vault-root",
      ],
    ] as const) {
      const wrong = [...missing, extra];
      expect((await run({ LANG: "ja_JP.UTF-8" }, wrong)).stderr).toBe(
        `${ja}\n使い方: ${syntax}`,
      );
      expect((await run({}, wrong)).stderr).toBe(`${en}\nusage: ${syntax}`);
    }
    const overlapping = ["backup", "--output", join(root, "vault/backup")];
    expect((await run({ LANG: "ja_JP.UTF-8" }, overlapping)).stderr).toBe(
      "Vault、状態ディレクトリー、バックアップは、互いに含まない場所を指定してください。",
    );
    expect((await run({}, overlapping)).stderr).toBe(
      "Specify separate locations for the vault, the state directory and the backup. None may contain another.",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("translates configuration errors and keeps diagnostic codes", async () => {
  const root = await mkdtemp(join(tmpdir(), "slate-backup-config-"));
  try {
    await mkdir(join(root, "vault"));
    await mkdir(join(root, "state"));
    const run = backupCommand(root);
    for (const [env, expected] of [
      [
        { SLATE_VAULT_ROOT: "relative-vault" },
        "SLATE_VAULT_ROOT には Vault の絶対パスを指定してください。",
      ],
      [
        { SLATE_STATE_ROOT: "relative-state" },
        "SLATE_STATE_ROOT には状態ディレクトリーの絶対パスを指定してください。",
      ],
      [
        { SLATE_RUN_ORIGIN: "not-a-url" },
        "SLATE_RUN_ORIGIN には Main と異なる HTTP または HTTPS のオリジンを指定してください。",
      ],
      [
        {
          SLATE_RUN_ORIGIN: "http://localhost:8789",
          SLATE_ALLOWED_ORIGIN: "bad",
        },
        "SLATE_ALLOWED_ORIGIN には有効な URL を指定してください。",
      ],
      [
        { SLATE_STATE_ROOT: join(root, "vault/state") },
        "Vault と状態ディレクトリーは、互いに含まない場所を指定してください。\nstate_root_inside_vault",
      ],
    ] as const) {
      const result = await run({ ...env, LANG: "ja_JP.UTF-8" });
      expect(result).toEqual({ exitCode: 1, stdout: "", stderr: expected });
    }
    expect(
      (await run({ SLATE_STATE_ROOT: "relative-state", LANG: "en_US.UTF-8" }))
        .stderr,
    ).toBe("SLATE_STATE_ROOT must be an absolute path");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves file paths and unknown errors in backup diagnostics", async () => {
  const root = await mkdtemp(join(tmpdir(), "slate-backup-diagnostics-"));
  try {
    await mkdir(join(root, "vault"));
    await mkdir(join(root, "state"));
    const run = backupCommand(root);
    const incomplete = join(root, "incomplete");
    await mkdir(incomplete);
    const manifest = join(incomplete, "manifest.json");
    const restore = [
      "restore",
      "--input",
      incomplete,
      "--vault-root",
      join(root, "restored-vault"),
      "--state-root",
      join(root, "restored-state"),
      "--dry-run",
    ];
    const japaneseMissing = await run({ LANG: "ja_JP.UTF-8" }, restore);
    const englishMissing = await run({ LANG: "en_US.UTF-8" }, restore);
    expect(japaneseMissing).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `ファイルまたはフォルダーが見つかりません。パスを確認してください。\nENOENT: open '${manifest}'`,
    });
    expect(englishMissing).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `ENOENT: no such file or directory, open '${manifest}'`,
    });

    const noDatabase = await run({ LANG: "ja_JP.UTF-8" }, [
      "backup",
      "--output",
      join(root, "new-backup"),
    ]);
    expect(noDatabase).toEqual({
      exitCode: 1,
      stdout: "",
      stderr:
        "データベースを開けません。状態ディレクトリーの場所と権限を確認してください。\nSQLITE_CANTOPEN",
    });

    await writeFile(manifest, "{");
    await writeFile(
      join(incomplete, "manifest.sha256"),
      createHash("sha256").update("{").digest("hex"),
    );
    const unknownJapanese = await run({ LANG: "ja_JP.UTF-8" }, restore);
    const unknownEnglish = await run({ LANG: "en_US.UTF-8" }, restore);
    expect(unknownJapanese).toEqual(unknownEnglish);
    expect(unknownJapanese.exitCode).toBe(1);
    expect(unknownJapanese.stderr).toMatch(/JSON|Unexpected/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
