import {
  type DBSchema,
  deleteDB,
  type IDBPDatabase,
  type IDBPTransaction,
  openDB,
} from "idb";
import type { DraftSnapshot } from "./draft-queue";

export type ReplicaRecord = {
  path: string;
  kind: "metadata" | "text" | "html" | "binary" | "other";
  revision: string;
  size: number;
  synced: boolean;
  lastAccessed: number;
  onlineOnly: boolean;
  entryType?: "directory" | "file";
  hidden?: boolean;
};

export type PendingOperationRecord = {
  operationId: string;
  path: string;
  baseRevision: string;
  content: string;
  createdAt: number;
};

export type ConflictRecord = Omit<PendingOperationRecord, "content"> & {
  localValue: string;
  serverValue: string;
  serverRevision: string;
};

export type SettingRecord = {
  key: "persistentStorage";
  value: boolean;
};

export type MoveRedirectMapping = {
  sourcePath: string;
  destinationPath: string;
  baseRevision: string;
};

export type MoveIntentRecord = {
  operationId: string;
  actor: string;
  client: string;
  sourcePath: string;
  destinationPath: string;
  baseRevision?: string;
  createdAt: number;
  status: "moving" | "completed" | "conflict";
  mappings: MoveRedirectMapping[];
};

export interface SlateDatabaseSchema extends DBSchema {
  drafts: {
    key: string;
    value: DraftSnapshot;
  };
  replica: {
    key: string;
    value: ReplicaRecord;
  };
  pendingOperations: {
    key: string;
    value: PendingOperationRecord;
  };
  conflicts: {
    key: string;
    value: ConflictRecord;
  };
  settings: {
    key: string;
    value: SettingRecord;
  };
  moveIntents: {
    key: string;
    value: MoveIntentRecord;
  };
}

export type SlateDatabase = IDBPDatabase<SlateDatabaseSchema>;

export function openSlateDatabase(name = "slate"): Promise<SlateDatabase> {
  return openDB<SlateDatabaseSchema>(name, 3, {
    upgrade(database, oldVersion) {
      if (oldVersion < 1) {
        database.createObjectStore("drafts", { keyPath: "path" });
      }
      if (oldVersion < 2) {
        database.createObjectStore("replica", { keyPath: "path" });
        database.createObjectStore("pendingOperations", {
          keyPath: "operationId",
        });
        database.createObjectStore("conflicts", { keyPath: "operationId" });
        database.createObjectStore("settings", { keyPath: "key" });
      }
      if (oldVersion < 3) {
        database.createObjectStore("moveIntents", { keyPath: "operationId" });
      }
    },
  });
}

export async function deleteSlateDatabase(name = "slate"): Promise<void> {
  await deleteDB(name);
}

export async function writeDraft(
  database: SlateDatabase,
  snapshot: DraftSnapshot,
): Promise<void> {
  let transaction: IDBPTransaction<
    SlateDatabaseSchema,
    ["drafts"],
    "readwrite"
  >;
  try {
    transaction = database.transaction("drafts", "readwrite", {
      durability: "strict",
    });
  } catch {
    transaction = database.transaction("drafts", "readwrite");
  }
  await transaction.store.put(snapshot);
  await transaction.done;
}
