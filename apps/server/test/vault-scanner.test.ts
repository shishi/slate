import { describe, expect, test } from "bun:test";
import { renameSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportTiming } from "../../../shared/test-timing";
import { createApp } from "../src/app";
import { Ledger } from "../src/storage/ledger";
import { resolveVaultReferences } from "../src/vault/asset-references";
import { indexDocumentLinks } from "../src/vault/document-references";
import { VaultReader } from "../src/vault/vault-reader";
import { VaultScanner } from "../src/vault/vault-scanner";

class PausingVaultReader extends VaultReader {
  readonly readStarted: Promise<void>;
  private markReadStarted!: () => void;
  private readonly resumed: Promise<void>;
  private resumeRead!: () => void;

  constructor(root: string) {
    super(root);
    this.readStarted = new Promise((resolve) => {
      this.markReadStarted = resolve;
    });
    this.resumed = new Promise((resolve) => {
      this.resumeRead = resolve;
    });
  }

  override async readForSearch(path: string) {
    this.markReadStarted();
    await this.resumed;
    return super.readForSearch(path);
  }

  resume(): void {
    this.resumeRead();
  }
}

describe("VaultScanner", () => {
  test(
    "scans 671 files with delayed reads without losing diagnostics or references",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "slate-scanner-bulk-"));
      await mkdir(join(root, "_assets"));
      try {
        for (let index = 0; index < 324; index++)
          await writeFile(
            join(root, `note-${index}.md`),
            `# ${index}\n${index ? "[[note-0]]\n" : ""}![kept](_assets/asset-0.png)\n${"body ".repeat(1400)}`,
          );
        for (let index = 0; index < 346; index++)
          await writeFile(
            join(root, "_assets", `asset-${index}.png`),
            Buffer.alloc(133_000, index % 256),
          );
        await writeFile(join(root, "legacy.sql"), new Uint8Array([0xc3, 0x28]));
        // Retain real reads while adding 8 ms of storage latency per operation.
        let active = 0;
        let peak = 0;
        const reader = new VaultReader(root, undefined, async (operation) => {
          peak = Math.max(peak, ++active);
          try {
            await Bun.sleep(8);
            return await operation();
          } finally {
            active--;
          }
        });
        const scanner = new VaultScanner(reader);
        const progress: number[] = [];
        scanner.subscribe((state) => progress.push(state.progress.completed));
        const started = performance.now();
        await scanner.start();
        const elapsedMs = performance.now() - started;
        expect(scanner.state.progress).toEqual({ completed: 671, total: 671 });
        expect(
          progress.every(
            (value, index) => !index || value >= progress[index - 1],
          ),
        ).toBe(true);
        expect(
          scanner.state.issues.filter(
            (issue) => issue.code === "unsupported_encoding",
          ),
        ).toEqual([{ code: "unsupported_encoding", path: "legacy.sql" }]);
        expect(
          scanner.state.issues.filter(
            (issue) => issue.code === "missing_timestamp",
          ),
        ).toHaveLength(324);
        expect(scanner.referencesFor("note-0.md").backlinks).toHaveLength(323);
        expect(scanner.referenceIndex().analysisComplete).toBe(true);
        expect(scanner.state.orphanAnalysisComplete).toBe(true);
        expect(scanner.state.orphanAssets).toHaveLength(345);
        expect(
          scanner.state.orphanAssets.some(
            (asset) => asset.path === "_assets/asset-0.png",
          ),
        ).toBe(false);
        expect(await readFile(join(root, "legacy.sql"))).toEqual(
          Buffer.from([0xc3, 0x28]),
        );
        expect(peak).toBeGreaterThan(1);
        reportTiming("initial Vault scan", elapsedMs, 2_000);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    { timeout: 15_000 },
  );

  test("requests invalid-frontmatter repair for an unclosed opening delimiter", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-scanner-unclosed-"));
    const source = "---\ncreated_at: old\nupdated_at: old\nbody\n";
    await writeFile(join(root, "unclosed.md"), source);
    try {
      const scanner = new VaultScanner(new VaultReader(root));
      await scanner.start();
      expect(scanner.state.issues).toEqual([
        { code: "invalid_frontmatter", path: "unclosed.md" },
      ]);
      expect(await readFile(join(root, "unclosed.md"), "utf8")).toBe(source);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("bounds work for a large malformed Markdown destination sequence", () => {
    const startedAt = performance.now();

    expect(
      resolveVaultReferences(
        {
          kind: "markdown",
          path: "note.md",
          source: "](".repeat(20_000),
        },
        new Set(["_assets/kept.png"]),
      ),
    ).toEqual([]);

    reportTiming(
      "resolve malformed Markdown references",
      performance.now() - startedAt,
      500,
    );
  });

  test("bounds structural link parsing for delimiter-heavy Markdown", () => {
    const limitedPaths: string[] = [];
    const startedAt = performance.now();

    expect(
      indexDocumentLinks(
        [
          {
            kind: "markdown",
            path: "malformed.md",
            source: "](".repeat(20_000),
          },
        ],
        new Set(),
        (path) => limitedPaths.push(path),
      ),
    ).toEqual([]);

    expect(limitedPaths).toEqual(["malformed.md"]);
    reportTiming(
      "index malformed Markdown links",
      performance.now() - startedAt,
      500,
    );
  });

  test("indexes basename fallbacks once for many wiki links", () => {
    const existingPaths = new Set(
      Array.from(
        { length: 10_000 },
        (_, index) => `archive/${index}/existing-${index}.md`,
      ),
    );
    const source = Array.from(
      { length: 1_000 },
      (_, index) => `[[missing-${index}]]`,
    ).join("\n");
    const startedAt = performance.now();

    expect(
      indexDocumentLinks(
        [{ kind: "markdown", path: "note.md", source }],
        existingPaths,
      ),
    ).toHaveLength(1_000);

    reportTiming("index wiki links", performance.now() - startedAt, 500);
  });

  test("reports delimiter-limited document links without disabling conservative orphan analysis", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-link-limit-"));
    await mkdir(join(root, "_assets"));
    await writeFile(join(root, "malformed.md"), "[".repeat(8_193));
    await writeFile(join(root, "_assets", "orphan.bin"), "asset");
    await writeFile(join(root, "_assets", ".__smb0006"), "pending deletion");

    try {
      const scanner = new VaultScanner(new VaultReader(root));
      await scanner.start();

      expect(scanner.referencesFor("malformed.md").analysisComplete).toBe(
        false,
      );
      expect(scanner.state.issues).toContainEqual({
        code: "reference_source_too_complex",
        path: "malformed.md",
      });
      expect(scanner.state.orphanAnalysisComplete).toBe(true);
      expect(scanner.state.orphanAssets.map((asset) => asset.path)).toEqual([
        "_assets/orphan.bin",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("indexes outgoing, backlink, and broken document references with preview-compatible wiki resolution", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-document-links-"));
    await mkdir(join(root, "notes"), { recursive: true });
    await mkdir(join(root, "projects"), { recursive: true });
    await mkdir(join(root, "one"), { recursive: true });
    await mkdir(join(root, "two"), { recursive: true });
    await mkdir(join(root, "site"), { recursive: true });
    await writeFile(
      join(root, "notes", "current.md"),
      [
        "[[Local#Section|Local alias]]",
        "[[Unique]]",
        "[[Unique]]",
        "[[Duplicate]]",
        "[Target](../target.md#part)",
        "[Missing](missing.md)",
      ].join("\n"),
    );
    await writeFile(join(root, "notes", "Local.md"), "# Local\n");
    await writeFile(join(root, "projects", "Unique.md"), "# Unique\n");
    await writeFile(join(root, "one", "Duplicate.md"), "# One\n");
    await writeFile(join(root, "two", "Duplicate.md"), "# Two\n");
    await writeFile(join(root, "target.md"), "# Target\n");
    await writeFile(
      join(root, "site", "index.html"),
      '<a href="../notes/current.md">Current</a>',
    );

    try {
      const scanner = new VaultScanner(new VaultReader(root));
      await scanner.start();

      expect(scanner.referencesFor("notes/current.md")).toEqual({
        path: "notes/current.md",
        status: "complete",
        analysisComplete: true,
        outgoing: [
          {
            kind: "wiki",
            sourcePath: "notes/current.md",
            rawTarget: "Local",
            targetPath: "notes/Local.md",
            occurrences: 1,
          },
          {
            kind: "wiki",
            sourcePath: "notes/current.md",
            rawTarget: "Unique",
            targetPath: "projects/Unique.md",
            occurrences: 2,
          },
          {
            kind: "markdown",
            sourcePath: "notes/current.md",
            rawTarget: "../target.md#part",
            targetPath: "target.md",
            occurrences: 1,
          },
        ],
        backlinks: [
          {
            kind: "html",
            sourcePath: "site/index.html",
            rawTarget: "../notes/current.md",
            targetPath: "notes/current.md",
            occurrences: 1,
          },
        ],
        broken: [
          {
            kind: "wiki",
            sourcePath: "notes/current.md",
            rawTarget: "Duplicate",
            occurrences: 1,
          },
          {
            kind: "markdown",
            sourcePath: "notes/current.md",
            rawTarget: "missing.md",
            occurrences: 1,
          },
        ],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("indexes .markdown sources and extensionless wiki targets", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "slate-markdown-extension-links-"),
    );
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "index.markdown"), "[[target]]\n");
    await writeFile(join(root, "target.markdown"), "# Target\n");

    try {
      const scanner = new VaultScanner(new VaultReader(root));
      await scanner.start();

      expect(scanner.referencesFor("index.markdown").outgoing).toEqual([
        {
          kind: "wiki",
          sourcePath: "index.markdown",
          rawTarget: "target",
          targetPath: "target.markdown",
          occurrences: 1,
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("matches preview URL safety when indexing standard document links", () => {
    const source = {
      kind: "markdown" as const,
      path: "notes/current.md",
      source: [
        "[query and fragment](../target.md?view=1#part)",
        "[encoded space](space%20name.md)",
        "[encoded slash](child%2Ftarget.md)",
        "[encoded traversal](%2e%2e/target.md)",
        "[malformed escape](bad%ZZ.md)",
        "[root path](/target.md)",
        "[root encoded slash](/child%2Ftarget.md)",
        "[root escape](/../target.md)",
        "[root encoded traversal](/%2e%2e/target.md)",
        "[protocol relative](//example.com/target.md)",
        "[encoded scheme](https%3Afoo.md)",
        "[external](https://example.com/target.md)",
      ].join("\n"),
    };
    const existingPaths = new Set([
      "target.md",
      "notes/space name.md",
      "notes/child/target.md",
      "notes/bad%ZZ.md",
      "notes/https:foo.md",
      "notes/www.example.com",
      "notes/me@example.com",
    ]);

    expect(
      indexDocumentLinks(
        [
          source,
          {
            kind: "markdown",
            path: "notes/plain.md",
            source:
              "https://example.com/target.md www.example.com me@example.com",
          },
        ],
        existingPaths,
      ),
    ).toEqual([
      {
        kind: "markdown",
        sourcePath: "notes/current.md",
        rawTarget: "../target.md?view=1#part",
        targetPath: "target.md",
        occurrences: 1,
      },
      {
        kind: "markdown",
        sourcePath: "notes/current.md",
        rawTarget: "space%20name.md",
        targetPath: "notes/space name.md",
        occurrences: 1,
      },
      {
        kind: "markdown",
        sourcePath: "notes/current.md",
        rawTarget: "/target.md",
        targetPath: "target.md",
        occurrences: 1,
      },
    ]);
  });

  test("retains root-relative assets without resolving them against the source folder", () => {
    expect(
      resolveVaultReferences(
        {
          kind: "markdown",
          path: "notes/current.md",
          source:
            "[image](/A%23B.png) ![[/image%20.png]] [escape](/../bad.png) [encoded](/%2e%2e/bad.png) [slash](/folder%2Fbad.png) [external](//example.com/bad.png)",
        },
        new Set([
          "A#B.png",
          "notes/A#B.png",
          "image%20.png",
          "bad.png",
          "folder/bad.png",
          "example.com/bad.png",
        ]),
      ),
    ).toEqual(["A#B.png", "image%20.png"]);
  });

  test("indexes only rendered Markdown, HTML, and CSS references", () => {
    const source = {
      kind: "markdown" as const,
      path: "notes/current.md",
      source: [
        "---",
        'related: "[[frontmatter]]"',
        "# [[yaml-comment]]",
        "---",
        "[[real]]",
        String.raw`\[[escaped]]`,
        "`[[inline]]`",
        "%% [[obsidian-comment]] [comment link](comment.md) %%",
        "visible %% [[inline-comment]] %% visible",
        "$[[math]] + [math link](math.md)$",
        "```md",
        "[[fenced]]",
        "[fenced destination](fenced.md)",
        "```",
        "[used definition][guide]",
        "",
        "[guide]: used.md",
        "[unused]: unused.md",
        "",
        "| Related |",
        "| --- |",
        "| [Table](table.md) |",
        "",
        "Footnote[^1]",
        "",
        "[^1]: [Footnote link](footnote.md)",
        '<!-- <a href="commented.html"> -->',
        "<script>const fake = '<a href=\"scripted.html\">';</script>",
        '<a href="actual.html">Actual</a>',
        '<img srcset="data:image/png;base64,notes/data-tail.png 1x, actual-srcset.png 2x">',
        '<img srcset="data:image/png;base64,AAAA, actual-no-descriptor.png 2x">',
        '<img srcset="image,wide.png 2x, ordinary.png 1x">',
        "<style>",
        "/* url(commented.css) */",
        '.example::before { content: "url(string.css)"; }',
        ".real { background: url(actual.css); }",
        "</style>",
      ].join("\n"),
    };
    const existingPaths = new Set(
      [
        "real.md",
        "frontmatter.md",
        "yaml-comment.md",
        "escaped.md",
        "inline.md",
        "obsidian-comment.md",
        "inline-comment.md",
        "math.md",
        "fenced.md",
        "notes/fenced.md",
        "notes/used.md",
        "notes/unused.md",
        "notes/comment.md",
        "notes/table.md",
        "notes/footnote.md",
        "notes/commented.html",
        "notes/scripted.html",
        "notes/actual.html",
        "notes/data-tail.png",
        "notes/actual-srcset.png",
        "notes/actual-no-descriptor.png",
        "notes/image,wide.png",
        "notes/ordinary.png",
        "notes/commented.css",
        "notes/string.css",
        "notes/actual.css",
      ].sort(),
    );

    expect(
      indexDocumentLinks([source], existingPaths)
        .map(({ kind, targetPath }) => ({ kind, targetPath }))
        .sort((left, right) =>
          (left.targetPath ?? "").localeCompare(right.targetPath ?? ""),
        ),
    ).toEqual([
      { kind: "wiki", targetPath: "frontmatter.md" },
      { kind: "html", targetPath: "notes/actual-no-descriptor.png" },
      { kind: "html", targetPath: "notes/actual-srcset.png" },
      { kind: "css", targetPath: "notes/actual.css" },
      { kind: "html", targetPath: "notes/actual.html" },
      { kind: "markdown", targetPath: "notes/footnote.md" },
      { kind: "html", targetPath: "notes/image,wide.png" },
      { kind: "html", targetPath: "notes/ordinary.png" },
      { kind: "markdown", targetPath: "notes/table.md" },
      { kind: "markdown", targetPath: "notes/used.md" },
      { kind: "wiki", targetPath: "real.md" },
    ]);
  });

  test("finds only assets unreferenced by Markdown, HTML, and CSS", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "slate-orphan-assets-"));
    const root = join(sandbox, "vault");
    await mkdir(join(root, "_assets"), { recursive: true });
    await mkdir(join(root, "notes"), { recursive: true });
    await mkdir(join(root, "site"), { recursive: true });
    await writeFile(join(root, "_assets", "inline image.png"), "inline");
    await writeFile(join(root, "_assets", "wiki.pdf"), "wiki");
    await writeFile(join(root, "_assets", "defined.svg"), "defined");
    await writeFile(join(root, "_assets", "image(1).png"), "parenthesized");
    await writeFile(join(root, "_assets", "image(2).png"), "escaped");
    await writeFile(join(root, "_assets", "a&b.png"), "named-entity");
    await writeFile(join(root, "_assets", "numeric&.png"), "numeric-entity");
    await writeFile(join(root, "_assets", "inner.png"), "nested-image");
    await writeFile(join(root, "_assets", "html.mp4"), "html");
    await writeFile(join(root, "_assets", "source.webp"), "source");
    await writeFile(join(root, "_assets", "poster.jpg"), "poster");
    await writeFile(join(root, "_assets", "style.woff2"), "font");
    await writeFile(join(root, "_assets", "theme.css"), "theme");
    await writeFile(join(root, "_assets", "manual.pdf"), "manual");
    await writeFile(join(root, "_assets", "orphan.bin"), "orphan");
    await writeFile(
      join(root, "notes", "index.md"),
      [
        "---",
        "created_at: 2020-01-01T00:00:00Z",
        "updated_at: 2020-01-01T00:00:00Z",
        "---",
        "![inline](../_assets/inline%20image.png)",
        "![[wiki.pdf]]",
        "![defined][asset]",
        "[asset]: ../_assets/defined.svg",
        "![](../_assets/image(1).png)",
        "![](../_assets/image\\(2\\).png)",
        "![](../_assets/a&amp;b.png)",
        "![](../_assets/numeric&#38;.png)",
        "text ](![](../_assets/inner.png))",
      ].join("\n"),
    );
    await writeFile(
      join(root, "site", "index.html"),
      '<video src="../_assets/html.mp4" poster="../_assets/poster.jpg"></video><img srcset="../_assets/source.webp 1x, ../_assets/source.webp 2x"><object data="../_assets/manual.pdf"></object><img src="&#99999999999999999999;">',
    );
    await writeFile(
      join(root, "site", "style.css"),
      '@import "../_assets/theme.css"; @font-face { src: url(../_assets/style.woff2) }',
    );

    try {
      const scanner = new VaultScanner(new VaultReader(root));
      await scanner.start();

      expect(scanner.state.orphanAssets).toEqual([
        expect.objectContaining({
          path: "_assets/orphan.bin",
          size: 6,
          reason: "no_current_reference",
          knownReferences: [],
        }),
      ]);
      expect(scanner.state.orphanAnalysisComplete).toBe(true);
      expect(scanner.state.limitations).not.toContain(
        "Reference checks cover wikilinks and relative Markdown links only.",
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("shows persisted reference history after an asset becomes orphaned", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "slate-orphan-history-"));
    const root = join(sandbox, "vault");
    await mkdir(join(root, "_assets"), { recursive: true });
    await mkdir(join(root, "notes"), { recursive: true });
    await writeFile(join(root, "_assets", "past.png"), "past");
    const notePath = join(root, "notes", "history.md");
    await writeFile(
      notePath,
      "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\n![](../_assets/past.png)\n",
    );
    const ledger = Ledger.open(join(sandbox, "state.sqlite"));
    let observedAt = "2026-08-31T01:00:00.000Z";
    try {
      const scanner = new VaultScanner(new VaultReader(root), {
        ledger,
        now: () => observedAt,
      });
      await scanner.start();
      expect(scanner.state.orphanAssets).toEqual([]);
      expect(scanner.state.orphanAnalysisComplete).toBe(true);

      await writeFile(
        notePath,
        "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\nreference removed\n",
      );
      observedAt = "2026-08-31T02:00:00.000Z";
      await scanner.start();

      expect(scanner.state.orphanAssets).toEqual([
        expect.objectContaining({
          path: "_assets/past.png",
          knownReferences: [
            {
              sourcePath: "notes/history.md",
              kind: "markdown",
              lastSeenAt: "2026-08-31T01:00:00.000Z",
            },
          ],
        }),
      ]);
    } finally {
      ledger.close();
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("does not claim an orphan while a possible reference source is unreadable", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-orphan-incomplete-"));
    await mkdir(join(root, "_assets"));
    await writeFile(join(root, "_assets", "unknown.png"), "unknown");
    await writeFile(
      join(root, "unreadable.html"),
      new Uint8Array([0xc3, 0x28]),
    );
    try {
      const scanner = new VaultScanner(new VaultReader(root));

      await scanner.start();

      expect(scanner.state.orphanAssets).toEqual([]);
      expect(scanner.state.orphanAnalysisComplete).toBe(false);
      expect(scanner.state.issues).toEqual(
        expect.arrayContaining([
          { code: "unsupported_encoding", path: "unreadable.html" },
          { code: "reference_source_unreadable", path: "unreadable.html" },
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports stable read-only issues with monotonic progress", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "slate-scanner-"));
    const root = join(sandbox, "vault");
    await mkdir(root);
    await writeFile(
      join(root, "valid.md"),
      "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\n[[target]]\n[good](target.md)\n",
    );
    await writeFile(join(root, "target.md"), "# target\n");
    await writeFile(join(root, "missing-timestamps.md"), "# no frontmatter\n");
    await writeFile(join(root, "invalid.md"), "---\ntitle: [bad\n---\n");
    await writeFile(
      join(root, "unsupported.bin"),
      new Uint8Array([0xc3, 0x28]),
    );
    for (const name of ["legacy.sql", "legacy.toml"]) {
      await writeFile(join(root, name), new Uint8Array([0xc3, 0x28]));
    }
    await writeFile(join(root, "broken.md"), "[[missing]]\n[bad](nope.md)\n");
    await writeFile(join(sandbox, "outside.md"), "outside");
    await symlink(join(sandbox, "outside.md"), join(root, "escape.md"));
    await writeFile(
      join(root, "attachment.zip"),
      new Uint8Array([0x50, 0x4b, 3, 4, 0, 0xff]),
    );
    const before = new Map<string, number[]>();
    for (const name of [
      "attachment.zip",
      "valid.md",
      "target.md",
      "missing-timestamps.md",
      "invalid.md",
      "unsupported.bin",
      "broken.md",
    ]) {
      before.set(name, [...new Uint8Array(await readFile(join(root, name)))]);
    }

    try {
      const reader = new VaultReader(root);
      const scanner = new VaultScanner(reader);
      const progress: number[] = [];
      scanner.subscribe((state) => progress.push(state.progress.completed));

      await scanner.start();

      expect(scanner.state.status).toBe("complete");
      expect(
        progress.every(
          (value, index) => index === 0 || value >= progress[index - 1],
        ),
      ).toBe(true);
      expect(scanner.state.issues).toEqual(
        expect.arrayContaining([
          { code: "missing_timestamp", path: "missing-timestamps.md" },
          { code: "invalid_frontmatter", path: "invalid.md" },
          { code: "unsupported_encoding", path: "unsupported.bin" },
          { code: "unsupported_encoding", path: "legacy.sql" },
          { code: "unsupported_encoding", path: "legacy.toml" },
          { code: "broken_wikilink", path: "broken.md" },
          { code: "broken_markdown_link", path: "broken.md" },
        ]),
      );
      expect(
        scanner.state.issues.filter((issue) => issue.path === "escape.md"),
      ).toEqual([]);
      expect(
        scanner.state.issues.some((issue) => issue.path === "attachment.zip"),
      ).toBe(false);
      expect(scanner.state.limitations).toContain(
        "Reference analysis is conservative and may retain assets mentioned in comments or code examples.",
      );
      expect(await reader.read("valid.md")).toMatchObject({ kind: "text" });
      for (const [name, bytes] of before) {
        expect([...new Uint8Array(await readFile(join(root, name)))]).toEqual(
          bytes,
        );
      }
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("starts and exposes scan status through the API", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-scan-route-"));
    try {
      await writeFile(join(root, "note.md"), "# note\n");
      const app = createApp({
        host: "127.0.0.1",
        port: 8787,
        vaultRoot: root,
        stateRoot: root,
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      });

      const started = await app.request("/api/v1/scan", { method: "POST" });
      const status = await app.request("/api/v1/scan/status");

      expect(started.status).toBe(202);
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({
        status: expect.stringMatching(/running|complete/),
        progress: { total: expect.any(Number) },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("exposes per-document references without publishing the whole graph in scan status", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-reference-route-"));
    try {
      await writeFile(join(root, "note.md"), "[[target]]\n[[missing]]\n");
      await writeFile(join(root, "target.md"), "[[note]]\n");
      const scanner = new VaultScanner(new VaultReader(root));
      await scanner.start();
      const app = createApp(
        {
          host: "127.0.0.1",
          port: 8787,
          vaultRoot: root,
          stateRoot: root,
          allowedOrigin: "http://localhost:5173",
          version: "0.1.0",
        },
        { scanner },
      );

      expect(
        await (await app.request("/api/v1/scan/status")).json(),
      ).toMatchObject({
        status: "complete",
        issues: expect.arrayContaining([
          { code: "broken_wikilink", path: "note.md" },
        ]),
      });

      const response = await app.request("/api/v1/references?path=note.md");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        path: "note.md",
        status: "complete",
        analysisComplete: true,
        outgoing: [{ targetPath: "target.md" }],
        backlinks: [{ sourcePath: "target.md" }],
        broken: [{ rawTarget: "missing" }],
      });
      const index = await app.request("/api/v1/reference-index");
      expect(index.status).toBe(200);
      expect(await index.json()).toMatchObject({
        status: "complete",
        analysisComplete: true,
        documents: [
          {
            path: "note.md",
            outgoing: [{ targetPath: "target.md" }],
            backlinks: [{ sourcePath: "target.md" }],
            broken: [{ rawTarget: "missing" }],
          },
          {
            path: "target.md",
            outgoing: [{ targetPath: "note.md" }],
            backlinks: [{ sourcePath: "note.md" }],
            broken: [],
          },
        ],
      });
      expect((await app.request("/api/v1/references")).status).toBe(400);
      const invalid = await app.request("/api/v1/references?path=../secret.md");
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ code: "invalid_vault_path" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects a second start while the first scan is active", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-scan-concurrency-"));
    try {
      await writeFile(join(root, "note.md"), "# note\n");
      const scanner = new VaultScanner(new VaultReader(root));
      const first = scanner.start();

      await expect(scanner.start()).rejects.toThrow("scan_in_progress");
      await first;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("starts an actual file read while scan status is running", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-scan-running-read-"));
    try {
      await writeFile(join(root, "note.md"), "# note\n");
      const reader = new PausingVaultReader(root);
      const scanner = new VaultScanner(reader);

      const scan = scanner.start();
      await reader.readStarted;

      expect(scanner.state.status).toBe("running");
      reader.resume();
      await scan;
      expect(scanner.state.status).toBe("complete");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("ignores unsafe encoded standard references and continues later candidates", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-scan-malformed-"));
    try {
      await writeFile(
        join(root, "bad.md"),
        "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\n[bad](bad%zz.md)\n[again](bad%zz.md)\n[[wiki%zz]]\n[[wiki%zz]]\n",
      );
      await writeFile(join(root, "z-later.bin"), new Uint8Array([0xc3, 0x28]));
      const scanner = new VaultScanner(new VaultReader(root));

      await scanner.start();

      expect(scanner.state.issues).toEqual([
        { code: "broken_wikilink", path: "bad.md" },
        { code: "unsupported_encoding", path: "z-later.bin" },
      ]);
      expect(scanner.state.progress).toEqual({ completed: 2, total: 2 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports a candidate that disappears after collection and completes siblings", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "slate-scan-disappears-"));
    const root = join(sandbox, "vault");
    const frontmatter =
      "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\n";
    await mkdir(root);
    await writeFile(join(root, "a-first.md"), frontmatter);
    await writeFile(join(root, "b-gone.md"), frontmatter);
    await writeFile(join(root, "z-later.md"), "# missing timestamps\n");
    try {
      const scanner = new VaultScanner(new VaultReader(root));
      let removed = false;
      scanner.subscribe((state) => {
        if (
          !removed &&
          state.status === "running" &&
          state.progress.total === 3 &&
          state.progress.completed === 0
        ) {
          renameSync(join(root, "b-gone.md"), join(sandbox, "b-gone.md"));
          removed = true;
        }
      });

      await scanner.start();

      expect(removed).toBe(true);
      expect(scanner.state.issues).toEqual([
        { code: "vault_unavailable", path: "b-gone.md" },
        { code: "missing_timestamp", path: "z-later.md" },
      ]);
      expect(scanner.state.progress).toEqual({ completed: 3, total: 3 });
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("reports a nested directory read failure and continues root siblings", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const root = await mkdtemp(join(tmpdir(), "slate-scan-directory-error-"));
    const blocked = join(root, "blocked");
    await mkdir(blocked);
    await writeFile(join(blocked, "hidden.md"), "# hidden\n");
    await writeFile(
      join(root, "sibling.md"),
      "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\n",
    );
    await chmod(blocked, 0);
    try {
      const scanner = new VaultScanner(new VaultReader(root));

      await scanner.start();

      expect(scanner.state.issues).toEqual([
        { code: "vault_unavailable", path: "blocked" },
      ]);
      expect(scanner.state.progress).toEqual({ completed: 1, total: 1 });
    } finally {
      await chmod(blocked, 0o755);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("excludes a POSIX backslash path from the tree and reports it as unsupported", async () => {
    if (process.platform === "win32") return;
    const root = await mkdtemp(join(tmpdir(), "slate-scan-backslash-"));
    try {
      await writeFile(join(root, "bad\\name.md"), "# bad path\n");
      await writeFile(
        join(root, "good.md"),
        "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\n",
      );
      const reader = new VaultReader(root);
      const scanner = new VaultScanner(reader);

      expect(await reader.listTree()).toEqual([
        expect.objectContaining({
          path: "good.md",
          type: "file",
          hidden: false,
          size: 74,
          updatedAt: expect.any(String),
        }),
      ]);
      await scanner.start();
      expect(scanner.state.issues).toEqual([
        { code: "unsupported_path", path: "bad\\name.md" },
      ]);
      expect(scanner.state.progress).toEqual({ completed: 1, total: 1 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not claim an orphan when an unsupported POSIX directory may contain references", async () => {
    if (process.platform === "win32") return;
    const root = await mkdtemp(
      join(tmpdir(), "slate-scan-backslash-directory-"),
    );
    try {
      await mkdir(join(root, "_assets"));
      await writeFile(join(root, "_assets", "unknown.png"), "unknown");
      await mkdir(join(root, "bad\\directory"));
      await writeFile(
        join(root, "bad\\directory", "reference.md"),
        "---\ncreated_at: 2020-01-01T00:00:00Z\nupdated_at: 2020-01-01T00:00:00Z\n---\n![](../_assets/unknown.png)\n",
      );
      const scanner = new VaultScanner(new VaultReader(root));

      await scanner.start();

      expect(scanner.state.orphanAnalysisComplete).toBe(false);
      expect(scanner.state.orphanAssets).toEqual([]);
      expect(scanner.state.issues).toContainEqual({
        code: "unsupported_path",
        path: "bad\\directory",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
