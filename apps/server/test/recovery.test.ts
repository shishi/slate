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
        ledger.recordPending({
          ...item,
          kind: "move",
          baseRevision: fileRevision,
          intendedRevision: fileRevision,
          actor: "recovery-test",
          client: "test",
          observedAt,
          payload: {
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
        ledger.recordPending({
          ...item,
          kind: "trash",
          baseRevision: fileRevision,
          intendedRevision: fileRevision,
          actor: "recovery-test",
          client: "test",
          observedAt,
          payload: {
            result: result(
              item.operationId,
              "trash",
              item.sourcePath,
              fileRevision,
            ),
            trashPhase:
              item.operationId === "trash-finished"
                ? "final_owned"
                : "copy_pending",
            trashStagePath: `trash/.slate-trash-stage-${item.operationId}`,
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

  test("requires a durable owned phase before removing an ambiguous Trash source", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-trash-phase-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(stateRoot, "trash"), { recursive: true });
    await mkdir(join(vaultRoot, "durable-directory"), { recursive: true });
    await mkdir(join(stateRoot, "trash", "durable-directory"), {
      recursive: true,
    });
    await writeFile(join(vaultRoot, "ambiguous.md"), "ambiguous\n");
    await writeFile(join(stateRoot, "trash", "ambiguous.md"), "ambiguous\n");
    await writeFile(join(vaultRoot, "durable-file.md"), "durable\n");
    await writeFile(join(stateRoot, "trash", "durable-file.md"), "durable\n");
    await writeFile(join(vaultRoot, "durable-directory", "note.md"), "dir\n");
    await writeFile(
      join(stateRoot, "trash", "durable-directory", "note.md"),
      "dir\n",
    );
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const recordTrash = (
      operationId: string,
      sourcePath: string,
      trashPath: string,
      content?: string,
      durable = false,
    ) => {
      const fileRevision = content ? revision(content) : undefined;
      const result = {
        operationId,
        kind: "trash" as const,
        path: sourcePath,
        originalPath: sourcePath,
        trashId: trashPath.slice("trash/".length),
        revision: fileRevision,
        replayed: false,
        warnings: [],
      };
      ledger.recordPending({
        operationId,
        kind: "trash",
        sourcePath,
        trashPath,
        baseRevision: fileRevision,
        intendedRevision: fileRevision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: durable
          ? {
              result,
              trashPhase: "final_owned",
              trashStagePath: `trash/.slate-trash-stage-${operationId}`,
            }
          : { result },
      });
    };
    try {
      recordTrash(
        "trash-ambiguous",
        "ambiguous.md",
        "trash/ambiguous.md",
        "ambiguous\n",
      );
      recordTrash(
        "trash-durable-file",
        "durable-file.md",
        "trash/durable-file.md",
        "durable\n",
        true,
      );
      recordTrash(
        "trash-durable-directory",
        "durable-directory",
        "trash/durable-directory",
        undefined,
        true,
      );

      const report = await recoverPendingChanges(coordinator);

      expect(report.conflicts).toEqual(["trash-ambiguous"]);
      expect(report.finalized).toEqual([
        "trash-durable-file",
        "trash-durable-directory",
      ]);
      expect(await Bun.file(join(vaultRoot, "ambiguous.md")).text()).toBe(
        "ambiguous\n",
      );
      expect(await Bun.file(join(vaultRoot, "durable-file.md")).exists()).toBe(
        false,
      );
      expect(
        await Bun.file(join(vaultRoot, "durable-directory")).exists(),
      ).toBe(false);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves an unowned Trash stage and retries only a durably owned stage", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-stage-owner-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    await writeFile(join(vaultRoot, "unowned.md"), "unowned source\n");
    await writeFile(join(vaultRoot, "owned.md"), "owned source\n");
    const unownedOperationId = "trash-unowned-stage";
    const ownedOperationId = "trash-owned-stage";
    const unownedStageName = `.slate-trash-stage-${operationToken(unownedOperationId)}`;
    const ownedStageName = `.slate-trash-stage-${operationToken(ownedOperationId)}`;
    await mkdir(join(trashRoot, unownedStageName));
    await writeFile(
      join(trashRoot, unownedStageName, "sentinel.txt"),
      "belongs to another actor\n",
    );
    await writeFile(
      join(trashRoot, ownedStageName),
      "incomplete owned bytes\n",
    );
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const recordPendingTrash = (
      operationId: string,
      sourcePath: string,
      stageName: string,
      stageOwned: boolean,
    ) => {
      const content = `${stageOwned ? "owned" : "unowned"} source\n`;
      const trashId = `${operationToken(operationId)}-${sourcePath}`;
      const result = {
        operationId,
        kind: "trash" as const,
        path: sourcePath,
        originalPath: sourcePath,
        trashId,
        revision: revision(content),
        replayed: false,
        warnings: [],
      };
      ledger.recordPending({
        operationId,
        kind: "trash",
        sourcePath,
        trashPath: `trash/${trashId}`,
        baseRevision: revision(content),
        intendedRevision: revision(content),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result,
          trashPhase: "copy_pending",
          trashStagePath: `trash/${stageName}`,
          stageOwned,
        },
      });
      return { trashId };
    };
    try {
      const unowned = recordPendingTrash(
        unownedOperationId,
        "unowned.md",
        unownedStageName,
        false,
      );
      const owned = recordPendingTrash(
        ownedOperationId,
        "owned.md",
        ownedStageName,
        true,
      );

      const report = await recoverPendingChanges(coordinator);

      expect(report.conflicts).toEqual([unownedOperationId]);
      expect(report.retried).toEqual([ownedOperationId]);
      expect(
        await Bun.file(
          join(trashRoot, unownedStageName, "sentinel.txt"),
        ).text(),
      ).toBe("belongs to another actor\n");
      expect(await Bun.file(join(vaultRoot, "unowned.md")).text()).toBe(
        "unowned source\n",
      );
      expect(await Bun.file(join(trashRoot, unowned.trashId)).exists()).toBe(
        false,
      );
      expect(await Bun.file(join(trashRoot, ownedStageName)).exists()).toBe(
        false,
      );
      expect(await Bun.file(join(vaultRoot, "owned.md")).exists()).toBe(false);
      expect(await Bun.file(join(trashRoot, owned.trashId)).text()).toBe(
        "owned source\n",
      );
      expect(ledger.getOperation(ownedOperationId)?.payload).toMatchObject({
        trashPhase: "final_owned",
        stageOwned: true,
      });
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
