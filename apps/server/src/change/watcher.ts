import { statfs } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { type FSWatcher, watch } from "chokidar";
import { VaultError } from "../domain/errors";
import type { Ledger, RevisionRecord } from "../storage/ledger";
import type { RevisionStore } from "../storage/revision-store";
import {
  isExcludedVaultEntry as isExcluded,
  isFileChangedDuringRead,
  type VaultReadAccess,
  VaultReader,
} from "../vault/vault-reader";

export type VaultWatcherOptions = {
  vaultRoot: string;
  ledger: Ledger;
  revisionStore?: RevisionStore;
  onError?: (error: unknown) => void;
  now?: () => Date;
  onRevision?: (record: RevisionRecord) => void | Promise<void>;
  /** Runs for every file or folder event the watcher observes. */
  onChange?: () => void;
  reconciliationIntervalMs?: number;
  readAccess?: VaultReadAccess;
  watchFactory?: (
    path: string,
    options: Parameters<typeof watch>[1],
  ) => WatchBackend;
};

type WatchBackend = Pick<FSWatcher, "close" | "on" | "once">;

function ignored(root: string, candidate: string): boolean {
  const path = relative(root, resolve(candidate));
  if (path === "") return false;
  if (path === ".." || path.startsWith(`..${sep}`)) return true;
  return path.split(sep).some(isExcluded);
}

