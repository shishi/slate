import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  PropertyType,
  PropertyTypes,
} from "../../../../shared/property-types";
import { LEDGER_SCHEMA, LEDGER_SCHEMA_VERSION } from "./schema";

export type OperationKind =
  | "save"
  | "batch_save"
  | "restore_revision"
  | "create_file"
  | "upload"
  | "batch_upload"
  | "batch_duplicate"
  | "create_directory"
  | "move"
  | "batch_move"
  | "batch_trash"
  | "undo"
  | "duplicate"
  | "trash"
  | "restore"
  | "purge"
  | "external"
  | "discard_conflict";

export type OperationState =
  | "pending"
  | "completed"
  | "rolled_back"
  | "conflict";

export type McpAuditRecord = {
  id: number;
  occurredAt: string;
  client: string;
  operationId?: string | null;
  tool: string;
  target: string;
  success: boolean;
  revision?: string | null;
};

export type PendingIntent = {
  operationId: string;
  kind: OperationKind;
  sourcePath?: string;
  destinationPath?: string;
  tempPath?: string;
  trashPath?: string;
  baseRevision?: string;
  intendedRevision?: string;
  actor: string;
  client: string;
  observedAt: string;
  requestFingerprint?: string;
  payload?: Record<string, unknown>;
};

export type StoredOperation = Omit<PendingIntent, "payload"> & {
  payload: Record<string, unknown>;
  state: OperationState;
  warnings: string[];
  result?: Record<string, unknown>;
};

export type RevisionRecord = {
  frontmatterSource?: string;
  path: string;
  revision: string;
  operationId: string;
  actor: string;
  client: string;
  observedAt: string;
};

export type AssetReferenceKind = "markdown" | "html" | "css";

export type AssetReference = {
  assetPath: string;
  sourcePath: string;
  kind: AssetReferenceKind;
};

export type AssetReferenceHistory = Omit<AssetReference, "assetPath"> & {
  lastSeenAt: string;
};

type OperationRow = {
  operation_id: string;
  kind: OperationKind;
  state: OperationState;
  source_path: string | null;
  destination_path: string | null;
  temp_path: string | null;
  trash_path: string | null;
  base_revision: string | null;
  intended_revision: string | null;
  actor: string;
  client: string;
  observed_at: string;
  request_fingerprint: string | null;
  payload_json: string;
  warnings_json: string;
  result_json: string | null;
};

type RevisionRow = {
  path: string;
  revision: string;
  operation_id: string;
  actor: string;
  client: string;
  observed_at: string;
};

function parseObject(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_ledger_json");
  }
  return parsed as Record<string, unknown>;
}

function parseStrings(value: string): string[] {
  const parsed: unknown = JSON.parse(value);
  if (
    !Array.isArray(parsed) ||
    !parsed.every((item) => typeof item === "string")
  ) {
    throw new Error("invalid_ledger_json");
  }
  return parsed;
}

function operationFromRow(row: OperationRow): StoredOperation {
  return {
    operationId: row.operation_id,
    kind: row.kind,
    state: row.state,
    sourcePath: row.source_path ?? undefined,
    destinationPath: row.destination_path ?? undefined,
    tempPath: row.temp_path ?? undefined,
    trashPath: row.trash_path ?? undefined,
    baseRevision: row.base_revision ?? undefined,
    intendedRevision: row.intended_revision ?? undefined,
    actor: row.actor,
    client: row.client,
    observedAt: row.observed_at,
    requestFingerprint: row.request_fingerprint ?? undefined,
    payload: parseObject(row.payload_json),
    warnings: parseStrings(row.warnings_json),
    result: row.result_json ? parseObject(row.result_json) : undefined,
  };
}

function revisionFromRow(row: RevisionRow): RevisionRecord {
  return {
    path: row.path,
    revision: row.revision,
    operationId: row.operation_id,
    actor: row.actor,
    client: row.client,
    observedAt: row.observed_at,
  };
}

export class Ledger {
  private pruneMcpAudit(now: Date): void {
    this.database
      .query("DELETE FROM mcp_audit WHERE occurred_at < ?")
      .run(new Date(now.getTime() - 90 * 86400000).toISOString());
    this.database.exec(
      "DELETE FROM mcp_audit WHERE id <= (SELECT id FROM mcp_audit ORDER BY id DESC LIMIT 1 OFFSET 10000)",
    );
  }

