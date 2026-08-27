import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import {
  startVaultWatcher,
  type VaultWatcherOptions,
} from "../src/change/watcher";
import { Ledger } from "../src/storage/ledger";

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

      expect(events).toEqual(["note.md", "barrier.md", "gate.md"]);
      expect(ledger.revisionCount("note.md")).toBe(2);
      expect(ledger.revisionCount("gate.md")).toBe(1);
      expect(ledger.latestRevision("ignored.swp")).toBeUndefined();
      expect(ledger.latestRevision(".slate-tmp-unowned")).toBeUndefined();
      expect(ledger.revisionCount()).toBe(5);

      await writeFile(join(vaultRoot, "note.md"), "external\n");
      await Bun.sleep(25);
      await writeFile(join(vaultRoot, "revert-barrier.md"), "barrier\n");
      await withTimeout(revertBarrier);
      expect(events).toEqual([
        "note.md",
        "barrier.md",
        "gate.md",
        "note.md",
        "revert-barrier.md",
      ]);
      expect(ledger.revisionCount("note.md")).toBe(3);
      expect(ledger.revisionCount()).toBe(7);
    } finally {
      await watcher.close();
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