export class VaultWatcher {
  private work: Promise<void> = Promise.resolve();
  private failure: unknown;
  private lastErrorKey?: string;
  private closed = false;
  private reconciliationTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly watcher: WatchBackend,
    private readonly options: Required<
      Pick<
        VaultWatcherOptions,
        "vaultRoot" | "ledger" | "now" | "reconciliationIntervalMs"
      >
    > &
      Pick<
        VaultWatcherOptions,
        "onRevision" | "onError" | "onChange" | "revisionStore" | "readAccess"
      >,
  ) {
    const enqueue = (absolute: string): void => {
      if (this.closed) return;
      this.work = this.work
        .then(() => this.recordExternalRevision(absolute))
        .catch((error) => {
          this.reportError(error);
        });
    };
    watcher.on("add", enqueue);
    watcher.on("change", enqueue);
    watcher.on("error", (error) => {
      this.reportError(error);
    });
    this.scheduleReconciliation();
  }

  private reportError(error: unknown): void {
    this.failure ??= error;
    const systemError = error as NodeJS.ErrnoException;
    const key = systemError?.code
      ? `${systemError.code}:${systemError.syscall ?? ""}`
      : error instanceof Error
        ? `${error.name}:${error.message}`
        : String(error);
    if (key !== this.lastErrorKey) {
      this.lastErrorKey = key;
      this.options.onError?.(error);
    }
  }

  async captureInitial(): Promise<void> {
    this.work = this.work.then(() => this.reconcile(true));
    await this.work;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.reconciliationTimer);
    try {
      await this.watcher.close();
    } finally {
      await this.work;
    }
    if (this.failure) throw this.failure;
  }

  private scheduleReconciliation(): void {
    if (this.closed) return;
    this.reconciliationTimer = setTimeout(() => {
      this.work = this.work
        .then(() => this.reconcile())
        // Reconciliation covers events the watcher missed, including deletions.
        .then(() => this.options.onChange?.())
        .catch((error) => {
          this.reportError(error);
        })
        .then(() => this.scheduleReconciliation());
    }, this.options.reconciliationIntervalMs);
  }

  private async reconcile(initial = false): Promise<void> {
    let entries: Awaited<ReturnType<VaultReader["listTree"]>>;
    try {
      entries = await new VaultReader(
        this.options.vaultRoot,
        undefined,
        this.options.readAccess,
      ).listTree();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw error;
    }
    const files = entries.filter((entry) => entry.type === "file");
    if (initial) {
      const baselines: Parameters<
        Ledger["recordExternalRevisions"]
      >[0][number][] = [];
      try {
        let next = 0;
        const results = await Promise.allSettled(
          Array.from({ length: Math.min(16, files.length) }, async () => {
            while (next < files.length) {
              const entry = files[next++];
              await this.recordExternalRevision(
                resolve(this.options.vaultRoot, entry.path),
                true,
                baselines,
              );
            }
          }),
        );
        const failed = results.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      } finally {
        // Every baseline is durably captured before its ledger transaction commits.
        this.options.ledger.recordExternalRevisions(baselines);
      }
      return;
    }
    for (const entry of files) {
      try {
        await this.recordExternalRevision(
          resolve(this.options.vaultRoot, entry.path),
          initial,
        );
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  private async recordExternalRevision(
    absolute: string,
    initial = false,
    baselines?: Parameters<Ledger["recordExternalRevisions"]>[0][number][],
  ): Promise<void> {
    const path = relative(this.options.vaultRoot, resolve(absolute))
      .split(sep)
      .join("/");
    if (!path || ignored(this.options.vaultRoot, absolute)) return;
    let content: Awaited<ReturnType<VaultReader["openContent"]>>;
    try {
      content = await new VaultReader(
        this.options.vaultRoot,
        undefined,
        this.options.readAccess,
      ).openContent(path);
    } catch (error) {
      // A file written during the read is recorded after the change its write reports.
      if (error instanceof VaultError || isFileChangedDuringRead(error)) return;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return;
      if (code === "EACCES" || code === "EPERM") {
        this.reportError(error);
        return;
      }
      throw error;
    }
    try {
      const { revision } = content;
      const latest = this.options.ledger.latestRevision(path);
      if (
        this.options.ledger.knowsRevision(path, revision) &&
        (!this.options.revisionStore ||
          (await this.options.revisionStore.has(revision)))
      ) {
        if (
          initial &&
          latest?.revision === revision &&
          latest.actor === "external" &&
          latest.client === "watcher" &&
          this.options.ledger.getOperation(latest.operationId)?.kind ===
            "external"
        )
          await this.options.onRevision?.(latest);
        return;
      }
      await this.options.revisionStore?.captureStream(
        revision,
        content.stream(),
      );
      if (initial && !latest && baselines) {
        baselines.push({
          path,
          revision,
          observedAt: this.options.now().toISOString(),
          client: "baseline",
        });
        return;
      }
      const record = this.options.ledger.recordExternalRevision(
        path,
        revision,
        this.options.now().toISOString(),
        initial && !latest ? "baseline" : "watcher",
      );
      if (record && (!initial || latest))
        await this.options.onRevision?.(record);
    } catch (error) {
      if (isFileChangedDuringRead(error)) return;
      throw error;
    } finally {
      await content.close();
    }
  }
}

export async function startVaultWatcher(
  options: VaultWatcherOptions,
): Promise<VaultWatcher> {
  const vaultRoot = resolve(options.vaultRoot);
  // SMB2 directory watches retain child handles that block folder renames.
  const usePolling =
    process.platform === "linux" &&
    (await statfs(vaultRoot)).type >>> 0 === 0xfe534d42;
  const watcher = (options.watchFactory ?? watch)(vaultRoot, {
    usePolling,
    interval: 1_000,
    binaryInterval: 1_000,
    ignoreInitial: true,
    followSymlinks: false,
    // Reconciliation reads every file and reports one it cannot read. The
    // watch's own report could arrive before it is ready and stop startup.
    ignorePermissionErrors: true,
    ignored: (candidate) => ignored(vaultRoot, candidate),
    awaitWriteFinish: {
      stabilityThreshold: 100,
      pollInterval: 20,
    },
  });
  if (options.onChange) watcher.on("all", options.onChange);
  try {
    await new Promise<void>((resolveReady, reject) => {
      watcher.once("ready", resolveReady);
      watcher.once("error", reject);
    });
  } catch (error) {
    await watcher.close().catch(() => {});
    throw error;
  }
  const service = new VaultWatcher(watcher, {
    vaultRoot,
    ledger: options.ledger,
    now: options.now ?? (() => new Date()),
    onRevision: options.onRevision,
    onChange: options.onChange,
    revisionStore: options.revisionStore,
    onError: options.onError,
    reconciliationIntervalMs: options.reconciliationIntervalMs ?? 60_000,
    readAccess: options.readAccess,
  });
  try {
    if (options.revisionStore) await service.captureInitial();
    return service;
  } catch (error) {
    await service.close().catch(() => {});
    throw error;
  }
}
