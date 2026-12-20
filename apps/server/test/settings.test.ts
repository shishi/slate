import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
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
import { Ledger } from "../src/storage/ledger";
import { VaultReader } from "../src/vault/vault-reader";
import { VaultScanner } from "../src/vault/vault-scanner";

describe("server asset directory settings", () => {
  let sandbox: string;
  let root: string;
  let ledger: Ledger;
  let app: ReturnType<typeof createApp>;
  const allowedOrigin = "http://localhost:5173";
  const settingsRequest = (assetDirectory: string, headers = {}) => ({
    method: "PUT",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ assetDirectory }),
  });
  const config = () => ({
    host: "127.0.0.1",
    port: 8787,
    vaultRoot: root,
    stateRoot: join(sandbox, "state"),
    allowedOrigin,
    version: "0.1.0",
  });

  beforeEach(async () => {
    sandbox = await mkdtemp(join(tmpdir(), "slate-settings-"));
    root = join(sandbox, "vault");
    await mkdir(root);
    ledger = Ledger.open(join(sandbox, "state", "ledger.sqlite"));
    app = createApp(config(), { ledger });
  });

  afterEach(async () => {
    ledger.close();
    await rm(sandbox, { recursive: true, force: true });
  });

  test("defaults to _assets and persists a missing nested directory across restart", async () => {
    const initial = await app.request("/api/v1/settings");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({
      assetDirectory: "_assets",
      assetDirectories: ["_assets"],
      autoUpdateLinks: true,
      textWarningMiB: 10,
      textMaxMiB: 50,
    });

    const updated = await app.request("/api/v1/settings", {
      ...settingsRequest("notes/添付/images", { Origin: allowedOrigin }),
      body: JSON.stringify({
        assetDirectory: "notes/添付/images",
        autoUpdateLinks: false,
      }),
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual({
      assetDirectory: "notes/添付/images",
      assetDirectories: ["_assets", "notes/添付/images"],
      autoUpdateLinks: false,
      textWarningMiB: 10,
      textMaxMiB: 50,
    });
    ledger.close();
    ledger = Ledger.open(join(sandbox, "state", "ledger.sqlite"));
    app = createApp(config(), { ledger });
    expect(await (await app.request("/api/v1/settings")).json()).toEqual({
      assetDirectory: "notes/添付/images",
      assetDirectories: ["_assets", "notes/添付/images"],
      autoUpdateLinks: false,
      textWarningMiB: 10,
      textMaxMiB: 50,
    });
    const legacyUpdate = await app.request(
      "/api/v1/settings",
      settingsRequest("attachments"),
    );
    expect(await legacyUpdate.json()).toEqual({
      assetDirectory: "attachments",
      assetDirectories: ["_assets", "attachments", "notes/添付/images"],
      autoUpdateLinks: false,
      textWarningMiB: 10,
      textMaxMiB: 50,
    });
  });

  test("persists configurable text warning and maximum sizes and applies them to file reads", async () => {
    const update = (textWarningMiB: number, textMaxMiB: number) =>
      app.request("/api/v1/settings", {
        ...settingsRequest("_assets"),
        body: JSON.stringify({
          assetDirectory: "_assets",
          textWarningMiB,
          textMaxMiB,
        }),
      });
    expect((await update(20, 60)).status).toBe(200);
    ledger.close();
    ledger = Ledger.open(join(sandbox, "state", "ledger.sqlite"));
    app = createApp(config(), { ledger });
    expect(await (await app.request("/api/v1/settings")).json()).toMatchObject({
      textWarningMiB: 20,
      textMaxMiB: 60,
    });
    await writeFile(join(root, "text.txt"), "a".repeat(2 * 1024 * 1024));
    expect((await update(1, 3)).status).toBe(200);
    const file = await (
      await app.request("/api/v1/files?path=text.txt")
    ).json();
    expect({ kind: file.kind, warning: file.warning }).toEqual({
      kind: "text",
      warning: "large_file",
    });
    const coordinator = new ChangeCoordinator({
      vaultRoot: root,
      stateRoot: join(sandbox, "state"),
      ledger,
    });
    const saved = await coordinator.saveText({
      operationId: "text-limit-save",
      actor: "test",
      client: "test",
      path: "text.txt",
      baseRevision: file.revision,
      content: `${file.content}b`,
    });
    if (!saved.revision) throw new Error("missing saved revision");
    const revision = await coordinator.readRevision("text.txt", saved.revision);
    expect({
      kind: revision.kind,
      warning: revision.kind === "text" ? revision.warning : undefined,
    }).toEqual({ kind: "text", warning: "large_file" });
    expect((await update(1, 1)).status).toBe(200);
    expect(
      await (await app.request("/api/v1/files?path=text.txt")).json(),
    ).toMatchObject({ kind: "binary", reason: "file_too_large" });
    expect(
      await coordinator.readRevision("text.txt", saved.revision),
    ).toMatchObject({ kind: "binary", reason: "file_too_large" });
    await expect(
      coordinator.saveText({
        operationId: "text-limit-reject",
        actor: "test",
        client: "test",
        path: "text.txt",
        baseRevision: saved.revision,
        content: "replacement",
      }),
    ).rejects.toMatchObject({ code: "unsupported_encoding" });
    expect((await update(3, 1)).status).toBe(400);
  });

  test("shares property display types across restart without changing Vault values", async () => {
    const source = '---\nscore: "12"\n---\nbody\n';
    await writeFile(join(root, "note.md"), source);
    const request = {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: allowedOrigin },
      body: JSON.stringify({ key: "score", kind: "number" }),
    };
    expect((await app.request("/api/v1/property-types", request)).status).toBe(
      200,
    );
    ledger.close();
    ledger = Ledger.open(join(sandbox, "state", "ledger.sqlite"));
    app = createApp(config(), { ledger });
    expect(await (await app.request("/api/v1/property-types")).json()).toEqual({
      score: "number",
    });
    expect(await readFile(join(root, "note.md"), "utf8")).toBe(source);
    expect(
      (
        await app.request("/api/v1/property-types", {
          ...request,
          headers: { ...request.headers, Origin: "https://other.example" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request("/api/v1/property-types", {
          ...request,
          body: JSON.stringify({ key: "created_at", kind: "text" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request("/api/v1/property-types", {
          ...request,
          body: JSON.stringify({ key: "score", kind: null }),
        })
      ).status,
    ).toBe(200);
    expect(await (await app.request("/api/v1/property-types")).json()).toEqual(
      {},
    );
  });

  test("keeps default and previous directories readable and scans their reference history", async () => {
    for (const directory of [
      "_assets",
      "attachments/old",
      "attachments/new",
      "attachments/older",
    ]) {
      await mkdir(join(root, directory), { recursive: true });
      await writeFile(join(root, directory, "image.png"), directory);
    }
    const note = join(root, "note.md");
    await writeFile(
      note,
      "![](_assets/image.png)\n![](attachments/old/image.png)\n",
    );
    expect(
      (
        await app.request(
          "/api/v1/settings",
          settingsRequest("attachments/old"),
        )
      ).status,
    ).toBe(200);
    let scanner = new VaultScanner(new VaultReader(root), {
      ledger,
      now: () => "2026-10-02T00:00:00.000Z",
    });
    await scanner.start();
    expect(scanner.state.orphanAssets).toEqual([]);
    expect(
      (
        await app.request(
          "/api/v1/settings",
          settingsRequest("attachments/new"),
        )
      ).status,
    ).toBe(200);
    ledger.close();
    ledger = Ledger.open(join(sandbox, "state", "ledger.sqlite"));
    scanner = new VaultScanner(new VaultReader(root), { ledger });
    await scanner.start();
    expect(scanner.state.orphanAssets.map(({ path }) => path)).toEqual([
      "attachments/new/image.png",
    ]);
    expect(
      await readFile(join(root, "attachments/old/image.png"), "utf8"),
    ).toBe("attachments/old");
    const attachment = await app.request(
      "/api/v1/content?path=attachments/old/image.png",
    );
    await attachment.arrayBuffer();
    expect(attachment.status).toBe(200);
    await writeFile(note, "references removed\n");
    await scanner.start();
    expect(scanner.state.orphanAnalysisComplete).toBe(true);
    expect(scanner.state.orphanAssets.map(({ path }) => path)).toEqual([
      "_assets/image.png",
      "attachments/new/image.png",
      "attachments/old/image.png",
    ]);
    for (const path of ["_assets/image.png", "attachments/old/image.png"]) {
      expect(
        scanner.state.orphanAssets.find((asset) => asset.path === path)
          ?.knownReferences,
      ).toEqual([
        {
          sourcePath: "note.md",
          kind: "markdown",
          lastSeenAt: expect.any(String),
        },
      ]);
    }
  });

  test("rejects paths outside the Vault and every excluded path component", async () => {
    for (const assetDirectory of [
      "",
      "../outside",
      "/tmp/outside",
      "notes/../outside",
      "notes\\images",
      "assets?",
      "assets.",
      "AUX",
      "notes/.DS_Store",
      "Thumbs.db/assets",
      "images.swp",
      "notes/backup~/assets",
      ".slate-tmp-assets",
    ]) {
      const response = await app.request(
        "/api/v1/settings",
        settingsRequest(assetDirectory),
      );
      expect(response.status).toBe(400);
    }
    expect(await (await app.request("/api/v1/settings")).json()).toEqual({
      assetDirectory: "_assets",
      assetDirectories: ["_assets"],
      autoUpdateLinks: true,
      textWarningMiB: 10,
      textMaxMiB: 50,
    });
  });

  test("rejects symlink ancestors, symlink targets, and existing files", async () => {
    await mkdir(join(sandbox, "outside"));
    await symlink(join(sandbox, "outside"), join(root, "linked"));
    await writeFile(join(root, "file.txt"), "file");
    for (const assetDirectory of [
      "linked",
      "linked/missing/images",
      "file.txt",
      "file.txt/images",
    ]) {
      const response = await app.request(
        "/api/v1/settings",
        settingsRequest(assetDirectory),
      );
      expect(response.status).toBe(400);
    }
    expect(await (await app.request("/api/v1/settings")).json()).toEqual({
      assetDirectory: "_assets",
      assetDirectories: ["_assets"],
      autoUpdateLinks: true,
      textWarningMiB: 10,
      textMaxMiB: 50,
    });
  });

  test("enforces the same Origin and Sec-Fetch-Site contract as mutations", async () => {
    for (const headers of [
      { Origin: "https://evil.example" },
      { "Sec-Fetch-Site": "cross-site" },
    ]) {
      const response = await app.request(
        "/api/v1/settings",
        settingsRequest("attachments", headers),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: "origin_forbidden" });
    }
    expect(await (await app.request("/api/v1/settings")).json()).toEqual({
      assetDirectory: "_assets",
      assetDirectories: ["_assets"],
      autoUpdateLinks: true,
      textWarningMiB: 10,
      textMaxMiB: 50,
    });
    expect(
      (await app.request("/api/v1/settings", settingsRequest("attachments")))
        .status,
    ).toBe(200);
  });
});
