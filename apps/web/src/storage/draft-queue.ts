import {
  type BrowserMutationGate,
  consumeMutationClaim,
  createBrowserMutationGate,
  MutationPathError,
  readMutationClaim,
  registerDraftMutationClaim,
} from "./browser-mutation";
import type { SlateDatabase } from "./database";
import { writeDraft } from "./database";

export type DraftSnapshot = {
  path: string;
  revision: number;
  baseRevision?: string;
  content: string;
  updatedAt: number;
};

export type DraftStatus =
  | "draft_saving"
  | "draft_saved"
  | "draft_error"
  | "stale_path_error"
  | "quota_error";

type Deferred = {
  resolve: () => void;
  reject: (error: unknown) => void;
};

type PendingWrite = {
  snapshot: DraftSnapshot;
  waiters: Deferred[];
};

export type DraftQueueOptions = {
  database: SlateDatabase;
  mutationGate?: BrowserMutationGate;
  onStatus?: (status: DraftStatus) => void;
  write?: (database: SlateDatabase, snapshot: DraftSnapshot) => Promise<void>;
};

export class DraftQueue {
  readonly #database: SlateDatabase;
  readonly #onStatus: (status: DraftStatus) => void;
  readonly #write: NonNullable<DraftQueueOptions["write"]>;
  readonly #mutationGate: BrowserMutationGate;
  #pending: PendingWrite | null = null;
  #running: Promise<void> | null = null;
  #lastError: unknown = null;

  constructor({
    database,
    mutationGate = createBrowserMutationGate(),
    onStatus = () => undefined,
    write = writeDraft,
  }: DraftQueueOptions) {
    this.#database = database;
    this.#mutationGate = mutationGate;
    this.#onStatus = onStatus;
    this.#write = write;
  }

  enqueue(snapshot: DraftSnapshot): Promise<void> {
    this.#lastError = null;
    const promise = new Promise<void>((resolve, reject) => {
      const waiter = { resolve, reject };
      if (this.#pending) {
        this.#pending.snapshot = snapshot;
        this.#pending.waiters.push(waiter);
      } else {
        this.#pending = { snapshot, waiters: [waiter] };
      }
    });
    this.#startWriter();
    return promise;
  }

  async flush(): Promise<void> {
    this.#startWriter();
    while (this.#running) await this.#running;
    if (this.#lastError) throw this.#lastError;
  }

  #startWriter(): void {
    if (this.#running || !this.#pending) return;
    const running = this.#writeLoop();
    this.#running = running;
    void running.finally(() => {
      if (this.#running === running) this.#running = null;
      if (this.#pending && !this.#lastError) this.#startWriter();
    });
  }

  async #writeLoop(): Promise<void> {
    while (this.#pending) {
      const current = this.#pending;
      this.#pending = null;
      this.#onStatus("draft_saving");
      try {
        const registered = await registerDraftMutationClaim(
          this.#database,
          current.snapshot,
        );
        await this.#mutationGate.runExclusive(async () => {
          const claim = await readMutationClaim(
            this.#database,
            registered.claimId,
          );
          if (claim?.kind !== "draft") {
            throw new Error("mutation_claim_unavailable");
          }
          if (claim.errorCode === "stale_mutation_path") {
            throw new MutationPathError("stale_mutation_path");
          }
          await this.#write(this.#database, {
            ...claim.payload,
            path: claim.effectivePath,
          });
          const intent = claim.moveIntentId
            ? await this.#database.get("moveIntents", claim.moveIntentId)
            : undefined;
          if (intent?.status === "moving") {
            throw new MutationPathError("move_reconciliation_pending");
          }
          if (intent?.status === "conflict") {
            throw new MutationPathError("move_reconciliation_conflict");
          }
          await consumeMutationClaim(this.#database, claim);
        });
        this.#onStatus("draft_saved");
        for (const waiter of current.waiters) waiter.resolve();
      } catch (error) {
        this.#lastError = error;
        this.#onStatus(
          error instanceof DOMException && error.name === "QuotaExceededError"
            ? "quota_error"
            : error instanceof MutationPathError &&
                error.code === "stale_mutation_path"
              ? "stale_path_error"
              : "draft_error",
        );
        for (const waiter of current.waiters) waiter.reject(error);
        return;
      }
    }
  }
}
