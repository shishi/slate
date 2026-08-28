import type {
  DraftMutationClaim,
  MoveIntentRecord,
  MutationClaim,
  PendingMutationClaim,
  PendingOperationRecord,
  ReplicaRecord,
  SlateDatabase,
} from "./database";
import type { DraftSnapshot } from "./draft-queue";

const mutationLockName = "slate-browser-mutation";
let fallbackTail: Promise<void> = Promise.resolve();

export type BrowserMutationGate = {
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
};

export class MutationPathError extends Error {
  constructor(
    readonly code:
      | "move_reconciliation_pending"
      | "move_reconciliation_conflict"
      | "stale_mutation_path",
  ) {
    super(code);
  }
}

function availableLockManager(): LockManager | undefined {
  return typeof navigator === "undefined" ? undefined : navigator.locks;
}

export function createBrowserMutationGate(
  lockManager = availableLockManager(),
): BrowserMutationGate {
  if (lockManager) {
    return {
      runExclusive: (operation) =>
        lockManager.request(mutationLockName, { mode: "exclusive" }, operation),
    };
  }
  return {
    runExclusive: async (operation) => {
      const previous = fallbackTail;
      let release!: () => void;
      fallbackTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous.catch(() => undefined);
      try {
        return await operation();
      } finally {
        release();
      }
    },
  };
}

export type MutationPathResolution = {
  path: string;
  error?: MutationPathError;
  moveIntentId?: string;
};

function byCreatedAt(left: MoveIntentRecord, right: MoveIntentRecord): number {
  return (
    left.createdAt - right.createdAt ||
    left.operationId.localeCompare(right.operationId)
  );
}

function resolveFromRecords(
  intents: MoveIntentRecord[],
  replicas: ReplicaRecord[],
  path: string,
  baseRevision?: string,
): MutationPathResolution {
  let resolved = path;
  let moveIntentId: string | undefined;
  for (const intent of intents.sort(byCreatedAt)) {
    const mapping = intent.mappings.find(
      (candidate) =>
        candidate.sourcePath === resolved &&
        candidate.baseRevision === baseRevision,
    );
    if (!mapping) continue;
    if (intent.status === "moving") {
      return {
        path: mapping.destinationPath,
        error: new MutationPathError("move_reconciliation_pending"),
        moveIntentId: intent.operationId,
      };
    }
    if (intent.status === "conflict") {
      return {
        path: resolved,
        error: new MutationPathError("move_reconciliation_conflict"),
        moveIntentId: intent.operationId,
      };
    }
    if (replicas.some((replica) => replica.path === resolved)) continue;
    resolved = mapping.destinationPath;
    moveIntentId = intent.operationId;
  }
  return { path: resolved, moveIntentId };
}

function stalePathError(
  epoch: number,
  replicas: ReplicaRecord[],
  resolution: MutationPathResolution,
  path: string,
  baseRevision?: string,
): MutationPathError | undefined {
  if (
    epoch > 0 &&
    baseRevision !== undefined &&
    !resolution.moveIntentId &&
    !replicas.some((replica) => replica.path === path)
  ) {
    return new MutationPathError("stale_mutation_path");
  }
  return resolution.error;
}

async function retireRecreatedCompletedMappings(
  intents: MoveIntentRecord[],
  replicas: ReplicaRecord[],
  store: {
    delete(key: string): Promise<unknown>;
    put(value: MoveIntentRecord): Promise<unknown>;
  },
): Promise<MoveIntentRecord[]> {
  const retained: MoveIntentRecord[] = [];
  for (const intent of intents) {
    if (intent.status !== "completed") {
      retained.push(intent);
      continue;
    }
    const mappings = intent.mappings.filter(
      (mapping) =>
        !replicas.some((replica) => replica.path === mapping.sourcePath),
    );
    if (mappings.length === intent.mappings.length) {
      retained.push(intent);
      continue;
    }
    if (mappings.length === 0) {
      await store.delete(intent.operationId);
      continue;
    }
    const next = { ...intent, mappings };
    await store.put(next);
    retained.push(next);
  }
  return retained;
}

export async function resolveMutationPath(
  database: SlateDatabase,
  path: string,
  baseRevision?: string,
): Promise<MutationPathResolution> {
  const [intents, replicas] = await Promise.all([
    database.getAll("moveIntents"),
    database.getAll("replica"),
  ]);
  return resolveFromRecords(intents, replicas, path, baseRevision);
}

