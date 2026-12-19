import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trashDirectoryRevision } from "../src/change/atomic-file";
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
  test("finalizes a file-operation Undo after its inverse Trash completed", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-operation-undo-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      const created = await coordinator.createFile({
        operationId: "created-before-interrupted-undo",
        path: "created.md",
        content: "created\n",
        actor: "recovery-test",
        client: "test",
      });
      const inverse = await coordinator.trashEntry({
        operationId: "interrupted-operation-undo:inverse",
        path: "created.md",
        baseRevision: created.revision,
        actor: "recovery-test",
        client: "test",
      });
      const result = {
        operationId: "interrupted-operation-undo",
        kind: "undo",
        path: "created.md",
        undoneOperationId: "created-before-interrupted-undo",
        replayed: false,
        warnings: [],
      };
      ledger.recordPending({
        operationId: "interrupted-operation-undo",
        kind: "undo",
        sourcePath: "created.md",
        baseRevision: created.revision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          operationUndo: {
            version: 1,
            phase: "inverse_pending",
            targetOperationId: "created-before-interrupted-undo",
            inverseOperationId: "interrupted-operation-undo:inverse",
            inverseKind: "trash",
            result,
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: ["interrupted-operation-undo"],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(
        ledger.completedResult("interrupted-operation-undo"),
      ).toMatchObject({
        ...result,
        trashId: inverse.trashId,
        originalPath: "created.md",
        revision: created.revision,
      });
      expect(await Bun.file(join(vaultRoot, "created.md")).exists()).toBe(
        false,
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("starts a missing inverse operation for an interrupted file-operation Undo", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-missing-inverse-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      const created = await coordinator.createFile({
        operationId: "created-before-missing-inverse",
        path: "created.md",
        content: "created\n",
        actor: "recovery-test",
        client: "test",
      });
      const result = {
        operationId: "undo-with-missing-inverse",
        kind: "undo",
        path: "created.md",
        undoneOperationId: "created-before-missing-inverse",
        replayed: false,
        warnings: [],
      };
      ledger.recordPending({
        operationId: "undo-with-missing-inverse",
        kind: "undo",
        sourcePath: "created.md",
        baseRevision: created.revision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          operationUndo: {
            version: 1,
            phase: "inverse_pending",
            targetOperationId: "created-before-missing-inverse",
            inverseOperationId: "undo-with-missing-inverse:inverse",
            inverseKind: "trash",
            result,
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: ["undo-with-missing-inverse"],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(
        ledger.getOperation("undo-with-missing-inverse:inverse"),
      ).toMatchObject({
        state: "completed",
        payload: {
          batchParentOperationId: "undo-with-missing-inverse",
        },
      });
      expect(await Bun.file(join(vaultRoot, "created.md")).exists()).toBe(
        false,
      );
      expect((await coordinator.listTrash()).items).toHaveLength(1);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("starts a missing inverse Restore for an interrupted Trash Undo", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-trash-undo-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "trashed.txt"), "trashed\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      const trashed = await coordinator.trashEntry({
        operationId: "trash-before-interrupted-undo",
        path: "trashed.txt",
        baseRevision: revision("trashed\n"),
        actor: "recovery-test",
        client: "test",
      });
      const result = {
        operationId: "interrupted-trash-undo",
        kind: "undo",
        path: "trashed.txt",
        destinationPath: "trashed.txt",
        undoneOperationId: "trash-before-interrupted-undo",
        replayed: false,
        warnings: [],
      };
      ledger.recordPending({
        operationId: "interrupted-trash-undo",
        kind: "undo",
        sourcePath: `trash/${trashed.trashId}`,
        destinationPath: "trashed.txt",
        baseRevision: trashed.revision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          operationUndo: {
            version: 1,
            phase: "inverse_pending",
            targetOperationId: "trash-before-interrupted-undo",
            inverseOperationId: "interrupted-trash-undo:inverse",
            inverseKind: "restore",
            result,
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: ["interrupted-trash-undo"],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(
        ledger.getOperation("interrupted-trash-undo:inverse"),
      ).toMatchObject({
        state: "completed",
        payload: {
          batchParentOperationId: "interrupted-trash-undo",
        },
      });
      expect(await Bun.file(join(vaultRoot, "trashed.txt")).text()).toBe(
        "trashed\n",
      );
      expect((await coordinator.listTrash()).items).toEqual([]);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("restores completed children of an interrupted batch Trash", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-batch-trash-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const items = [
      { path: "a.md", baseRevision: revision("a\n") },
      { path: "b.md", baseRevision: revision("b\n") },
    ];
    try {
      const child = await coordinator.trashEntry({
        operationId: "interrupted-batch-trash:trash:0",
        path: "a.md",
        baseRevision: revision("a\n"),
        actor: "recovery-test",
        client: "test",
      });
      ledger.recordPending({
        operationId: "interrupted-batch-trash",
        kind: "batch_trash",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: "interrupted-batch-trash",
            kind: "batch_trash",
            path: "a.md",
            replayed: false,
            warnings: [],
            trashedEntries: [],
          },
          batchTrash: {
            version: 1,
            phase: "trash_pending",
            items,
            childOperationIds: [
              "interrupted-batch-trash:trash:0",
              "interrupted-batch-trash:trash:1",
            ],
            restoreOperationIds: [
              "interrupted-batch-trash:rollback:0",
              "interrupted-batch-trash:rollback:1",
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: ["interrupted-batch-trash"],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe("a\n");
      expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe("b\n");
      expect(
        await Bun.file(join(stateRoot, "trash", child.trashId ?? "")).exists(),
      ).toBe(false);
      expect(ledger.getOperation("interrupted-batch-trash")?.state).toBe(
        "rolled_back",
      );
      expect(
        ledger.getOperation("interrupted-batch-trash:rollback:0")?.state,
      ).toBe("completed");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finalizes an interrupted batch Trash after every child completed", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-completed-batch-trash-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const items = [{ path: "a.md" }, { path: "b.md" }];
    try {
      for (const [index, item] of items.entries()) {
        await coordinator.trashEntry({
          operationId: `completed-batch-trash:trash:${index}`,
          path: item.path,
          actor: "recovery-test",
          client: "test",
        });
      }
      ledger.recordPending({
        operationId: "completed-batch-trash",
        kind: "batch_trash",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: "completed-batch-trash",
            kind: "batch_trash",
            path: "a.md",
            replayed: false,
            warnings: [],
            trashedEntries: [],
          },
          batchTrash: {
            version: 1,
            phase: "trash_pending",
            items,
            childOperationIds: [
              "completed-batch-trash:trash:0",
              "completed-batch-trash:trash:1",
            ],
            restoreOperationIds: [
              "completed-batch-trash:rollback:0",
              "completed-batch-trash:rollback:1",
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: ["completed-batch-trash"],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(
        ledger.getOperation("completed-batch-trash")?.result,
      ).toMatchObject({
        trashedEntries: [{ originalPath: "a.md" }, { originalPath: "b.md" }],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "b.md")).exists()).toBe(false);
      expect((await coordinator.listTrash()).items).toHaveLength(2);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("marks interrupted batch Trash as conflicted when compensation cannot restore", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-conflict-batch-trash-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      const child = await coordinator.trashEntry({
        operationId: "conflicted-batch-trash:trash:0",
        path: "a.md",
        actor: "recovery-test",
        client: "test",
      });
      await writeFile(join(vaultRoot, "a.md"), "external\n");
      ledger.recordPending({
        operationId: "conflicted-batch-trash",
        kind: "batch_trash",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: "conflicted-batch-trash",
            kind: "batch_trash",
            path: "a.md",
            replayed: false,
            warnings: [],
            trashedEntries: [],
          },
          batchTrash: {
            version: 1,
            phase: "trash_pending",
            items: [{ path: "a.md" }, { path: "b.md" }],
            childOperationIds: [
              "conflicted-batch-trash:trash:0",
              "conflicted-batch-trash:trash:1",
            ],
            restoreOperationIds: [
              "conflicted-batch-trash:rollback:0",
              "conflicted-batch-trash:rollback:1",
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: ["conflicted-batch-trash"],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe("external\n");
      expect(
        await Bun.file(join(stateRoot, "trash", child.trashId ?? "")).text(),
      ).toBe("a\n");
      expect(ledger.getOperation("conflicted-batch-trash")?.state).toBe(
        "conflict",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rolls back the batch when a conflicted child made no Trash change", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-safe-child-conflict-batch-trash-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const parentOperationId = "safe-child-conflict-batch-trash";
    const secondChildOperationId = `${parentOperationId}:trash:1`;
    try {
      await coordinator.trashEntry({
        operationId: `${parentOperationId}:trash:0`,
        path: "a.md",
        actor: "recovery-test",
        client: "test",
      });
      const secondIdentity = await stat(join(vaultRoot, "b.md"));
      const secondTrashId = `${operationToken(secondChildOperationId)}-b.md`;
      ledger.recordPending({
        operationId: secondChildOperationId,
        kind: "trash",
        sourcePath: "b.md",
        trashPath: `trash/${secondTrashId}`,
        baseRevision: revision("b\n"),
        intendedRevision: revision("b\n"),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: secondChildOperationId,
            kind: "trash",
            path: "b.md",
            originalPath: "b.md",
            trashId: secondTrashId,
            revision: revision("b\n"),
            replayed: false,
            warnings: [],
          },
          trashPhase: "move_pending",
          sourceIdentity: {
            dev: secondIdentity.dev,
            ino: secondIdentity.ino,
          },
          batchParentOperationId: parentOperationId,
        },
      });
      await writeFile(join(vaultRoot, "b.md"), "external\n");
      ledger.recordPending({
        operationId: parentOperationId,
        kind: "batch_trash",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: parentOperationId,
            kind: "batch_trash",
            path: "a.md",
            replayed: false,
            warnings: [],
            trashedEntries: [],
          },
          batchTrash: {
            version: 1,
            phase: "trash_pending",
            items: [
              { path: "a.md", baseRevision: revision("a\n") },
              { path: "b.md", baseRevision: revision("b\n") },
            ],
            childOperationIds: [
              `${parentOperationId}:trash:0`,
              secondChildOperationId,
            ],
            restoreOperationIds: [
              `${parentOperationId}:rollback:0`,
              `${parentOperationId}:rollback:1`,
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [parentOperationId],
        conflicts: [secondChildOperationId],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe("a\n");
      expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe("external\n");
      expect((await coordinator.listTrash()).items).toEqual([]);
      expect(ledger.getOperation(parentOperationId)?.state).toBe("rolled_back");
      expect(ledger.getOperation(secondChildOperationId)?.state).toBe(
        "conflict",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("resumes batch compensation after a child restore completed", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-restored-batch-trash-child-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const parentOperationId = "restored-child-batch-trash";
    try {
      const first = await coordinator.trashEntry({
        operationId: `${parentOperationId}:trash:0`,
        path: "a.md",
        actor: "recovery-test",
        client: "test",
      });
      const second = await coordinator.trashEntry({
        operationId: `${parentOperationId}:trash:1`,
        path: "b.md",
        actor: "recovery-test",
        client: "test",
      });
      await coordinator.restoreTrash({
        operationId: `${parentOperationId}:rollback:1`,
        trashId: second.trashId ?? "",
        baseRevision: second.revision ?? "",
        destinationPath: "b.md",
        actor: "recovery-test",
        client: "test",
      });
      ledger.recordPending({
        operationId: parentOperationId,
        kind: "batch_trash",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: parentOperationId,
            kind: "batch_trash",
            path: "a.md",
            replayed: false,
            warnings: [],
            trashedEntries: [],
          },
          batchTrash: {
            version: 1,
            phase: "rollback_pending",
            items: [
              { path: "a.md", baseRevision: revision("a\n") },
              { path: "b.md", baseRevision: revision("b\n") },
            ],
            childOperationIds: [
              `${parentOperationId}:trash:0`,
              `${parentOperationId}:trash:1`,
            ],
            restoreOperationIds: [
              `${parentOperationId}:rollback:0`,
              `${parentOperationId}:rollback:1`,
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [parentOperationId],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe("a\n");
      expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe("b\n");
      expect((await coordinator.listTrash()).items).toEqual([]);
      expect(ledger.getOperation(parentOperationId)?.state).toBe("rolled_back");
      expect(
        ledger.getOperation(`${parentOperationId}:rollback:0`)?.state,
      ).toBe("completed");
      expect(
        await Bun.file(join(stateRoot, "trash", first.trashId ?? "")).exists(),
      ).toBe(false);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rolls back completed children of an interrupted batch move", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-batch-move-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "archive"), { recursive: true });
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const moves = [
      { sourcePath: "a.md", destinationPath: "archive/a.md" },
      { sourcePath: "b.md", destinationPath: "archive/b.md" },
    ];
    try {
      await coordinator.moveEntry({
        operationId: "interrupted-batch:move:0",
        sourcePath: moves[0]?.sourcePath ?? "",
        destinationPath: moves[0]?.destinationPath ?? "",
        actor: "recovery-test",
        client: "test",
      });
      ledger.recordPending({
        operationId: "interrupted-batch",
        kind: "batch_move",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: "interrupted-batch",
            kind: "batch_move",
            path: "archive/a.md",
            replayed: false,
            warnings: [],
            movedEntries: moves,
          },
          batchMove: {
            version: 1,
            phase: "moves_pending",
            moves,
            childOperationIds: [
              "interrupted-batch:move:0",
              "interrupted-batch:move:1",
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: ["interrupted-batch"],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe("a\n");
      expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe("b\n");
      expect(await Bun.file(join(vaultRoot, "archive", "a.md")).exists()).toBe(
        false,
      );
      expect(ledger.getOperation("interrupted-batch")?.state).toBe(
        "rolled_back",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rolls back completed batch moves even when another child is conflicted", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-batch-child-conflict-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "archive"), { recursive: true });
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const operationId = "batch-with-conflicted-child";
    const moves = [
      { sourcePath: "a.md", destinationPath: "archive/a.md" },
      { sourcePath: "b.md", destinationPath: "archive/b.md" },
    ];
    const childOperationIds = moves.map(
      (_, index) => `${operationId}:move:${index}`,
    );
    try {
      await coordinator.moveEntry({
        operationId: childOperationIds[0] ?? "",
        ...moves[0],
        actor: "recovery-test",
        client: "test",
      });
      ledger.recordPending({
        operationId: childOperationIds[1] ?? "",
        kind: "move",
        sourcePath: "b.md",
        destinationPath: "archive/b.md",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {},
      });
      ledger.markConflict(childOperationIds[1] ?? "");
      ledger.recordPending({
        operationId,
        kind: "batch_move",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId,
            kind: "batch_move",
            path: "archive/a.md",
            replayed: false,
            warnings: [],
            movedEntries: moves,
          },
          batchMove: {
            version: 1,
            phase: "moves_pending",
            moves,
            childOperationIds,
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [operationId],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe("a\n");
      expect(await Bun.file(join(vaultRoot, "archive", "a.md")).exists()).toBe(
        false,
      );
      expect(ledger.getOperation(`${operationId}:rollback:0`)?.state).toBe(
        "completed",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("resumes a batch rollback by original child index", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-batch-rollback-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "archive"), { recursive: true });
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const operationId = "partially-rolled-back-batch";
    const moves = [
      { sourcePath: "a.md", destinationPath: "archive/a.md" },
      { sourcePath: "b.md", destinationPath: "archive/b.md" },
    ];
    const childOperationIds = moves.map(
      (_, index) => `${operationId}:move:${index}`,
    );
    try {
      for (const [index, move] of moves.entries()) {
        await coordinator.moveEntry({
          operationId: childOperationIds[index] ?? "",
          ...move,
          actor: "recovery-test",
          client: "test",
        });
      }
      ledger.recordPending({
        operationId,
        kind: "batch_move",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId,
            kind: "batch_move",
            path: "archive/a.md",
            replayed: false,
            warnings: [],
            movedEntries: moves,
          },
          batchMove: {
            version: 1,
            phase: "rollback_pending",
            moves,
            childOperationIds,
          },
        },
      });
      await coordinator.undoOperation({
        operationId: `${operationId}:rollback:1`,
        targetOperationId: childOperationIds[1] ?? "",
        actor: "recovery-test",
        client: "test",
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [operationId],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe("a\n");
      expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe("b\n");
      expect(ledger.getOperation(`${operationId}:rollback:0`)?.state).toBe(
        "completed",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finalizes an interrupted batch move after every child committed", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-batch-final-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "archive"), { recursive: true });
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const operationId = "completed-batch";
    const moves = [
      { sourcePath: "a.md", destinationPath: "archive/a.md" },
      { sourcePath: "b.md", destinationPath: "archive/b.md" },
    ];
    const childOperationIds = moves.map(
      (_, index) => `${operationId}:move:${index}`,
    );
    try {
      ledger.recordPending({
        operationId,
        kind: "batch_move",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId,
            kind: "batch_move",
            path: "archive/a.md",
            replayed: false,
            warnings: [],
            movedEntries: moves,
          },
          batchMove: {
            version: 1,
            phase: "moves_pending",
            moves,
            childOperationIds,
          },
        },
      });
      for (const [index, move] of moves.entries()) {
        await coordinator.moveEntry({
          operationId: childOperationIds[index] ?? "",
          ...move,
          actor: "recovery-test",
          client: "test",
        });
      }

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [operationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "archive", "a.md")).text()).toBe(
        "a\n",
      );
      expect(await Bun.file(join(vaultRoot, "archive", "b.md")).text()).toBe(
        "b\n",
      );
      expect(ledger.getOperation(operationId)?.state).toBe("completed");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reconstructs updated links when finalizing a committed batch", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-batch-result-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "archive"), { recursive: true });
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "target.md"), "target\n");
    await writeFile(join(vaultRoot, "index.md"), "[Target](target.md)\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const operationId = "committed-batch-with-links";
    const childOperationId = `${operationId}:move:0`;
    const moves = [
      { sourcePath: "target.md", destinationPath: "archive/target.md" },
    ];
    try {
      ledger.recordPending({
        operationId,
        kind: "batch_move",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId,
            kind: "batch_move",
            path: "archive/target.md",
            replayed: false,
            warnings: [],
            movedEntries: moves,
          },
          batchMove: {
            version: 1,
            phase: "moves_pending",
            moves,
            childOperationIds: [childOperationId],
          },
        },
      });
      const preview = await coordinator.previewMove({
        ...moves[0],
        actor: "recovery-test",
        client: "test",
      });
      const childResult = await coordinator.moveEntry({
        operationId: childOperationId,
        ...moves[0],
        confirmationId: preview.confirmationId,
        actor: "recovery-test",
        client: "test",
      });

      expect(await recoverPendingChanges(coordinator)).toMatchObject({
        finalized: [operationId],
      });
      expect(ledger.completedResult(operationId)).toMatchObject({
        updatedLinks: childResult.updatedLinks,
      });
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not bless an external destination edit as the completed batch revision", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-batch-external-edit-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "archive"), { recursive: true });
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const operationId = "completed-batch-before-external-edit";
    const moves = [
      { sourcePath: "a.md", destinationPath: "archive/a.md" },
      { sourcePath: "b.md", destinationPath: "archive/b.md" },
    ];
    const childOperationIds = moves.map(
      (_, index) => `${operationId}:move:${index}`,
    );
    try {
      ledger.recordPending({
        operationId,
        kind: "batch_move",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId,
            kind: "batch_move",
            path: "archive/a.md",
            replayed: false,
            warnings: [],
            movedEntries: moves,
          },
          batchMove: {
            version: 1,
            phase: "moves_pending",
            moves,
            childOperationIds,
          },
        },
      });
      for (const [index, move] of moves.entries()) {
        await coordinator.moveEntry({
          operationId: childOperationIds[index] ?? "",
          ...move,
          actor: "recovery-test",
          client: "test",
        });
      }
      await writeFile(join(vaultRoot, "archive", "a.md"), "external\n");

      expect(await recoverPendingChanges(coordinator)).toMatchObject({
        finalized: [operationId],
      });
      await expect(
        coordinator.undoOperation({
          operationId: "undo-recovered-edited-batch",
          targetOperationId: operationId,
          actor: "recovery-test",
          client: "test",
        }),
      ).rejects.toMatchObject({ code: "revision_conflict" });

      expect(await Bun.file(join(vaultRoot, "archive", "a.md")).text()).toBe(
        "external\n",
      );
      expect(await Bun.file(join(vaultRoot, "archive", "b.md")).text()).toBe(
        "b\n",
      );
      expect(await Bun.file(join(vaultRoot, "a.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "b.md")).exists()).toBe(false);
      expect(
        ledger.getOperation("undo-recovered-edited-batch"),
      ).toBeUndefined();
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("continues an interrupted batch Undo from the remaining child", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-batch-undo-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "archive"), { recursive: true });
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "[X](x.md)\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    await writeFile(join(vaultRoot, "x.md"), "x\n");
    await writeFile(join(vaultRoot, "index.md"), "[A](a.md) [B](b.md)\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const batchOperationId = "batch-before-interrupted-undo";
    const undoOperationId = "interrupted-batch-undo";
    const moves = [
      { sourcePath: "a.md", destinationPath: "archive/a.md" },
      { sourcePath: "b.md", destinationPath: "archive/b.md" },
    ];
    const childTargetOperationIds = moves.map(
      (_, index) => `${batchOperationId}:move:${index}`,
    );
    const childUndoOperationIds = moves.map(
      (_, index) => `${undoOperationId}:undo:${index}`,
    );
    try {
      const preview = await coordinator.previewMoveEntries({
        moves,
        actor: "recovery-test",
        client: "test",
      });
      await coordinator.moveEntries({
        operationId: batchOperationId,
        moves,
        confirmationId: preview.confirmationId,
        actor: "recovery-test",
        client: "test",
      });
      const result = {
        operationId: undoOperationId,
        kind: "undo" as const,
        path: "a.md",
        replayed: false,
        warnings: [],
        undoneOperationId: batchOperationId,
      };
      ledger.recordPending({
        operationId: undoOperationId,
        kind: "undo",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          batchUndo: {
            version: 1,
            phase: "undos_pending",
            targetOperationId: batchOperationId,
            childTargetOperationIds,
            childUndoOperationIds,
            result,
          },
        },
      });
      await coordinator.undoBatchChild(
        {
          operationId: childUndoOperationIds[1] ?? "",
          targetOperationId: childTargetOperationIds[1] ?? "",
          actor: "recovery-test",
          client: "test",
        },
        batchOperationId,
      );

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [undoOperationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe(
        "[X](x.md)\n",
      );
      expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe("b\n");
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toContain(
        "[A](a.md) [B](b.md)",
      );
      expect(ledger.getOperation(undoOperationId)?.state).toBe("completed");
      expect(ledger.completedResult(undoOperationId)).toMatchObject({
        updatedLinks: [
          { path: "a.md", revision: expect.any(String) },
          { path: "index.md", revision: expect.any(String) },
        ],
      });
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finalizes a pending child before continuing its interrupted batch Trash Undo", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-batch-trash-undo-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "first.md"), "first\n");
    await writeFile(join(vaultRoot, "second.md"), "second\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const batchOperationId = "batch-trash-before-interrupted-undo";
    const undoOperationId = "interrupted-batch-trash-undo";
    const childTargetOperationIds = [
      `${batchOperationId}:trash:0`,
      `${batchOperationId}:trash:1`,
    ];
    const childUndoOperationIds = [
      `${undoOperationId}:undo:0`,
      `${undoOperationId}:undo:1`,
    ];
    try {
      await coordinator.trashEntries({
        operationId: batchOperationId,
        items: [{ path: "first.md" }, { path: "second.md" }],
        actor: "recovery-test",
        client: "test",
      });
      ledger.recordPending({
        operationId: undoOperationId,
        kind: "undo",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          batchUndo: {
            version: 1,
            phase: "undos_pending",
            targetOperationId: batchOperationId,
            childTargetOperationIds,
            childUndoOperationIds,
            result: {
              operationId: undoOperationId,
              kind: "undo",
              path: "first.md",
              replayed: false,
              warnings: [],
              undoneOperationId: batchOperationId,
            },
          },
        },
      });
      const completedChildTarget = ledger.getOperation(
        childTargetOperationIds[1] ?? "",
      );
      const completedChildResult = completedChildTarget?.result;
      if (
        !completedChildTarget ||
        typeof completedChildTarget.trashPath !== "string" ||
        typeof completedChildResult?.trashId !== "string" ||
        typeof completedChildResult.originalPath !== "string" ||
        typeof completedChildResult.revision !== "string"
      ) {
        throw new Error("test_setup_failed");
      }
      const pendingChildUndoOperationId = childUndoOperationIds[1] ?? "";
      const pendingChildResult = {
        operationId: pendingChildUndoOperationId,
        kind: "undo",
        path: completedChildResult.originalPath,
        destinationPath: completedChildResult.originalPath,
        undoneOperationId: completedChildTarget.operationId,
        replayed: false,
        warnings: [],
      };
      ledger.recordPending({
        operationId: pendingChildUndoOperationId,
        kind: "undo",
        sourcePath: completedChildTarget.trashPath,
        destinationPath: completedChildResult.originalPath,
        baseRevision: completedChildResult.revision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          operationUndo: {
            version: 1,
            phase: "inverse_pending",
            targetOperationId: completedChildTarget.operationId,
            inverseOperationId: `${pendingChildUndoOperationId}:inverse`,
            inverseKind: "restore",
            result: pendingChildResult,
          },
        },
      });
      await coordinator.restoreOwnedTrash(
        {
          operationId: `${pendingChildUndoOperationId}:inverse`,
          actor: "recovery-test",
          client: "test",
          trashId: completedChildResult.trashId,
          baseRevision: completedChildResult.revision,
          destinationPath: completedChildResult.originalPath,
        },
        pendingChildUndoOperationId,
      );

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [pendingChildUndoOperationId, undoOperationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "first.md")).text()).toBe(
        "first\n",
      );
      expect(await Bun.file(join(vaultRoot, "second.md")).text()).toBe(
        "second\n",
      );
      expect((await coordinator.listTrash()).items).toEqual([]);
      expect(ledger.getOperation(undoOperationId)?.state).toBe("completed");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("resumes rollback of an interrupted batch Undo", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-batch-undo-rollback-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "archive"), { recursive: true });
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    await writeFile(join(vaultRoot, "index.md"), "[A](a.md) [B](b.md)\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const batchOperationId = "batch-before-interrupted-undo-rollback";
    const undoOperationId = "interrupted-batch-undo-rollback";
    const moves = [
      { sourcePath: "a.md", destinationPath: "archive/a.md" },
      { sourcePath: "b.md", destinationPath: "archive/b.md" },
    ];
    const childTargetOperationIds = moves.map(
      (_, index) => `${batchOperationId}:move:${index}`,
    );
    const childUndoOperationIds = moves.map(
      (_, index) => `${undoOperationId}:undo:${index}`,
    );
    try {
      const preview = await coordinator.previewMoveEntries({
        moves,
        actor: "recovery-test",
        client: "test",
      });
      await coordinator.moveEntries({
        operationId: batchOperationId,
        moves,
        confirmationId: preview.confirmationId,
        actor: "recovery-test",
        client: "test",
      });
      const movedIndex = await Bun.file(join(vaultRoot, "index.md")).text();
      ledger.recordPending({
        operationId: undoOperationId,
        kind: "undo",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          batchUndo: {
            version: 1,
            phase: "rollback_pending",
            targetOperationId: batchOperationId,
            childTargetOperationIds,
            childUndoOperationIds,
            result: {
              operationId: undoOperationId,
              kind: "undo",
              path: "a.md",
              replayed: false,
              warnings: [],
              undoneOperationId: batchOperationId,
            },
          },
        },
      });
      await coordinator.undoBatchChild(
        {
          operationId: childUndoOperationIds[1] ?? "",
          targetOperationId: childTargetOperationIds[1] ?? "",
          actor: "recovery-test",
          client: "test",
        },
        batchOperationId,
      );

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [undoOperationId],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "b.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "archive", "a.md")).text()).toBe(
        "a\n",
      );
      expect(await Bun.file(join(vaultRoot, "archive", "b.md")).text()).toBe(
        "b\n",
      );
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(
        movedIndex,
      );
      expect(ledger.getOperation(undoOperationId)?.state).toBe("rolled_back");
      expect(ledger.getOperation(`${undoOperationId}:rollback:1`)?.state).toBe(
        "completed",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rolls back completed child Undos after another child safely rolled back", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-batch-undo-child-rollback-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "archive"), { recursive: true });
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "a.md"), "a\n");
    await writeFile(join(vaultRoot, "b.md"), "b\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const batchOperationId = "batch-before-child-undo-rollback";
    const undoOperationId = "batch-undo-with-rolled-back-child";
    const moves = [
      { sourcePath: "a.md", destinationPath: "archive/a.md" },
      { sourcePath: "b.md", destinationPath: "archive/b.md" },
    ];
    const childTargetOperationIds = moves.map(
      (_, index) => `${batchOperationId}:move:${index}`,
    );
    const childUndoOperationIds = moves.map(
      (_, index) => `${undoOperationId}:undo:${index}`,
    );
    try {
      const preview = await coordinator.previewMoveEntries({
        moves,
        actor: "recovery-test",
        client: "test",
      });
      await coordinator.moveEntries({
        operationId: batchOperationId,
        moves,
        confirmationId: preview.confirmationId,
        actor: "recovery-test",
        client: "test",
      });
      ledger.recordPending({
        operationId: undoOperationId,
        kind: "undo",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          batchUndo: {
            version: 1,
            phase: "undos_pending",
            targetOperationId: batchOperationId,
            childTargetOperationIds,
            childUndoOperationIds,
            result: {
              operationId: undoOperationId,
              kind: "undo",
              path: "a.md",
              replayed: false,
              warnings: [],
              undoneOperationId: batchOperationId,
            },
          },
        },
      });
      await coordinator.undoBatchChild(
        {
          operationId: childUndoOperationIds[1] ?? "",
          targetOperationId: childTargetOperationIds[1] ?? "",
          actor: "recovery-test",
          client: "test",
        },
        batchOperationId,
      );
      ledger.recordPending({
        operationId: childUndoOperationIds[0] ?? "",
        kind: "undo",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {},
      });
      ledger.markRolledBack(childUndoOperationIds[0] ?? "");

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [undoOperationId],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "b.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "archive", "a.md")).text()).toBe(
        "a\n",
      );
      expect(await Bun.file(join(vaultRoot, "archive", "b.md")).text()).toBe(
        "b\n",
      );
      expect(ledger.getOperation(`${undoOperationId}:rollback:1`)?.state).toBe(
        "completed",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("removes untracked staged link data left before a ledger record", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-orphan-stage-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const dataRoot = join(stateRoot, "operation-data");
    const orphan = join(dataRoot, operationToken("untracked-move"));
    const unrelated = join(dataRoot, "keep-me");
    await mkdir(vaultRoot);
    await mkdir(orphan, { recursive: true });
    await mkdir(unrelated);
    await writeFile(join(orphan, "0.before"), "sensitive note\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await readdir(dataRoot)).toEqual(["keep-me"]);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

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

  test.each(["create_file", "upload", "duplicate"] as const)(
    "preserves a destination claimed during %s recovery",
    async (kind) => {
      const root = await mkdtemp(
        join(tmpdir(), "slate-recovery-publish-race-"),
      );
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
      const tempPath = ".slate-tmp-racing-publication";
      await writeFile(join(vaultRoot, tempPath), "SLATE NEW");
      ledger.recordPending({
        operationId: "racing-publication",
        kind,
        destinationPath: "new.html",
        tempPath,
        intendedRevision: revision("SLATE NEW"),
        actor: "test",
        client: "test",
        observedAt,
      });
      const handle = await open(join(vaultRoot, tempPath));
      const prototype = Object.getPrototypeOf(handle);
      await handle.close();
      const originalRead = prototype.read;
      let claimed = false;
      const read = spyOn(prototype, "read").mockImplementation(async function (
        this: typeof handle,
        ...args: unknown[]
      ) {
        const result = await originalRead.apply(this, args);
        if (!claimed) {
          claimed = true;
          await writeFile(join(vaultRoot, "new.html"), "EXTERNAL ORIGINAL");
        }
        return result;
      });
      try {
        expect((await recoverPendingChanges(coordinator)).conflicts).toEqual([
          "racing-publication",
        ]);
        expect(claimed).toBe(true);
        expect(await Bun.file(join(vaultRoot, "new.html")).text()).toBe(
          "EXTERNAL ORIGINAL",
        );
        expect(await Bun.file(join(vaultRoot, tempPath)).text()).toBe(
          "SLATE NEW",
        );
      } finally {
        read.mockRestore();
        ledger.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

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
      // Operations recorded in the same millisecond are listed by ID.
      expect([...report.retried].sort()).toEqual([
        "missing-create",
        "missing-duplicate",
        "missing-upload",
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

  test("removes the exchanged base file before finalizing an interrupted save", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-exchange-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const destinationPath = "note.md";
    const tempPath = ".slate-tmp-exchanged-save";
    const base = "private previous content\n";
    const intended = "saved content\n";
    await writeFile(join(vaultRoot, destinationPath), intended);
    await writeFile(join(vaultRoot, tempPath), base);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId: "exchanged-save",
        kind: "save",
        sourcePath: destinationPath,
        destinationPath,
        tempPath,
        baseRevision: revision(base),
        intendedRevision: revision(intended),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: "exchanged-save",
            kind: "save",
            path: destinationPath,
            revision: revision(intended),
            replayed: false,
            warnings: [],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: ["exchanged-save"],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, tempPath)).exists()).toBe(false);
      expect(ledger.getOperation("exchanged-save")?.state).toBe("completed");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("conflicts an unexpected exchanged temp symlink without aborting recovery", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-temp-symlink-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const destinationPath = "note.md";
    const tempPath = ".slate-tmp-symlink-save";
    const base = "previous content\n";
    const intended = "saved content\n";
    await writeFile(join(vaultRoot, destinationPath), intended);
    await writeFile(join(vaultRoot, "external.md"), "external\n");
    await symlink(join(vaultRoot, "external.md"), join(vaultRoot, tempPath));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId: "symlink-temp-save",
        kind: "save",
        sourcePath: destinationPath,
        destinationPath,
        tempPath,
        baseRevision: revision(base),
        intendedRevision: revision(intended),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {},
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: ["symlink-temp-save"],
      });
      expect(ledger.getOperation("symlink-temp-save")?.state).toBe("conflict");
      expect((await stat(join(vaultRoot, "external.md"))).isFile()).toBe(true);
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
      expect(ledger.completedResult("mkdir-finished")).toMatchObject({
        revision: await directoryRevision(join(vaultRoot, "created")),
      });
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not claim a pending created directory that gained content", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-mkdir-race-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "created"), { recursive: true });
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "created", "external.txt"), "external\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId: "mkdir-gained-content",
        kind: "create_directory",
        destinationPath: "created",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: "mkdir-gained-content",
            kind: "create_directory",
            path: "created",
            replayed: false,
            warnings: [],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: ["mkdir-gained-content"],
      });
      expect(ledger.getOperation("mkdir-gained-content")?.state).toBe(
        "conflict",
      );
      expect(
        await Bun.file(join(vaultRoot, "created", "external.txt")).text(),
      ).toBe("external\n");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finalizes and retries directory Trash moves using their tree revision", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-trash-dir-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    await mkdir(join(vaultRoot, "retry-folder"), { recursive: true });
    await writeFile(join(vaultRoot, "retry-folder", "note.md"), "retry\n");
    await mkdir(join(trashRoot, "finished-folder"), { recursive: true });
    await writeFile(
      join(trashRoot, "finished-folder", "note.md"),
      "finished\n",
    );
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      for (const item of [
        {
          operationId: "trash-directory-retry",
          sourcePath: "retry-folder",
          trashPath: "trash/retry-folder",
          activePath: join(vaultRoot, "retry-folder"),
        },
        {
          operationId: "trash-directory-finished",
          sourcePath: "finished-folder",
          trashPath: "trash/finished-folder",
          activePath: join(trashRoot, "finished-folder"),
        },
      ]) {
        const treeRevision = await directoryRevision(item.activePath);
        const identity = await stat(item.activePath);
        ledger.recordPending({
          operationId: item.operationId,
          kind: "trash",
          sourcePath: item.sourcePath,
          trashPath: item.trashPath,
          baseRevision: treeRevision,
          intendedRevision: treeRevision,
          actor: "recovery-test",
          client: "test",
          observedAt,
          payload: {
            sourceIdentity: { dev: identity.dev, ino: identity.ino },
            trashPhase: "move_pending",
          },
        });
      }

      const report = await recoverPendingChanges(coordinator);
      expect(report).toEqual({
        finalized: ["trash-directory-finished"],
        retried: ["trash-directory-retry"],
        rolledBack: [],
        conflicts: [],
      });
      expect(
        await Bun.file(join(trashRoot, "retry-folder", "note.md")).text(),
      ).toBe("retry\n");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finishes staged link updates after a move committed before process exit", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-link-move-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const operationId = "recover-link-move";
    const target = "target\n";
    const before = "[Target](target.md)\n";
    const after = "[Target](renamed.md)\n";
    const committedBefore = "[Committed](target.md)\n";
    const committedAfter = "[Committed](renamed.md)\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(operationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "renamed.md"), target);
    await writeFile(join(vaultRoot, "index.md"), before);
    await writeFile(join(vaultRoot, "committed.md"), committedAfter);
    await writeFile(join(operationStatePath, "0.before"), before);
    await writeFile(join(operationStatePath, "0.after"), after);
    await writeFile(join(operationStatePath, "1.before"), committedBefore);
    await writeFile(join(operationStatePath, "1.after"), committedAfter);
    const exchangedTemp = join(
      vaultRoot,
      `.slate-tmp-${operationToken(operationId)}-link-1`,
    );
    const rollbackTemp = join(
      vaultRoot,
      `.slate-tmp-${operationToken(operationId)}-link-rollback-0`,
    );
    await writeFile(exchangedTemp, committedBefore);
    await writeFile(rollbackTemp, after);
    const identity = await stat(join(vaultRoot, "renamed.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "move",
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        baseRevision: revision(target),
        intendedRevision: revision(target),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          result: {
            operationId,
            kind: "move",
            path: "renamed.md",
            destinationPath: "renamed.md",
            originalPath: "target.md",
            revision: revision(target),
            replayed: false,
            warnings: [],
            updatedLinkFiles: 1,
            updatedLinkOccurrences: 1,
          },
          linkMove: {
            version: 1,
            phase: "links_pending",
            totalOccurrences: 1,
            files: [
              {
                path: "index.md",
                movedPath: "index.md",
                beforeRevision: revision(before),
                afterRevision: revision(after),
                beforeStatePath: `operation-data/${operationToken(operationId)}/0.before`,
                afterStatePath: `operation-data/${operationToken(operationId)}/0.after`,
              },
              {
                path: "committed.md",
                movedPath: "committed.md",
                beforeRevision: revision(committedBefore),
                afterRevision: revision(committedAfter),
                beforeStatePath: `operation-data/${operationToken(operationId)}/1.before`,
                afterStatePath: `operation-data/${operationToken(operationId)}/1.after`,
              },
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [operationId],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(after);
      expect(await Bun.file(join(vaultRoot, "committed.md")).text()).toBe(
        committedAfter,
      );
      expect(await Bun.file(exchangedTemp).exists()).toBe(false);
      expect(await Bun.file(rollbackTemp).exists()).toBe(false);
      expect(ledger.getOperation(operationId)?.state).toBe("completed");
      expect(
        (
          ledger.getOperation(operationId)?.payload.linkMove as
            | Record<string, unknown>
            | undefined
        )?.completedSourceRevision,
      ).toBe(revision(target));
      expect(ledger.latestRevision("index.md")?.revision).toBe(revision(after));
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rolls back recovered links when a later file changes before replacement", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-link-write-race-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const operationId = "recover-link-write-race";
    const target = "target\n";
    const beforeA = "[A](target.md)\n";
    const afterA = "[A](renamed.md)\n";
    const beforeB = "[B](target.md)\n";
    const afterB = "[B](renamed.md)\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(operationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "renamed.md"), target);
    await writeFile(join(vaultRoot, "a.md"), beforeA);
    await writeFile(join(vaultRoot, "b.md"), beforeB);
    for (const [index, before, after] of [
      [0, beforeA, afterA],
      [1, beforeB, afterB],
    ] as const) {
      await writeFile(join(operationStatePath, `${index}.before`), before);
      await writeFile(join(operationStatePath, `${index}.after`), after);
    }
    const identity = await stat(join(vaultRoot, "renamed.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({
      vaultRoot,
      stateRoot,
      ledger,
      recoveryLinkWriteBarrier: async (kind, index) => {
        if (kind === "move" && index === 1) {
          await writeFile(join(vaultRoot, "b.md"), "external change\n");
        }
      },
    });
    try {
      ledger.recordPending({
        operationId,
        kind: "move",
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        baseRevision: revision(target),
        intendedRevision: revision(target),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          result: {
            operationId,
            kind: "move",
            path: "renamed.md",
            destinationPath: "renamed.md",
            originalPath: "target.md",
            revision: revision(target),
            replayed: false,
            warnings: [],
            updatedLinkFiles: 2,
            updatedLinkOccurrences: 2,
          },
          linkMove: {
            version: 1,
            phase: "links_pending",
            sourceRevision: revision(target),
            totalOccurrences: 2,
            files: [
              ...[
                ["a.md", beforeA, afterA, 0],
                ["b.md", beforeB, afterB, 1],
              ].map(([path, before, after, index]) => ({
                path,
                movedPath: path,
                beforeRevision: revision(before as string),
                afterRevision: revision(after as string),
                beforeStatePath: `operation-data/${operationToken(operationId)}/${index}.before`,
                afterStatePath: `operation-data/${operationToken(operationId)}/${index}.after`,
              })),
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [operationId],
      });
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe(beforeA);
      expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe(
        "external change\n",
      );
      expect(await Bun.file(join(vaultRoot, "renamed.md")).text()).toBe(target);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rolls back an already-moved operation when a recovered link write reports an I/O error", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-move-io-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const operationId = "recover-move-link-io-error";
    const target = "target\n";
    const before = "[Target](target.md)\n";
    const after = "[Target](renamed.md)\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(operationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "renamed.md"), target);
    await writeFile(join(vaultRoot, "index.md"), before);
    await writeFile(join(operationStatePath, "0.before"), before);
    await writeFile(join(operationStatePath, "0.after"), after);
    const identity = await stat(join(vaultRoot, "renamed.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    let failed = false;
    const coordinator = new ChangeCoordinator({
      vaultRoot,
      stateRoot,
      ledger,
      linkDestinationReplacedBarrier: async (kind, index, recovery) => {
        if (kind === "move" && index === 0 && recovery && !failed) {
          failed = true;
          throw new Error("directory sync failed");
        }
      },
    });
    try {
      ledger.recordPending({
        operationId,
        kind: "move",
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        baseRevision: revision(target),
        intendedRevision: revision(target),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          linkMove: {
            version: 1,
            phase: "links_pending",
            sourceRevision: revision(target),
            files: [
              {
                path: "index.md",
                movedPath: "index.md",
                beforeRevision: revision(before),
                afterRevision: revision(after),
                beforeStatePath: `operation-data/${operationToken(operationId)}/0.before`,
                afterStatePath: `operation-data/${operationToken(operationId)}/0.after`,
              },
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [operationId],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "target.md")).text()).toBe(target);
      expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
        false,
      );
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(before);
      expect(ledger.getOperation(operationId)?.state).toBe("rolled_back");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rolls back a recovered move when an unlinked Markdown snapshot changed", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-full-snapshot-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const operationId = "recover-stale-full-snapshot";
    const target = "target\n";
    const before = "[Target](target.md)\n";
    const after = "[Target](renamed.md)\n";
    const lateBefore = "no link\n";
    const lateAfter = "externally changed\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(operationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "renamed.md"), target);
    await writeFile(join(vaultRoot, "index.md"), before);
    await writeFile(join(vaultRoot, "late.md"), lateAfter);
    await writeFile(join(operationStatePath, "0.before"), before);
    await writeFile(join(operationStatePath, "0.after"), after);
    const identity = await stat(join(vaultRoot, "renamed.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "move",
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        baseRevision: revision(target),
        intendedRevision: revision(target),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          linkMove: {
            version: 1,
            phase: "links_pending",
            sourceRevision: revision(target),
            entrySnapshot: [
              ["file", "target.md"],
              ["file", "index.md"],
              ["file", "late.md"],
            ],
            markdownSnapshot: [
              ["target.md", revision(target)],
              ["index.md", revision(before)],
              ["late.md", revision(lateBefore)],
            ],
            files: [
              {
                path: "index.md",
                movedPath: "index.md",
                beforeRevision: revision(before),
                afterRevision: revision(after),
                beforeStatePath: `operation-data/${operationToken(operationId)}/0.before`,
                afterStatePath: `operation-data/${operationToken(operationId)}/0.after`,
              },
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [operationId],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "target.md")).text()).toBe(target);
      expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
        false,
      );
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(before);
      expect(await Bun.file(join(vaultRoot, "late.md")).text()).toBe(lateAfter);
      expect(ledger.getOperation(operationId)?.state).toBe("rolled_back");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("continues a pending move rollback instead of completing the stale move", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-move-rollback-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const operationId = "recover-pending-move-rollback";
    const target = "[Self](target.md)\n";
    const movedTarget = "[Self](renamed.md)\n";
    const beforeA = "[A](target.md)\n";
    const afterA = "[A](renamed.md)\n";
    const beforeB = "[B](target.md)\n";
    const afterB = "[B](renamed.md)\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(operationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "renamed.md"), movedTarget);
    await writeFile(join(vaultRoot, "a.md"), afterA);
    await writeFile(join(vaultRoot, "b.md"), beforeB);
    for (const [index, before, after] of [
      [0, beforeA, afterA],
      [1, beforeB, afterB],
      [2, target, movedTarget],
    ] as const) {
      await writeFile(join(operationStatePath, `${index}.before`), before);
      await writeFile(join(operationStatePath, `${index}.after`), after);
    }
    const identity = await stat(join(vaultRoot, "renamed.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    let rollbackReplacementFailed = false;
    const coordinator = new ChangeCoordinator({
      vaultRoot,
      stateRoot,
      ledger,
      linkDestinationReplacedBarrier: async (kind, index, recovery) => {
        if (
          kind === "move" &&
          index === 0 &&
          recovery &&
          !rollbackReplacementFailed
        ) {
          rollbackReplacementFailed = true;
          throw new Error("directory sync failed");
        }
      },
    });
    try {
      ledger.recordPending({
        operationId,
        kind: "move",
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        baseRevision: revision(target),
        intendedRevision: revision(target),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          sourceIdentity: { dev: identity.dev, ino: identity.ino + 1 },
          linkMove: {
            version: 1,
            phase: "rollback_pending",
            sourceRevision: revision(target),
            totalOccurrences: 3,
            files: [
              ...[
                ["a.md", beforeA, afterA, 0],
                ["b.md", beforeB, afterB, 1],
                ["target.md", target, movedTarget, 2],
              ].map(([path, before, after, index]) => ({
                path,
                movedPath: path === "target.md" ? "renamed.md" : path,
                beforeRevision: revision(before as string),
                afterRevision: revision(after as string),
                beforeStatePath: `operation-data/${operationToken(operationId)}/${index}.before`,
                afterStatePath: `operation-data/${operationToken(operationId)}/${index}.after`,
              })),
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [operationId],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "target.md")).text()).toBe(target);
      expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
        false,
      );
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe(beforeA);
      expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe(beforeB);
      expect(ledger.getOperation(operationId)?.state).toBe("rolled_back");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finishes staged link restoration after an undo move committed before process exit", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-link-undo-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const moveOperationId = "completed-link-move";
    const undoOperationId = "recover-link-undo";
    const target = "target\n";
    const before = "[Target](target.md)\n";
    const after = "[Target](renamed.md)\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(moveOperationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "target.md"), target);
    await writeFile(join(vaultRoot, "index.md"), after);
    await writeFile(join(operationStatePath, "0.before"), before);
    await writeFile(join(operationStatePath, "0.after"), after);
    const identity = await stat(join(vaultRoot, "target.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      const result = {
        operationId: undoOperationId,
        kind: "undo" as const,
        path: "target.md",
        destinationPath: "target.md",
        originalPath: "renamed.md",
        undoneOperationId: moveOperationId,
        revision: revision(target),
        replayed: false,
        warnings: [],
        updatedLinkFiles: 1,
        updatedLinkOccurrences: 1,
      };
      ledger.recordPending({
        operationId: undoOperationId,
        kind: "undo",
        sourcePath: "renamed.md",
        destinationPath: "target.md",
        baseRevision: revision(target),
        intendedRevision: revision(target),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          undoMove: {
            version: 1,
            phase: "links_pending",
            targetOperationId: moveOperationId,
            completedSourceRevision: revision(target),
            files: [
              {
                path: "index.md",
                movedPath: "index.md",
                beforeRevision: revision(before),
                afterRevision: revision(after),
                beforeStatePath: `operation-data/${operationToken(moveOperationId)}/0.before`,
                afterStatePath: `operation-data/${operationToken(moveOperationId)}/0.after`,
              },
            ],
            result,
            sourceIdentity: { dev: identity.dev, ino: identity.ino },
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [undoOperationId],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(before);
      expect(ledger.getOperation(undoOperationId)?.state).toBe("completed");
      expect(ledger.latestRevision("index.md")?.revision).toBe(
        revision(before),
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("continues a pending Undo rollback instead of completing the stale Undo", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-undo-rollback-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const moveOperationId = "move-before-pending-undo-rollback";
    const undoOperationId = "recover-pending-undo-rollback";
    const target = "[Self](target.md)\n";
    const movedTarget = "[Self](renamed.md)\n";
    const beforeA = "[A](target.md)\n";
    const afterA = "[A](renamed.md)\n";
    const beforeB = "[B](target.md)\n";
    const afterB = "[B](renamed.md)\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(moveOperationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "target.md"), target);
    await writeFile(join(vaultRoot, "a.md"), beforeA);
    await writeFile(join(vaultRoot, "b.md"), afterB);
    for (const [index, before, after] of [
      [0, beforeA, afterA],
      [1, beforeB, afterB],
      [2, target, movedTarget],
    ] as const) {
      await writeFile(join(operationStatePath, `${index}.before`), before);
      await writeFile(join(operationStatePath, `${index}.after`), after);
    }
    const identity = await stat(join(vaultRoot, "target.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    let rollbackReplacementFailed = false;
    const coordinator = new ChangeCoordinator({
      vaultRoot,
      stateRoot,
      ledger,
      linkDestinationReplacedBarrier: async (kind, index, recovery) => {
        if (
          kind === "undo" &&
          index === 0 &&
          recovery &&
          !rollbackReplacementFailed
        ) {
          rollbackReplacementFailed = true;
          throw new Error("directory sync failed");
        }
      },
    });
    try {
      ledger.recordPending({
        operationId: undoOperationId,
        kind: "undo",
        sourcePath: "renamed.md",
        destinationPath: "target.md",
        baseRevision: revision(movedTarget),
        intendedRevision: revision(movedTarget),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          undoMove: {
            version: 1,
            phase: "rollback_pending",
            targetOperationId: moveOperationId,
            completedSourceRevision: revision(movedTarget),
            files: [
              ...[
                ["a.md", beforeA, afterA, 0],
                ["b.md", beforeB, afterB, 1],
                ["target.md", target, movedTarget, 2],
              ].map(([path, before, after, index]) => ({
                path,
                movedPath: path === "target.md" ? "renamed.md" : path,
                beforeRevision: revision(before as string),
                afterRevision: revision(after as string),
                beforeStatePath: `operation-data/${operationToken(moveOperationId)}/${index}.before`,
                afterStatePath: `operation-data/${operationToken(moveOperationId)}/${index}.after`,
              })),
            ],
            result: {
              operationId: undoOperationId,
              kind: "undo",
              path: "target.md",
              destinationPath: "target.md",
              originalPath: "renamed.md",
              undoneOperationId: moveOperationId,
              replayed: false,
              warnings: [],
            },
            sourceIdentity: { dev: identity.dev, ino: identity.ino + 1 },
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [undoOperationId],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "renamed.md")).text()).toBe(
        movedTarget,
      );
      expect(await Bun.file(join(vaultRoot, "target.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "a.md")).text()).toBe(afterA);
      expect(await Bun.file(join(vaultRoot, "b.md")).text()).toBe(afterB);
      expect(ledger.getOperation(undoOperationId)?.state).toBe("rolled_back");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rolls back an already-reversed Undo when a recovered link write reports an I/O error", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-undo-io-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const moveOperationId = "move-before-undo-io-error";
    const undoOperationId = "recover-undo-link-io-error";
    const target = "target\n";
    const before = "[Target](target.md)\n";
    const after = "[Target](renamed.md)\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(moveOperationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "target.md"), target);
    await writeFile(join(vaultRoot, "index.md"), after);
    await writeFile(join(operationStatePath, "0.before"), before);
    await writeFile(join(operationStatePath, "0.after"), after);
    const identity = await stat(join(vaultRoot, "target.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    let failed = false;
    const coordinator = new ChangeCoordinator({
      vaultRoot,
      stateRoot,
      ledger,
      linkDestinationReplacedBarrier: async (kind, index, recovery) => {
        if (kind === "undo" && index === 0 && recovery && !failed) {
          failed = true;
          throw new Error("directory sync failed");
        }
      },
    });
    try {
      ledger.recordPending({
        operationId: undoOperationId,
        kind: "undo",
        sourcePath: "renamed.md",
        destinationPath: "target.md",
        baseRevision: revision(target),
        intendedRevision: revision(target),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          undoMove: {
            version: 1,
            phase: "links_pending",
            targetOperationId: moveOperationId,
            completedSourceRevision: revision(target),
            files: [
              {
                path: "index.md",
                movedPath: "index.md",
                beforeRevision: revision(before),
                afterRevision: revision(after),
                beforeStatePath: `operation-data/${operationToken(moveOperationId)}/0.before`,
                afterStatePath: `operation-data/${operationToken(moveOperationId)}/0.after`,
              },
            ],
            result: {
              operationId: undoOperationId,
              kind: "undo",
              path: "target.md",
              destinationPath: "target.md",
              originalPath: "renamed.md",
              undoneOperationId: moveOperationId,
              replayed: false,
              warnings: [],
            },
            sourceIdentity: { dev: identity.dev, ino: identity.ino },
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [undoOperationId],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "renamed.md")).text()).toBe(target);
      expect(await Bun.file(join(vaultRoot, "target.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(after);
      expect(ledger.getOperation(undoOperationId)?.state).toBe("rolled_back");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not overwrite a link changed during recovered Undo", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-undo-write-race-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const moveOperationId = "move-before-undo-write-race";
    const undoOperationId = "recover-undo-write-race";
    const target = "target\n";
    const before = "[Target](target.md)\n";
    const after = "[Target](renamed.md)\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(moveOperationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "target.md"), target);
    await writeFile(join(vaultRoot, "index.md"), after);
    await writeFile(join(operationStatePath, "0.before"), before);
    await writeFile(join(operationStatePath, "0.after"), after);
    const identity = await stat(join(vaultRoot, "target.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({
      vaultRoot,
      stateRoot,
      ledger,
      recoveryLinkWriteBarrier: async (kind) => {
        if (kind === "undo") {
          await writeFile(join(vaultRoot, "index.md"), "external change\n");
        }
      },
    });
    try {
      const result = {
        operationId: undoOperationId,
        kind: "undo" as const,
        path: "target.md",
        destinationPath: "target.md",
        originalPath: "renamed.md",
        undoneOperationId: moveOperationId,
        revision: revision(target),
        replayed: false,
        warnings: [],
        updatedLinkFiles: 1,
        updatedLinkOccurrences: 1,
      };
      ledger.recordPending({
        operationId: undoOperationId,
        kind: "undo",
        sourcePath: "renamed.md",
        destinationPath: "target.md",
        baseRevision: revision(target),
        intendedRevision: revision(target),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          undoMove: {
            version: 1,
            phase: "links_pending",
            targetOperationId: moveOperationId,
            completedSourceRevision: revision(target),
            files: [
              {
                path: "index.md",
                movedPath: "index.md",
                beforeRevision: revision(before),
                afterRevision: revision(after),
                beforeStatePath: `operation-data/${operationToken(moveOperationId)}/0.before`,
                afterStatePath: `operation-data/${operationToken(moveOperationId)}/0.after`,
              },
            ],
            result,
            sourceIdentity: { dev: identity.dev, ino: identity.ino },
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [undoOperationId],
      });
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(
        "external change\n",
      );
      expect(await Bun.file(join(vaultRoot, "target.md")).text()).toBe(target);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finalizes a recovered undo after restoring the moved Markdown file itself", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-self-link-undo-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const moveOperationId = "completed-self-link-move";
    const undoOperationId = "recover-self-link-undo";
    const before = "[Self](target.md)\n";
    const after = "[Self](renamed.md)\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(moveOperationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "target.md"), before);
    await writeFile(join(operationStatePath, "0.before"), before);
    await writeFile(join(operationStatePath, "0.after"), after);
    const currentIdentity = await stat(join(vaultRoot, "target.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      const result = {
        operationId: undoOperationId,
        kind: "undo" as const,
        path: "target.md",
        destinationPath: "target.md",
        originalPath: "renamed.md",
        undoneOperationId: moveOperationId,
        revision: revision(before),
        replayed: false,
        warnings: [],
        updatedLinkFiles: 1,
        updatedLinkOccurrences: 1,
      };
      ledger.recordPending({
        operationId: undoOperationId,
        kind: "undo",
        sourcePath: "renamed.md",
        destinationPath: "target.md",
        baseRevision: revision(after),
        intendedRevision: revision(before),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          undoMove: {
            version: 1,
            phase: "links_pending",
            targetOperationId: moveOperationId,
            completedSourceRevision: revision(after),
            files: [
              {
                path: "target.md",
                movedPath: "renamed.md",
                beforeRevision: revision(before),
                afterRevision: revision(after),
                beforeStatePath: `operation-data/${operationToken(moveOperationId)}/0.before`,
                afterStatePath: `operation-data/${operationToken(moveOperationId)}/0.after`,
              },
            ],
            result,
            sourceIdentity: {
              dev: currentIdentity.dev,
              ino: currentIdentity.ino + 1,
            },
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [undoOperationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(ledger.getOperation(undoOperationId)?.state).toBe("completed");
      expect(await Bun.file(join(vaultRoot, "target.md")).text()).toBe(before);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not start a staged move when its before-state bytes are corrupt", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-link-stage-corrupt-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const operationId = "recover-corrupt-link-stage";
    const target = "target\n";
    const before = "[Target](target.md)\n";
    const after = "[Target](renamed.md)\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(operationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "target.md"), target);
    await writeFile(join(vaultRoot, "index.md"), before);
    await writeFile(join(operationStatePath, "0.before"), "corrupt\n");
    await writeFile(join(operationStatePath, "0.after"), after);
    const identity = await stat(join(vaultRoot, "target.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "move",
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        baseRevision: revision(target),
        intendedRevision: revision(target),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          result: {
            operationId,
            kind: "move",
            path: "renamed.md",
            destinationPath: "renamed.md",
            originalPath: "target.md",
            revision: revision(target),
            replayed: false,
            warnings: [],
            updatedLinkFiles: 1,
            updatedLinkOccurrences: 1,
          },
          linkMove: {
            version: 1,
            phase: "move_pending",
            sourceRevision: revision(target),
            totalOccurrences: 1,
            files: [
              {
                path: "index.md",
                movedPath: "index.md",
                beforeRevision: revision(before),
                afterRevision: revision(after),
                beforeStatePath: `operation-data/${operationToken(operationId)}/0.before`,
                afterStatePath: `operation-data/${operationToken(operationId)}/0.after`,
              },
            ],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [operationId],
      });
      expect(await Bun.file(join(vaultRoot, "target.md")).text()).toBe(target);
      expect(await Bun.file(join(vaultRoot, "renamed.md")).exists()).toBe(
        false,
      );
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(before);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not start a staged undo when a link changed externally", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-undo-link-changed-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const moveOperationId = "move-before-external-undo";
    const undoOperationId = "recover-external-link-undo";
    const target = "target\n";
    const before = "[Target](target.md)\n";
    const after = "[Target](renamed.md)\n";
    const operationStatePath = join(
      stateRoot,
      "operation-data",
      operationToken(moveOperationId),
    );
    await mkdir(vaultRoot);
    await mkdir(operationStatePath, { recursive: true });
    await writeFile(join(vaultRoot, "renamed.md"), target);
    await writeFile(join(vaultRoot, "index.md"), "external change\n");
    await writeFile(join(operationStatePath, "0.before"), before);
    await writeFile(join(operationStatePath, "0.after"), after);
    const identity = await stat(join(vaultRoot, "renamed.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      const result = {
        operationId: undoOperationId,
        kind: "undo" as const,
        path: "target.md",
        destinationPath: "target.md",
        originalPath: "renamed.md",
        undoneOperationId: moveOperationId,
        revision: revision(target),
        replayed: false,
        warnings: [],
        updatedLinkFiles: 1,
        updatedLinkOccurrences: 1,
      };
      ledger.recordPending({
        operationId: undoOperationId,
        kind: "undo",
        sourcePath: "renamed.md",
        destinationPath: "target.md",
        baseRevision: revision(target),
        intendedRevision: revision(target),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          undoMove: {
            version: 1,
            phase: "move_pending",
            targetOperationId: moveOperationId,
            completedSourceRevision: revision(target),
            files: [
              {
                path: "index.md",
                movedPath: "index.md",
                beforeRevision: revision(before),
                afterRevision: revision(after),
                beforeStatePath: `operation-data/${operationToken(moveOperationId)}/0.before`,
                afterStatePath: `operation-data/${operationToken(moveOperationId)}/0.after`,
              },
            ],
            result,
            sourceIdentity: { dev: identity.dev, ino: identity.ino },
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [undoOperationId],
      });
      expect(await Bun.file(join(vaultRoot, "renamed.md")).text()).toBe(target);
      expect(await Bun.file(join(vaultRoot, "target.md")).exists()).toBe(false);
      expect(await Bun.file(join(vaultRoot, "index.md")).text()).toBe(
        "external change\n",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([false, true])(
    "recovers linked directory moves and Undo unless changed=%s",
    async (changed) => {
      const root = await mkdtemp(
        join(tmpdir(), "slate-recovery-stale-directory-move-"),
      );
      const vaultRoot = join(root, "vault");
      const stateRoot = join(root, "state");
      const operationId = "recover-stale-directory-move";
      await mkdir(join(vaultRoot, "source"), { recursive: true });
      await mkdir(stateRoot);
      await writeFile(join(vaultRoot, "source", "note.md"), "confirmed\n");
      await symlink("../../outside.md", join(vaultRoot, "source/link.md"));
      await writeFile(join(root, "outside.md"), "outside survives\n");
      const sourceRevision = revision(
        JSON.stringify([
          ["link.md", "symlink", revision("symlink\0../../outside.md")],
          ["note.md", "file", revision("confirmed\n")],
        ]),
      );
      const identity = await stat(join(vaultRoot, "source"));
      if (changed)
        await writeFile(
          join(vaultRoot, "source", "note.md"),
          "external change\n",
        );
      const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
      const coordinator = new ChangeCoordinator({
        vaultRoot,
        stateRoot,
        ledger,
      });
      try {
        ledger.recordPending({
          operationId,
          kind: "move",
          sourcePath: "source",
          destinationPath: "moved",
          actor: "recovery-test",
          client: "test",
          observedAt,
          payload: {
            sourceIdentity: { dev: identity.dev, ino: identity.ino },
            result: {
              operationId,
              kind: "move",
              path: "moved",
              destinationPath: "moved",
              originalPath: "source",
              replayed: false,
              warnings: [],
              updatedLinkFiles: 0,
              updatedLinkOccurrences: 0,
            },
            linkMove: {
              version: 1,
              phase: "move_pending",
              sourceRevision,
              totalOccurrences: 0,
              files: [],
            },
          },
        });

        const report = await recoverPendingChanges(coordinator);
        expect(report.conflicts).toEqual(changed ? [operationId] : []);
        expect(report.retried).toEqual(changed ? [] : [operationId]);
        if (!changed) {
          expect(ledger.latestRevision("moved/note.md")).toMatchObject({
            operationId,
            revision: revision("confirmed\n"),
          });
          expect(
            await coordinator.revisionStore.has(revision("confirmed\n")),
          ).toBe(true);
          const undoId = "recover-linked-directory-undo";
          const undoResult = {
            operationId: undoId,
            kind: "undo",
            path: "source",
            destinationPath: "source",
            originalPath: "moved",
            undoneOperationId: operationId,
            replayed: false,
            warnings: [],
          };
          ledger.recordPending({
            operationId: undoId,
            kind: "undo",
            sourcePath: "moved",
            destinationPath: "source",
            actor: "recovery-test",
            client: "test",
            observedAt,
            payload: {
              undoMove: {
                version: 1,
                phase: "move_pending",
                targetOperationId: operationId,
                completedSourceRevision: sourceRevision,
                files: [],
                result: undoResult,
                sourceIdentity: { dev: identity.dev, ino: identity.ino },
              },
            },
          });
          expect((await recoverPendingChanges(coordinator)).retried).toEqual([
            undoId,
          ]);
          expect(ledger.getOperation(undoId)?.state).toBe("completed");
          expect(ledger.latestRevision("source/note.md")).toMatchObject({
            operationId: undoId,
            revision: revision("confirmed\n"),
          });
        }
        expect(await Bun.file(join(vaultRoot, "source/note.md")).text()).toBe(
          changed ? "external change\n" : "confirmed\n",
        );
        expect(await readlink(join(vaultRoot, "source/link.md"))).toBe(
          "../../outside.md",
        );
        expect(await Bun.file(join(root, "outside.md")).text()).toBe(
          "outside survives\n",
        );
        expect(await Bun.file(join(vaultRoot, "moved")).exists()).toBe(false);
      } finally {
        ledger.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.each(["legacy", "directory", "symlink"] as const)(
    "finalizes complete copied entries and rolls back unclaimed paths, kind=%s",
    async (kind) => {
      const root = await mkdtemp(
        join(tmpdir(), "slate-recovery-duplicate-dir-"),
      );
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
      try {
        const finishedPath = join(vaultRoot, "finished copy");
        const outside = join(root, "outside.md");
        await writeFile(outside, "outside survives\n");
        if (kind === "symlink") await symlink(outside, finishedPath);
        else {
          await mkdir(finishedPath);
          await writeFile(join(finishedPath, "note.md"), "finished\n");
          if (kind === "directory")
            await symlink(outside, join(finishedPath, "outside.md"));
        }
        const copiedRevision =
          kind === "symlink"
            ? revision(`symlink\0${outside}`)
            : kind === "directory"
              ? (await trashDirectoryRevision(finishedPath, true)).revision
              : await directoryRevision(finishedPath);
        ledger.recordPending({
          operationId: "duplicate-directory-finished",
          kind: "duplicate",
          sourcePath: "source",
          destinationPath: "finished copy",
          actor: "recovery-test",
          client: "test",
          observedAt,
          payload: {
            ...(kind === "legacy"
              ? { duplicateDirectory: true }
              : { duplicateByCopy: true }),
            duplicatePhase: "final_ready",
            destinationOwned: true,
            duplicateTreeRevision: copiedRevision,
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
            ...(kind === "legacy"
              ? { duplicateDirectory: true }
              : { duplicateByCopy: true }),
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
        if (kind === "symlink")
          expect(await readlink(finishedPath)).toBe(outside);
        else
          expect(await Bun.file(join(finishedPath, "note.md")).text()).toBe(
            "finished\n",
          );
        if (kind !== "symlink") {
          expect(ledger.latestRevision("finished copy/note.md")).toMatchObject({
            operationId: "duplicate-directory-finished",
            revision: revision("finished\n"),
          });
          expect(
            await coordinator.revisionStore.has(revision("finished\n")),
          ).toBe(true);
        }
        expect(await Bun.file(outside).text()).toBe("outside survives\n");
      } finally {
        ledger.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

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

  test.each([false, true])(
    "retries the source move for a copied Trash entry still in copy-ready, linked=%s",
    async (linked) => {
      const root = await mkdtemp(
        join(tmpdir(), "slate-recovery-ready-source-"),
      );
      const vaultRoot = join(root, "vault");
      const stateRoot = join(root, "state");
      const trashRoot = join(stateRoot, "trash");
      await mkdir(vaultRoot);
      await mkdir(trashRoot, { recursive: true });
      const operationId = "trash-copy-ready-source";
      const content = "ready source\n";
      const outside = join(root, "outside.md");
      await writeFile(outside, "outside survives\n");
      const sourcePath = join(vaultRoot, "source.md");
      const tombstoneName = `.slate-tmp-trash-${operationToken(operationId)}`;
      for (const path of [sourcePath, join(trashRoot, "copied.md")]) {
        if (linked) {
          await mkdir(path);
          await writeFile(join(path, "note.md"), content);
          await symlink(outside, join(path, "outside.md"));
        } else await writeFile(path, content);
      }
      const copiedRevision = linked
        ? (await trashDirectoryRevision(sourcePath, true)).revision
        : revision(content);
      const identity = await stat(sourcePath);
      const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
      const coordinator = new ChangeCoordinator({
        vaultRoot,
        stateRoot,
        ledger,
      });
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
        expect(await Bun.file(outside).text()).toBe("outside survives\n");
        if (linked)
          expect(
            await readlink(join(trashRoot, "copied.md", "outside.md")),
          ).toBe(outside);
        expect(ledger.getOperation(operationId)).toMatchObject({
          state: "completed",
          payload: { trashPhase: "source_removed" },
        });
      } finally {
        ledger.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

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
    // Create the replacement before the original goes away. Some file systems
    // give a new file the inode number of a file that was just deleted.
    const replacement = join(root, "replacement.md");
    await writeFile(replacement, "external replacement\n");
    await rename(replacement, tombstonePath);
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

  test("finalizes a Trash restore committed before its phase was recorded", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-restore-moved-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    const operationId = "restore-moved-before-ledger";
    const content = "restored safely\n";
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    await writeFile(join(vaultRoot, "restored.md"), content);
    const identity = await stat(join(vaultRoot, "restored.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "restore",
        sourcePath: "original.md",
        destinationPath: "restored.md",
        trashPath: "trash/trashed.md",
        intendedRevision: revision(content),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          restorePhase: "move_pending",
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          sourceIsDirectory: false,
          result: {
            operationId,
            kind: "restore",
            path: "restored.md",
            destinationPath: "restored.md",
            originalPath: "original.md",
            trashId: "trashed.md",
            revision: revision(content),
            replayed: false,
            warnings: [],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [operationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "restored.md")).text()).toBe(
        content,
      );
      expect(ledger.getOperation(operationId)?.state).toBe("completed");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    [false, "source_staged"],
    [true, "source_staged"],
    [true, "copy_ready"],
  ] as const)(
    "finishes a cross-filesystem Trash restore, linked=%s phase=%s",
    async (linked, phase) => {
      const root = await mkdtemp(
        join(tmpdir(), "slate-recovery-restore-staged-"),
      );
      const vaultRoot = join(root, "vault");
      const stateRoot = join(root, "state");
      const trashRoot = join(stateRoot, "trash");
      const operationId = "restore-source-staged";
      const trashId = "trashed.md";
      const tombstoneName = `.slate-tmp-restore-${operationToken(operationId)}`;
      const content = "copied restore\n";
      await mkdir(vaultRoot);
      await mkdir(trashRoot, { recursive: true });
      const outside = join(root, "outside.md");
      await writeFile(outside, "outside survives\n");
      const sourcePath = join(
        trashRoot,
        phase === "copy_ready" ? trashId : tombstoneName,
      );
      for (const path of [join(vaultRoot, "restored.md"), sourcePath]) {
        if (linked) {
          await mkdir(path);
          await writeFile(join(path, "note.md"), content);
          await symlink(outside, join(path, "outside.md"));
        } else await writeFile(path, content);
      }
      const copiedRevision = linked
        ? (await trashDirectoryRevision(sourcePath, true)).revision
        : revision(content);
      const destinationIdentity = await stat(join(vaultRoot, "restored.md"));
      const sourceIdentity = await stat(sourcePath);
      const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
      const coordinator = new ChangeCoordinator({
        vaultRoot,
        stateRoot,
        ledger,
      });
      try {
        ledger.recordPending({
          operationId,
          kind: "restore",
          sourcePath: "original.md",
          destinationPath: "restored.md",
          trashPath: `trash/${trashId}`,
          tempPath: `trash/${tombstoneName}`,
          intendedRevision: copiedRevision,
          actor: "recovery-test",
          client: "test",
          observedAt,
          payload: {
            restorePhase: phase,
            copiedRevision,
            destinationOwned: true,
            destinationIdentity: {
              dev: destinationIdentity.dev,
              ino: destinationIdentity.ino,
            },
            sourceIdentity: {
              dev: sourceIdentity.dev,
              ino: sourceIdentity.ino,
            },
            sourceIsDirectory: linked,
            result: {
              operationId,
              kind: "restore",
              path: "restored.md",
              destinationPath: "restored.md",
              originalPath: "original.md",
              trashId,
              revision: copiedRevision,
              replayed: false,
              warnings: [],
            },
          },
        });

        expect(await recoverPendingChanges(coordinator)).toEqual({
          finalized: [operationId],
          retried: [],
          rolledBack: [],
          conflicts: [],
        });
        expect(await Bun.file(join(trashRoot, tombstoneName)).exists()).toBe(
          false,
        );
        expect(
          await Bun.file(
            join(vaultRoot, "restored.md", ...(linked ? ["note.md"] : [])),
          ).text(),
        ).toBe(content);
        expect(await Bun.file(outside).text()).toBe("outside survives\n");
        if (linked)
          expect(
            await readlink(join(vaultRoot, "restored.md", "outside.md")),
          ).toBe(outside);
        expect(ledger.getOperation(operationId)).toMatchObject({
          state: "completed",
          payload: { restorePhase: "source_removed" },
        });
      } finally {
        ledger.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("preserves both copies when a cross-filesystem Trash restore stopped during copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-restore-copy-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    const operationId = "restore-copy-in-progress";
    const content = "original Trash bytes\n";
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    await writeFile(join(trashRoot, "trashed.md"), content);
    await writeFile(join(vaultRoot, "restored.md"), "partial");
    const sourceIdentity = await stat(join(trashRoot, "trashed.md"));
    const destinationIdentity = await stat(join(vaultRoot, "restored.md"));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "restore",
        sourcePath: "original.md",
        destinationPath: "restored.md",
        trashPath: "trash/trashed.md",
        tempPath: `trash/.slate-tmp-restore-${operationToken(operationId)}`,
        intendedRevision: revision(content),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          restorePhase: "copy_in_progress",
          destinationOwned: true,
          destinationIdentity: {
            dev: destinationIdentity.dev,
            ino: destinationIdentity.ino,
          },
          sourceIdentity: { dev: sourceIdentity.dev, ino: sourceIdentity.ino },
          sourceIsDirectory: false,
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [],
        conflicts: [operationId],
      });
      expect(await Bun.file(join(trashRoot, "trashed.md")).text()).toBe(
        content,
      );
      expect(await Bun.file(join(vaultRoot, "restored.md")).text()).toBe(
        "partial",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finishes a manual Trash purge staged before its phase was recorded", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-purge-staged-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    const operationId = "purge-staged-before-ledger";
    const trashId = "trashed.md";
    const tombstoneName = `.slate-tmp-purge-${operationToken(operationId)}`;
    const content = "delete explicitly\n";
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    await writeFile(join(trashRoot, tombstoneName), content);
    const identity = await stat(join(trashRoot, tombstoneName));
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "purge",
        sourcePath: "original.md",
        trashPath: `trash/${trashId}`,
        tempPath: `trash/${tombstoneName}`,
        intendedRevision: revision(content),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          purgePhase: "stage_pending",
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          sourceIsDirectory: false,
          result: {
            operationId,
            kind: "purge",
            path: "original.md",
            originalPath: "original.md",
            trashId,
            revision: revision(content),
            replayed: false,
            warnings: [],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [operationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(join(trashRoot, tombstoneName)).exists()).toBe(
        false,
      );
      expect(ledger.getOperation(operationId)?.state).toBe("completed");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("resumes manual removal of an owned partially purged Trash directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-purge-partial-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    const operationId = "purge-partial-directory";
    const tombstoneName = `.slate-tmp-purge-${operationToken(operationId)}`;
    const tombstone = join(trashRoot, tombstoneName);
    await mkdir(vaultRoot);
    await mkdir(tombstone, { recursive: true });
    await writeFile(join(tombstone, "remaining.md"), "remaining\n");
    const identity = await stat(tombstone);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "purge",
        sourcePath: "folder",
        trashPath: "trash/trashed-folder",
        tempPath: `trash/${tombstoneName}`,
        intendedRevision: "tree-before-partial-removal",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          purgePhase: "purge_in_progress",
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          sourceIsDirectory: true,
          result: {
            operationId,
            kind: "purge",
            path: "folder",
            originalPath: "folder",
            trashId: "trashed-folder",
            replayed: false,
            warnings: [],
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [operationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(tombstone).exists()).toBe(false);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finalizes a durable manual purge while preserving a replacement at the old Trash path", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-purge-done-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const trashRoot = join(stateRoot, "trash");
    const operationId = "purge-source-removed";
    const trashId = "trashed.md";
    const removed = join(trashRoot, "removed.md");
    await mkdir(vaultRoot);
    await mkdir(trashRoot, { recursive: true });
    await writeFile(removed, "explicitly removed\n");
    const identity = await stat(removed);
    // Create the replacement first. Some file systems give a new file the inode
    // number of a file that was just deleted.
    await writeFile(join(trashRoot, trashId), "external replacement\n");
    await rm(removed);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    try {
      ledger.recordPending({
        operationId,
        kind: "purge",
        sourcePath: "original.md",
        trashPath: `trash/${trashId}`,
        tempPath: `trash/.slate-tmp-purge-${operationToken(operationId)}`,
        intendedRevision: revision("explicitly removed\n"),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          purgePhase: "source_removed",
          sourceIdentity: { dev: identity.dev, ino: identity.ino },
          sourceIsDirectory: false,
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [operationId],
        retried: [],
        rolledBack: [],
        conflicts: [],
      });
      expect(await Bun.file(join(trashRoot, trashId)).text()).toBe(
        "external replacement\n",
      );
      expect(ledger.getOperation(operationId)?.state).toBe("completed");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([false, true])(
    "recovers linked Trash directories before and after purge staging, canonical=%s",
    async (canonical) => {
      const root = await mkdtemp(
        join(tmpdir(), "slate-recovery-purge-unsupported-"),
      );
      const vaultRoot = join(root, "vault");
      const stateRoot = join(root, "state");
      const trashRoot = join(stateRoot, "trash");
      const outside = join(root, "outside.md");
      await mkdir(vaultRoot);
      await mkdir(trashRoot, { recursive: true });
      await writeFile(outside, "outside survives\n");
      const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
      const coordinator = new ChangeCoordinator({
        vaultRoot,
        stateRoot,
        ledger,
      });
      const operationIds: string[] = [];
      try {
        for (const staged of [false, true]) {
          const operationId = staged
            ? "purge-unsupported-already-staged"
            : "purge-unsupported-before-staging";
          operationIds.push(operationId);
          const trashId = `${operationId}-folder`;
          const tombstoneName = `.slate-tmp-purge-${operationToken(operationId)}`;
          const activePath = join(trashRoot, staged ? tombstoneName : trashId);
          await mkdir(activePath);
          await writeFile(join(activePath, "inside.md"), "inside\n");
          await symlink(outside, join(activePath, "outside.md"));
          const identity = await stat(activePath);
          const treeRevision = (
            await trashDirectoryRevision(activePath, canonical)
          ).revision;
          ledger.recordPending({
            operationId,
            kind: "purge",
            sourcePath: "folder",
            trashPath: `trash/${trashId}`,
            tempPath: `trash/${tombstoneName}`,
            intendedRevision: treeRevision,
            actor: "recovery-test",
            client: "test",
            observedAt,
            payload: {
              purgePhase: "stage_pending",
              purgeRevisionScheme: canonical ? undefined : "trash-tree-v1",
              sourceIdentity: { dev: identity.dev, ino: identity.ino },
              sourceIsDirectory: true,
            },
          });
        }

        const report = await recoverPendingChanges(coordinator);
        expect({ ...report, finalized: [...report.finalized].sort() }).toEqual({
          finalized: [...operationIds].sort(),
          retried: [],
          rolledBack: [],
          conflicts: [],
        });
        expect(await Bun.file(outside).text()).toBe("outside survives\n");
        expect(await readdir(trashRoot)).toEqual([]);
      } finally {
        ledger.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("rolls back completed children of an interrupted batch upload", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-recovery-batch-upload-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const parentOperationId = "interrupted-batch-upload";
    const childOperationIds = [
      `${parentOperationId}:upload:0`,
      `${parentOperationId}:upload:1`,
    ];
    const rollbackOperationIds = [
      `${parentOperationId}:rollback:0`,
      `${parentOperationId}:rollback:1`,
    ];
    const firstContent = "first upload\n";
    const items = [
      { path: "first.txt", revision: revision(firstContent) },
      { path: "second.txt", revision: revision("second upload\n") },
    ];
    try {
      await writeFile(join(vaultRoot, "first.txt"), firstContent);
      const childResult = {
        operationId: childOperationIds[0] ?? "",
        kind: "upload",
        path: "first.txt",
        revision: items[0]?.revision,
        replayed: false,
        warnings: [],
      };
      ledger.recordPending({
        operationId: childOperationIds[0] ?? "",
        kind: "upload",
        sourcePath: "first.txt",
        destinationPath: "first.txt",
        intendedRevision: items[0]?.revision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: childResult,
          batchParentOperationId: parentOperationId,
        },
      });
      ledger.complete(childOperationIds[0] ?? "", childResult);
      ledger.recordPending({
        operationId: parentOperationId,
        kind: "batch_upload",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: parentOperationId,
            kind: "batch_upload",
            path: "first.txt",
            replayed: false,
            warnings: [],
            uploadedEntries: [
              { path: "first.txt", revision: items[0]?.revision },
            ],
          },
          batchUpload: {
            version: 1,
            phase: "uploads_pending",
            items,
            childOperationIds,
            rollbackOperationIds,
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [parentOperationId],
        conflicts: [],
      });
      expect(await Bun.file(join(vaultRoot, "first.txt")).exists()).toBe(false);
      expect(ledger.getOperation(parentOperationId)?.state).toBe("rolled_back");
      expect(ledger.getOperation(rollbackOperationIds[0] ?? "")?.state).toBe(
        "completed",
      );
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rolls back completed children of an interrupted batch duplicate", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-batch-duplicate-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const parentOperationId = "interrupted-batch-duplicate";
    const childOperationIds = [
      `${parentOperationId}:duplicate:0`,
      `${parentOperationId}:duplicate:1`,
    ];
    const rollbackOperationIds = [
      `${parentOperationId}:rollback:0`,
      `${parentOperationId}:rollback:1`,
    ];
    const items = [
      { sourcePath: "first.txt", destinationPath: "copies/first.txt" },
      { sourcePath: "second.txt", destinationPath: "copies/second.txt" },
    ];
    try {
      await mkdir(join(vaultRoot, "copies"));
      await writeFile(join(vaultRoot, "first.txt"), "first\n");
      await writeFile(join(vaultRoot, "copies", "first.txt"), "first\n");
      const childResult = {
        operationId: childOperationIds[0] ?? "",
        kind: "duplicate",
        path: items[0]?.destinationPath ?? "",
        revision: revision("first\n"),
        replayed: false,
        warnings: [],
      };
      ledger.recordPending({
        operationId: childOperationIds[0] ?? "",
        kind: "duplicate",
        sourcePath: items[0]?.sourcePath,
        destinationPath: items[0]?.destinationPath,
        intendedRevision: revision("first\n"),
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: childResult,
          batchParentOperationId: parentOperationId,
        },
      });
      ledger.complete(childOperationIds[0] ?? "", childResult);
      ledger.recordPending({
        operationId: parentOperationId,
        kind: "batch_duplicate",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: parentOperationId,
            kind: "batch_duplicate",
            path: items[0]?.destinationPath ?? "",
            replayed: false,
            warnings: [],
            duplicatedEntries: items,
          },
          batchDuplicate: {
            version: 1,
            phase: "duplicates_pending",
            items,
            childOperationIds,
            rollbackOperationIds,
          },
        },
      });

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [],
        retried: [],
        rolledBack: [parentOperationId],
        conflicts: [],
      });
      expect(
        await Bun.file(join(vaultRoot, "copies", "first.txt")).exists(),
      ).toBe(false);
      expect(ledger.getOperation(parentOperationId)?.state).toBe("rolled_back");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finalizes a child upload rollback before settling its batch parent", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-recovery-batch-upload-child-undo-"),
    );
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    const parentOperationId = "interrupted-batch-upload-parent";
    const childOperationId = `${parentOperationId}:upload:0`;
    const rollbackOperationId = `${parentOperationId}:rollback:0`;
    const content = "uploaded before rollback\n";
    const contentRevision = revision(content);
    try {
      await writeFile(join(vaultRoot, "uploaded.txt"), content);
      const childResult = {
        operationId: childOperationId,
        kind: "upload",
        path: "uploaded.txt",
        revision: contentRevision,
        replayed: false,
        warnings: [],
      };
      ledger.recordPending({
        operationId: childOperationId,
        kind: "upload",
        sourcePath: "uploaded.txt",
        destinationPath: "uploaded.txt",
        intendedRevision: contentRevision,
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: childResult,
          batchParentOperationId: parentOperationId,
        },
      });
      ledger.complete(childOperationId, childResult);
      ledger.recordPending({
        operationId: parentOperationId,
        kind: "batch_upload",
        actor: "recovery-test",
        client: "test",
        observedAt,
        payload: {
          result: {
            operationId: parentOperationId,
            kind: "batch_upload",
            path: "uploaded.txt",
            replayed: false,
            warnings: [],
            uploadedEntries: [
              { path: "uploaded.txt", revision: contentRevision },
            ],
          },
          batchUpload: {
            version: 1,
            phase: "rollback_pending",
            items: [{ path: "uploaded.txt", revision: contentRevision }],
            childOperationIds: [childOperationId],
            rollbackOperationIds: [rollbackOperationId],
          },
        },
      });

      const complete = ledger.complete.bind(ledger);
      ledger.complete = (operationId, result, revisionEntry) => {
        if (operationId === rollbackOperationId) {
          throw new Error("injected_before_child_undo_completion");
        }
        complete(operationId, result, revisionEntry);
      };
      await expect(
        coordinator.undoBatchChild(
          {
            operationId: rollbackOperationId,
            targetOperationId: childOperationId,
            actor: "recovery-test",
            client: "test",
          },
          parentOperationId,
        ),
      ).rejects.toThrow("injected_before_child_undo_completion");
      ledger.complete = complete;

      expect(ledger.getOperation(rollbackOperationId)?.state).toBe("pending");
      expect(ledger.getOperation(`${rollbackOperationId}:inverse`)?.state).toBe(
        "completed",
      );
      expect(await Bun.file(join(vaultRoot, "uploaded.txt")).exists()).toBe(
        false,
      );

      expect(await recoverPendingChanges(coordinator)).toEqual({
        finalized: [rollbackOperationId],
        retried: [],
        rolledBack: [parentOperationId],
        conflicts: [],
      });
      expect(ledger.getOperation(rollbackOperationId)?.state).toBe("completed");
      expect(ledger.getOperation(parentOperationId)?.state).toBe("rolled_back");
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
