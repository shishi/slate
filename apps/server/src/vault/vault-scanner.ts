import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { extname, relative, resolve, sep } from "node:path";
import { isMap, parseDocument } from "yaml";
import type {
  AssetReference,
  AssetReferenceHistory,
  AssetReferenceKind,
  Ledger,
} from "../storage/ledger";
import { resolveVaultReferences } from "./asset-references";
import {
  type DocumentLink,
  type DocumentReferenceIndex,
  type DocumentReferences,
  indexDocumentLinks,
  referencesForDocument,
  referencesForDocuments,
} from "./document-references";
import { isMarkdownPath } from "./markdown-path";
import {
  isExcludedVaultEntry as isExcluded,
  type VaultReadAccess,
  type VaultReader,
} from "./vault-reader";

export type ScanIssueCode =
  | "broken_markdown_link"
  | "broken_wikilink"
  | "invalid_frontmatter"
  | "missing_timestamp"
  | "reference_history_unavailable"
  | "reference_source_too_complex"
  | "reference_source_unreadable"
  | "symlink_unsupported"
  | "unsupported_encoding"
  | "unsupported_path"
  | "vault_unavailable";

export type ScanIssue = { code: ScanIssueCode; path: string };
export type OrphanAsset = {
  path: string;
  size: number;
  updatedAt: string;
  reason: "no_current_reference";
  knownReferences: AssetReferenceHistory[];
};
export type ScanState = {
  status: "idle" | "running" | "complete";
  progress: { completed: number; total: number };
  issues: ScanIssue[];
  limitations: string[];
  orphanAnalysisComplete: boolean;
  orphanAssets: OrphanAsset[];
};

type Candidate = {
  path: string;
  symlink: boolean;
  size: number;
  updatedAt: string;
};
type Listener = (state: ScanState) => void;
type ScannerOptions = {
  ledger?: Pick<
    Ledger,
    | "recordAssetReferences"
    | "listAssetReferenceHistory"
    | "listAssetDirectories"
  >;
  now?: () => string;
  readAccess?: VaultReadAccess;
};

const SCAN_LIMITATIONS = [
  "Reference analysis is conservative and may retain assets mentioned in comments or code examples.",
  "Reference analysis does not fully decode CSS escapes or every HTML named entity; review candidates before trashing.",
  "Document link analysis skips Markdown with more than 8,192 link delimiters and reports an incomplete result.",
];

export function isReferenceSourcePath(path: string): boolean {
  const extension = extname(path).toLowerCase();
  return (
    isMarkdownPath(path) ||
    extension === ".html" ||
    extension === ".htm" ||
    extension === ".css"
  );
}

function comparePath(left: string, right: string): number {
  const leftFolded = left.toLocaleLowerCase("en-US");
  const rightFolded = right.toLocaleLowerCase("en-US");
  return leftFolded < rightFolded
    ? -1
    : leftFolded > rightFolded
      ? 1
      : left < right
        ? -1
        : left > right
          ? 1
          : 0;
}

function frontmatterIssue(source: string): ScanIssueCode | undefined {
  const withoutBom = source.startsWith("\ufeff") ? source.slice(1) : source;
  const opening = withoutBom.match(/^---[ \t]*(?:\r?\n|$)/);
  if (!opening) return "missing_timestamp";
  const remaining = withoutBom.slice(opening[0].length);
  const closing = remaining.match(/^---[ \t]*(?:\r?\n|$)/m);
  if (!closing || closing.index === undefined) return "invalid_frontmatter";
  const document = parseDocument(remaining.slice(0, closing.index));
  if (document.errors.length > 0 || !isMap(document.contents)) {
    return "invalid_frontmatter";
  }
  return document.has("created_at") && document.has("updated_at")
    ? undefined
    : "missing_timestamp";
}

export class VaultScanner {
  state: ScanState = {
    status: "idle",
    progress: { completed: 0, total: 0 },
    issues: [],
    limitations: SCAN_LIMITATIONS,
    orphanAnalysisComplete: false,
    orphanAssets: [],
  };
  private readonly listeners = new Set<Listener>();
  private readonly referenceHistory = new Map<string, AssetReferenceHistory>();
  private documentLinks: DocumentLink[] = [];
  private documentPaths: string[] = [];
  private documentReferenceAnalysisComplete = false;
  private referenceTraversalComplete = true;

  constructor(
    private readonly reader: VaultReader,
    private readonly options: ScannerOptions = {},
  ) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  referencesFor(path: string): DocumentReferences {
    return referencesForDocument(
      path,
      this.state.status,
      this.documentReferenceAnalysisComplete,
      this.documentLinks,
    );
  }

