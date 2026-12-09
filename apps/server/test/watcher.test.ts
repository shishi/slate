import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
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
import { type FSWatcher, watch } from "chokidar";
import {
  decodeEditableText,
  encodeEditableText,
} from "../../../shared/text-codec";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import {
  startVaultWatcher,
  type VaultWatcher,
  type VaultWatcherOptions,
} from "../src/change/watcher";
import { Ledger, type RevisionRecord } from "../src/storage/ledger";
import { RevisionStore } from "../src/storage/revision-store";
import { VaultReader } from "../src/vault/vault-reader";

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("watcher_event_timeout")),
      5_000,
    );
    void promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}

describe("Vault watcher", () => {
  // Measured 2174 ms only while other worktrees' E2E runs loaded the host; a retry keeps the 2 s limit
  // and tolerates only a passing load spike.
  test(
    "captures 671 initial files before startup within two seconds",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "slate-watcher-bulk-"));
      const vaultRoot = join(root, "vault");
      const stateRoot = join(root, "state");
      await mkdir(vaultRoot);
      const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
      const coordinator = new ChangeCoordinator({
        vaultRoot,
        stateRoot,
        ledger,
      });
      let watcher: VaultWatcher | undefined;
      try {
        const hashes = new Map<string, string>();
        for (let index = 0; index < 671; index++) {
          const path = `${index}.${index < 324 ? "md" : "bin"}`;
          const bytes = Buffer.alloc(
            index < 324 ? 7_000 : 133_000,
            index % 256,
          );
          bytes.writeUInt32LE(index);
          await writeFile(join(vaultRoot, path), bytes);
          hashes.set(path, createHash("sha256").update(bytes).digest("hex"));
        }
        const started = performance.now();
        watcher = await startVaultWatcher({
          vaultRoot,
          ledger,
          revisionStore: coordinator.revisionStore,
        });
        const elapsedMs = performance.now() - started;
        expect(ledger.revisionCount()).toBe(671);
        for (const [path, revision] of hashes) {
          expect(ledger.latestRevision(path)?.revision).toBe(revision);
          const retained = await coordinator.revisionStore.readBytes(revision);
          expect(createHash("sha256").update(retained).digest("hex")).toBe(
            revision,
          );
          expect(
            createHash("sha256")
              .update(await readFile(join(vaultRoot, path)))
              .digest("hex"),
          ).toBe(revision);
        }
        expect(elapsedMs).toBeLessThan(2_000);
      } finally {
        await watcher?.close();
        ledger.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    { timeout: 60_000, retry: 2 },
  );

  test.each(["move", "duplicate", "snapshot"] as const)(
    "keeps managed dates and Undo after watcher observes a %s",
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), "slate-watcher-published-"));
      const vaultRoot = join(root, "vault");
      const stateRoot = join(root, "state");
      await mkdir(join(vaultRoot, "source"), { recursive: true });
      await mkdir(stateRoot);
      const original =
        "---\ncreated_at: 2020-01-01\nupdated_at: 2020-01-02\n---\n# Original\n";
      await writeFile(join(vaultRoot, "source/note.md"), original);
      const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
      let observedTime = new Date("2026-10-03T01:02:03.000Z");
      const coordinator = new ChangeCoordinator({
        vaultRoot,
        stateRoot,
        ledger,
        now: () => observedTime,
      });
      let enqueue!: (absolute: string) => void;
      const backend = {
        on: (event: string, listener: (absolute: string) => void) => {
          if (event === "add") enqueue = listener;
          return backend;
        },
        once: (event: string, listener: () => void) => {
          if (event === "ready") queueMicrotask(listener);
          return backend;
        },
        close: async () => {},
      };
      let watcher: VaultWatcher | undefined;
      try {
        watcher = await startVaultWatcher({
          vaultRoot,
          ledger,
          revisionStore: coordinator.revisionStore,
          watchFactory: () => backend,
          onRevision: (record: RevisionRecord) =>
            coordinator.normalizeExternalRevision(record),
        } as unknown as VaultWatcherOptions);
        const destinationPath = kind === "snapshot" ? "copy.md" : "copy";
        const request = {
          operationId: "publish",
          sourcePath: "source",
          destinationPath,
          actor: "alice",
          client: "test",
        };
        if (kind === "move") await coordinator.moveEntry(request);
        else
          await coordinator.duplicateEntry({
            ...request,
            ...(kind === "snapshot"
              ? {
                  snapshot: [
                    {
                      path: "",
                      kind: "file" as const,
                      contentBase64: Buffer.from(original).toString("base64"),
                    },
                  ],
                }
              : {}),
          });
        const path = kind === "snapshot" ? "copy.md" : "copy/note.md";
        const published = await readFile(join(vaultRoot, path), "utf8");
        observedTime = new Date("2026-10-03T01:03:03.000Z");
        enqueue(join(vaultRoot, path));
        await watcher.captureInitial();
        expect(await readFile(join(vaultRoot, path), "utf8")).toBe(published);
        expect(ledger.latestRevision(path)?.operationId).toBe("publish");
        await coordinator.undoOperation({
          operationId: "undo-publish",
          targetOperationId: "publish",
          actor: "alice",
          client: "test",
        });
        if (kind === "move") {
          enqueue(join(vaultRoot, "source/note.md"));
          await watcher.captureInitial();
          expect(
            await readFile(join(vaultRoot, "source/note.md"), "utf8"),
          ).toBe(original);
          expect(ledger.latestRevision("source/note.md")?.operationId).toBe(
            "undo-publish",
          );
        }
      } finally {
        await watcher?.close();
        ledger.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("does not watch symlink targets and reconciles replacement with a regular file", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-watcher-symlink-"));
    const vaultRoot = join(root, "vault");
    await mkdir(vaultRoot);
    await mkdir(join(root, "outside/nested"), { recursive: true });
    await writeFile(join(root, "outside/nested/private.md"), "outside\n");
    await symlink(join(root, "outside"), join(vaultRoot, "linked"));
    const ledger = Ledger.open(join(root, "ledger.sqlite"));
    let backend: FSWatcher | undefined;
    let releaseReplacement!: () => void;
    const replacement = new Promise<void>((resolve) => {
      releaseReplacement = resolve;
    });
    const watcher = await startVaultWatcher({
      vaultRoot,
      ledger,
      reconciliationIntervalMs: 20,
      watchFactory: (path, options) => {
        backend = watch(path, options);
        return backend;
      },
      onRevision: ({ path }) => {
        if (path === "linked") releaseReplacement();
      },
    });
    try {
      expect(backend?.getWatched()[join(vaultRoot, "linked")]).toBeUndefined();
      expect(backend?.getWatched()[vaultRoot]).toContain("linked");
      await rm(join(vaultRoot, "linked"));
      await writeFile(join(vaultRoot, "linked"), "replacement\n");
      await withTimeout(replacement);
      expect(ledger.latestRevision("linked")?.revision).toBe(
        createHash("sha256").update("replacement\n").digest("hex"),
      );
      expect(ledger.revisionCount()).toBe(1);
    } finally {
      await watcher.close();
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("normalizes managed external Markdown after capturing raw history, preserving startup baselines and unsupported metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-watcher-managed-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({
      vaultRoot,
      stateRoot,
      ledger,
      now: () => new Date("2026-10-03T01:02:03.000Z"),
    });
    const source =
      "---\r\ncreated_at: 2020-01-01\r\nupdated_at: 2020-01-02\r\n---\r\n# Original\r\nMixed newline\n";
    const format = {
      encoding: "utf-16le" as const,
      bom: true,
      newline: "crlf" as const,
    };
    const original = encodeEditableText(source, format);
    await writeFile(join(vaultRoot, "note.md"), original);
    let enqueueChange: ((absolute: string) => void) | undefined;
    const backend = {
      on: (event: string, listener: (absolute: string) => void) => {
        if (event === "change") enqueueChange = listener;
        return backend;
      },
      once: (event: string, listener: () => void) => {
        if (event === "ready") queueMicrotask(listener);
        return backend;
      },
      close: async () => {},
    };
    let watcher: VaultWatcher | undefined;
    const start = () =>
      startVaultWatcher({
        vaultRoot,
        ledger,
        revisionStore: coordinator.revisionStore,
        watchFactory: () => backend,
        onRevision: (record: RevisionRecord) =>
          coordinator.normalizeExternalRevision(record),
      } as unknown as VaultWatcherOptions);
    try {
      watcher = await start();
      expect(await readFile(join(vaultRoot, "note.md"))).toEqual(
        Buffer.from(original),
      );
      await watcher.close();
      const external = encodeEditableText(
        source.replace("Original", "External"),
        format,
      );
      await writeFile(join(vaultRoot, "note.md"), external);
      const untouched = {
        "invalid.md": "---\ncreated_at: [broken\nupdated_at: old\n---\nbody\n",
        "unclosed.md": "---\ncreated_at: old\nupdated_at: old\nbody\n",
        "missing.md": "---\ncreated_at: old\n---\nbody\n",
        "plain.md": "body\n",
        "plain.txt": "---\ncreated_at: old\nupdated_at: old\n---\nbody\n",
      };
      watcher = await start();
      const normalized = decodeEditableText(
        await readFile(join(vaultRoot, "note.md")),
      );
      expect(normalized).toMatchObject({ editable: true, ...format });
      if (!normalized.editable) throw new Error("unsupported_result");
      expect(normalized.text).toContain("created_at: 2020-01-01\r\n");
      expect(normalized.text).toContain(
        "updated_at: 2026-10-03T01:02:03.000Z\r\n",
      );
      expect(normalized.text).toEndWith("# External\r\nMixed newline\n");
      const history = (await coordinator.listRevisions("note.md")).revisions;
      expect(history).toHaveLength(3);
      expect(history.every((entry) => entry.available)).toBe(true);
      expect(history[0]).toMatchObject({
        kind: "save",
        actor: "external",
        client: "watcher",
      });
      expect(history[1].revision).toBe(
        createHash("sha256").update(external).digest("hex"),
      );
      const raw = await coordinator.openRevisionContent(
        "note.md",
        history[1].revision,
      );
      try {
        expect(
          Array.from(
            new Uint8Array(await new Response(raw.stream()).arrayBuffer()),
          ),
        ).toEqual(Array.from(external));
      } finally {
        await raw.close();
      }
      for (const [path, text] of Object.entries(untouched)) {
        await writeFile(join(vaultRoot, path), text);
        enqueueChange?.(join(vaultRoot, path));
      }
      await watcher.close();
      for (const [path, text] of Object.entries(untouched)) {
        expect(await readFile(join(vaultRoot, path), "utf8")).toBe(text);
      }
      expect(ledger.revisionCount("note.md")).toBe(3);
    } finally {
      await watcher?.close();
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves a newer external edit when normalization reaches its guarded write", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-watcher-newer-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const old = "---\ncreated_at: old\nupdated_at: old\n---\nold body\n";
    const newer = old.replace("old body", "newer body");
    const coordinator = new ChangeCoordinator({
      vaultRoot,
      stateRoot,
      ledger,
      writeFileTempSyncedBarrier: () =>
        writeFile(join(vaultRoot, "note.md"), newer),
    });
    await writeFile(join(vaultRoot, "note.md"), old);
    const initial = createHash("sha256").update(old).digest("hex");
    ledger.recordExternalRevision(
      "note.md",
      initial,
      new Date().toISOString(),
      "baseline",
    );
    await coordinator.revisionStore.captureBytes(Buffer.from(old));
    await writeFile(
      join(vaultRoot, "note.md"),
      old.replace("old body", "external body"),
    );
    const backend = {
      on: () => backend,
      once: (event: string, listener: () => void) => {
        if (event === "ready") queueMicrotask(listener);
        return backend;
      },
      close: async () => {},
    };
    let watcher: VaultWatcher | undefined;
    try {
      watcher = await startVaultWatcher({
        vaultRoot,
        ledger,
        revisionStore: coordinator.revisionStore,
        watchFactory: () => backend,
        onRevision: (record: RevisionRecord) =>
          coordinator.normalizeExternalRevision(record),
      } as unknown as VaultWatcherOptions);
      expect(await readFile(join(vaultRoot, "note.md"), "utf8")).toBe(newer);
      await watcher.close();
      expect(
        ledger
          .listOperations()
          .some((operation) => operation.state === "conflict"),
      ).toBe(true);
    } finally {
      await watcher?.close();
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("leaves a file that changes while it is read to the change that follows, without reporting an error", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-watcher-changing-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const { revisionStore } = new ChangeCoordinator({
      vaultRoot,
      stateRoot,
      ledger,
    });
    const path = join(vaultRoot, "note.md");
    const capture = revisionStore.captureStream.bind(revisionStore);
    let writeWhileReading = true;
    revisionStore.captureStream = async (revision, stream) => {
      if (!writeWhileReading) return capture(revision, stream);
      writeWhileReading = false;
      const reader = stream.getReader();
      await reader.read();
      await writeFile(path, "settled content");
      while (!(await reader.read()).done);
    };
    let enqueueChange: ((absolute: string) => void) | undefined;
    const backend = {
      on: (event: string, listener: (absolute: string) => void) => {
        if (event === "change") enqueueChange = listener;
        return backend;
      },
      once: (event: string, listener: () => void) => {
        if (event === "ready") queueMicrotask(listener);
        return backend;
      },
      close: async () => {},
    };
    const errors: unknown[] = [];
    const watcher = await startVaultWatcher({
      vaultRoot,
      ledger,
      revisionStore,
      watchFactory: () => backend,
      onError: (error: unknown) => errors.push(error),
    } as unknown as VaultWatcherOptions);
    try {
      await writeFile(path, "first");
      enqueueChange?.(path);
      // The write made during the read notifies again.
      enqueueChange?.(path);
      const settled = createHash("sha256")
        .update("settled content")
        .digest("hex");
      const deadline = Date.now() + 5_000;
      while (
        ledger.latestRevision("note.md")?.revision !== settled &&
        Date.now() < deadline
      )
        await Bun.sleep(10);
      expect(ledger.latestRevision("note.md")?.revision).toBe(settled);
      expect(errors).toEqual([]);
    } finally {
      await watcher.close();
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reconciles missed changes without notifications, deduplicates known revisions, and stops on close", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-watcher-scan-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, "nested"), { recursive: true });
    await mkdir(join(vaultRoot, ".slate-tmp-fixture"));
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
    await coordinator.createFile({
      operationId: "slate-created",
      path: "slate.md",
      content: "Slate content\n",
      actor: "alice",
      client: "browser",
    });
    const pendingContent = "pending Slate content\n";
    const pendingRevision = createHash("sha256")
      .update(pendingContent)
      .digest("hex");
    ledger.recordPending({
      operationId: "pending-slate",
      kind: "save",
      sourcePath: "pending.md",
      destinationPath: "pending.md",
      intendedRevision: pendingRevision,
      actor: "alice",
      client: "browser",
      observedAt: "2026-10-02T00:00:00.000Z",
      payload: {},
    });
    await writeFile(join(vaultRoot, "pending.md"), pendingContent);
    await writeFile(join(vaultRoot, ".slate-tmp-fixture", "config"), "ignored");
    await writeFile(join(vaultRoot, "ignored.swp"), "ignored");
    const events: string[] = [];
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let releaseBarrier!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let backendClosed = false;
    const backend = {
      on: () => backend,
      once: (event: string, listener: () => void) => {
        if (event === "ready") queueMicrotask(listener);
        return backend;
      },
      close: async () => {
        backendClosed = true;
      },
    };
    const treeReads = spyOn(VaultReader.prototype, "listTree");
    const watcher = await startVaultWatcher({
      vaultRoot,
      ledger,
      reconciliationIntervalMs: 20,
      watchFactory: () => backend,
      onRevision: ({ path }: RevisionRecord) => {
        events.push(path);
        if (path === "nested/external.md") {
          if (events.filter((event) => event === path).length === 1)
            releaseFirst();
          else releaseSecond();
        }
        if (path === "zz-barrier.md") releaseBarrier();
      },
    } as unknown as VaultWatcherOptions);
    try {
      await writeFile(
        join(vaultRoot, "nested", "external.md"),
        "first external\n",
      );
      await withTimeout(first);
      expect(ledger.revisionCount("nested/external.md")).toBe(1);
      await writeFile(
        join(vaultRoot, "nested", "external.md"),
        "second external\n",
      );
      await withTimeout(second);
      await writeFile(join(vaultRoot, "zz-barrier.md"), "barrier\n");
      await withTimeout(barrier);
      expect(ledger.revisionCount("nested/external.md")).toBe(2);
      expect(ledger.revisionCount("slate.md")).toBe(1);
      expect(ledger.revisionCount("pending.md")).toBe(0);
      expect(events).toEqual([
        "nested/external.md",
        "nested/external.md",
        "zz-barrier.md",
      ]);
      await watcher.close();
      expect(backendClosed).toBe(true);
      const scansAtClose = treeReads.mock.calls.length;
      ledger.close();
      await writeFile(join(vaultRoot, "after-close.md"), "closed\n");
      await Bun.sleep(80);
      expect(treeReads.mock.calls.length).toBe(scansAtClose);
      expect(events).toHaveLength(3);
    } finally {
      await watcher.close();
      treeReads.mockRestore();
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([false, true])(
    "continues readable siblings after a permission failure and reports it on close (initial: %s)",
    async (initial) => {
      const root = await mkdtemp(join(tmpdir(), "slate-watcher-permission-"));
      const vaultRoot = join(root, "vault");
      await mkdir(vaultRoot);
      const unreadable = join(vaultRoot, "a-unreadable.md");
      await writeFile(unreadable, "unreadable\n");
      await chmod(unreadable, 0);
      await writeFile(join(vaultRoot, "z-external.md"), "readable\n");
      const ledger = Ledger.open(join(root, "ledger.sqlite"));
      let releaseReadable!: () => void;
      const readable = new Promise<void>((resolve) => {
        releaseReadable = resolve;
      });
      const backend = {
        on: () => backend,
        once: (event: string, listener: () => void) => {
          if (event === "ready") queueMicrotask(listener);
          return backend;
        },
        close: async () => {},
      };
      const watcher = await startVaultWatcher({
        vaultRoot,
        ledger,
        revisionStore: initial
          ? new RevisionStore(join(root, "state"))
          : undefined,
        reconciliationIntervalMs: 20,
        watchFactory: () => backend,
        onRevision: ({ path }: RevisionRecord) => {
          if (path === "z-external.md") releaseReadable();
        },
      } as unknown as VaultWatcherOptions);
      try {
        if (!initial) await withTimeout(readable);
        expect(ledger.revisionCount("z-external.md")).toBe(1);
        expect(ledger.revisionCount("a-unreadable.md")).toBe(0);
        await expect(watcher.close()).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        await watcher.close().catch(() => {});
        await chmod(unreadable, 0o600);
        ledger.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("starts with an unreadable file and reports it once, from reading it", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-watcher-unreadable-"));
    const vaultRoot = join(root, "vault");
    await mkdir(vaultRoot);
    const unreadable = join(vaultRoot, "a-unreadable.md");
    await writeFile(unreadable, "unreadable\n");
    await chmod(unreadable, 0);
    const ledger = Ledger.open(join(root, "ledger.sqlite"));
    const errors: unknown[] = [];
    let watcher: VaultWatcher | undefined;
    try {
      watcher = await startVaultWatcher({
        vaultRoot,
        ledger,
        revisionStore: new RevisionStore(join(root, "state")),
        onError: (error) => errors.push(error),
        // A loaded host can deliver the watch's own errors before it is ready.
        watchFactory: (path, options) => {
          const backend: FSWatcher = watch(path, options);
          const once = backend.once.bind(backend);
          backend.once = ((event: string, listener: () => void) =>
            event === "ready"
              ? once("ready", () => setTimeout(listener, 200))
              : once(event, listener)) as FSWatcher["once"];
          return backend;
        },
      });
      expect(errors).toEqual([
        expect.objectContaining({ code: "EACCES", syscall: "open" }),
      ]);
    } finally {
      await watcher?.close().catch(() => {});
      await chmod(unreadable, 0o600);
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("closes an allocated watcher when readiness fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-watcher-ready-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    let closed = false;
    const backend = {
      on: () => backend,
      once: (event: string, listener: (error?: Error) => void) => {
        if (event === "error") {
          queueMicrotask(() => listener(new Error("watcher_ready_failed")));
        }
        return backend;
      },
      close: async () => {
        closed = true;
      },
    };
    try {
      const outcome = await startVaultWatcher({
        vaultRoot,
        ledger,
        watchFactory: () => backend,
      } as unknown as VaultWatcherOptions).then(
        (watcher) => ({ status: "fulfilled" as const, watcher }),
        (error) => ({ status: "rejected" as const, error }),
      );
      if (outcome.status === "fulfilled") await outcome.watcher.close();

      expect(outcome).toMatchObject({
        status: "rejected",
        error: new Error("watcher_ready_failed"),
      });
      expect(closed).toBe(true);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("records external changes once and ignores excluded or unchanged Slate writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-watcher-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(join(vaultRoot, ".git"), { recursive: true });
    await mkdir(stateRoot);
    await writeFile(join(vaultRoot, "note.md"), "initial\n");
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const coordinator = new ChangeCoordinator({
      vaultRoot,
      stateRoot,
      ledger,
      now: () => new Date("2026-08-28T01:02:03.000Z"),
    });
    const events: string[] = [];
    let releaseFirst!: () => void;
    let releaseBarrier!: () => void;
    let releaseGate!: () => void;
    let releaseRevertBarrier!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const revertBarrier = new Promise<void>((resolve) => {
      releaseRevertBarrier = resolve;
    });
    const watcher = await startVaultWatcher({
      vaultRoot,
      ledger,
      onRevision: (record) => {
        events.push(record.path);
        if (record.path === "note.md") releaseFirst();
        if (record.path === "barrier.md") releaseBarrier();
        if (record.path === "gate.md") releaseGate();
        if (record.path === "revert-barrier.md") releaseRevertBarrier();
      },
    });

    try {
      await writeFile(join(vaultRoot, "note.md"), "external\n");
      await withTimeout(first);

      expect(ledger.revisionCount("note.md")).toBe(1);
      expect(ledger.latestRevision("note.md")).toMatchObject({
        actor: "external",
        client: "watcher",
      });

      const pendingContent = "pending own write\n";
      const pendingRevision = createHash("sha256")
        .update(pendingContent)
        .digest("hex");
      const pendingResult = {
        operationId: "pending-own-write",
        kind: "save" as const,
        path: "pending.md",
        revision: pendingRevision,
        replayed: false,
        warnings: [],
      };
      ledger.recordPending({
        operationId: "pending-own-write",
        kind: "save",
        sourcePath: "pending.md",
        destinationPath: "pending.md",
        intendedRevision: pendingRevision,
        actor: "alice",
        client: "browser",
        observedAt: "2026-08-28T01:02:03.000Z",
        payload: { result: pendingResult },
      });
      await writeFile(join(vaultRoot, "pending.md"), pendingContent);
      await Bun.sleep(25);
      await writeFile(join(vaultRoot, "barrier.md"), "barrier\n");
      await withTimeout(barrier);
      expect(ledger.revisionCount("pending.md")).toBe(0);
      ledger.complete("pending-own-write", pendingResult, {
        path: "pending.md",
        revision: pendingRevision,
        actor: "alice",
        client: "browser",
        observedAt: "2026-08-28T01:02:03.000Z",
      });

      await writeFile(join(vaultRoot, ".git", "config"), "ignored");
      await writeFile(join(vaultRoot, "ignored.swp"), "ignored");
      await writeFile(join(vaultRoot, ".slate-tmp-unowned"), "ignored");
      await writeFile(join(vaultRoot, ".__smb0006"), "pending deletion");
      const latest = ledger.latestRevision("note.md");
      if (!latest) throw new Error("missing_external_revision");
      await coordinator.saveText({
        operationId: "slate-save",
        path: "note.md",
        baseRevision: latest.revision,
        content: "slate own\n",
        actor: "alice",
        client: "browser",
      });
      await writeFile(join(vaultRoot, "gate.md"), "gate\n");
      await withTimeout(gate);

      expect(events).toEqual([
        "note.md",
        "barrier.md",
        ".git/config",
        "gate.md",
      ]);
      expect(ledger.latestRevision(".git/config")).toMatchObject({
        actor: "external",
        client: "watcher",
      });
      expect(ledger.revisionCount("note.md")).toBe(2);
      expect(ledger.revisionCount("gate.md")).toBe(1);
      expect(ledger.latestRevision("ignored.swp")).toBeUndefined();
      expect(ledger.latestRevision(".slate-tmp-unowned")).toBeUndefined();
      expect(ledger.latestRevision(".__smb0006")).toBeUndefined();
      expect(ledger.revisionCount()).toBe(6);

      await writeFile(join(vaultRoot, "note.md"), "external\n");
      await Bun.sleep(25);
      await writeFile(join(vaultRoot, "revert-barrier.md"), "barrier\n");
      await withTimeout(revertBarrier);
      expect(events).toEqual([
        "note.md",
        "barrier.md",
        ".git/config",
        "gate.md",
        "note.md",
        "revert-barrier.md",
      ]);
      expect(ledger.revisionCount("note.md")).toBe(3);
      expect(ledger.revisionCount()).toBe(8);
    } finally {
      await watcher.close();
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
