import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import {
  AtomicWriteCommittedError,
  writeAtomicFile,
} from "../src/change/atomic-file";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import { recoverPendingChanges } from "../src/change/recovery";
import { startVaultWatcher, type VaultWatcher } from "../src/change/watcher";
import { Ledger } from "../src/storage/ledger";

const audit = { actor: "nas-test", client: "test" };
let commandRoot: string | undefined;
let restoreSpawn: (() => void) | undefined;

// A supplied mount runs the same checks with real NAS operations.
// Locally only exchange is disabled, as on a CIFS filesystem.
beforeAll(async () => {
  if (process.env.SLATE_TEST_VAULT_PARENT) return;
  const mv = Bun.which("mv");
  if (!mv) throw new Error("mv not found");
  commandRoot = await mkdtemp(join(tmpdir(), "slate-no-exchange-"));
  const script = join(commandRoot, "mv");
  await writeFile(
    script,
    `#!/bin/sh\nif [ "$1" = --exchange ]; then echo 'Operation not supported' >&2; exit 1; fi\nexec '${mv.replaceAll("'", "'\\''")}' "$@"\n`,
  );
  await chmod(script, 0o700);
  const spawn = Bun.spawn;
  const mock = spyOn(Bun, "spawn").mockImplementation(((...args: unknown[]) => {
    const command = args[0];
    if (
      Array.isArray(command) &&
      command[0] === "mv" &&
      command[1] === "--exchange"
    ) {
      args[0] = [script, ...command.slice(1)];
    }
    return Reflect.apply(spawn, Bun, args);
  }) as typeof Bun.spawn);
  restoreSpawn = () => mock.mockRestore();
});

afterAll(async () => {
  restoreSpawn?.();
  if (commandRoot) await rm(commandRoot, { recursive: true });
});

function revision(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

test("does not expose a NAS save's retired path to file reads, listing, search or downloads", async () => {
  const f = await fixture();
  const destination = join(f.vaultRoot, "note.html");
  const handle = await open(f.vaultRoot, "r");
  const prototype = Object.getPrototypeOf(handle);
  const sync = prototype.sync;
  await handle.close();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let retired!: () => void;
  const staged = new Promise<void>((resolve) => {
    retired = resolve;
  });
  let paused = false;
  let save: ReturnType<ChangeCoordinator["saveText"]> | undefined;
  const mock = spyOn(prototype, "sync").mockImplementation(async function (
    this: unknown,
  ) {
    if (
      !paused &&
      !(await Bun.file(destination).exists()) &&
      (await readdir(f.vaultRoot)).some((name) => name.endsWith(".previous"))
    ) {
      paused = true;
      retired();
      await gate;
    }
    return Reflect.apply(sync, this, []);
  });
  try {
    await writeFile(destination, "old");
    const app = createApp(
      {
        host: "127.0.0.1",
        port: 8787,
        vaultRoot: f.vaultRoot,
        stateRoot: f.stateRoot,
        allowedOrigin: "http://localhost",
        version: "test",
      },
      { coordinator: f.coordinator, ledger: f.ledger },
    );
    save = f.coordinator.saveText({
      ...audit,
      operationId: "save-read-race",
      path: "note.html",
      baseRevision: revision("old"),
      content: "new",
    });
    await staged;
    expect((await app.request("/api/v1/scan", { method: "POST" })).status).toBe(
      202,
    );
    const requests = [
      "files?path=note.html",
      "tree",
      "search?query=new",
      "content?path=note.html",
    ].map((path) => app.request(`/api/v1/${path}`));
    expect(
      await Promise.race([
        Promise.all(requests).then(() => "finished"),
        Bun.sleep(30).then(() => "waiting"),
      ]),
    ).toBe("waiting");
    expect(
      await (await app.request("/api/v1/scan/status")).json(),
    ).toMatchObject({ status: "running" });
    release();
    await save;
    const responses = await Promise.all(requests);
    expect(responses.map((response) => response.status)).toEqual([
      200, 200, 200, 200,
    ]);
    expect(await responses[0]?.json()).toMatchObject({ content: "new" });
    expect(await responses[1]?.json()).toMatchObject({
      entries: [{ path: "note.html" }],
    });
    expect(await responses[2]?.json()).toMatchObject({
      results: [{ path: "note.html" }],
    });
    expect(await responses[3]?.text()).toBe("new");
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const state = await (await app.request("/api/v1/scan/status")).json();
      if (state.status === "complete") break;
      await Bun.sleep(20);
    }
    expect(
      await (await app.request("/api/v1/scan/status")).json(),
    ).toMatchObject({
      status: "complete",
      progress: { completed: 1, total: 1 },
      issues: [],
    });
  } finally {
    release();
    await save?.catch(() => {});
    mock.mockRestore();
    await f.close();
  }
});

