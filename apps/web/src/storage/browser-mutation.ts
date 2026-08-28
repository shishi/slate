import type { MoveIntentRecord, SlateDatabase } from "./database";

const mutationLockName = "slate-browser-mutation";
let fallbackTail: Promise<void> = Promise.resolve();

export type BrowserMutationGate = {
  runExclusive<T>(operation: () => Promise<T>): Promise<T>;
};

export class MutationPathError extends Error {
  constructor(
    readonly code:
      | "move_reconciliation_pending"
      | "move_reconciliation_conflict",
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
};

function byCreatedAt(left: MoveIntentRecord, right: MoveIntentRecord): number {
  return (
    left.createdAt - right.createdAt ||
    left.operationId.localeCompare(right.operationId)
  );
}

export async function resolveMutationPath(
  database: SlateDatabase,
  path: string,
  baseRevision?: string,
): Promise<MutationPathResolution> {
  let resolved = path;
  for (const intent of (await database.getAll("moveIntents")).sort(
    byCreatedAt,
  )) {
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
      };
    }
    if (intent.status === "conflict") {
      return {
        path: resolved,
        error: new MutationPathError("move_reconciliation_conflict"),
      };
    }
    resolved = mapping.destinationPath;
  }
  return { path: resolved };
}