  recordMcpAudit(
    record: Omit<McpAuditRecord, "id" | "occurredAt">,
    now = new Date(),
  ): void {
    this.database
      .transaction(() => {
        this.database
          .query(
            "INSERT INTO mcp_audit(occurred_at, client, operation_id, tool, target, success, revision) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            now.toISOString(),
            record.client,
            record.operationId ?? null,
            record.tool,
            record.target,
            record.success ? 1 : 0,
            record.revision ?? null,
          );
        this.pruneMcpAudit(now);
      })
      .immediate();
  }

  listMcpAudit(
    limit = 100,
    beforeId?: number,
    now = new Date(),
  ): McpAuditRecord[] {
    this.pruneMcpAudit(now);
    return this.database
      .query<
        Omit<McpAuditRecord, "success"> & { success: number },
        [number, number]
      >(
        "SELECT id, occurred_at AS occurredAt, client, operation_id AS operationId, tool, target, success, revision FROM mcp_audit WHERE id < ? ORDER BY id DESC LIMIT ?",
      )
      .all(
        beforeId ?? Number.MAX_SAFE_INTEGER,
        Math.max(1, Math.min(10000, limit)),
      )
      .map((record) => ({ ...record, success: record.success === 1 }));
  }

  getPropertyTypes(): PropertyTypes {
    return Object.fromEntries(
      this.database
        .query<{ key: string; kind: PropertyType }, []>(
          "SELECT key, kind FROM property_types ORDER BY key",
        )
        .all()
        .map((row) => [row.key, row.kind]),
    );
  }

  setPropertyType(key: string, kind: PropertyType | null): void {
    if (kind === null)
      this.database.query("DELETE FROM property_types WHERE key = ?").run(key);
    else
      this.database
        .query(
          "INSERT INTO property_types (key, kind) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET kind = excluded.kind",
        )
        .run(key, kind);
  }
  private isOpen = true;

  private constructor(
    private readonly database: Database,
    private readonly onClose?: () => void,
  ) {}