test("reads queued during a save start together when publication finishes", async () => {
  const f = await fixture();
  const staged = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  const endReads = Promise.withResolvers<void>();
  const coordinator = new ChangeCoordinator({
    vaultRoot: f.vaultRoot,
    stateRoot: f.stateRoot,
    ledger: f.ledger,
    writeFileTempSyncedBarrier: () => {
      staged.resolve();
      return publish.promise;
    },
  });
  await coordinator.startRecovery();
  const save = coordinator.createFile({
    ...audit,
    operationId: "publish",
    path: "note.html",
    content: "saved",
  });
  await staged.promise;
  let readers = 0;
  const start = () =>
    coordinator.readVault(async () => {
      readers++;
      await endReads.promise;
    });
  const reads = [start(), start()];
  try {
    expect(readers).toBe(0);
    publish.resolve();
    await save;
    await new Promise((resolve) => setImmediate(resolve));
    expect(readers).toBe(2);
  } finally {
    endReads.resolve();
    await Promise.allSettled([...reads, save]);
    await f.close();
  }
});

test("keeps reads concurrent and waits for them before changing the Vault", async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = 0;
  const first = f.coordinator.readVault(async () => {
    started += 1;
    await gate;
  });
  const second = f.coordinator.readVault(async () => {
    started += 1;
    await gate;
  });
  let written = false;
  const write = f.coordinator
    .createFile({
      ...audit,
      operationId: "after-read",
      path: "after.html",
      content: "new",
    })
    .then(() => {
      written = true;
    });
  try {
    await Bun.sleep(30);
    expect(started).toBe(2);
    expect(written).toBe(false);
    release();
    await Promise.all([first, second, write]);
    expect(await Bun.file(join(f.vaultRoot, "after.html")).text()).toBe("new");
  } finally {
    release();
    await Promise.allSettled([first, second, write]);
    await f.close();
  }
});

async function fixture() {
  const vaultRoot = await mkdtemp(
    join(process.env.SLATE_TEST_VAULT_PARENT ?? tmpdir(), ".slate-nas-test-"),
  );
  const stateRoot = await mkdtemp(join(tmpdir(), "slate-nas-state-"));
  const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
  const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
  return {
    vaultRoot,
    stateRoot,
    ledger,
    coordinator,
    async close() {
      ledger.close();
      await rm(vaultRoot, { recursive: true, force: true });
      await rm(stateRoot, { recursive: true });
    },
  };
}

test("a missing temp does not hide a refused NAS retirement", async () => {
  const f = await fixture();
  const original = Bun.spawn;
  let removed = false;
  Bun.spawn = ((...args: unknown[]) => {
    const command = args[0];
    if (Array.isArray(command) && command[0] === "mv" && command[1] === "-nT") {
      const previous = String(command.at(-1));
      if (previous.endsWith(".previous")) {
        unlinkSync(previous.slice(0, -".previous".length));
        removed = true;
        return original(["sh", "-c", "echo 'Permission denied' >&2; exit 1"], {
          stdout: "ignore",
          stderr: "pipe",
        });
      }
    }
    return Reflect.apply(original, Bun, args);
  }) as typeof Bun.spawn;
  try {
    await writeFile(join(f.vaultRoot, "note.html"), "old");
    await expect(
      f.coordinator.saveText({
        ...audit,
        operationId: "refused",
        path: "note.html",
        baseRevision: revision("old"),
        content: "new",
      }),
    ).rejects.toThrow();
    expect(removed).toBe(true);
    expect(f.ledger.getOperation("refused")?.state).toBe("rolled_back");
    expect(
      await f.coordinator.readVault(() =>
        Bun.file(join(f.vaultRoot, "note.html")).text(),
      ),
    ).toBe("old");
  } finally {
    Bun.spawn = original;
    await f.close();
  }
});