  referenceIndex(): DocumentReferenceIndex {
    return {
      status: this.state.status,
      analysisComplete:
        this.state.status === "complete" &&
        this.documentReferenceAnalysisComplete,
      documents: referencesForDocuments(
        this.documentPaths,
        this.state.status,
        this.documentReferenceAnalysisComplete,
        this.documentLinks,
      ),
    };
  }

  async start(): Promise<void> {
    if (this.state.status === "running") throw new Error("scan_in_progress");
    this.state = {
      status: "running",
      progress: { completed: 0, total: 0 },
      issues: [],
      limitations: SCAN_LIMITATIONS,
      orphanAnalysisComplete: false,
      orphanAssets: [],
    };
    this.documentLinks = [];
    this.documentPaths = [];
    this.documentReferenceAnalysisComplete = false;
    this.publish();
    try {
      const assetDirectories = this.options.ledger?.listAssetDirectories() ?? [
        "_assets",
      ];
      const isAssetPath = (path: string) =>
        assetDirectories.some((directory) => path.startsWith(`${directory}/`));
      this.referenceTraversalComplete = true;
      const candidates = await (this.options.readAccess
        ? this.options.readAccess(() => this.collectCandidates())
        : this.collectCandidates());
      let referenceAnalysisComplete = this.referenceTraversalComplete;
      this.state.progress.total = candidates.length;
      this.publish();
      const existingPaths = new Set(
        candidates.map((candidate) => candidate.path),
      );
      this.documentPaths = [...existingPaths];
      const referenceSources: Array<{
        kind: AssetReferenceKind;
        path: string;
        source: string;
      }> = [];
      for (let offset = 0; offset < candidates.length; offset += 32) {
        const batch = candidates.slice(offset, offset + 32);
        const reads = await Promise.allSettled(
          batch.map((candidate) =>
            candidate.symlink
              ? undefined
              : this.reader.readForSearch(candidate.path),
          ),
        );
        for (const [index, candidate] of batch.entries()) {
          try {
            const read = reads[index];
            if (read.status === "rejected") throw read.reason;
            const file = read.value;
            if (file) {
              if (file.kind === "binary") {
                // ZIP attachments are binary by design, not text with a broken encoding.
                if (
                  file.reason === "unsupported_encoding" &&
                  file.mediaType !== "application/zip"
                )
                  this.addIssue("unsupported_encoding", candidate.path);
                if (isReferenceSourcePath(candidate.path)) {
                  referenceAnalysisComplete = false;
                  this.addIssue("reference_source_unreadable", candidate.path);
                }
              } else if (file.kind === "text") {
                const extension = extname(candidate.path).toLowerCase();
                if (isMarkdownPath(candidate.path)) {
                  referenceSources.push({
                    kind: "markdown",
                    path: candidate.path,
                    source: file.content,
                  });
                  const issue = frontmatterIssue(file.content);
                  if (issue) this.addIssue(issue, candidate.path);
                } else if (extension === ".html" || extension === ".htm") {
                  referenceSources.push({
                    kind: "html",
                    path: candidate.path,
                    source: file.content,
                  });
                } else if (extension === ".css") {
                  referenceSources.push({
                    kind: "css",
                    path: candidate.path,
                    source: file.content,
                  });
                }
              }
            }
          } catch {
            if (isReferenceSourcePath(candidate.path)) {
              referenceAnalysisComplete = false;
            }
            this.addIssue("vault_unavailable", candidate.path);
          } finally {
            this.state.progress.completed += 1;
            this.publish();
          }
        }
      }
      let documentReferenceAnalysisComplete = referenceAnalysisComplete;
      this.documentLinks = indexDocumentLinks(
        referenceSources,
        existingPaths,
        (path) => {
          documentReferenceAnalysisComplete = false;
          this.addIssue("reference_source_too_complex", path);
        },
      );
      this.documentReferenceAnalysisComplete =
        documentReferenceAnalysisComplete;
      for (const link of this.documentLinks) {
        if (link.targetPath) continue;
        if (link.kind === "wiki") {
          this.addIssue("broken_wikilink", link.sourcePath);
        } else if (link.kind === "markdown") {
          this.addIssue("broken_markdown_link", link.sourcePath);
        }
      }
      const observedAt = this.options.now?.() ?? new Date().toISOString();
      const references = this.assetReferences(
        referenceSources,
        existingPaths,
        observedAt,
        isAssetPath,
      );
      try {
        this.options.ledger?.recordAssetReferences(references, observedAt);
      } catch {
        this.addIssue("reference_history_unavailable", "");
      }
      const referencedAssets = new Set(
        references.map((reference) => reference.assetPath),
      );
      this.state.orphanAssets = referenceAnalysisComplete
        ? candidates
            .filter(
              (candidate) =>
                !candidate.symlink &&
                isAssetPath(candidate.path) &&
                !referencedAssets.has(candidate.path),
            )
            .map((candidate) => ({
              path: candidate.path,
              size: candidate.size,
              updatedAt: candidate.updatedAt,
              reason: "no_current_reference" as const,
              knownReferences: this.knownReferences(candidate.path),
            }))
        : [];
      this.state.orphanAnalysisComplete = referenceAnalysisComplete;
    } catch {
      this.addIssue("vault_unavailable", "");
    } finally {
      this.state.issues.sort(
        (left, right) =>
          comparePath(left.path, right.path) ||
          comparePath(left.code, right.code),
      );
      this.state.status = "complete";
      this.publish();
    }
  }

