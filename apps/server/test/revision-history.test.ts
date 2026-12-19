import { expect, test } from "bun:test";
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
import { createApp } from "../src/app";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import { recoverPendingChanges } from "../src/change/recovery";
import { startVaultWatcher } from "../src/change/watcher";
import { Ledger } from "../src/storage/ledger";
import { openDescriptorCount } from "./descriptors";

const audit = { actor: "alice", client: "browser" };
const hash = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "slate-history-"));
  const vaultRoot = join(root, "vault");
  const stateRoot = join(root, "state");
  await mkdir(vaultRoot);
  await mkdir(stateRoot);
  const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
  const options = { vaultRoot, stateRoot, ledger };
  const coordinator = new ChangeCoordinator(options);
  return {
    ...options,
    root,
    coordinator,
    async close() {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
const save = (operationId: string, baseRevision: string, content: string) => ({
  ...audit,
  operationId,
  path: "note.txt",
  baseRevision,
  content,
});

test("retains exact baseline and every logical save across reopening, including replay", async () => {
  const f = await fixture();
  try {
    let clock = new Date("2026-10-04T09:00:00.000Z");
    const coordinator = new ChangeCoordinator({ ...f, now: () => clock });
    const before = Buffer.from("\ufeffbefore\r\n");
    await writeFile(join(f.vaultRoot, "note.md"), before);
    const input = {
      ...save("save-1", hash(before), "after\n"),
      path: "note.md",
    };
    const result = await coordinator.saveText(input);
    expect(await f.coordinator.revisionStore.readBytes(hash(before))).toEqual(
      new Uint8Array(before),
    );
    const after = new Uint8Array(await readFile(join(f.vaultRoot, "note.md")));
    expect(
      await f.coordinator.revisionStore.readBytes(result.revision ?? ""),
    ).toEqual(after);
    expect((await coordinator.saveText(input)).replayed).toBe(true);
    clock = new Date("2026-10-04T09:01:00.000Z");
    const sameContent = await coordinator.saveText({
      ...save("save-2", result.revision ?? "", result.content ?? ""),
      path: "note.md",
    });
    expect(sameContent.revision).toBe(result.revision);
    expect(sameContent.content).toBe(result.content);
    clock = new Date("2026-10-04T09:02:00.000Z");
    const mergedSameContent = await coordinator.saveText({
      ...input,
      operationId: "save-3",
      content: result.content ?? "",
      autoMerge: true,
    });
    expect(mergedSameContent.revision).toBe(result.revision);
    expect(mergedSameContent.content).toBe(result.content);
    expect(
      (await f.coordinator.listRevisions("note.md")).revisions,
    ).toHaveLength(4);
    f.ledger.close();
    const ledger = Ledger.open(join(f.stateRoot, "ledger.sqlite"));
    try {
      const reopened = new ChangeCoordinator({ ...f, ledger });
      expect(
        (await reopened.listRevisions("note.md")).revisions.every(
          (r) => r.available,
        ),
      ).toBe(true);
      expect(await reopened.revisionStore.readBytes(hash(before))).toEqual(
        new Uint8Array(before),
      );
    } finally {
      ledger.close();
    }
  } finally {
    await f.close();
  }
});

test("reads retained history for an existing cross-platform-incompatible filename", async () => {
  const f = await fixture();
  try {
    const path = "old?.md";
    const bytes = new TextEncoder().encode("legacy source\n");
    await writeFile(join(f.vaultRoot, path), bytes);
    const revision = await f.coordinator.revisionStore.captureBytes(bytes);
    f.ledger.recordExternalRevision(
      path,
      revision,
      new Date().toISOString(),
      "baseline",
    );
    expect(
      (await f.coordinator.listRevisions(path)).revisions[0]?.revision,
    ).toBe(revision);
    expect(await f.coordinator.readRevision(path, revision)).toMatchObject({
      kind: "text",
      content: "legacy source\n",
    });
  } finally {
    await f.close();
  }
});

test("restores original bytes and undoes saves/restores with stale guards and idempotency", async () => {
  const f = await fixture();
  try {
    const before = Buffer.from("\ufeffbefore\r\n");
    await writeFile(join(f.vaultRoot, "note.txt"), before);
    const saved = await f.coordinator.saveText(
      save("save", hash(before), "after\n"),
    );
    const undo = { ...audit, operationId: "undo", targetOperationId: "save" };
    await writeFile(join(f.vaultRoot, "note.txt"), "external");
    await expect(f.coordinator.undoOperation(undo)).rejects.toMatchObject({
      code: "revision_conflict",
    });
    const restore = {
      ...audit,
      operationId: "restore",
      path: "note.txt",
      revision: hash(before),
      baseRevision: saved.revision ?? "",
    };
    await expect(f.coordinator.restoreRevision(restore)).rejects.toMatchObject({
      code: "revision_conflict",
    });
    expect(await readFile(join(f.vaultRoot, "note.txt"), "utf8")).toBe(
      "external",
    );
    await writeFile(
      join(f.vaultRoot, "note.txt"),
      await f.coordinator.revisionStore.readBytes(saved.revision ?? ""),
    );
    const restored = await f.coordinator.restoreRevision(restore);
    expect(restored.kind).toBe("restore_revision");
    expect(await readFile(join(f.vaultRoot, "note.txt"))).toEqual(before);
    expect((await f.coordinator.restoreRevision(restore)).replayed).toBe(true);
    await f.coordinator.undoOperation({
      ...audit,
      operationId: "undo-restore",
      targetOperationId: "restore",
    });
    expect(hash(await readFile(join(f.vaultRoot, "note.txt")))).toBe(
      saved.revision ?? "",
    );
    expect(await f.coordinator.undoOperation(undo)).toMatchObject({
      kind: "undo",
      undoneOperationId: "save",
    });
    expect(await readFile(join(f.vaultRoot, "note.txt"))).toEqual(before);
    expect((await f.coordinator.undoOperation(undo)).replayed).toBe(true);
  } finally {
    await f.close();
  }
});

test("recovers saves, restores and save Undo after replacement without another logical save", async () => {
  const f = await fixture();
  try {
    for (const kind of ["save", "restore", "undo"] as const) {
      await writeFile(join(f.vaultRoot, "note.txt"), "before");
      const baseline = hash("before");
      const saved = await f.coordinator.saveText(
        save(`setup-${kind}`, baseline, "after"),
      );
      const crashing = new ChangeCoordinator({
        ...f,
        writeFileDestinationReplacedBarrier: async () => {
          throw new Error("crash");
        },
      });
      const operationId = `crash-${kind}`;
      const restore = {
        ...audit,
        operationId,
        path: "note.txt",
        revision: baseline,
        baseRevision: saved.revision ?? "",
      };
      const undo = {
        ...audit,
        operationId,
        targetOperationId: `setup-${kind}`,
      };
      const run = (c: ChangeCoordinator) =>
        kind === "save"
          ? c.saveText(save(operationId, saved.revision ?? "", "final"))
          : kind === "restore"
            ? c.restoreRevision(restore)
            : c.undoOperation(undo);
      await expect(run(crashing)).rejects.toThrow();
      expect(f.ledger.getOperation(operationId)?.state).toBe("pending");
      const count = f.ledger.revisionCount("note.txt");
      expect((await recoverPendingChanges(f.coordinator)).finalized).toContain(
        operationId,
      );
      expect(f.ledger.revisionCount("note.txt")).toBe(count + 1);
      const replay = await run(f.coordinator);
      expect(replay.replayed).toBe(true);
      expect(replay.kind).toBe(kind === "restore" ? "restore_revision" : kind);
      if (kind === "undo")
        expect(replay.undoneOperationId).toBe(`setup-${kind}`);
      expect(await readFile(join(f.vaultRoot, "note.txt"), "utf8")).toBe(
        kind === "save" ? "final" : "before",
      );
      expect(
        await f.coordinator.revisionStore.readBytes(replay.revision ?? ""),
      ).toEqual(new Uint8Array(await readFile(join(f.vaultRoot, "note.txt"))));
    }
  } finally {
    await f.close();
  }
});

test("streams initial and external versions, reports capture failure immediately and retries without duplicate errors", async () => {
  const f = await fixture();
  let watcher: Awaited<ReturnType<typeof startVaultWatcher>> | undefined;
  try {
    const before = Buffer.alloc(51 * 1024 * 1024, 65);
    await writeFile(join(f.vaultRoot, "large.bin"), before);
    const errors: unknown[] = [];
    watcher = await startVaultWatcher({
      ...f,
      revisionStore: f.coordinator.revisionStore,
      reconciliationIntervalMs: 25,
      onError: (error) => errors.push(error),
    });
    expect(f.ledger.latestRevision("large.bin")?.revision).toBe(hash(before));
    const originalCapture = f.coordinator.revisionStore.captureStream.bind(
      f.coordinator.revisionStore,
    );
    f.coordinator.revisionStore.captureStream = async () => {
      throw Object.assign(new Error(`history disk full: ${Date.now()}`), {
        code: "ENOSPC",
        syscall: "write",
      });
    };
    await writeFile(join(f.vaultRoot, "large.bin"), "changed");
    const deadline = Date.now() + 5000;
    while (errors.length === 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(errors).toHaveLength(1);
    await Bun.sleep(100);
    expect(errors).toHaveLength(1);
    expect(f.ledger.revisionCount("large.bin")).toBe(1);
    f.coordinator.revisionStore.captureStream = originalCapture;
    while (f.ledger.revisionCount("large.bin") < 2 && Date.now() < deadline)
      await Bun.sleep(20);
    expect(f.ledger.revisionCount("large.bin")).toBe(2);
    expect(await f.coordinator.revisionStore.readBytes(hash(before))).toEqual(
      new Uint8Array(before),
    );
    expect(
      await f.coordinator.revisionStore.readBytes(hash("changed")),
    ).toEqual(new TextEncoder().encode("changed"));
    await expect(watcher.close()).rejects.toThrow("history disk full");
    await writeFile(join(f.vaultRoot, "a-unreadable.md"), "unreadable");
    await chmod(join(f.vaultRoot, "a-unreadable.md"), 0);
    await writeFile(join(f.vaultRoot, "z-readable.md"), "readable");
    watcher = await startVaultWatcher({
      ...f,
      revisionStore: f.coordinator.revisionStore,
      onError: (error) => errors.push(error),
    });
    expect(errors.at(-1)).toMatchObject({ code: "EACCES" });
    expect(f.ledger.revisionCount("a-unreadable.md")).toBe(0);
    expect(f.ledger.latestRevision("z-readable.md")?.revision).toBe(
      hash("readable"),
    );
    expect(
      await f.coordinator.revisionStore.readBytes(hash("readable")),
    ).toEqual(new TextEncoder().encode("readable"));
    await expect(watcher.close()).rejects.toMatchObject({
      code: expect.stringMatching(/^(EACCES|EPERM)$/),
    });
  } finally {
    await watcher?.close().catch(() => {});
    await f.close();
  }
});

test("history routes bind content to path, expose unavailable legacy metadata and safely download HTML", async () => {
  const f = await fixture();
  try {
    const app = createApp(
      {
        ...f,
        host: "localhost",
        port: 8787,
        allowedOrigin: "http://localhost",
        version: "test",
      },
      f,
    );
    await writeFile(join(f.vaultRoot, "note.txt"), "before");
    await f.coordinator.saveText(save("save", hash("before"), "after"));
    const legacy = {
      ...audit,
      operationId: "legacy",
      kind: "external" as const,
      observedAt: new Date().toISOString(),
    };
    f.ledger.recordPending(legacy);
    f.ledger.complete(
      "legacy",
      {},
      {
        ...audit,
        path: "note.txt",
        revision: hash("missing"),
        observedAt: legacy.observedAt,
      },
    );
    const listing = await app.request("/api/v1/revisions?path=note.txt");
    expect(listing.status).toBe(200);
    expect((await listing.json()).revisions[0]).toMatchObject({
      revision: hash("missing"),
      available: false,
    });
    expect(
      (
        await app.request(
          `/api/v1/revisions/read?path=note.txt&revision=${hash("before")}`,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          `/api/v1/revisions/read?path=note.txt&revision=${hash("missing")}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(
          `/api/v1/revisions/content?path=other.txt&revision=${hash("before")}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (await app.request(`/api/v1/revisions?path=../state/ledger.sqlite`))
        .status,
    ).toBe(400);
    const html = await f.coordinator.createFile({
      ...audit,
      operationId: "html",
      path: "evil.html",
      content: "<script>alert(1)</script>",
    });
    const download = await app.request(
      `/api/v1/revisions/content?path=evil.html&revision=${html.revision}`,
    );
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Disposition")).toStartWith(
      "attachment;",
    );
    expect(download.headers.get("Content-Type")).toBe(
      "application/octet-stream",
    );
    expect(download.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await download.text()).toContain("<script>alert(1)</script>");
    if (!html.revision) throw new Error("missing revision");
    const historyFile = join(f.stateRoot, "history", html.revision);
    if ((await openDescriptorCount(historyFile)) !== undefined) {
      const head = await app.request(
        `/api/v1/revisions/content?path=evil.html&revision=${html.revision}`,
        { method: "HEAD" },
      );
      expect(head.status).toBe(download.status);
      expect(Object.fromEntries(head.headers)).toEqual(
        Object.fromEntries(download.headers),
      );
      expect(await head.arrayBuffer()).toHaveLength(0);
      expect(await openDescriptorCount(historyFile)).toBe(0);
    }
    const body = {
      ...audit,
      operationId: "restore-api",
      path: "note.txt",
      revision: hash("before"),
      baseRevision: hash("after"),
    };
    expect(
      (
        await app.request("/api/v1/operations/restore-revision", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://evil",
          },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(403);
    const restored = await app.request("/api/v1/operations/restore-revision", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({
      kind: "restore_revision",
      revision: hash("before"),
    });
  } finally {
    await f.close();
  }
});

test("storage failures and hash mismatches leave the Vault untouched and publish no false history", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.vaultRoot, "note.txt"), "before");
    await writeFile(join(f.stateRoot, "history"), "blocked");
    await expect(
      f.coordinator.saveText(save("failed", hash("before"), "after")),
    ).rejects.toThrow();
    expect(await readFile(join(f.vaultRoot, "note.txt"), "utf8")).toBe(
      "before",
    );
    expect(f.ledger.getOperation("failed")).toBeUndefined();
    await rm(join(f.stateRoot, "history"));
    await expect(
      f.coordinator.revisionStore.captureStream(
        hash("expected"),
        new Blob(["wrong"]).stream(),
      ),
    ).rejects.toThrow();
    expect(await f.coordinator.revisionStore.has(hash("expected"))).toBe(false);
    await f.coordinator.revisionStore.captureBytes(
      new TextEncoder().encode("before"),
    );
    await rm(join(f.stateRoot, "history", hash("before")));
    await symlink(
      join(f.vaultRoot, "note.txt"),
      join(f.stateRoot, "history", hash("before")),
    );
    await expect(
      f.coordinator.revisionStore.readBytes(hash("before")),
    ).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test("retains before and after bytes from link rewrites", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.vaultRoot, "target.md"), "target\n");
    await writeFile(join(f.vaultRoot, "source.md"), "[target](target.md)\n");
    const input = {
      ...audit,
      operationId: "move",
      sourcePath: "target.md",
      destinationPath: "moved.md",
      baseRevision: hash("target\n"),
    };
    const plan = await f.coordinator.previewMove(input);
    await f.coordinator.moveEntry({
      ...input,
      confirmationId: plan.confirmationId,
    });
    const after = new Uint8Array(
      await readFile(join(f.vaultRoot, "source.md")),
    );
    expect(
      await f.coordinator.revisionStore.readBytes(
        hash("[target](target.md)\n"),
      ),
    ).toEqual(new TextEncoder().encode("[target](target.md)\n"));
    expect(await f.coordinator.revisionStore.readBytes(hash(after))).toEqual(
      after,
    );
    expect(
      (await f.coordinator.listRevisions("source.md")).revisions,
    ).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test("restores binary bytes exactly and rejects Undo after the current file was deleted with a domain error", async () => {
  const f = await fixture();
  try {
    const bytes = new Uint8Array([0xff, 0x00, 0xfe, 0x0d, 0x0a]);
    const revision = await f.coordinator.revisionStore.captureBytes(bytes);
    f.ledger.recordExternalRevision(
      "data.bin",
      revision,
      new Date().toISOString(),
    );
    await writeFile(join(f.vaultRoot, "data.bin"), "new binary");
    const restored = await f.coordinator.restoreRevision({
      ...audit,
      operationId: "restore-binary",
      path: "data.bin",
      revision,
      baseRevision: hash("new binary"),
    });
    expect(restored.revision).toBe(revision);
    expect(
      new Uint8Array(await readFile(join(f.vaultRoot, "data.bin"))),
    ).toEqual(bytes);
    await rm(join(f.vaultRoot, "data.bin"));
    const app = createApp(
      {
        ...f,
        host: "localhost",
        port: 8787,
        allowedOrigin: "http://localhost",
        version: "test",
      },
      f,
    );
    const undo = await app.request("/api/v1/operations/undo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...audit,
        operationId: "undo-deleted",
        targetOperationId: "restore-binary",
      }),
    });
    expect(undo.status).toBe(404);
    expect(await undo.json()).toEqual({ code: "vault_path_not_found" });
    expect(f.ledger.getOperation("undo-deleted")).toBeUndefined();
  } finally {
    await f.close();
  }
});
