import { randomUUID } from "node:crypto";
import { relative, resolve, sep } from "node:path";
import { type FSWatcher, watch } from "chokidar";
import type { Ledger, RevisionRecord } from "../storage/ledger";
import { VaultReader } from "../vault/vault-reader";

export type VaultWatcherOptions = {
  vaultRoot: string;
  ledger: Ledger;
  now?: () => Date;
  onRevision?: (record: RevisionRecord) => void;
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

  constructor(
    private readonly watcher: WatchBackend,
    private readonly options: Required<
      Pick<VaultWatcherOptions, "vaultRoot" | "ledger" | "now">
    > &
      Pick<VaultWatcherOptions, "onRevision">,
  ) {
    const enqueue = (absolute: string): void => {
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
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.watcher.close();
    await this.work;
    if (this.failure) throw this.failure;
  }

  private async recordExternalRevision(absolute: string): Promise<void> {
    const path = relative(this.options.vaultRoot, resolve(absolute))
      .split(sep)
      .join("/");
    if (!path || path.startsWith("../")) return;
    const raw = await new VaultReader(this.options.vaultRoot).readRaw(path);
    if (this.options.ledger.knowsRevision(path, raw.revision)) {
      return;
    }
    const operationId = `external-${randomUUID()}`;
    const observedAt = this.options.now().toISOString();
    const result = {
      operationId,
      kind: "external" as const,
      path,
      revision: raw.revision,
      replayed: false,
      warnings: [],
    };
    this.options.ledger.recordPending({
      operationId,
      kind: "external",
      sourcePath: path,
      destinationPath: path,
      baseRevision: this.options.ledger.latestRevision(path)?.revision,
      intendedRevision: raw.revision,
      actor: "external",
      client: "watcher",
      observedAt,
      payload: { result },
    });
    this.options.ledger.complete(operationId, result, {
      path,
      revision: raw.revision,
      actor: "external",
      client: "watcher",
      observedAt,
    });
    this.options.onRevision?.({
      path,
      revision: raw.revision,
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
  });
}
