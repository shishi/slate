import { operationId } from "../../ui/browser-crypto";
import { messages } from "../../ui/messages";
export const DOCUMENT_EDIT_LOCK_PREFIX = "slate-edit:";

export type SharedDocument = {
  value: string;
  revision: string;
  baselineValue: string;
  queuedOperationId?: string;
};

export type OwnershipState =
  | "following"
  | "acquiring"
  | "editing"
  | "transferring"
  | "error";

type Message =
  | { type: "hello" | "request"; sender: string }
  | { type: "snapshot"; sender: string; snapshot: SharedDocument }
  | { type: "denied"; sender: string; reason: string };

export function editingProtectionAvailable(): boolean {
  return Boolean(navigator.locks && typeof BroadcastChannel !== "undefined");
}

/**
 * Takes the edit lock of a document that is about to open, so that it can
 * appear ready for input. Resolves null while another tab edits or waits.
 */
export function claimDocument(path: string): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    navigator.locks
      .request(
        `${DOCUMENT_EDIT_LOCK_PREFIX}${path}`,
        { ifAvailable: true },
        (lock) => {
          if (lock === null) {
            resolve(null);
            return;
          }
          return new Promise<void>((release) => resolve(release));
        },
      )
      .catch(() => resolve(null));
  });
}

// The lock lasts for the selected document's editing lifetime. Short storage
// mutations continue to use the separate slate-browser-mutation lock.
export class DocumentOwnership {
  state: OwnershipState = "following";
  readonly #id = operationId();
  readonly #channel: BroadcastChannel;
  #waiting: AbortController | null = null;
  #release: (() => void) | null = null;
  #closed = false;
  #handoffRequested = false;
  #peers: "unknown" | "alone" | "shared" = "unknown";
  #lastPublished: SharedDocument | null = null;

  constructor(
    readonly path: string,
    readonly callbacks: {
      acquire: () => Promise<void>;
      snapshot: () => SharedDocument | null;
      follow: (snapshot: SharedDocument) => void;
      flush: () => Promise<string | null>;
      changed: (state: OwnershipState, reason?: string) => void;
    },
    /** Releases the lock from claimDocument; the content is already current. */
    claim?: () => void,
  ) {
    this.#channel = new BroadcastChannel(`slate-edit:${path}`);
    this.#channel.onmessage = (event: MessageEvent<Message>) => {
      if (this.#closed) return;
      const message = event.data;
      if (message.sender === this.#id) return;
      this.#peers = "shared";
      if (message.type === "hello") this.publish(true);
      if (message.type === "snapshot" && this.state === "following")
        callbacks.follow(message.snapshot);
      if (message.type === "denied" && this.state === "following")
        callbacks.changed(this.state, message.reason);
      if (message.type === "request") {
        if (this.state === "editing") void this.#handoff();
        else if (this.state === "acquiring") this.#handoffRequested = true;
        else if (this.state === "following") {
          // Put other waiters behind the requesting tab, which is already queued.
          this.#waiting?.abort();
          this.#enqueue();
        }
      }
    };
    if (claim) {
      this.state = "editing";
      this.#release = claim;
      void this.#findFollowers();
    } else this.#enqueue();
    this.#channel.postMessage({ type: "hello", sender: this.#id });
  }

  get canSave(): boolean {
    return this.state === "editing" || this.state === "transferring";
  }
  get canEdit(): boolean {
    return this.state === "editing";
  }

  #change(state: OwnershipState, reason?: string) {
    this.state = state;
    if (!this.#closed) this.callbacks.changed(state, reason);
  }

  async #findFollowers() {
    if (this.#peers !== "unknown") return;
    // Existing followers wait on this lock. A later hello takes precedence over the query.
    const locks = await navigator.locks.query?.().catch(() => undefined);
    if (this.#peers !== "unknown") return;
    this.#peers =
      !locks?.pending ||
      locks.pending.some(
        (lock) => lock.name === `${DOCUMENT_EDIT_LOCK_PREFIX}${this.path}`,
      )
        ? "shared"
        : "alone";
    // A claim can outlast the hello of a follower that opened meanwhile.
    this.publish();
  }

  #enqueue() {
    if (this.#closed) return;
    const waiting = new AbortController();
    this.#waiting = waiting;
    void navigator.locks
      .request(
        `${DOCUMENT_EDIT_LOCK_PREFIX}${this.path}`,
        { signal: waiting.signal },
        async () => {
          if (this.#closed) return;
          this.#waiting = null;
          const held = new Promise<void>((resolve) => {
            this.#release = resolve;
          });
          this.#change("acquiring");
          try {
            await this.callbacks.acquire();
            if (this.#closed) return;
            if (this.#handoffRequested) {
              this.#handoffRequested = false;
              // No input was enabled during acquisition, so this tab has no
              // unflushed edits. Leave the durable snapshot for the requester.
              this.#change("following");
              this.#release?.();
              this.#enqueue();
              return;
            }
            void this.#findFollowers();
            this.#change("editing");
            this.publish(true);
            await held;
          } catch {
            this.#change("error", messages.workspace.ownershipContentFailed);
          } finally {
            this.#release = null;
          }
        },
      )
      .catch(() => {
        if (!waiting.signal.aborted)
          this.#change("error", messages.workspace.ownershipFailed);
      });
  }

  request() {
    if (this.state !== "following") return;
    this.#channel.postMessage({ type: "request", sender: this.#id });
  }

  publish(force = false) {
    if (!this.canSave || this.#closed) return;
    if (
      !force &&
      (this.#peers === "alone" ||
        (this.#peers === "unknown" && !this.#lastPublished))
    )
      return;
    const snapshot = this.callbacks.snapshot();
    if (!snapshot) return;
    const previous = this.#lastPublished;
    if (
      !force &&
      previous?.value === snapshot.value &&
      previous.revision === snapshot.revision &&
      previous.baselineValue === snapshot.baselineValue &&
      previous.queuedOperationId === snapshot.queuedOperationId
    )
      return;
    this.#channel.postMessage({
      type: "snapshot",
      sender: this.#id,
      snapshot,
    });
    this.#lastPublished = snapshot;
  }

  async #handoff() {
    this.#change("transferring");
    let reason: string | null;
    try {
      reason = await this.callbacks.flush();
    } catch {
      reason = messages.workspace.handoffFailed;
    }
    if (this.#closed) return;
    if (reason) {
      this.#change("editing", reason);
      this.#channel.postMessage({ type: "denied", sender: this.#id, reason });
      return;
    }
    this.publish();
    this.#change("following");
    this.#release?.();
    this.#enqueue();
  }

  close() {
    this.#closed = true;
    this.state = "following";
    this.#waiting?.abort();
    this.#release?.();
    this.#channel.close();
  }
}