function claimKey(claimId: string): `mutationClaim:${string}` {
  return `mutationClaim:${claimId}`;
}

export async function registerDraftMutationClaim(
  database: SlateDatabase,
  snapshot: DraftSnapshot,
): Promise<DraftMutationClaim> {
  const claimId = crypto.randomUUID();
  const transaction = database.transaction(
    ["settings", "moveIntents", "replica"],
    "readwrite",
  );
  const [intents, replicas, epochRecord] = await Promise.all([
    transaction.objectStore("moveIntents").getAll(),
    transaction.objectStore("replica").getAll(),
    transaction.objectStore("settings").get("mutationEpoch"),
  ]);
  const activeIntents = await retireRecreatedCompletedMappings(
    intents,
    replicas,
    transaction.objectStore("moveIntents"),
  );
  const resolution = resolveFromRecords(
    activeIntents,
    replicas,
    snapshot.path,
    snapshot.baseRevision,
  );
  const error = stalePathError(
    typeof epochRecord?.value === "number" ? epochRecord.value : 0,
    replicas,
    resolution,
    snapshot.path,
    snapshot.baseRevision,
  );
  const claim: DraftMutationClaim = {
    claimId,
    kind: "draft",
    requestedPath: snapshot.path,
    effectivePath: resolution.path,
    baseRevision: snapshot.baseRevision,
    moveIntentId: resolution.moveIntentId,
    errorCode: error?.code,
    payload: snapshot,
  };
  await transaction
    .objectStore("settings")
    .put({ key: claimKey(claimId), value: claim });
  await transaction.done;
  return claim;
}

export async function registerPendingMutationClaim(
  database: SlateDatabase,
  operation: PendingOperationRecord,
): Promise<PendingMutationClaim> {
  const claimId = operation.operationId;
  const transaction = database.transaction(
    ["settings", "moveIntents", "replica"],
    "readwrite",
  );
  const settings = transaction.objectStore("settings");
  const key = claimKey(claimId);
  const [existing, intents, replicas, epochRecord] = await Promise.all([
    settings.get(key),
    transaction.objectStore("moveIntents").getAll(),
    transaction.objectStore("replica").getAll(),
    settings.get("mutationEpoch"),
  ]);
  if (existing && typeof existing.value === "object") {
    await transaction.done;
    if (existing.value.kind !== "pending") {
      throw new Error("mutation_claim_kind_mismatch");
    }
    return existing.value;
  }
  const activeIntents = await retireRecreatedCompletedMappings(
    intents,
    replicas,
    transaction.objectStore("moveIntents"),
  );
  const resolution = resolveFromRecords(
    activeIntents,
    replicas,
    operation.path,
    operation.baseRevision,
  );
  const error = stalePathError(
    typeof epochRecord?.value === "number" ? epochRecord.value : 0,
    replicas,
    resolution,
    operation.path,
    operation.baseRevision,
  );
  const claim: PendingMutationClaim = {
    claimId,
    kind: "pending",
    requestedPath: operation.path,
    effectivePath: resolution.path,
    baseRevision: operation.baseRevision,
    moveIntentId: resolution.moveIntentId,
    errorCode: error?.code,
    payload: operation,
  };
  await settings.put({ key, value: claim });
  await transaction.done;
  return claim;
}

export async function readMutationClaim(
  database: SlateDatabase,
  claimId: string,
): Promise<MutationClaim | undefined> {
  const record = await database.get("settings", claimKey(claimId));
  return record && typeof record.value === "object" ? record.value : undefined;
}

export async function consumeMutationClaim(
  database: SlateDatabase,
  claim: MutationClaim,
): Promise<void> {
  const transaction = database.transaction(
    ["settings", "moveIntents"],
    "readwrite",
  );
  await transaction.objectStore("settings").delete(claimKey(claim.claimId));
  if (claim.moveIntentId) {
    const moveIntents = transaction.objectStore("moveIntents");
    const intent = await moveIntents.get(claim.moveIntentId);
    if (intent?.status === "completed") {
      const mappings = intent.mappings.filter(
        (mapping) =>
          mapping.sourcePath !== claim.requestedPath ||
          mapping.destinationPath !== claim.effectivePath,
      );
      if (mappings.length === 0) {
        await moveIntents.delete(intent.operationId);
      } else {
        await moveIntents.put({ ...intent, mappings });
      }
    }
  }
  await transaction.done;
}