  static needsMigration(path: string): boolean {
    if (!existsSync(path)) return false;
    const database = new Database(path, { readonly: true });
    try {
      const version =
        database
          .query<{ user_version: number }, []>("PRAGMA user_version")
          .get()?.user_version ?? 0;
      if (version > LEDGER_SCHEMA_VERSION)
        throw new Error("database_version_unsupported");
      return (
        version < LEDGER_SCHEMA_VERSION &&
        !!database
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1",
          )
          .get()
      );
    } finally {
      database.close(false);
    }
  }

  static open(path: string, onClose?: () => void): Ledger {
    mkdirSync(dirname(path), { recursive: true });
    const database = new Database(path, { create: true });
    try {
      const version =
        database
          .query<{ user_version: number }, []>("PRAGMA user_version")
          .get()?.user_version ?? 0;
      if (version > LEDGER_SCHEMA_VERSION)
        throw new Error("database_version_unsupported");
      database.exec("PRAGMA journal_mode = WAL");
      database.exec("PRAGMA synchronous = FULL");
      database.exec("PRAGMA foreign_keys = ON");
      if (version < LEDGER_SCHEMA_VERSION)
        database
          .transaction(() => {
            // Separate statements surface intermediate SQLite errors before committing DDL.
            for (const statement of LEDGER_SCHEMA.split(";")) {
              if (statement.trim()) database.exec(statement);
            }
            const operationColumns = database
              .query<{ name: string }, []>("PRAGMA table_info(operations)")
              .all();
            if (
              !operationColumns.some(
                (column) => column.name === "request_fingerprint",
              )
            ) {
              database.exec(
                "ALTER TABLE operations ADD COLUMN request_fingerprint TEXT",
              );
            }
            const settingsColumns = database
              .query<{ name: string }, []>("PRAGMA table_info(asset_settings)")
              .all();
            for (const [name, defaultValue] of [
              ["text_warning_mib", 10],
              ["text_max_mib", 50],
            ] as const) {
              if (!settingsColumns.some((column) => column.name === name))
                database.exec(
                  `ALTER TABLE asset_settings ADD COLUMN ${name} REAL NOT NULL DEFAULT ${defaultValue}`,
                );
            }
            database.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION}`);
          })
          .immediate();
      // A performance-only index can also be installed in current-version ledgers.
      database.exec(
        `CREATE INDEX IF NOT EXISTS operations_pending_by_creation
         ON operations(created_at, operation_id) WHERE state = 'pending'`,
      );
      return new Ledger(database, onClose);
    } catch (error) {
      database.close(false);
      throw error;
    }
  }

  health(): {
    open: boolean;
    journalMode: string;
    synchronous: number;
    foreignKeys: boolean;
  } {
    if (!this.isOpen) {
      return {
        open: false,
        journalMode: "closed",
        synchronous: 0,
        foreignKeys: false,
      };
    }
    const journal = this.database
      .query<{ journal_mode: string }, []>("PRAGMA journal_mode")
      .get();
    const synchronous = this.database
      .query<{ synchronous: number }, []>("PRAGMA synchronous")
      .get();
    const foreignKeys = this.database
      .query<{ foreign_keys: number }, []>("PRAGMA foreign_keys")
      .get();
    return {
      open: true,
      journalMode: journal?.journal_mode ?? "unknown",
      synchronous: synchronous?.synchronous ?? -1,
      foreignKeys: foreignKeys?.foreign_keys === 1,
    };
  }

  recordPending(intent: PendingIntent): void {
    if (!intent.operationId) throw new Error("invalid_operation_id");
    try {
      this.database
        .query(
          `INSERT INTO operations (
            operation_id, kind, state, source_path, destination_path,
            temp_path, trash_path, base_revision, intended_revision,
            actor, client, observed_at, request_fingerprint, payload_json,
            created_at
          ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          intent.operationId,
          intent.kind,
          intent.sourcePath ?? null,
          intent.destinationPath ?? null,
          intent.tempPath ?? null,
          intent.trashPath ?? null,
          intent.baseRevision ?? null,
          intent.intendedRevision ?? null,
          intent.actor,
          intent.client,
          intent.observedAt,
          intent.requestFingerprint ?? null,
          JSON.stringify(intent.payload ?? {}),
          new Date().toISOString(),
        );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes(
          "UNIQUE constraint failed: operations.operation_id",
        )
      ) {
        throw new Error("operation_id_conflict");
      }
      throw error;
    }
  }

  discardConflicts(
    intent: PendingIntent,
    operationIds: string[],
    result: Record<string, unknown>,
  ): void {
    this.transaction(() => {
      this.recordPending(intent);
      for (const operationId of operationIds) {
        const update = this.database
          .query(
            "UPDATE operations SET payload_json = json_set(payload_json, '$.conflictDiscardedBy', ?) WHERE operation_id = ? AND state = 'conflict' AND json_extract(payload_json, '$.conflictDiscardedBy') IS NULL",
          )
          .run(intent.operationId, operationId);
        if (update.changes !== 1) throw new Error("confirmation_stale");
      }
      this.database
        .query(
          "UPDATE operations SET state = 'completed', result_json = ?, completed_at = ? WHERE operation_id = ? AND state = 'pending'",
        )
        .run(JSON.stringify(result), intent.observedAt, intent.operationId);
    });
  }

  getOperation(operationId: string): StoredOperation | undefined {
    const row = this.database
      .query<OperationRow, [string]>(
        `SELECT operation_id, kind, state, source_path, destination_path,
          temp_path, trash_path, base_revision, intended_revision, actor,
          client, observed_at, request_fingerprint, payload_json,
          warnings_json, result_json
         FROM operations WHERE operation_id = ?`,
      )
      .get(operationId);
    return row ? operationFromRow(row) : undefined;
  }

  listPending(): StoredOperation[] {
    return this.database
      .query<OperationRow, []>(
        `SELECT operation_id, kind, state, source_path, destination_path,
          temp_path, trash_path, base_revision, intended_revision, actor,
          client, observed_at, request_fingerprint, payload_json,
          warnings_json, result_json
         FROM operations WHERE state = 'pending' ORDER BY created_at, operation_id`,
      )
      .all()
      .map(operationFromRow);
  }

  listOperationIds(): string[] {
    return this.database
      .query<{ operation_id: string }, []>(
        "SELECT operation_id FROM operations ORDER BY operation_id",
      )
      .all()
      .map((row) => row.operation_id);
  }

  listOperations(): StoredOperation[] {
    return this.database
      .query<OperationRow, []>(
        `SELECT operation_id, kind, state, source_path, destination_path,
          temp_path, trash_path, base_revision, intended_revision, actor,
          client, observed_at, request_fingerprint, payload_json,
          warnings_json, result_json
         FROM operations ORDER BY created_at, operation_id`,
      )
      .all()
      .map(operationFromRow);
  }

  completedResult<T extends Record<string, unknown>>(
    operationId: string,
  ): T | undefined {
    const row = this.database
      .query<{ state: OperationState; result_json: string | null }, [string]>(
        "SELECT state, result_json FROM operations WHERE operation_id = ?",
      )
      .get(operationId);
    if (row?.state !== "completed" || !row.result_json) return undefined;
    return parseObject(row.result_json) as T;
  }

  complete(
    operationId: string,
    result: Record<string, unknown>,
    revision?:
      | Omit<RevisionRecord, "operationId">
      | readonly Omit<RevisionRecord, "operationId">[],
  ): void {
    this.transaction(() => {
      const warnings = Array.isArray(result.warnings)
        ? result.warnings.filter(
            (warning): warning is string => typeof warning === "string",
          )
        : [];
      const update = this.database
        .query(
          `UPDATE operations
           SET state = 'completed', result_json = ?, warnings_json = ?, completed_at = ?
           WHERE operation_id = ? AND state = 'pending'`,
        )
        .run(
          JSON.stringify(result),
          JSON.stringify(warnings),
          new Date().toISOString(),
          operationId,
        );
      if (update.changes !== 1) throw new Error("operation_not_pending");
      const revisions = revision
        ? Array.isArray(revision)
          ? revision
          : [revision]
        : [];
      const sources = revisions
        .filter((item) => item.frontmatterSource !== undefined)
        .map(({ path, revision, frontmatterSource }) => ({
          path,
          revision,
          frontmatterSource,
        }));
      if (sources.length > 0) {
        this.database
          .query(
            "UPDATE operations SET payload_json = json_set(payload_json, '$.revisionFrontmatterSources', json(?)) WHERE operation_id = ?",
          )
          .run(JSON.stringify(sources), operationId);
      }
      for (const item of revisions) {
        this.insertRevision({ ...item, operationId });
      }
    });
  }

  updatePendingPayload(
    operationId: string,
    payload: Record<string, unknown>,
  ): void {
    this.transaction(() => {
      const update = this.database
        .query(
          `UPDATE operations SET payload_json = ?
           WHERE operation_id = ? AND state = 'pending'`,
        )
        .run(JSON.stringify(payload), operationId);
      if (update.changes !== 1) throw new Error("operation_not_pending");
    });
  }

  recordRevision(revision: RevisionRecord): void {
    this.insertRevision(revision);
  }

  listRevisions(path: string): Array<RevisionRecord & { kind: OperationKind }> {
    return this.database
      .query<RevisionRow & { kind: OperationKind }, [string]>(
        "SELECT r.path, r.revision, r.operation_id, r.actor, r.client, r.observed_at, o.kind FROM revisions r JOIN operations o ON o.operation_id = r.operation_id WHERE r.path = ? ORDER BY r.id DESC",
      )
      .all(path)
      .map((row) => ({ ...revisionFromRow(row), kind: row.kind }));
  }

  listRevisionPaths(): string[] {
    return this.database
      .query<{ path: string }, []>(
        "SELECT DISTINCT path FROM revisions ORDER BY path",
      )
      .all()
      .map((row) => row.path);
  }

  hasRevision(path: string, revision: string): boolean {
    return (
      this.database
        .query<{ known: number }, [string, string]>(
          "SELECT 1 AS known FROM revisions WHERE path = ? AND revision = ? LIMIT 1",
        )
        .get(path, revision)?.known === 1
    );
  }

  recordExternalRevisions(
    inputs: readonly {
      path: string;
      revision: string;
      observedAt: string;
      client?: string;
    }[],
  ): RevisionRecord[] {
    const records: RevisionRecord[] = [];
    if (inputs.length)
      this.transaction(() => {
        for (const input of inputs) {
          const record = this.recordExternalRevision(
            input.path,
            input.revision,
            input.observedAt,
            input.client,
          );
          if (record) records.push(record);
        }
      });
    return records;
  }

  recordExternalRevision(
    path: string,
    revision: string,
    observedAt: string,
    client = "watcher",
  ): RevisionRecord | undefined {
    if (this.knowsRevision(path, revision)) return;
    const operationId = `external-${randomUUID()}`;
    const record = {
      path,
      revision,
      operationId,
      actor: "external",
      client,
      observedAt,
    };
    const result = {
      operationId,
      kind: "external" as const,
      path,
      revision,
      replayed: false,
      warnings: [],
    };
    this.recordPending({
      operationId,
      kind: "external",
      sourcePath: path,
      destinationPath: path,
      baseRevision: this.latestRevision(path)?.revision,
      intendedRevision: revision,
      actor: record.actor,
      client,
      observedAt,
      payload: { result },
    });
    this.complete(operationId, result, record);
    return record;
  }

  latestRevision(path: string): RevisionRecord | undefined {
    const row = this.database
      .query<RevisionRow, [string]>(
        `SELECT path, revision, operation_id, actor, client, observed_at
         FROM revisions WHERE path = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(path);
    return row ? revisionFromRow(row) : undefined;
  }

  frontmatterSource(path: string, revision: string): string | undefined {
    const record = this.database
      .query<{ operation_id: string }, [string, string]>(
        "SELECT operation_id FROM revisions WHERE path = ? AND revision = ? ORDER BY id DESC LIMIT 1",
      )
      .get(path, revision);
    if (!record) return undefined;
    const operation = this.getOperation(record.operation_id);
    if (operation?.state !== "completed") return undefined;
    if (
      operation.result?.path === path &&
      operation.result?.revision === revision &&
      typeof operation.result.frontmatterSource === "string"
    )
      return operation.result.frontmatterSource;
    const sources = operation.payload.revisionFrontmatterSources;
    if (!Array.isArray(sources)) return undefined;
    const source = sources.find(
      (entry) => entry.path === path && entry.revision === revision,
    );
    return typeof source?.frontmatterSource === "string"
      ? source.frontmatterSource
      : undefined;
  }

  knowsRevision(path: string, revision: string): boolean {
    const row = this.database
      .query<{ known: number }, [string, string, string, string]>(
        `SELECT 1 AS known FROM revisions
         WHERE id = (
           SELECT id FROM revisions WHERE path = ? ORDER BY id DESC LIMIT 1
         ) AND revision = ?
         UNION ALL
         SELECT 1 AS known FROM operations
         WHERE destination_path = ? AND intended_revision = ?
           AND state = 'pending'
         LIMIT 1`,
      )
      .get(path, revision, path, revision);
    return row?.known === 1;
  }

  revisionCount(path?: string): number {
    const row = path
      ? this.database
          .query<{ count: number }, [string]>(
            "SELECT count(*) AS count FROM revisions WHERE path = ?",
          )
          .get(path)
      : this.database
          .query<{ count: number }, []>(
            "SELECT count(*) AS count FROM revisions",
          )
          .get();
    return row?.count ?? 0;
  }

  getAssetDirectory(): string {
    const settings = this.database
      .query<{ asset_directory: string }, []>(
        "SELECT asset_directory FROM asset_settings WHERE id = 1",
      )
      .get();
    if (!settings) throw new Error("asset_settings_unavailable");
    return settings.asset_directory;
  }

  getAutoUpdateLinks(): boolean {
    const settings = this.database
      .query<{ auto_update_links: number }, []>(
        "SELECT auto_update_links FROM link_settings WHERE id = 1",
      )
      .get();
    if (!settings) throw new Error("link_settings_unavailable");
    return settings.auto_update_links === 1;
  }

  getTextReadSettings(): { textWarningMiB: number; textMaxMiB: number } {
    const settings = this.database
      .query<{ textWarningMiB: number; textMaxMiB: number }, []>(
        "SELECT text_warning_mib AS textWarningMiB, text_max_mib AS textMaxMiB FROM asset_settings WHERE id = 1",
      )
      .get();
    if (!settings) throw new Error("asset_settings_unavailable");
    return settings;
  }

  setServerSettings({
    assetDirectory,
    autoUpdateLinks,
    textWarningMiB,
    textMaxMiB,
  }: {
    assetDirectory: string;
    autoUpdateLinks?: boolean;
    textWarningMiB?: number;
    textMaxMiB?: number;
  }): void {
    this.transaction(() => {
      this.database
        .query("INSERT OR IGNORE INTO asset_directories (path) VALUES (?)")
        .run(assetDirectory);
      this.database
        .query("UPDATE asset_settings SET asset_directory = ? WHERE id = 1")
        .run(assetDirectory);
      if (autoUpdateLinks !== undefined)
        this.database
          .query("UPDATE link_settings SET auto_update_links = ? WHERE id = 1")
          .run(autoUpdateLinks ? 1 : 0);
      if (textWarningMiB !== undefined)
        this.database
          .query("UPDATE asset_settings SET text_warning_mib = ? WHERE id = 1")
          .run(textWarningMiB);
      if (textMaxMiB !== undefined)
        this.database
          .query("UPDATE asset_settings SET text_max_mib = ? WHERE id = 1")
          .run(textMaxMiB);
    });
  }

  listAssetDirectories(): string[] {
    return this.database
      .query<{ path: string }, []>(
        "SELECT path FROM asset_directories ORDER BY path",
      )
      .all()
      .map(({ path }) => path);
  }

  recordAssetReferences(
    references: readonly AssetReference[],
    observedAt: string,
  ): void {
    if (references.length === 0) return;
    this.transaction(() => {
      const statement = this.database.query(
        `INSERT INTO asset_reference_history (
          asset_path, source_path, kind, first_seen_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(asset_path, source_path, kind) DO UPDATE SET
          last_seen_at = excluded.last_seen_at`,
      );
      for (const reference of references) {
        statement.run(
          reference.assetPath,
          reference.sourcePath,
          reference.kind,
          observedAt,
          observedAt,
        );
      }
    });
  }

  listAssetReferenceHistory(assetPath: string): AssetReferenceHistory[] {
    return this.database
      .query<
        {
          source_path: string;
          kind: AssetReferenceKind;
          last_seen_at: string;
        },
        [string]
      >(
        `SELECT source_path, kind, last_seen_at
         FROM asset_reference_history
         WHERE asset_path = ?
         ORDER BY last_seen_at DESC, source_path, kind`,
      )
      .all(assetPath)
      .map((row) => ({
        sourcePath: row.source_path,
        kind: row.kind,
        lastSeenAt: row.last_seen_at,
      }));
  }

  markRolledBack(operationId: string): void {
    this.markTerminal(operationId, "rolled_back");
  }

  markConflict(operationId: string): void {
    this.markTerminal(operationId, "conflict");
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    try {
      this.database.close(false);
    } finally {
      this.onClose?.();
    }
  }

  private insertRevision(revision: RevisionRecord): void {
    this.database
      .query(
        `INSERT INTO revisions (
          path, revision, operation_id, actor, client, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        revision.path,
        revision.revision,
        revision.operationId,
        revision.actor,
        revision.client,
        revision.observedAt,
      );
  }

  private markTerminal(
    operationId: string,
    state: "rolled_back" | "conflict",
  ): void {
    const result = this.database
      .query(
        `UPDATE operations SET state = ?, completed_at = ?
         WHERE operation_id = ? AND state = 'pending'`,
      )
      .run(state, new Date().toISOString(), operationId);
    if (result.changes !== 1) throw new Error("operation_not_pending");
  }

  private transaction(run: () => void): void {
    if (this.database.inTransaction) {
      run();
      return;
    }
    this.database.exec("BEGIN IMMEDIATE");
    try {
      run();
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}
