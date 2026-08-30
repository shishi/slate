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
import { createApp } from "../src/app";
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

  override async read(path: string) {
    this.markReadStarted();
    await this.resumed;
    return super.read(path);
  }

  resume(): void {
    this.resumeRead();
  }
}

describe("VaultScanner", () => {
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
    await writeFile(join(root, "broken.md"), "[[missing]]\n[bad](nope.md)\n");
    await writeFile(join(sandbox, "outside.md"), "outside");
    await symlink(join(sandbox, "outside.md"), join(root, "escape.md"));
    const before = new Map<string, number[]>();
    for (const name of [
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
          { code: "symlink_unsupported", path: "escape.md" },
          { code: "broken_wikilink", path: "broken.md" },
          { code: "broken_markdown_link", path: "broken.md" },
        ]),
      );
      expect(scanner.state.limitations).toContain(
        "Reference checks cover wikilinks and relative Markdown links only.",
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

  test("reports malformed encoded references once and continues later candidates", async () => {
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
        { code: "broken_markdown_link", path: "bad.md" },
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
});
