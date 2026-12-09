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
  precedingOperationId?: string;
  draftId?: string;
  authoredAt?: string;
  frontmatterSource?: string;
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

type UnregisteredDraft = {
  snapshot: DraftSnapshot;
  error?: unknown;
  waiters?: Deferred[];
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
  readonly #pending: PendingWrite[] = [];
  readonly #unregistered = new Map<string, UnregisteredDraft>();
  #running: Promise<void> | null = null;
  #registrationTail: Promise<void> = Promise.resolve();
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
      const waiting = this.#unregistered.get(snapshot.path);
      if (waiting?.waiters) {
        waiting.snapshot = snapshot;
        waiting.waiters.push(waiter);
        return;
      }
      const waiters = [waiter];
      const unregistered: UnregisteredDraft = { snapshot, waiters };
      this.#unregistered.set(snapshot.path, unregistered);
      const registration = this.#registrationTail.then(async () => {
        delete unregistered.waiters;
        const claim = await this.#register(unregistered);
        const pending = this.#pending.find(
          (write) => write.snapshot.path === snapshot.path,
        );
        if (pending) {
          pending.snapshot = claim.payload;
          pending.waiters.push(...waiters);
        } else {
          this.#pending.push({ snapshot: claim.payload, waiters });
        }
        this.#startWriter();
      });
      this.#registrationTail = registration.catch((error) => {
        this.#lastError = error;
        this.#reportError(error);
        for (const waiter of waiters) waiter.reject(error);
      });
    });
    return promise;
  }

  async prepareForReload(): Promise<void> {
    await this.#waitForRegistrations();
    if (this.#unregistered.size === 0) return;

    this.#registrationTail = this.#registrationTail.then(async () => {
      for (const unregistered of [...this.#unregistered.values()]) {
        if (
          this.#unregistered.get(unregistered.snapshot.path) !== unregistered
        ) {
          continue;
        }
        try {
          await this.#register(unregistered);
        } catch {
          // A failed path must not prevent retrying the other paths.
        }
      }
    });
    await this.#waitForRegistrations();
    const remaining = this.#unregistered.values().next().value;
    if (remaining) throw remaining.error;
  }

  async #waitForRegistrations(): Promise<void> {
    let registrationTail: Promise<void>;
    do {
      registrationTail = this.#registrationTail;
      await registrationTail;
    } while (registrationTail !== this.#registrationTail);
  }

  async #register(unregistered: UnregisteredDraft) {
    try {
      const claim = await registerDraftMutationClaim(
        this.#database,
        unregistered.snapshot,
      );
      if (this.#unregistered.get(unregistered.snapshot.path) === unregistered) {
        this.#unregistered.delete(unregistered.snapshot.path);
      }
      return claim;
    } catch (error) {
      unregistered.error = error;
      throw error;
    }
  }

  async flush(): Promise<void> {
    await this.#registrationTail;
    this.#startWriter();
    while (this.#running) await this.#running;
    if (this.#lastError) throw this.#lastError;
  }

  #startWriter(): void {
    if (this.#running || this.#pending.length === 0) return;
    const running = this.#writeLoop();
    this.#running = running;
    void running.finally(() => {
      if (this.#running === running) this.#running = null;
      if (this.#pending.length > 0 && !this.#lastError) this.#startWriter();
    });
  }

  async #writeLoop(): Promise<void> {
    while (this.#pending.length > 0) {
      const current = this.#pending.shift();
      if (!current) return;
      this.#onStatus("draft_saving");
      try {
        await this.#mutationGate.runExclusive(async () => {
          const claim = await readMutationClaim(
            this.#database,
            `draft:${encodeURIComponent(current.snapshot.path)}`,
            "draft",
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
          if (intent?.status === "moving" && !intent.offline?.applied) {
            throw new MutationPathError("move_reconciliation_pending");
          }
          if (intent?.status === "conflict" && !intent.offline?.applied) {
            throw new MutationPathError("move_reconciliation_conflict");
          }
          await consumeMutationClaim(this.#database, claim);
          const coalescedIndex = this.#pending.findIndex(
            (pending) =>
              pending.snapshot.path === claim.requestedPath &&
              pending.snapshot.updatedAt <= claim.payload.updatedAt &&
              pending.snapshot.revision <= claim.payload.revision,
          );
          if (coalescedIndex >= 0) {
            const [coalesced] = this.#pending.splice(coalescedIndex, 1);
            current.waiters.push(...coalesced.waiters);
          }
        });
        this.#onStatus("draft_saved");
        for (const waiter of current.waiters) waiter.resolve();
      } catch (error) {
        await this.#registrationTail;
        const pending = this.#pending.splice(0);
        current.waiters.push(...pending.flatMap((write) => write.waiters));
        this.#lastError = error;
        this.#reportError(error);
        for (const waiter of current.waiters) waiter.reject(error);
        return;
      }
    }
  }

  #reportError(error: unknown): void {
    this.#onStatus(
      error instanceof DOMException && error.name === "QuotaExceededError"
        ? "quota_error"
        : error instanceof MutationPathError &&
            error.code === "stale_mutation_path"
          ? "stale_path_error"
          : "draft_error",
    );
  }
}
