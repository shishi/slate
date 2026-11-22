import { Database } from "bun:sqlite";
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
  requestFingerprint: "a".repeat(64),
  payload: { content: "updated" },
};

describe("Ledger", () => {
  test("rolls back an external revision batch and persists its complete retry", async () => {
    await withLedger(async (ledger, databasePath) => {
      const records = ["first.md", "second.md"].map((path) => ({
        path,
        revision: path,
        observedAt: "2026-10-12T00:00:00.000Z",
        client: "baseline",
      }));
      const database = new Database(databasePath);
      try {
        database.exec(
          "CREATE TRIGGER fail_second BEFORE INSERT ON revisions WHEN NEW.path = 'second.md' BEGIN SELECT RAISE(ABORT, 'capture_failed'); END",
        );
        expect(() => ledger.recordExternalRevisions(records)).toThrow(
          "capture_failed",
        );
        expect(ledger.listOperations()).toEqual([]);
        expect(ledger.revisionCount()).toBe(0);
        database.exec("DROP TRIGGER fail_second");
        expect(ledger.recordExternalRevisions(records)).toHaveLength(2);
      } finally {
        database.close();
      }
      ledger.close();
      const reopened = Ledger.open(databasePath);
      try {
        expect(reopened.revisionCount()).toBe(2);
        expect(reopened.listPending()).toEqual([]);
        for (const record of records)
          expect(reopened.latestRevision(record.path)).toMatchObject(record);
        expect(reopened.recordExternalRevisions(records)).toEqual([]);
      } finally {
        reopened.close();
      }
    });
  });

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

  test("indexes pending operations in an existing ledger without requiring a migration", async () => {
    await withLedger(async (ledger, databasePath) => {
      ledger.recordPending(pending);
      ledger.close();
      const previouslyInstalled = new Database(databasePath);
      try {
        previouslyInstalled.exec(
          "DROP INDEX IF EXISTS operations_pending_by_creation",
        );
      } finally {
        previouslyInstalled.close();
      }

      expect(Ledger.needsMigration(databasePath)).toBe(false);
      const reopened = Ledger.open(databasePath);
      const database = new Database(databasePath, { readonly: true });
      try {
        expect(Ledger.needsMigration(databasePath)).toBe(false);
        expect(reopened.listPending()).toEqual([
          expect.objectContaining({ operationId: pending.operationId }),
        ]);
        expect(
          database
            .query<{ detail: string }, []>(
              "EXPLAIN QUERY PLAN SELECT * FROM operations WHERE state = 'pending' ORDER BY created_at, operation_id",
            )
            .all()
            .map(({ detail }) => detail),
        ).toContainEqual(
          expect.stringMatching(
            /USING (?:COVERING )?INDEX operations_pending_by_creation\b/,
          ),
        );
      } finally {
        database.close();
        reopened.close();
      }
    });
  });

  test("keeps a request fingerprint when recovery replaces pending payload", async () => {
    await withLedger(async (ledger) => {
      ledger.recordPending(pending);
      ledger.updatePendingPayload(pending.operationId, { phase: "recovered" });

      expect(ledger.getOperation(pending.operationId)).toMatchObject({
        requestFingerprint: pending.requestFingerprint,
        payload: { phase: "recovered" },
      });
    });
  });

  test("idempotently migrates a legacy operations table without rewriting rows", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-legacy-ledger-"));
    const databasePath = join(root, "state.sqlite");
    const legacy = new Database(databasePath, { create: true });
    const result = {
      operationId: "legacy-completed",
      kind: "create_directory",
      path: "legacy",
      replayed: false,
      warnings: [],
    };
    try {
      legacy.exec(`
        CREATE TABLE operations (
          operation_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          state TEXT NOT NULL,
          source_path TEXT,
          destination_path TEXT,
          temp_path TEXT,
          trash_path TEXT,
          base_revision TEXT,
          intended_revision TEXT,
          actor TEXT NOT NULL,
          client TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          warnings_json TEXT NOT NULL DEFAULT '[]',
          result_json TEXT,
          created_at TEXT NOT NULL,
          completed_at TEXT
        );
        CREATE TABLE asset_settings (id INTEGER PRIMARY KEY, asset_directory TEXT NOT NULL);
        INSERT INTO asset_settings VALUES (1, 'existing-assets');
      `);
      legacy
        .query(`INSERT INTO operations (
          operation_id, kind, state, destination_path, actor, client,
          observed_at, payload_json, warnings_json, result_json, created_at,
          completed_at
        ) VALUES (?, 'create_directory', 'completed', 'legacy', 'alice',
          'browser', ?, '{}', '[]', ?, ?, ?)`)
        .run(
          "legacy-completed",
          "2026-08-28T01:02:03.000Z",
          JSON.stringify(result),
          "2026-08-28T01:02:03.000Z",
          "2026-08-28T01:02:03.000Z",
        );
    } finally {
      legacy.close(false);
    }

    let ledger: Ledger | undefined;
    try {
      ledger = Ledger.open(databasePath);
      expect(ledger.getAssetDirectory()).toBe("existing-assets");
      expect(ledger.getTextReadSettings()).toEqual({
        textWarningMiB: 10,
        textMaxMiB: 50,
      });
      expect(ledger.getOperation("legacy-completed")).toMatchObject({
        state: "completed",
        requestFingerprint: undefined,
        result,
      });
      expect(ledger.completedResult("legacy-completed")).toEqual(result);
      ledger.close();
      ledger = Ledger.open(databasePath);
      expect(ledger.completedResult("legacy-completed")).toEqual(result);
    } finally {
      ledger?.close();
      await rm(root, { recursive: true, force: true });
    }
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

  test("persists the last time each source referenced an asset", async () => {
    await withLedger(async (ledger, databasePath) => {
      ledger.recordAssetReferences(
        [
          {
            assetPath: "_assets/diagram.png",
            sourcePath: "notes/design.md",
            kind: "markdown",
          },
          {
            assetPath: "_assets/diagram.png",
            sourcePath: "site/index.html",
            kind: "html",
          },
        ],
        "2026-08-31T01:00:00.000Z",
      );
      ledger.recordAssetReferences(
        [
          {
            assetPath: "_assets/diagram.png",
            sourcePath: "notes/design.md",
            kind: "markdown",
          },
        ],
        "2026-08-31T02:00:00.000Z",
      );
      ledger.close();

      const reopened = Ledger.open(databasePath);
      try {
        expect(
          reopened.listAssetReferenceHistory("_assets/diagram.png"),
        ).toEqual([
          {
            sourcePath: "notes/design.md",
            kind: "markdown",
            lastSeenAt: "2026-08-31T02:00:00.000Z",
          },
          {
            sourcePath: "site/index.html",
            kind: "html",
            lastSeenAt: "2026-08-31T01:00:00.000Z",
          },
        ]);
      } finally {
        reopened.close();
      }
    });
  });
});