for (const first of ["read", "replay"]) {
  test(`recovers on the first ${first} after reconnect without restarting Main`, async () => {
    const f = await fixture();
    const offline = `${f.vaultRoot}-offline`;
    let disconnected = false;
    let invalidations = 0;
    const coordinator = new ChangeCoordinator({
      onMutation: () => {
        invalidations++;
      },
      vaultRoot: f.vaultRoot,
      stateRoot: f.stateRoot,
      ledger: f.ledger,
      createDirectoryCommitBarrier: async () => {
        await rename(f.vaultRoot, offline);
        disconnected = true;
      },
    });
    await coordinator.startRecovery();
    const input = { ...audit, operationId: "directory", path: "folder" };
    const read = () => coordinator.readVault(() => readdir(f.vaultRoot));
    try {
      await expect(coordinator.createDirectory(input)).rejects.toThrow();
      const afterWrite = invalidations;
      await expect(read()).rejects.toMatchObject({ code: "operation_pending" });
      expect(invalidations).toBe(afterWrite);
      expect(f.ledger.getOperation("directory")?.state).toBe("pending");
      await rename(offline, f.vaultRoot);
      disconnected = false;
      if (first === "read") expect(await read()).toEqual(["folder"]);
      const [replay, files] = await Promise.all([
        coordinator.createDirectory(input),
        read(),
      ]);
      expect(replay.replayed).toBe(true);
      expect(files).toEqual(["folder"]);
      expect(f.ledger.listPending()).toEqual([]);
    } finally {
      if (disconnected) await rename(offline, f.vaultRoot);
      await f.close();
    }
  });
}

test("trashes and restores a watched folder while continuing to capture external edits", async () => {
  const f = await fixture();
  let watcher: VaultWatcher | undefined;
  try {
    await mkdir(join(f.vaultRoot, "folder/child/empty"), { recursive: true });
    const path = "folder/child/note.md";
    await writeFile(join(f.vaultRoot, path), "before\n");
    watcher = await startVaultWatcher({
      vaultRoot: f.vaultRoot,
      ledger: f.ledger,
      revisionStore: f.coordinator.revisionStore,
      readAccess: (operation) => f.coordinator.readVault(operation),
    });
    await writeFile(join(f.vaultRoot, path), "external edit\n");
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (
        f.ledger.latestRevision(path)?.revision === revision("external edit\n")
      )
        break;
      await Bun.sleep(100);
    }
    expect(f.ledger.latestRevision(path)?.revision).toBe(
      revision("external edit\n"),
    );
    const trashed = await f.coordinator.trashEntry({
      ...audit,
      operationId: "trash-watched-folder",
      path: "folder",
    });
    if (!trashed.trashId || !trashed.revision)
      throw new Error("missing_trash_result");
    expect(await readdir(f.vaultRoot)).toEqual([]);
    expect(
      await Bun.file(
        join(f.stateRoot, "trash", trashed.trashId, "child/note.md"),
      ).text(),
    ).toBe("external edit\n");
    await f.coordinator.restoreTrash({
      ...audit,
      operationId: "restore-watched-folder",
      trashId: trashed.trashId,
      baseRevision: trashed.revision,
    });
    expect(await Bun.file(join(f.vaultRoot, path)).text()).toBe(
      "external edit\n",
    );
    expect(await readdir(join(f.vaultRoot, "folder/child/empty"))).toEqual([]);
  } finally {
    await watcher?.close();
    await f.close();
  }
});

