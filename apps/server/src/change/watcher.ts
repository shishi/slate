import { randomUUID } from "node:crypto";
import { relative, resolve, sep } from "node:path";
import { type FSWatcher, watch } from "chokidar";
import { VaultError } from "../domain/errors";
import type { Ledger, RevisionRecord } from "../storage/ledger";
import { VaultReader } from "../vault/vault-reader";

export type VaultWatcherOptions = {
  vaultRoot: string;
  ledger: Ledger;
  now?: () => Date;
  onRevision?: (record: RevisionRecord) => void;
  reconciliationIntervalMs?: number;
  watchFactory?: (
    path: string,
    options: Parameters<typeof watch>[1],
  ) => WatchBackend;
};

type WatchBackend = Pick<FSWatcher, "close" | "on" | "once">;

function isExcluded(name: string): boolean {
  return (
    name === ".git" ||
    name === ".DS_Store" ||
    name === "Thumbs.db" ||
    name.endsWith(".swp") ||
    name.endsWith("~") ||
    name.startsWith(".slate-tmp-")
  );
}

function ignored(root: string, candidate: string): boolean {
  const path = relative(root, resolve(candidate));
  if (path === "") return false;
  if (path === ".." || path.startsWith(`..${sep}`)) return true;
  return path.split(sep).some(isExcluded);
}

export class VaultWatcher {
  private work: Promise<void> = Promise.resolve();
  private failure: unknown;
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
      Pick<VaultWatcherOptions, "onRevision">,
  ) {
    const enqueue = (absolute: string): void => {
      if (this.closed) return;
      this.work = this.work
        .then(() => this.recordExternalRevision(absolute))
        .catch((error) => {
          this.failure ??= error;
        });
    };
    watcher.on("add", enqueue);
    watcher.on("change", enqueue);
    watcher.on("error", (error) => {
      this.failure ??= error;
    });
    this.scheduleReconciliation();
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
        .catch((error) => {
          this.failure ??= error;
        })
        .then(() => this.scheduleReconciliation());
    }, this.options.reconciliationIntervalMs);
  }

  private async reconcile(): Promise<void> {
    let entries: Awaited<ReturnType<VaultReader["listTree"]>>;
    try {
      entries = await new VaultReader(this.options.vaultRoot).listTree();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.type !== "file") continue;
      await this.recordExternalRevision(
        resolve(this.options.vaultRoot, entry.path),
      );
    }
  }

  private async recordExternalRevision(absolute: string): Promise<void> {
    const path = relative(this.options.vaultRoot, resolve(absolute))
      .split(sep)
      .join("/");
    if (!path || ignored(this.options.vaultRoot, absolute)) return;
    let revision: string;
    try {
      const content = await new VaultReader(this.options.vaultRoot).openContent(
        path,
      );
      try {
        revision = content.revision;
      } finally {
        await content.close();
      }
    } catch (error) {
      if (error instanceof VaultError) return;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return;
      if (code === "EACCES" || code === "EPERM") {
        this.failure ??= error;
        return;
      }
      throw error;
    }
    if (this.options.ledger.knowsRevision(path, revision)) {
      return;
    }
    const operationId = `external-${randomUUID()}`;
    const observedAt = this.options.now().toISOString();
    const result = {
      operationId,
      kind: "external" as const,
      path,
      revision,
      replayed: false,
      warnings: [],
    };
    this.options.ledger.recordPending({
      operationId,
      kind: "external",
      sourcePath: path,
      destinationPath: path,
      baseRevision: this.options.ledger.latestRevision(path)?.revision,
      intendedRevision: revision,
      actor: "external",
      client: "watcher",
      observedAt,
      payload: { result },
    });
    this.options.ledger.complete(operationId, result, {
      path,
      revision,
      actor: "external",
      client: "watcher",
      observedAt,
    });
    this.options.onRevision?.({
      path,
      revision,
      operationId,
      actor: "external",
      client: "watcher",
      observedAt,
    });
  }
}

export async function startVaultWatcher(
  options: VaultWatcherOptions,
): Promise<VaultWatcher> {
  const vaultRoot = resolve(options.vaultRoot);
  const watcher = (options.watchFactory ?? watch)(vaultRoot, {
    ignoreInitial: true,
    ignored: (candidate) => ignored(vaultRoot, candidate),
    awaitWriteFinish: {
      stabilityThreshold: 100,
      pollInterval: 20,
    },
  });
  try {
    await new Promise<void>((resolveReady, reject) => {
      watcher.once("ready", resolveReady);
      watcher.once("error", reject);
    });
  } catch (error) {
    await watcher.close().catch(() => {});
    throw error;
  }
  return new VaultWatcher(watcher, {
    vaultRoot,
    ledger: options.ledger,
    now: options.now ?? (() => new Date()),
    onRevision: options.onRevision,
    reconciliationIntervalMs: options.reconciliationIntervalMs ?? 60_000,
  });
}
