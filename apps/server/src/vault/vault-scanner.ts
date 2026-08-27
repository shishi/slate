import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { isMap, parseDocument } from "yaml";
import type { VaultReader } from "./vault-reader";

export type ScanIssueCode =
  | "broken_markdown_link"
  | "broken_wikilink"
  | "invalid_frontmatter"
  | "missing_timestamp"
  | "symlink_unsupported"
  | "unsupported_encoding"
  | "unsupported_path"
  | "vault_unavailable";

export type ScanIssue = { code: ScanIssueCode; path: string };
export type ScanState = {
  status: "idle" | "running" | "complete";
  progress: { completed: number; total: number };
  issues: ScanIssue[];
  limitations: string[];
};

type Candidate = { path: string; symlink: boolean };
type Listener = (state: ScanState) => void;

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
  const match = withoutBom.match(
    /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m,
  );
  if (!match) return "missing_timestamp";
  const document = parseDocument(match[1]);
  if (document.errors.length > 0 || !isMap(document.contents)) {
    return "invalid_frontmatter";
  }
  return document.has("created_at") && document.has("updated_at")
    ? undefined
    : "missing_timestamp";
}

function normalizeReference(
  path: string,
  reference: string,
): string | undefined {
  const raw = reference.split("#", 1)[0].trim();
  let clean = raw;
  try {
    clean = decodeURIComponent(raw);
  } catch {}
  if (!clean || clean.startsWith("/") || clean.includes("://"))
    return undefined;
  const combined = resolve("/", dirname(path), clean);
  const normalized = relative("/", combined).split(sep).join("/");
  return normalized === ".." || normalized.startsWith("../")
    ? undefined
    : normalized;
}

function wikiReferences(source: string): string[] {
  return [
    ...source.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g),
  ].map((match) => match[1].trim());
}

function markdownReferences(source: string): string[] {
  return [
    ...source.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+[^)]*)?\)/g),
  ].map((match) => match[1]);
}

export class VaultScanner {
  state: ScanState = {
    status: "idle",
    progress: { completed: 0, total: 0 },
    issues: [],
    limitations: [
      "Reference checks cover wikilinks and relative Markdown links only.",
    ],
  };
  private readonly listeners = new Set<Listener>();

  constructor(private readonly reader: VaultReader) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.state.status === "running") throw new Error("scan_in_progress");
    this.state = {
      status: "running",
      progress: { completed: 0, total: 0 },
      issues: [],
      limitations: [
        "Reference checks cover wikilinks and relative Markdown links only.",
      ],
    };
    this.publish();
    try {
      const candidates = await this.collectCandidates();
      this.state.progress.total = candidates.length;
      this.publish();
      const existingPaths = new Set(
        candidates
          .filter((candidate) => !candidate.symlink)
          .map((candidate) => candidate.path),
      );
      const markdown = new Map<string, string>();
      for (const candidate of candidates) {
        try {
          if (candidate.symlink) {
            this.addIssue("symlink_unsupported", candidate.path);
          } else {
            const file = await this.reader.read(candidate.path);
            if (file.kind === "binary") {
              if (file.reason === "unsupported_encoding")
                this.addIssue("unsupported_encoding", candidate.path);
            } else if (extname(candidate.path).toLowerCase() === ".md") {
              markdown.set(candidate.path, file.content);
              const issue = frontmatterIssue(file.content);
              if (issue) this.addIssue(issue, candidate.path);
            }
          }
        } catch {
          this.addIssue("vault_unavailable", candidate.path);
        } finally {
          this.state.progress.completed += 1;
          this.publish();
        }
      }
      for (const [path, source] of markdown) {
        for (const reference of wikiReferences(source)) {
          const exact = normalizeReference(path, reference);
          const markdownDefault =
            exact && extname(exact) === "" ? `${exact}.md` : exact;
          if (
            exact &&
            !existingPaths.has(exact) &&
            !(markdownDefault && existingPaths.has(markdownDefault))
          ) {
            this.addIssue("broken_wikilink", path);
          }
        }
        for (const reference of markdownReferences(source)) {
          const target = normalizeReference(path, reference);
          if (target && !existingPaths.has(target))
            this.addIssue("broken_markdown_link", path);
        }
      }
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

  private async collectCandidates(): Promise<Candidate[]> {
    const root = resolve(this.reader.root);
    const candidates: Candidate[] = [];
    const visit = async (directory: string): Promise<void> => {
      const directoryPath = relative(root, directory).split(sep).join("/");
      let entries: Dirent[];
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        this.addIssue("vault_unavailable", directoryPath);
        return;
      }
      for (const entry of entries) {
        if (isExcluded(entry.name)) continue;
        const absolute = resolve(directory, entry.name);
        const path = relative(root, absolute).split(sep).join("/");
        if (entry.name.includes("\\")) {
          this.addIssue("unsupported_path", path);
          continue;
        }
        let status: Awaited<ReturnType<typeof lstat>>;
        try {
          status = await lstat(absolute);
        } catch {
          this.addIssue("vault_unavailable", path);
          continue;
        }
        if (status.isSymbolicLink()) {
          candidates.push({ path, symlink: true });
        } else if (status.isDirectory()) {
          await visit(absolute);
        } else if (status.isFile()) {
          candidates.push({ path, symlink: false });
        }
      }
    };
    await visit(root);
    return candidates.sort((left, right) => comparePath(left.path, right.path));
  }
}
