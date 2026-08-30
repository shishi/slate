import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import { recoverPendingChanges } from "../src/change/recovery";
import { Ledger } from "../src/storage/ledger";

const observedAt = "2026-08-28T01:02:03.000Z";

function revision(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function operationToken(operationId: string): string {
  return createHash("sha256").update(operationId).digest("hex").slice(0, 24);
}

async function directoryRevision(root: string): Promise<string> {
  const entries: Array<readonly [string, "directory" | "file", string?]> = [];
  async function visit(directory: string, prefix: string): Promise<void> {
    const children = await readdir(directory, { withFileTypes: true });
    children.sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      const path = prefix ? `${prefix}/${child.name}` : child.name;
      if (child.isDirectory()) {
        entries.push([path, "directory"]);
        await visit(join(directory, child.name), path);
      } else {
        entries.push([
          path,
          "file",
          revision(await Bun.file(join(directory, child.name)).text()),
        ]);
      }
    }
  }
  await visit(root, "");
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

describe("recoverPendingChanges", () => {
  test("finalizes a pending upload that reused an unchanged asset", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-upload-reuse-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "_assets"), { recursive: true });
    await mkdir(stateRoot);
    const content = "shared asset\n";
    await writeFile(join(vaultRoot, "_assets", "shared.bin"), content);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId: "pending-reused-upload",
        kind: "upload",
        sourcePath: "_assets/requested.bin",
        destinationPath: "_assets/shared.bin",
        intendedRevision: revision(content),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          uploadReused: true,
          result: {
            operationId: "pending-reused-upload",
            kind: "upload",
            path: "_assets/shared.bin",
            revision: revision(content),
            replayed: false,
            warnings: ["asset_reused"],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: ["pending-reused-upload"],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(ledger.getOperation("pending-reused-upload")?.state).toBe(
        "completed",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("conflicts recovery paths with Vault or Trash symlink ancestors", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-symlink-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const outsideVault = join(root, "outside-vault");
    const outsideTrash = join(root, "outside-trash");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    await mkdir(outsideVault);
    await mkdir(outsideTrash);
    await symlink(outsideVault, join(vaultRoot, "escape"), "dir");
    await symlink(outsideTrash, join(stateRoot, "trash"), "dir");
    await writeFile(join(outsideVault, ".slate-tmp-escape"), "outside temp\n");
    await writeFile(join(vaultRoot, "trash-source.md"), "keep in vault\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId: "symlinked-atomic",
        kind: "create_file",
        sourcePath: "escape/result.md",
        destinationPath: "escape/result.md",
        tempPath: "escape/.slate-tmp-escape",
        intendedRevision: revision("outside temp\n"),
        actor: "recovery-test",
        client: "test",
        observedAt,
      });
      ledger.recordPending({
        operationId: "symlinked-trash",
        kind: "trash",
        sourcePath: "trash-source.md",
        trashPath: "trash/result.md",
        baseRevision: revision("keep in vault\n"),
        intendedRevision: revision("keep in vault\n"),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          trashPhase: "copy_pending",
          trashStagePath: "trash/.slate-trash-stage-symlinked-trash",
        },
      });

      const report = await recoverPendingChanges(coordinator);

      expect(report.conflicts).toEqual(["symlinked-atomic", "symlinked-trash"]);
      expect(await readdir(outsideVault)).toEqual([".slate-tmp-escape"]);
      expect(await readdir(outsideTrash)).toEqual([]);
      expect(await Bun.file(join(vaultRoot, "trash-source.md")).text()).toBe(
        "keep in vault\n",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("conflicts a missing save destination but retries create, upload, and duplicate temps", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-missing-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const cases = [
      { operationId: "missing-save", kind: "save" as const },
      { operationId: "missing-create", kind: "create_file" as const },
      { operationId: "missing-upload", kind: "upload" as const },
      { operationId: "missing-duplicate", kind: "duplicate" as const },
    ];
    try {
      for (const item of cases) {
        const content = `${item.operationId}\n`;
        const destinationPath = `${item.operationId}.md`;
        const tempPath = `.slate-tmp-${item.operationId}`;
        await writeFile(join(vaultRoot, tempPath), content);
        ledger.recordPending({
          operationId: item.operationId,
          kind: item.kind,
          sourcePath: destinationPath,
          destinationPath,
          tempPath,
          baseRevision:
            item.kind === "save" ? revision("deleted base\n") : undefined,
          intendedRevision: revision(content),
          actor: "recovery-test",
          client: "test",
          observedAt,
          payload: {
            result: {
              operationId: item.operationId,
              kind: item.kind,
              path: destinationPath,
              revision: revision(content),
              replayed: false,
              warnings: [],
            },
          },
        });
      }

      const report = await recoverPendingChanges(coordinator);

      expect(report.conflicts).toEqual(["missing-save"]);
      expect(report.retried).toEqual([
        "missing-create",
        "missing-upload",
        "missing-duplicate",
      ]);
      expect(await Bun.file(join(vaultRoot, "missing-save.md")).exists()).toBe(
        false,
      );
      expect(
        await Bun.file(join(vaultRoot, ".slate-tmp-missing-save")).text(),
      ).toBe("missing-save\n");
      expect(await Bun.file(join(vaultRoot, "missing-create.md")).text()).toBe(
        "missing-create\n",
      );
      expect(await Bun.file(join(vaultRoot, "missing-upload.md")).text()).toBe(
        "missing-upload\n",
      );
      expect(
        await Bun.file(join(vaultRoot, "missing-duplicate.md")).text(),
      ).toBe("missing-duplicate\n");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reconciles every pending atomic-write state without data loss", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({
      vaultRoot,
      stateRoot,
      ledger,
    });
    const cases = [
      {
        operationId: "temp-only",
        kind: "create_file",
        path: "temp-only.md",
        base: undefined,
        destination: undefined,
        temp: "intended temp-only",
      },
      {
        operationId: "already-intended",
        kind: "save",
        path: "already-intended.md",
        base: "base intended",
        destination: "intended already",
        temp: "intended already",
      },
      {
        operationId: "still-base",
        kind: "save",
        path: "still-base.md",
        base: "base unchanged",
        destination: "base unchanged",
        temp: undefined,
      },
      {
        operationId: "unrelated",
        kind: "save",
        path: "unrelated.md",
        base: "base unrelated",
        destination: "external edit",
        temp: "intended unrelated",
      },
    ] as const;

    try {
      for (const item of cases) {
        const intended = item.temp ?? `intended ${item.operationId}`;
        const tempPath = `.slate-tmp-${item.operationId}`;
        if (item.destination !== undefined) {
          await writeFile(join(vaultRoot, item.path), item.destination);
        }
        if (item.temp !== undefined) {
          await writeFile(join(vaultRoot, tempPath), item.temp);
        }
        const result = {
          operationId: item.operationId,
          kind: item.kind,
          path: item.path,
          revision: revision(intended),
          content: intended,
          replayed: false,
          warnings: [],
        };
        ledger.recordPending({
          operationId: item.operationId,
          kind: item.kind,
          sourcePath: item.path,
          destinationPath: item.path,
          tempPath,
          baseRevision:
            item.base === undefined ? undefined : revision(item.base),
          intendedRevision: revision(intended),
          actor: "recovery-test",
          client: "test",
          observedAt,
          payload: { result },
        });
      }

      const report = await recoverPendingChanges(coordinator);

      expect(report).toEqual({
        finalized: ["already-intended"],
        retried: ["temp-only"],
        rolledBack: ["still-base"],
        conflicts: ["unrelated"],
      });
      expect(await Bun.file(join(vaultRoot, "temp-only.md")).text()).toBe(
        "intended temp-only",
      );
      expect(
        await Bun.file(join(vaultRoot, "already-intended.md")).text(),
      ).toBe("intended already");
      expect(await Bun.file(join(vaultRoot, "still-base.md")).text()).toBe(
        "base unchanged",
      );
      expect(await Bun.file(join(vaultRoot, "unrelated.md")).text()).toBe(
        "external edit",
      );
      expect(
        await Bun.file(join(vaultRoot, ".slate-tmp-unrelated")).text(),
      ).toBe("intended unrelated");
      expect(ledger.completedResult("temp-only")).toMatchObject({
        content: "intended temp-only",
        revision: revision("intended temp-only"),
        updatedAt: (
          await stat(join(vaultRoot, "temp-only.md"))
        ).mtime.toISOString(),
      });
      expect(ledger.completedResult("already-intended")).toMatchObject({
        updatedAt: (
          await stat(join(vaultRoot, "already-intended.md"))
        ).mtime.toISOString(),
      });
      expect(ledger.getOperation("still-base")?.state).toBe("rolled_back");
      expect(ledger.getOperation("unrelated")?.state).toBe("conflict");

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finalizes or retries interrupted directory, move, and trash operations", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-ops-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "created"), { recursive: true });
    await mkdir(join(stateRoot, "trash"), { recursive: true });
    await writeFile(join(vaultRoot, "move-source.md"), "move retry");
    await writeFile(join(vaultRoot, "move-finished.md"), "move finished");
    await writeFile(join(vaultRoot, "trash-source.md"), "trash retry");
    await writeFile(
      join(stateRoot, "trash", "trash-finished.md"),
      "trash finished",
    );
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const result = (
      operationId: string,
      kind: "create_directory" | "move" | "trash",
      path: string,
      fileRevision?: string,
    ) => ({
      operationId,
      kind,
      path,
      revision: fileRevision,
      replayed: false,
      warnings: [],
    });
    try {
      ledger.recordPending({
        operationId: "mkdir-finished",
        kind: "create_directory",
        destinationPath: "created",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: result("mkdir-finished", "create_directory", "created"),
        },
      });
      for (const item of [
        {
          operationId: "move-retry",
          sourcePath: "move-source.md",
          destinationPath: "move-destination.md",
          content: "move retry",
        },
        {
          operationId: "move-finished",
          sourcePath: "move-gone.md",
          destinationPath: "move-finished.md",
          content: "move finished",
        },
      ]) {
        const fileRevision = revision(item.content);
        const identity = await stat(
          join(
            vaultRoot,
            item.operationId === "move-retry"
              ? item.sourcePath
              : item.destinationPath,
          ),
        );
        ledger.recordPending({
          ...item,
          kind: "move",
          baseRevision: fileRevision,
          intendedRevision: fileRevision,
          actor: "recovery-test",
          client: "test",
          observedAt,
          payload: {
            sourceIdentity: { dev: identity.dev, ino: identity.ino },
            result: result(
              item.operationId,
              "move",
              item.destinationPath,
              fileRevision,
            ),
          },
        });
      }
      for (const item of [
        {
          operationId: "trash-retry",
          sourcePath: "trash-source.md",
          trashPath: "trash/trash-retry.md",
          content: "trash retry",
        },
        {
          operationId: "trash-finished",
          sourcePath: "trash-gone.md",
          trashPath: "trash/trash-finished.md",
          content: "trash finished",
        },
      ]) {
        const fileRevision = revision(item.content);
        const identity = await stat(
          item.operationId === "trash-retry"
            ? join(vaultRoot, item.sourcePath)
            : join(stateRoot, item.trashPath),
        );
        ledger.recordPending({
          ...item,
          kind: "trash",
          baseRevision: fileRevision,
          intendedRevision: fileRevision,
          actor: "recovery-test",
          client: "test",
          observedAt,
          payload: {
            sourceIdentity: { dev: identity.dev, ino: identity.ino },
            result: result(
              item.operationId,
              "trash",
              item.sourcePath,
              fileRevision,
            ),
            trashPhase: "move_pending",
          },
        });
      }

      const report = await recoverPendingChanges(coordinator);

      expect(report.finalized).toEqual(
        expect.arrayContaining([
          "mkdir-finished",
          "move-finished",
          "trash-finished",
        ]),
      );
      expect(report.retried).toEqual(
        expect.arrayContaining(["move-retry", "trash-retry"]),
      );
      expect(await Bun.file(join(vaultRoot, "move-source.md")).exists()).toBe(
        false,
      );
      expect(
        await Bun.file(join(vaultRoot, "move-destination.md")).text(),
      ).toBe("move retry");
      expect(await Bun.file(join(vaultRoot, "trash-source.md")).exists()).toBe(
        false,
      );
      expect(
        await Bun.file(join(stateRoot, "trash", "trash-retry.md")).text(),
      ).toBe("trash retry");
      for (const operationId of [
        "mkdir-finished",
        "move-retry",
        "move-finished",
        "trash-retry",
        "trash-finished",
      ]) {
        expect(ledger.getOperation(operationId)?.state).toBe("completed");
      }
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finalizes only complete directory duplicates and rolls back unclaimed paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-duplicate-dir-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      const finishedPath = join(vaultRoot, "finished copy");
      await mkdir(finishedPath);
      await writeFile(join(finishedPath, "note.md"), "finished\n");
      ledger.recordPending({
        operationId: "duplicate-directory-finished",
        kind: "duplicate",
        sourcePath: "source",
        destinationPath: "finished copy",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          duplicateDirectory: true,
          duplicatePhase: "final_ready",
          destinationOwned: true,
          duplicateTreeRevision: await directoryRevision(finishedPath),
          result: {
            operationId: "duplicate-directory-finished",
            kind: "duplicate",
            path: "finished copy",
            replayed: false,
            warnings: [],
          },
        },
      });

      ledger.recordPending({
        operationId: "duplicate-directory-unclaimed",
        kind: "duplicate",
        sourcePath: "source",
        destinationPath: "unclaimed copy",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          duplicateDirectory: true,
          duplicatePhase: "copy_pending",
          destinationOwned: false,
          result: {
            operationId: "duplicate-directory-unclaimed",
            kind: "duplicate",
            path: "unclaimed copy",
            replayed: false,
            warnings: [],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: ["duplicate-directory-finished"],
        retried: [],
        rolledBack: ["duplicate-directory-unclaimed"],
        conflicts: [],
      });
      expect(await Bun.file(join(finishedPath, "note.md")).text()).toBe(
        "finished\n",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not delete external changes from a partial directory duplicate", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-duplicate-conflict-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const destinationPath = join(vaultRoot, "source copy");
    await mkdir(destinationPath);
    await writeFile(join(destinationPath, "external.md"), "external\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId: "duplicate-directory-external-conflict",
        kind: "duplicate",
        sourcePath: "source",
        destinationPath: "source copy",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          duplicateDirectory: true,
          duplicatePhase: "final_copy",
          destinationOwned: true,
          result: {
            operationId: "duplicate-directory-external-conflict",
            kind: "duplicate",
            path: "source copy",
            replayed: false,
            warnings: [],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: ["duplicate-directory-external-conflict"],
      });
      expect(await Bun.file(join(destinationPath, "external.md")).text()).toBe(
        "external\n",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves data from the retired Trash copy-stage protocol", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-legacy-trash-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    await writeFile(join(vaultRoot, "source.md"), "source\n");
    await writeFile(join(trashRoot, "destination.md"), "destination\n");
    const operationId = "trash-legacy-stage";
    const stageName = `.slate-trash-stage-${operationToken(operationId)}`;
    await mkdir(join(trashRoot, stageName));
    await writeFile(
      join(trashRoot, stageName, "sentinel.txt"),
      "belongs to another actor\n",
    );
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "trash",
        sourcePath: "source.md",
        trashPath: "trash/destination.md",
        baseRevision: revision("source\n"),
        intendedRevision: revision("source\n"),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          trashPhase: "copy_pending",
          trashStagePath: `trash/${stageName}`,
          stageOwned: true,
        },
      });

      const report = await recoverPendingChanges(coordinator);

      expect(report.conflicts).toEqual([operationId]);
      expect(
        await Bun.file(join(trashRoot, stageName, "sentinel.txt")).text(),
      ).toBe("belongs to another actor\n");
      expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
        "source\n",
      );
      expect(await Bun.file(join(trashRoot, "destination.md")).text()).toBe(
        "destination\n",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finalizes a verified copied Trash entry and removes its tombstone", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-copied-trash-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    const operationId = "trash-source-staged";
    const content = "copied safely\n";
    const copiedRevision = revision(content);
    const tombstoneName = `.slate-tmp-trash-${operationToken(operationId)}`;
    const tombstonePath = join(vaultRoot, tombstoneName);
    await writeFile(tombstonePath, content);
    await writeFile(join(trashRoot, "copied.md"), content);
    const identity = await stat(tombstonePath);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "trash",
        sourcePath: "source.md",
        trashPath: "trash/copied.md",
        baseRevision: copiedRevision,
        intendedRevision: copiedRevision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          copiedRevision,
          destinationOwned: true,
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          tombstonePath: tombstoneName,
          trashPhase: "source_staged",
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [operationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(tombstonePath).exists()).toBe(false);
      expect(await Bun.file(join(trashRoot, "copied.md")).text()).toBe(content);
      expect(ledger.getOperation(operationId)).toMatchObject({
        state: "completed",
        payload: { trashPhase: "source_removed" },
      });
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("recovers copied Trash after the source moved before its phase was recorded", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-ready-trash-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    const operationId = "trash-copy-ready-moved";
    const content = "ready copy\n";
    const copiedRevision = revision(content);
    const tombstoneName = `.slate-tmp-trash-${operationToken(operationId)}`;
    const tombstonePath = join(vaultRoot, tombstoneName);
    await writeFile(tombstonePath, content);
    await writeFile(join(trashRoot, "copied.md"), content);
    const identity = await stat(tombstonePath);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "trash",
        sourcePath: "source.md",
        trashPath: "trash/copied.md",
        baseRevision: copiedRevision,
        intendedRevision: copiedRevision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          copiedRevision,
          destinationOwned: true,
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          tombstonePath: tombstoneName,
          trashPhase: "copy_ready",
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [operationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(tombstonePath).exists()).toBe(false);
      expect(ledger.getOperation(operationId)).toMatchObject({
        state: "completed",
        payload: { trashPhase: "source_removed" },
      });
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("retries the source move for a copied Trash entry still in copy-ready", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-ready-source-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    const operationId = "trash-copy-ready-source";
    const content = "ready source\n";
    const copiedRevision = revision(content);
    const sourcePath = join(vaultRoot, "source.md");
    const tombstoneName = `.slate-tmp-trash-${operationToken(operationId)}`;
    await writeFile(sourcePath, content);
    await writeFile(join(trashRoot, "copied.md"), content);
    const identity = await stat(sourcePath);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "trash",
        sourcePath: "source.md",
        trashPath: "trash/copied.md",
        baseRevision: copiedRevision,
        intendedRevision: copiedRevision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          copiedRevision,
          destinationOwned: true,
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          tombstonePath: tombstoneName,
          trashPhase: "copy_ready",
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [operationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(sourcePath).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, tombstoneName)).exists()).toBe(
        false,
      );
      expect(ledger.getOperation(operationId)).toMatchObject({
        state: "completed",
        payload: { trashPhase: "source_removed" },
      });
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("restores a changed copied Trash tombstone to its missing source path", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-changed-trash-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    const operationId = "trash-copy-ready-changed";
    const copiedContent = "copied\n";
    const changedContent = "changed after copy\n";
    const copiedRevision = revision(copiedContent);
    const tombstoneName = `.slate-tmp-trash-${operationToken(operationId)}`;
    const tombstonePath = join(vaultRoot, tombstoneName);
    await writeFile(tombstonePath, changedContent);
    await writeFile(join(trashRoot, "copied.md"), copiedContent);
    const identity = await stat(tombstonePath);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "trash",
        sourcePath: "source.md",
        trashPath: "trash/copied.md",
        baseRevision: copiedRevision,
        intendedRevision: copiedRevision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          copiedRevision,
          destinationOwned: true,
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          tombstonePath: tombstoneName,
          trashPhase: "copy_ready",
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [operationId],
      });
      expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
        changedContent,
      );
      expect(await Bun.file(tombstonePath).exists()).toBe(false);
      expect(await Bun.file(join(trashRoot, "copied.md")).text()).toBe(
        copiedContent,
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("restores a changed staged Trash tombstone to its missing source path", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-changed-staged-trash-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    const operationId = "trash-source-staged-changed";
    const copiedContent = "copied\n";
    const changedContent = "changed after staging\n";
    const copiedRevision = revision(copiedContent);
    const tombstoneName = `.slate-tmp-trash-${operationToken(operationId)}`;
    const tombstonePath = join(vaultRoot, tombstoneName);
    await writeFile(tombstonePath, changedContent);
    await writeFile(join(trashRoot, "copied.md"), copiedContent);
    const identity = await stat(tombstonePath);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "trash",
        sourcePath: "source.md",
        trashPath: "trash/copied.md",
        baseRevision: copiedRevision,
        intendedRevision: copiedRevision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          copiedRevision,
          destinationOwned: true,
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          tombstonePath: tombstoneName,
          trashPhase: "source_staged",
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [operationId],
      });
      expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
        changedContent,
      );
      expect(await Bun.file(tombstonePath).exists()).toBe(false);
      expect(await Bun.file(join(trashRoot, "copied.md")).text()).toBe(
        copiedContent,
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves a replacement source while finalizing its copied Trash predecessor", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-replaced-source-trash-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    const operationId = "trash-copy-ready-replacement";
    const copiedContent = "copied predecessor\n";
    const copiedRevision = revision(copiedContent);
    const tombstoneName = `.slate-tmp-trash-${operationToken(operationId)}`;
    const tombstonePath = join(vaultRoot, tombstoneName);
    await writeFile(tombstonePath, copiedContent);
    const identity = await stat(tombstonePath);
    await writeFile(join(vaultRoot, "source.md"), "external replacement\n");
    await writeFile(join(trashRoot, "copied.md"), copiedContent);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "trash",
        sourcePath: "source.md",
        trashPath: "trash/copied.md",
        baseRevision: copiedRevision,
        intendedRevision: copiedRevision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          copiedRevision,
          destinationOwned: true,
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          tombstonePath: tombstoneName,
          trashPhase: "copy_ready",
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [operationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "source.md")).text()).toBe(
        "external replacement\n",
      );
      expect(await Bun.file(tombstonePath).exists()).toBe(false);
      expect(await Bun.file(join(trashRoot, "copied.md")).text()).toBe(
        copiedContent,
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("resumes a partially removed copied Trash directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-purge-trash-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    await mkdir(join(vaultRoot, ".slate-tmp-trash-partial"), {
      recursive: true,
    });
    await mkdir(join(trashRoot, "copied"), { recursive: true });
    await writeFile(join(trashRoot, "copied", "kept.md"), "kept\n");
    const tombstonePath = join(vaultRoot, ".slate-tmp-trash-partial");
    const identity = await stat(tombstonePath);
    const copiedRevision = await directoryRevision(join(trashRoot, "copied"));
    const operationId = "trash-purge-partial";
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "trash",
        sourcePath: "source",
        trashPath: "trash/copied",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          copiedRevision,
          destinationOwned: true,
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          tombstonePath: ".slate-tmp-trash-partial",
          trashPhase: "purge_in_progress",
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [operationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(tombstonePath).exists()).toBe(false);
      expect(await Bun.file(join(trashRoot, "copied", "kept.md")).text()).toBe(
        "kept\n",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves a copied Trash tombstone replaced by an external writer", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-replaced-trash-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    const operationId = "trash-tombstone-replaced";
    const content = "copied safely\n";
    const copiedRevision = revision(content);
    const tombstoneName = `.slate-tmp-trash-${operationToken(operationId)}`;
    const tombstonePath = join(vaultRoot, tombstoneName);
    await writeFile(tombstonePath, content);
    const identity = await stat(tombstonePath);
    await rm(tombstonePath);
    await writeFile(tombstonePath, "external replacement\n");
    await writeFile(join(trashRoot, "copied.md"), content);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "trash",
        sourcePath: "source.md",
        trashPath: "trash/copied.md",
        baseRevision: copiedRevision,
        intendedRevision: copiedRevision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          copiedRevision,
          destinationOwned: true,
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          tombstonePath: tombstoneName,
          trashPhase: "source_staged",
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [operationId],
      });
      expect(await Bun.file(tombstonePath).text()).toBe(
        "external replacement\n",
      );
      expect(await Bun.file(join(trashRoot, "copied.md")).text()).toBe(content);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
