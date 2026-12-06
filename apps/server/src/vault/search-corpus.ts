import {
  matchesSearchPath,
  type SearchDocument,
  type SearchOptions,
  type SearchResult,
  VaultSearchIndex,
} from "../../../../shared/vault-search";
import { VaultError } from "../domain/errors";
import { mediaTypeFor, type VaultReader } from "./vault-reader";

// Parsed fields for a Vault of ~6 MiB text take ~48 MiB; leave room for growth.
const MAX_CACHED_SEARCH_BYTES = 256 * 1024 * 1024;
const SYNC_DELAY_MS = 500;

type CorpusEntry = {
  size?: number;
  updatedAt?: string;
  document: SearchDocument;
  unavailable: boolean;
};

export type CorpusSearchResult = SearchResult & {
  size?: number;
  mediaType: string;
};

/**
 * Keeps every Vault file's searchable text in memory.
 *
 * With `watched`, the caller reports every change through `invalidate()`, so a
 * search reuses the corpus until a change arrives. Without it, each search
 * compares the tree against the corpus and rereads only changed files.
 */
export class VaultSearchCorpus {
  private readonly entries = new Map<string, CorpusEntry>();
  private readonly index = new VaultSearchIndex(MAX_CACHED_SEARCH_BYTES);
  private generation = 1;
  private syncedGeneration = 0;
  private syncing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private readLimit?: number;
  private readonly watched: boolean;

  constructor(
    private readonly reader: VaultReader,
    options: { watched?: boolean } = {},
  ) {
    this.watched = options.watched ?? false;
  }

  invalidate(): void {
    this.generation++;
    if (!this.watched) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.refresh().catch(() => {
        // The next search retries the sync and reports the failure.
      });
    }, SYNC_DELAY_MS);
    this.timer.unref?.();
  }

  /** Loads and parses the Vault so the first search does not pay for it. */
  async warm(): Promise<void> {
    await this.refresh();
    const documents = [...this.entries.values()].map((entry) => entry.document);
    for (let offset = 0; offset < documents.length; offset += 32) {
      this.index.prepare(documents.slice(offset, offset + 32));
      // Parsing is synchronous; yield so requests are served during warm-up.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  async search(
    query: string,
    options: SearchOptions,
  ): Promise<{ results: CorpusSearchResult[]; unavailablePaths: string[] }> {
    // A changed text size limit decides which files are readable at all.
    if (!this.watched || this.reader.maxReadBytes !== this.readLimit)
      this.generation++;
    await this.refresh();
    const entries = [...this.entries.values()].filter((entry) =>
      matchesSearchPath(entry.document.path, options.path),
    );
    return {
      results: this.index
        .search(
          entries.map((entry) => entry.document),
          query,
          options,
        )
        .map((result) => ({
          ...result,
          ...(this.entries.get(result.path)?.size !== undefined
            ? { size: this.entries.get(result.path)?.size }
            : {}),
          mediaType: mediaTypeFor(result.path),
        })),
      unavailablePaths: entries
        .filter((entry) => entry.unavailable)
        .map((entry) => entry.document.path)
        .sort(),
    };
  }

  private async refresh(): Promise<void> {
    const wanted = this.generation;
    while (this.syncedGeneration < wanted) {
      this.syncing ??= this.sync().finally(() => {
        this.syncing = undefined;
      });
      await this.syncing;
    }
  }

  private async sync(): Promise<void> {
    const generation = this.generation;
    const readLimit = this.reader.maxReadBytes;
    const rereadAll = readLimit !== this.readLimit;
    this.readLimit = readLimit;
    const files = (await this.reader.listTree()).filter(
      (entry) => entry.type === "file",
    );
    const present = new Set(files.map((entry) => entry.path));
    for (const path of this.entries.keys())
      if (!present.has(path)) {
        this.entries.delete(path);
        this.index.forget(path);
      }
    const changed = files.filter((entry) => {
      const current = this.entries.get(entry.path);
      return (
        rereadAll ||
        !current ||
        current.size !== entry.size ||
        current.updatedAt !== entry.updatedAt
      );
    });
    let failed = false;
    // Limit concurrent NAS reads to eight open files.
    for (let offset = 0; offset < changed.length; offset += 8) {
      await Promise.all(
        changed.slice(offset, offset + 8).map(async (entry) => {
          try {
            const file = await this.reader.readForSearch(entry.path);
            this.entries.set(entry.path, {
              size: file.size,
              updatedAt: entry.updatedAt,
              document: {
                path: entry.path,
                ...(file.kind === "text" ? { content: file.content } : {}),
                updatedAt: file.updatedAt,
              },
              unavailable: file.kind === "binary" && Boolean(file.reason),
            });
          } catch (error) {
            if (
              error instanceof VaultError &&
              error.code === "vault_path_not_found"
            ) {
              this.entries.delete(entry.path);
              this.index.forget(entry.path);
              return;
            }
            // Keep the entry unverified so the next search retries the read.
            failed = true;
            this.entries.set(entry.path, {
              size: entry.size,
              document: { path: entry.path, updatedAt: entry.updatedAt },
              unavailable: true,
            });
          }
        }),
      );
    }
    this.syncedGeneration = generation;
    if (failed) this.generation++;
  }
}