test("saves, replays, restores history, moves, duplicates and restores trash with a local ledger", async () => {
  const f = await fixture();
  try {
    const created = await f.coordinator.createFile({
      ...audit,
      operationId: "create",
      path: "note.html",
      content: "old",
    });
    const input = {
      ...audit,
      operationId: "save",
      path: "note.html",
      baseRevision: created.revision ?? "",
      content: "new",
    };
    const saved = await f.coordinator.saveText(input);
    expect(await Bun.file(join(f.vaultRoot, "note.html")).text()).toBe("new");
    expect((await f.coordinator.saveText(input)).replayed).toBe(true);
    const restored = await f.coordinator.restoreRevision({
      ...audit,
      operationId: "history",
      path: "note.html",
      revision: created.revision ?? "",
      baseRevision: saved.revision ?? "",
    });
    expect(await Bun.file(join(f.vaultRoot, "note.html")).text()).toBe("old");
    await f.coordinator.moveEntry({
      ...audit,
      operationId: "move",
      sourcePath: "note.html",
      destinationPath: "moved.html",
      baseRevision: restored.revision ?? "",
    });
    await f.coordinator.duplicateEntry({
      ...audit,
      operationId: "copy",
      sourcePath: "moved.html",
      destinationPath: "copy.html",
    });
    const trashed = await f.coordinator.trashEntry({
      ...audit,
      operationId: "trash",
      path: "moved.html",
      baseRevision: restored.revision ?? "",
    });
    expect(await Bun.file(join(f.vaultRoot, "moved.html")).exists()).toBe(
      false,
    );
    expect(
      await Bun.file(join(f.stateRoot, "trash", trashed.trashId ?? "")).text(),
    ).toBe("old");
    await f.coordinator.restoreTrash({
      ...audit,
      operationId: "restore",
      trashId: trashed.trashId ?? "",
      baseRevision: restored.revision ?? "",
    });
    expect(await Bun.file(join(f.vaultRoot, "moved.html")).text()).toBe("old");
    expect(await Bun.file(join(f.vaultRoot, "copy.html")).text()).toBe("old");
    expect((await readdir(f.vaultRoot)).sort()).toEqual([
      "copy.html",
      "moved.html",
    ]);
    expect(f.ledger.listPending()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("preserves an external edit made after staging the replacement", async () => {
  const f = await fixture();
  try {
    const destination = join(f.vaultRoot, "note.html");
    const temp = join(f.vaultRoot, ".slate-tmp-conflict");
    await writeFile(destination, "old");
    await expect(
      writeAtomicFile(destination, temp, new TextEncoder().encode("new"), {
        expectedRevision: revision("old"),
        onTempSynced: () => writeFile(destination, "external"),
      }),
    ).rejects.toMatchObject({ code: "ESTALE" });
    expect(await Bun.file(destination).text()).toBe("external");
    expect(await readdir(f.vaultRoot)).toEqual(["note.html"]);
  } finally {
    await f.close();
  }
});

test("reports a conflict after restoring the old file when the new temporary file disappears", async () => {
  const f = await fixture();
  try {
    const destination = join(f.vaultRoot, "note.html");
    const temp = join(f.vaultRoot, ".slate-tmp-missing");
    await writeFile(destination, "old");
    await expect(
      writeAtomicFile(destination, temp, new TextEncoder().encode("new"), {
        expectedRevision: revision("old"),
        onDestinationStaged: () => rm(temp),
      }),
    ).rejects.toMatchObject({ code: "ESTALE" });
    expect(await Bun.file(destination).text()).toBe("old");
    expect(await readdir(f.vaultRoot)).toEqual(["note.html"]);
  } finally {
    await f.close();
  }
});

test("retains all versions when an external file appears while the old file is retired", async () => {
  const f = await fixture();
  try {
    const destination = join(f.vaultRoot, "note.html");
    const temp = join(f.vaultRoot, ".slate-tmp-race");
    await writeFile(destination, "old");
    await expect(
      writeAtomicFile(destination, temp, new TextEncoder().encode("new"), {
        expectedRevision: revision("old"),
        onDestinationStaged: () => writeFile(destination, "external"),
      }),
    ).rejects.toMatchObject({ code: "ESTALE" });
    expect(await Bun.file(destination).text()).toBe("external");
    expect(await Bun.file(`${temp}.previous`).text()).toBe("old");
    expect(await Bun.file(temp).text()).toBe("new");
  } finally {
    await f.close();
  }
});

test("cleans up a committed replacement when a later callback fails", async () => {
  const f = await fixture();
  try {
    const destination = join(f.vaultRoot, "note.html");
    const temp = join(f.vaultRoot, ".slate-tmp-committed");
    await writeFile(destination, "old");
    await expect(
      writeAtomicFile(destination, temp, new TextEncoder().encode("new"), {
        expectedRevision: revision("old"),
        onDestinationReplaced: async () => {
          throw new Error("interrupted callback");
        },
      }),
    ).rejects.toBeInstanceOf(AtomicWriteCommittedError);
    expect(await Bun.file(destination).text()).toBe("new");
    expect(await readdir(f.vaultRoot)).toEqual(["note.html"]);
  } finally {
    await f.close();
  }
});

test("updates links on move and Undo, and saves and undoes a batch", async () => {
  const f = await fixture();
  try {
    await f.coordinator.createFile({
      ...audit,
      operationId: "target",
      path: "target.md",
      content: "target",
    });
    const index = await f.coordinator.createFile({
      ...audit,
      operationId: "index",
      path: "index.md",
      content: "[Target](target.md)",
    });
    const preview = await f.coordinator.previewMove({
      ...audit,
      sourcePath: "target.md",
      destinationPath: "renamed.md",
    });
    await f.coordinator.moveEntry({
      ...audit,
      operationId: "move-links",
      sourcePath: "target.md",
      destinationPath: "renamed.md",
      confirmationId: preview.confirmationId,
    });
    expect(await Bun.file(join(f.vaultRoot, "index.md")).text()).toContain(
      "[Target](renamed.md)",
    );
    await f.coordinator.undoOperation({
      ...audit,
      operationId: "undo-links",
      targetOperationId: "move-links",
    });
    expect(await Bun.file(join(f.vaultRoot, "index.md")).text()).toBe(
      index.content ?? "",
    );
    const a = await f.coordinator.createFile({
      ...audit,
      operationId: "a",
      path: "a.html",
      content: "a",
    });
    const b = await f.coordinator.createFile({
      ...audit,
      operationId: "b",
      path: "b.html",
      content: "b",
    });
    await f.coordinator.saveTexts({
      ...audit,
      operationId: "batch",
      items: [
        { path: "a.html", baseRevision: a.revision ?? "", content: "A" },
        { path: "b.html", baseRevision: b.revision ?? "", content: "B" },
      ],
    });
    expect(await Bun.file(join(f.vaultRoot, "a.html")).text()).toBe("A");
    expect(await Bun.file(join(f.vaultRoot, "b.html")).text()).toBe("B");
    await f.coordinator.undoOperation({
      ...audit,
      operationId: "undo-batch",
      targetOperationId: "batch",
    });
    expect(await Bun.file(join(f.vaultRoot, "a.html")).text()).toBe("a");
    expect(await Bun.file(join(f.vaultRoot, "b.html")).text()).toBe("b");
    expect(
      (await readdir(f.vaultRoot)).some((name) =>
        name.startsWith(".slate-tmp-"),
      ),
    ).toBe(false);
  } finally {
    await f.close();
  }
});

test("recovers a published self-link rename without recreating the old name", async () => {
  const f = await fixture();
  try {
    await f.coordinator.createFile({
      ...audit,
      operationId: "target",
      path: "target.md",
      content: "[Self](target.md)",
    });
    const source = `
      import { ChangeCoordinator } from ${JSON.stringify(join(import.meta.dir, "../src/change/change-coordinator.ts"))};
      import { Ledger } from ${JSON.stringify(join(import.meta.dir, "../src/storage/ledger.ts"))};
      const [vaultRoot, stateRoot] = process.argv.slice(1);
      const ledger = Ledger.open(stateRoot + "/ledger.sqlite");
      const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger,
        linkDestinationReplacedBarrier: async () => process.exit(79) });
      const preview = await coordinator.previewMove({ sourcePath: "target.md", destinationPath: "renamed.md", actor: "nas-test", client: "test" });
      await coordinator.moveEntry({ operationId: "move-crash", sourcePath: "target.md", destinationPath: "renamed.md", confirmationId: preview.confirmationId, actor: "nas-test", client: "test" });`;
    const child = Bun.spawn(
      [process.execPath, "-e", source, f.vaultRoot, f.stateRoot],
      {
        env: {
          ...process.env,
          PATH: commandRoot
            ? `${commandRoot}:${process.env.PATH}`
            : process.env.PATH,
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    expect(await child.exited).toBe(79);
    expect(await new Response(child.stderr).text()).toBe("");
    expect((await recoverPendingChanges(f.coordinator)).conflicts).toEqual([]);
    expect(f.ledger.getOperation("move-crash")?.state).toBe("completed");
    expect(await Bun.file(join(f.vaultRoot, "renamed.md")).text()).toContain(
      "[Self](renamed.md)",
    );
    expect(await readdir(f.vaultRoot)).toEqual(["renamed.md"]);
  } finally {
    await f.close();
  }
});

test("recovers a published link Undo after the saving process exits", async () => {
  const f = await fixture();
  try {
    await f.coordinator.createFile({
      ...audit,
      operationId: "target",
      path: "target.md",
      content: "target",
    });
    const index = await f.coordinator.createFile({
      ...audit,
      operationId: "index",
      path: "index.md",
      content: "[Target](target.md)",
    });
    const preview = await f.coordinator.previewMove({
      ...audit,
      sourcePath: "target.md",
      destinationPath: "renamed.md",
    });
    await f.coordinator.moveEntry({
      ...audit,
      operationId: "move-links",
      sourcePath: "target.md",
      destinationPath: "renamed.md",
      confirmationId: preview.confirmationId,
    });
    const source = `
      import { ChangeCoordinator } from ${JSON.stringify(join(import.meta.dir, "../src/change/change-coordinator.ts"))};
      import { Ledger } from ${JSON.stringify(join(import.meta.dir, "../src/storage/ledger.ts"))};
      const [vaultRoot, stateRoot] = process.argv.slice(1);
      const ledger = Ledger.open(stateRoot + "/ledger.sqlite");
      const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger,
        linkDestinationReplacedBarrier: async () => process.exit(79) });
      await coordinator.undoOperation({ operationId: "undo-crash", targetOperationId: "move-links", actor: "nas-test", client: "test" });`;
    const child = Bun.spawn(
      [process.execPath, "-e", source, f.vaultRoot, f.stateRoot],
      {
        env: {
          ...process.env,
          PATH: commandRoot
            ? `${commandRoot}:${process.env.PATH}`
            : process.env.PATH,
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    expect(await child.exited).toBe(79);
    expect(await new Response(child.stderr).text()).toBe("");
    expect(
      (await readdir(f.vaultRoot)).some((name) => name.endsWith(".previous")),
    ).toBe(true);
    expect((await recoverPendingChanges(f.coordinator)).conflicts).toEqual([]);
    expect(f.ledger.getOperation("undo-crash")?.state).toBe("completed");
    expect(await Bun.file(join(f.vaultRoot, "index.md")).text()).toBe(
      index.content ?? "",
    );
    expect((await readdir(f.vaultRoot)).sort()).toEqual([
      "index.md",
      "target.md",
    ]);
  } finally {
    await f.close();
  }
});

test("rolls back a link update when directory sync fails after removing the retired file", async () => {
  const f = await fixture();
  const handle = await open(f.vaultRoot, "r");
  const prototype = Object.getPrototypeOf(handle);
  const sync = prototype.sync;
  await handle.close();
  let armed = false;
  let injected = false;
  const mock = spyOn(prototype, "sync").mockImplementation(async function (
    this: unknown,
  ) {
    if (
      armed &&
      !injected &&
      !(await readdir(f.vaultRoot)).some((name) => name.endsWith(".previous"))
    ) {
      injected = true;
      throw Object.assign(new Error("directory sync failed"), { code: "EIO" });
    }
    return Reflect.apply(sync, this, []);
  });
  try {
    const coordinator = new ChangeCoordinator({
      vaultRoot: f.vaultRoot,
      stateRoot: f.stateRoot,
      ledger: f.ledger,
      linkDestinationReplacedBarrier: async () => {
        armed = true;
      },
    });
    await coordinator.createFile({
      ...audit,
      operationId: "target",
      path: "target.md",
      content: "target",
    });
    const index = await coordinator.createFile({
      ...audit,
      operationId: "index",
      path: "index.md",
      content: "[Target](target.md)",
    });
    const preview = await coordinator.previewMove({
      ...audit,
      sourcePath: "target.md",
      destinationPath: "renamed.md",
    });
    await expect(
      coordinator.moveEntry({
        ...audit,
        operationId: "move-failed",
        sourcePath: "target.md",
        destinationPath: "renamed.md",
        confirmationId: preview.confirmationId,
      }),
    ).rejects.toThrow();
    expect(injected).toBe(true);
    expect(f.ledger.getOperation("move-failed")?.state).toBe("rolled_back");
    expect(await Bun.file(join(f.vaultRoot, "index.md")).text()).toBe(
      index.content ?? "",
    );
    expect((await readdir(f.vaultRoot)).sort()).toEqual([
      "index.md",
      "target.md",
    ]);
  } finally {
    mock.mockRestore();
    await f.close();
  }
});

test("recovers a retired batch member before inspecting batch revisions", async () => {
  const f = await fixture();
  try {
    const operationId = "batch-interrupted";
    const temp = `.slate-tmp-${revision(operationId).slice(0, 24)}-save-0`;
    await f.coordinator.revisionStore.captureBytes(
      new TextEncoder().encode("old"),
    );
    await f.coordinator.revisionStore.captureBytes(
      new TextEncoder().encode("new"),
    );
    await writeFile(join(f.vaultRoot, `${temp}.previous`), "old");
    await writeFile(join(f.vaultRoot, temp), "new");
    f.ledger.recordPending({
      ...audit,
      operationId,
      kind: "batch_save",
      observedAt: "2026-10-10T00:00:00Z",
      payload: {
        batchSave: {
          version: 1,
          phase: "applying",
          files: [
            {
              path: "note.html",
              beforeRevision: revision("old"),
              afterRevision: revision("new"),
            },
          ],
        },
        result: {
          operationId,
          kind: "batch_save",
          path: "note.html",
          warnings: [],
          replayed: false,
        },
      },
    });
    const report = await recoverPendingChanges(f.coordinator);
    expect(report.conflicts).toEqual([]);
    expect(f.ledger.getOperation(operationId)?.state).toBe("completed");
    expect(await Bun.file(join(f.vaultRoot, "note.html")).text()).toBe("new");
    expect(await readdir(f.vaultRoot)).toEqual(["note.html"]);
  } finally {
    await f.close();
  }
});

for (const phase of ["retired", "published", "external"] as const) {
  test(`recovers a replacement interrupted after ${phase}`, async () => {
    const f = await fixture();
    try {
      const destination = join(f.vaultRoot, "note.html");
      const tempName = ".slate-tmp-interrupted";
      const temp = join(f.vaultRoot, tempName);
      await writeFile(destination, "old");
      f.ledger.recordPending({
        ...audit,
        operationId: "interrupted",
        kind: "save",
        destinationPath: "note.html",
        tempPath: tempName,
        baseRevision: revision("old"),
        intendedRevision: revision("new"),
        observedAt: "2026-10-10T00:00:00Z",
        payload: {
          result: {
            operationId: "interrupted",
            kind: "save",
            path: "note.html",
            revision: revision("new"),
            warnings: [],
            replayed: false,
          },
        },
      });
      if (phase === "external") {
        await writeFile(temp, "new");
        await rename(destination, `${temp}.previous`);
        await writeFile(destination, "external");
      } else {
        const source = `import { writeAtomicFile } from ${JSON.stringify(join(import.meta.dir, "../src/change/atomic-file.ts"))};
          const [destination, temp, phase, expectedRevision] = process.argv.slice(1);
          await writeAtomicFile(destination, temp, new TextEncoder().encode("new"), {
            expectedRevision,
            onDestinationStaged: async () => { if (phase === "retired") process.exit(79); },
            onDestinationReplaced: async () => { if (phase === "published") process.exit(79); },
          });`;
        const child = Bun.spawn(
          [
            process.execPath,
            "-e",
            source,
            destination,
            temp,
            phase,
            revision("old"),
          ],
          {
            env: {
              ...process.env,
              PATH: commandRoot
                ? `${commandRoot}:${process.env.PATH}`
                : process.env.PATH,
            },
            stdout: "ignore",
            stderr: "pipe",
          },
        );
        expect(await child.exited).toBe(79);
        expect(await new Response(child.stderr).text()).toBe("");
        expect(await Bun.file(`${temp}.previous`).text()).toBe("old");
      }
      if (phase === "retired") {
        const app = createApp(
          {
            host: "127.0.0.1",
            port: 8787,
            vaultRoot: f.vaultRoot,
            stateRoot: f.stateRoot,
            allowedOrigin: "http://localhost",
            version: "test",
          },
          { coordinator: f.coordinator, ledger: f.ledger },
        );
        const responses = await Promise.all(
          [
            "files?path=note.html",
            "tree",
            "search?query=new",
            "content?path=note.html",
          ].map((path) => app.request(`/api/v1/${path}`)),
        );
        expect(responses.map((response) => response.status)).toEqual([
          503, 503, 503, 503,
        ]);
      }
      const report = await recoverPendingChanges(f.coordinator);
      if (phase === "external") {
        expect(report.conflicts).toEqual(["interrupted"]);
        expect(await Bun.file(destination).text()).toBe("external");
        expect(await Bun.file(`${temp}.previous`).text()).toBe("old");
        expect(await Bun.file(temp).text()).toBe("new");
      } else {
        expect(report.conflicts).toEqual([]);
        expect(await Bun.file(destination).text()).toBe("new");
        expect(f.ledger.getOperation("interrupted")?.state).toBe("completed");
        expect(await readdir(f.vaultRoot)).toEqual(["note.html"]);
      }
    } finally {
      await f.close();
    }
  });
}
