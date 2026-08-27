import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/storage/ledger";

async function withLedger(
  run: (ledger: Ledger, databasePath: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "slate-ledger-"));
  const databasePath = join(root, "state.sqlite");
  const ledger = Ledger.open(databasePath);
  try {
    await run(ledger, databasePath);
  } finally {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
}

const pending = {
  operationId: "operation-1",
  kind: "save" as const,
  sourcePath: "note.md",
  destinationPath: "note.md",
  tempPath: ".slate-tmp-operation-1",
  baseRevision: "base",
  intendedRevision: "intended",
  actor: "alice",
  client: "browser",
  observedAt: "2026-08-28T01:02:03.000Z",
  payload: { content: "updated" },
};

describe("Ledger", () => {
  test("opens with durable SQLite safety settings", async () => {
    await withLedger(async (ledger) => {
      expect(ledger.health()).toEqual({
        open: true,
        journalMode: "wal",
        synchronous: 2,
        foreignKeys: true,
      });
    });
  });

  test("persists pending intents and rejects a duplicate operation ID", async () => {
    await withLedger(async (ledger, databasePath) => {
      ledger.recordPending(pending);
      expect(() => ledger.recordPending(pending)).toThrow(
        "operation_id_conflict",
      );
      ledger.close();

      const reopened = Ledger.open(databasePath);
      try {
        expect(reopened.listPending()).toEqual([
          expect.objectContaining({
            ...pending,
            state: "pending",
          }),
        ]);
      } finally {
        reopened.close();
      }
    });
  });

  test("atomically completes an operation with its revision and audit fields", async () => {
    await withLedger(async (ledger) => {
      ledger.recordPending(pending);
      const result = {
        operationId: pending.operationId,
        kind: "save" as const,
        path: "note.md",
        revision: "intended",
        replayed: false,
        warnings: ["invalid_frontmatter"],
      };

      ledger.complete(pending.operationId, result, {
        path: "note.md",
        revision: "intended",
        actor: "alice",
        client: "browser",
        observedAt: "2026-08-28T01:02:03.000Z",
      });

      expect(ledger.completedResult(pending.operationId)).toEqual(result);
      expect(ledger.latestRevision("note.md")).toEqual({
        path: "note.md",
        revision: "intended",
        operationId: "operation-1",
        actor: "alice",
        client: "browser",
        observedAt: "2026-08-28T01:02:03.000Z",
      });
      expect(ledger.getOperation(pending.operationId)).toMatchObject({
        state: "completed",
        actor: "alice",
        client: "browser",
        warnings: ["invalid_frontmatter"],
      });
      expect(ledger.listPending()).toEqual([]);
    });
  });

  test("enforces the revision foreign key and persists completed replay", async () => {
    await withLedger(async (ledger, databasePath) => {
      expect(() =>
        ledger.recordRevision({
          path: "orphan.md",
          revision: "hash",
          operationId: "missing-operation",
          actor: "external",
          client: "watcher",
          observedAt: "2026-08-28T01:03:00.000Z",
        }),
      ).toThrow();

      ledger.recordPending(pending);
      const original = {
        operationId: pending.operationId,
        kind: "save" as const,
        path: "note.md",
        revision: "intended",
        replayed: false,
        warnings: [],
      };
      ledger.complete(pending.operationId, original);
      ledger.close();

      const reopened = Ledger.open(databasePath);
      try {
        expect(reopened.completedResult(pending.operationId)).toEqual(original);
      } finally {
        reopened.close();
      }
    });
  });
});