  private addIssue(code: ScanIssueCode, path: string): void {
    if (
      !this.state.issues.some(
        (issue) => issue.code === code && issue.path === path,
      )
    ) {
      this.state.issues.push({ code, path });
    }
  }

  private publish(): void {
    for (const listener of this.listeners) listener(this.state);
  }

  private assetReferences(
    sources: readonly {
      kind: AssetReferenceKind;
      path: string;
      source: string;
    }[],
    existingPaths: ReadonlySet<string>,
    observedAt: string,
    isAssetPath: (path: string) => boolean,
  ): AssetReference[] {
    const references = new Map<string, AssetReference>();
    for (const source of sources) {
      for (const assetPath of resolveVaultReferences(source, existingPaths)) {
        if (!isAssetPath(assetPath)) continue;
        const reference = {
          assetPath,
          sourcePath: source.path,
          kind: source.kind,
        };
        const key = `${assetPath}\0${source.path}\0${source.kind}`;
        references.set(key, reference);
        this.referenceHistory.set(key, {
          sourcePath: source.path,
          kind: source.kind,
          lastSeenAt: observedAt,
        });
      }
    }
    return [...references.values()];
  }

  private knownReferences(assetPath: string): AssetReferenceHistory[] {
    let persisted: AssetReferenceHistory[] = [];
    try {
      persisted =
        this.options.ledger?.listAssetReferenceHistory(assetPath) ?? [];
    } catch {
      this.addIssue("reference_history_unavailable", "");
    }
    const combined = new Map<string, AssetReferenceHistory>();
    for (const reference of [
      ...persisted,
      ...[...this.referenceHistory.entries()]
        .filter(([key]) => key.startsWith(`${assetPath}\0`))
        .map(([, reference]) => reference),
    ]) {
      const key = `${reference.sourcePath}\0${reference.kind}`;
      const previous = combined.get(key);
      if (!previous || previous.lastSeenAt < reference.lastSeenAt) {
        combined.set(key, reference);
      }
    }
    return [...combined.values()].sort(
      (left, right) =>
        comparePath(right.lastSeenAt, left.lastSeenAt) ||
        comparePath(left.sourcePath, right.sourcePath) ||
        comparePath(left.kind, right.kind),
    );
  }

  private async collectCandidates(): Promise<Candidate[]> {
    const root = resolve(this.reader.root);
    const candidates: Candidate[] = [];
    const visit = async (directory: string): Promise<void> => {
      const directoryPath = relative(root, directory).split(sep).join("/");
      let entries: Dirent[];
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        this.referenceTraversalComplete = false;
        this.addIssue("vault_unavailable", directoryPath);
        return;
      }
      await Promise.all(
        entries.map(async (entry) => {
          if (isExcluded(entry.name)) return;
          const absolute = resolve(directory, entry.name);
          const path = relative(root, absolute).split(sep).join("/");
          if (entry.name.includes("\\")) {
            if (entry.isDirectory() || isReferenceSourcePath(path)) {
              this.referenceTraversalComplete = false;
            }
            this.addIssue("unsupported_path", path);
            return;
          }
          let status: Awaited<ReturnType<typeof lstat>>;
          try {
            status = await lstat(absolute);
          } catch {
            if (isReferenceSourcePath(path)) {
              this.referenceTraversalComplete = false;
            }
            this.addIssue("vault_unavailable", path);
            return;
          }
          if (status.isSymbolicLink()) {
            candidates.push({
              path,
              symlink: true,
              size: status.size,
              updatedAt: status.mtime.toISOString(),
            });
          } else if (status.isDirectory()) {
            await visit(absolute);
          } else if (status.isFile()) {
            candidates.push({
              path,
              symlink: false,
              size: status.size,
              updatedAt: status.mtime.toISOString(),
            });
          }
        }),
      );
    };
    await visit(root);
    return candidates.sort((left, right) => comparePath(left.path, right.path));
  }
}
