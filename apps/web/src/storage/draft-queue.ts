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
  onStatus?: (status: DraftStatus) => void;
  write?: (database: SlateDatabase, snapshot: DraftSnapshot) => Promise<void>;
};

export class DraftQueue {
  readonly #database: SlateDatabase;
  readonly #onStatus: (status: DraftStatus) => void;
  readonly #write: NonNullable<DraftQueueOptions["write"]>;
  #pending: PendingWrite | null = null;
  #running: Promise<void> | null = null;
  #lastError: unknown = null;

  constructor({
    database,
    onStatus = () => undefined,
    write = writeDraft,
  }: DraftQueueOptions) {
    this.#database = database;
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
        await this.#write(this.#database, current.snapshot);
        this.#onStatus("draft_saved");
        for (const waiter of current.waiters) waiter.resolve();
      } catch (error) {
        this.#lastError = error;
        this.#onStatus(
          error instanceof DOMException && error.name === "QuotaExceededError"
            ? "quota_error"
            : "draft_error",
        );
        for (const waiter of current.waiters) waiter.reject(error);
        return;
      }
    }
  }
}
