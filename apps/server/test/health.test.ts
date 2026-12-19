import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import {
  createRuntimeStop,
  openRuntimeLedger,
} from "../src/change/runtime-lifecycle";
import { Ledger } from "../src/storage/ledger";

describe("health routes", () => {
  test("holds exclusive runtime ownership until the ledger closes", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-runtime-exclusive-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    const first = await openRuntimeLedger(vaultRoot, stateRoot);
    let second: Ledger | undefined;
    try {
      await expect(
        openRuntimeLedger(vaultRoot, stateRoot).then((value) => {
          second = value;
        }),
      ).rejects.toThrow("runtime_in_use");
      first.close();
      second = await openRuntimeLedger(vaultRoot, stateRoot);
      expect(second.health().open).toBe(true);
    } finally {
      second?.close();
      first.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  test("removes an interrupted private upload only after taking runtime ownership", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-interrupted-upload-"));
    const vaultRoot = join(root, "vault"),
      stateRoot = join(root, "state"),
      history = join(stateRoot, "history");
    await mkdir(vaultRoot);
    await mkdir(history, { recursive: true });
    const first = await openRuntimeLedger(vaultRoot, stateRoot);
    const stage = Bun.file(
      join(history, ".slate-tmp-upload-4c4b7680-8c49-4fe9-8701-822e69069c69"),
    );
    const revision = Bun.file(join(history, "a".repeat(64)));
    try {
      await Bun.write(stage, "in progress");
      await Bun.write(revision, "kept");
      await expect(openRuntimeLedger(vaultRoot, stateRoot)).rejects.toThrow(
        "runtime_in_use",
      );
      expect(await stage.text()).toBe("in progress");
      first.close();
      (await openRuntimeLedger(vaultRoot, stateRoot)).close();
      expect(await stage.exists()).toBe(false);
      expect(await revision.text()).toBe("kept");
    } finally {
      first.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects canonical state overlap before creating state or SQLite", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-runtime-path-"));
    const vaultRoot = join(root, "vault");
    const stateAlias = join(root, "state-alias");
    await mkdir(vaultRoot);
    await symlink(vaultRoot, stateAlias, "dir");
    const stateRoot = join(stateAlias, "state");
    try {
      await expect(openRuntimeLedger(vaultRoot, stateRoot)).rejects.toThrow(
        "symlink_unsupported",
      );
      expect(await Bun.file(join(vaultRoot, "state")).exists()).toBe(false);
      expect(
        await Bun.file(join(vaultRoot, "state", "ledger.sqlite")).exists(),
      ).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("awaits server stop and closes the ledger after watcher close fails", async () => {
    const events: string[] = [];
    const stop = createRuntimeStop({
      server: {
        stop: async () => {
          events.push("server-start");
          await Promise.resolve();
          events.push("server-finished");
        },
      },
      watcher: {
        close: async () => {
          events.push("watcher");
          throw new Error("watcher_close_failed");
        },
      },
      ledger: {
        close: () => {
          events.push("ledger");
        },
      },
    });

    const first = stop();
    const second = stop();
    expect(first).toBe(second);
    await expect(first).rejects.toThrow("watcher_close_failed");
    expect(events).toEqual([
      "server-start",
      "server-finished",
      "watcher",
      "ledger",
    ]);
  });

  test("marks every mutation request body as required in OpenAPI", () => {
    const app = createApp({
      host: "127.0.0.1",
      port: 8787,
      vaultRoot: "/does/not/exist",
      stateRoot: "/does/not/exist",
      allowedOrigin: "http://localhost:5173",
      version: "0.1.0",
    });
    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Slate API", version: "0.1.0" },
    });

    for (const path of [
      "/api/v1/operations/save",
      "/api/v1/operations/create-file",
      "/api/v1/operations/create-directory",
      "/api/v1/operations/move",
      "/api/v1/operations/duplicate",
      "/api/v1/operations/trash",
      "/api/v1/operations/trash-batch",
      "/api/v1/operations/restore-trash",
      "/api/v1/operations/purge-trash",
    ] as const) {
      expect(document.paths?.[path]?.post?.requestBody).toMatchObject({
        required: true,
      });
    }
  });

  test("reports process liveness without configuration or runtime services", async () => {
    const app = createApp({
      host: "127.0.0.1",
      port: 8787,
      vaultRoot: "/private/vault/path",
      stateRoot: "/private/state/path",
      allowedOrigin: "http://localhost:5173",
      version: "0.1.0",
    });

    const response = await app.request("/healthz");
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(body)).toEqual({ status: "ok" });
    expect(body).not.toContain("/private/");
  });

  test("requires an accessible Vault and open SQLite ledger for readiness", async () => {
    const root = await mkdtemp(join(tmpdir(), "slate-health-"));
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
    const app = createApp(
      {
        host: "127.0.0.1",
        port: 8787,
        vaultRoot,
        stateRoot,
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      },
      { ledger },
    );
    try {
      const ready = await app.request("/readyz");
      expect(ready.status).toBe(200);
      expect(await ready.json()).toEqual({ status: "ready" });

      await rm(vaultRoot, { recursive: true });
      const inaccessible = await app.request("/readyz");
      expect(inaccessible.status).toBe(503);
      expect(await inaccessible.json()).toEqual({ code: "not_ready" });

      ledger.close();
      const closed = await app.request("/readyz");
      expect(closed.status).toBe(503);
    } finally {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
