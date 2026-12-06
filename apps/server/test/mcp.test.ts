import { Database } from "bun:sqlite";
import {
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import { Ledger } from "../src/storage/ledger";
import { MAX_READ_BYTES, VaultReader } from "../src/vault/vault-reader";
import { VaultScanner } from "../src/vault/vault-scanner";

let root: string;
let vaultRoot: string;
let ledger: Ledger;
let app: ReturnType<typeof createApp>;
let coordinator: ChangeCoordinator;
let now: Date;
const origin = "https://slate.example.ts.net";
const config = () => ({
  host: "127.0.0.1",
  port: 8787,
  vaultRoot,
  stateRoot: join(root, "state"),
  allowedOrigin: origin,
  version: "0.1.0",
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "slate-mcp-"));
  vaultRoot = join(root, "vault");
  await mkdir(join(vaultRoot, ".git"), { recursive: true });
  await writeFile(join(vaultRoot, ".git/config"), "private internal data");
  await writeFile(join(vaultRoot, "note.html"), "<p>original</p>\n");
  await writeFile(join(vaultRoot, "image.bin"), new Uint8Array([0, 128, 255]));
  await mkdir(join(vaultRoot, "folder"));
  await writeFile(
    join(vaultRoot, "folder/é%20.md"),
    "---\nkind: mcp-readable\n---\n[original](../note.html)\n",
  );
  await writeFile(join(vaultRoot, "large.bin"), "");
  await truncate(join(vaultRoot, "large.bin"), 50 * 1024 * 1024 + 1);
  ledger = Ledger.open(join(root, "state/ledger.sqlite"));
  now = new Date();
  coordinator = new ChangeCoordinator({
    vaultRoot,
    stateRoot: config().stateRoot,
    ledger,
    now: () => now,
  });
  app = createApp(config(), { ledger, coordinator });
});
afterEach(async () => {
  setSystemTime();
  ledger.close();
  await rm(root, { recursive: true, force: true });
});

async function rpc(
  method: string,
  params: Record<string, unknown> = {},
  options: {
    address?: string;
    origin?: string;
    host?: string;
    version?: string;
  } = {},
) {
  return app.fetch(
    new Request(`${options.host ?? origin}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": options.version ?? "2025-11-25",
        ...(options.version === "2026-07-28" ? { "Mcp-Method": method } : {}),
        ...(options.origin ? { Origin: options.origin } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    { remoteAddress: options.address ?? "127.0.0.1" },
  );
}
async function result(
  method: string,
  params: Record<string, unknown> = {},
  options: Parameters<typeof rpc>[2] = {},
) {
  const response = await rpc(method, params, options);
  expect(response.status).toBe(200);
  const text = await response.text();
  const message = JSON.parse(
    response.headers.get("content-type")?.includes("text/event-stream")
      ? (text
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice(6) ?? "null")
      : text,
  );
  expect(message.error).toBeUndefined();
  return message.result;
}
const call = (name: string, args: Record<string, unknown> = {}) =>
  result("tools/call", { name, arguments: args });

test("searches directory descendants through MCP and HTTP with a separate path argument", async () => {
  await mkdir(join(vaultRoot, "context/nested"), { recursive: true });
  await mkdir(join(vaultRoot, "context-other"));
  for (const path of [
    "context/ruby.md",
    "context/nested/ruby.md",
    "context-other/ruby.md",
  ]) {
    await writeFile(join(vaultRoot, path), "Ruby guide");
  }
  await writeFile(join(vaultRoot, "literal.md"), "Ruby path:context/");
  for (const mode of ["text", "regex"]) {
    for (const path of ["context", "context/", "context/ruby.md"]) {
      const args = { query: "Ruby", mode, path };
      const expected = path.endsWith(".md")
        ? [path]
        : ["context/nested/ruby.md", "context/ruby.md"];
      const mcp = await call("search", args);
      expect(mcp.isError).not.toBe(true);
      expect(
        mcp.structuredContent.results
          .map((hit: { path: string }) => hit.path)
          .sort(),
      ).toEqual(expected);
      const response = await app.request(
        `/api/v1/search?${new URLSearchParams(args)}`,
      );
      expect(response.status).toBe(200);
      expect(
        (await response.json()).results
          .map((hit: { path: string }) => hit.path)
          .sort(),
      ).toEqual(expected);
    }
  }
  expect(
    (
      await call("search", { query: "Ruby path:context/" })
    ).structuredContent.results.map((hit: { path: string }) => hit.path),
  ).toEqual(["literal.md"]);
});

test("creates files and directories, confirms batched edits and copies, and restores Trash and history through MCP", async () => {
  const client = "test-agent";
  const directory = {
    path: "created",
    client,
    operationId: "create-directory",
  };
  expect(
    (await call("create_directory", directory)).structuredContent.path,
  ).toBe("created");
  expect(
    (await call("create_directory", directory)).structuredContent.replayed,
  ).toBe(true);
  const file = {
    path: "created/new.html",
    content: "<p>new</p>\n",
    client,
    operationId: "create-file",
  };
  const created = (await call("create_file", file)).structuredContent;
  expect(created.path).toBe(file.path);
  const original = (await call("read_file", { path: "note.html" }))
    .structuredContent;
  const items = [
    {
      path: file.path,
      baseRevision: created.revision,
      content: "<p>changed new</p>\n",
    },
    {
      path: "note.html",
      baseRevision: original.revision,
      content: "<p>changed original</p>\n",
    },
  ];
  const preview = (await call("preview_save_batch", { items, client }))
    .structuredContent;
  expect(preview.files).toHaveLength(2);
  const batch = {
    items,
    client,
    confirmationId: preview.confirmationId,
    operationId: "batch-save",
  };
  expect(
    (await call("confirm_save_batch", batch)).structuredContent.savedEntries,
  ).toHaveLength(2);
  expect(
    (await call("confirm_save_batch", batch)).structuredContent.replayed,
  ).toBe(true);
  expect(
    (
      await call("confirm_save_batch", {
        ...batch,
        operationId: "reused-batch-confirmation",
      })
    ).isError,
  ).toBe(true);
  const copies = [
    { sourcePath: "created", destinationPath: "copy" },
    { sourcePath: "image.bin", destinationPath: "copy.bin" },
  ];
  const copyPreview = (
    await call("preview_duplicate", { items: copies, client })
  ).structuredContent;
  await writeFile(join(vaultRoot, "image.bin"), new Uint8Array([0, 128, 254]));
  expect(
    (
      await call("confirm_duplicate", {
        items: copies,
        client,
        confirmationId: copyPreview.confirmationId,
        operationId: "stale-copy",
      })
    ).isError,
  ).toBe(true);
  expect(
    (await call("list_files")).structuredContent.entries.some(
      (entry: { path: string }) => entry.path === "copy",
    ),
  ).toBe(false);
  const freshCopies = (
    await call("preview_duplicate", { items: copies, client })
  ).structuredContent;
  const copying = {
    items: copies,
    client,
    confirmationId: freshCopies.confirmationId,
    operationId: "copy-entries",
  };
  expect(
    (await call("confirm_duplicate", copying)).structuredContent
      .duplicatedEntries,
  ).toHaveLength(2);
  expect(
    (await call("confirm_duplicate", copying)).structuredContent.replayed,
  ).toBe(true);
  expect(
    (
      await call("confirm_duplicate", {
        ...copying,
        operationId: "reused-copy-confirmation",
      })
    ).isError,
  ).toBe(true);
  const trash = (
    await call("preview_trash", { items: [{ path: file.path }], client })
  ).structuredContent;
  const trashed = (
    await call("confirm_trash", {
      items: trash.items,
      confirmationId: trash.confirmationId,
      client,
      operationId: "trash-created",
    })
  ).structuredContent;
  const restoring = (
    await call("preview_restore_trash", {
      trashId: trashed.trashedEntries[0].trashId,
      client,
    })
  ).structuredContent;
  const restore = { ...restoring, client, operationId: "restore-created" };
  expect(
    (await call("confirm_restore_trash", restore)).structuredContent.path,
  ).toBe(file.path);
  expect(
    (
      await call("confirm_restore_trash", {
        ...restore,
        operationId: "reused-restore-confirmation",
      })
    ).isError,
  ).toBe(true);
  const history = (
    await call("preview_restore_revision", {
      path: file.path,
      revision: created.revision,
      client,
    })
  ).structuredContent;
  const restoringHistory = {
    path: file.path,
    revision: created.revision,
    baseRevision: history.baseRevision,
    confirmationId: history.confirmationId,
    client,
    operationId: "restore-history",
  };
  expect(
    (await call("confirm_restore_revision", restoringHistory)).structuredContent
      .revision,
  ).toBe(created.revision);
  expect(
    (
      await call("confirm_restore_revision", {
        ...restoringHistory,
        operationId: "reused-history-confirmation",
      })
    ).isError,
  ).toBe(true);
  ledger.close();
  ledger = Ledger.open(join(root, "state/ledger.sqlite"));
  coordinator = new ChangeCoordinator({
    vaultRoot,
    stateRoot: config().stateRoot,
    ledger,
    now: () => now,
  });
  app = createApp(config(), { ledger, coordinator });
  expect(
    (await call("confirm_restore_trash", restore)).structuredContent.replayed,
  ).toBe(true);
  expect(
    (await call("confirm_restore_revision", restoringHistory)).structuredContent
      .replayed,
  ).toBe(true);
  expect(await readFile(join(vaultRoot, file.path), "utf8")).toBe(file.content);
});

test("rejects expired or changed MCP batch and restore previews before changing any target", async () => {
  const client = "test-agent";
  const read = (await call("read_file", { path: "note.html" }))
    .structuredContent;
  const items = [
    { path: "note.html", baseRevision: read.revision, content: "updated" },
  ];
  const batch = (await call("preview_save_batch", { items, client }))
    .structuredContent;
  const copies = [
    { sourcePath: "note.html", destinationPath: "expired-copy.html" },
  ];
  const copy = (await call("preview_duplicate", { items: copies, client }))
    .structuredContent;
  now = new Date(now.getTime() + 5 * 60000);
  expect(
    (
      await call("confirm_save_batch", {
        items,
        client,
        confirmationId: batch.confirmationId,
        operationId: "expired-batch",
      })
    ).isError,
  ).toBe(true);
  expect(
    (
      await call("confirm_duplicate", {
        items: copies,
        client,
        confirmationId: copy.confirmationId,
        operationId: "expired-copy",
      })
    ).isError,
  ).toBe(true);
  await call("save_text", {
    ...items[0],
    client,
    operationId: "retain-history",
  });
  const expiring = (
    await call("preview_restore_revision", {
      path: "note.html",
      revision: read.revision,
      client,
    })
  ).structuredContent;
  setSystemTime(new Date(Date.now() + 5 * 60000));
  expect(
    (
      await call("confirm_restore_revision", {
        path: "note.html",
        revision: read.revision,
        baseRevision: expiring.baseRevision,
        confirmationId: expiring.confirmationId,
        client,
        operationId: "expired-history",
      })
    ).isError,
  ).toBe(true);
  setSystemTime();
  const history = (
    await call("preview_restore_revision", {
      path: "note.html",
      revision: read.revision,
      client,
    })
  ).structuredContent;
  await writeFile(join(vaultRoot, "note.html"), "external");
  expect(
    (
      await call("confirm_restore_revision", {
        path: "note.html",
        revision: read.revision,
        baseRevision: history.baseRevision,
        confirmationId: history.confirmationId,
        client,
        operationId: "stale-history",
      })
    ).isError,
  ).toBe(true);
  expect(await readFile(join(vaultRoot, "note.html"), "utf8")).toBe("external");
});

test("reads source and display text, discovers link repair candidates and lists HTML dependencies without embedding attachments", async () => {
  await mkdir(join(vaultRoot, "site"));
  await writeFile(
    join(vaultRoot, "site/index.html"),
    '<h1>Hello <em>world</em></h1><link rel="stylesheet" href="theme.css"><script type="application/ld+json">{"name":"site"}</script><script type="module" src="main.js"></script><img src="../image.bin">',
  );
  await writeFile(
    join(vaultRoot, "site/theme.css"),
    '@import "base.css"; .a {background:url(../image.bin)}',
  );
  await writeFile(join(vaultRoot, "site/base.css"), "body {color: red}");
  await writeFile(join(vaultRoot, "site/main.js"), 'import "./child.js";');
  await writeFile(join(vaultRoot, "site/child.js"), "export const value = 1;");
  const source = (await call("read_file", { path: "site/index.html" }))
    .structuredContent;
  expect(source.content).toContain("<h1>");
  const displayed = (
    await call("read_display_text", { path: "site/index.html" })
  ).structuredContent;
  expect(displayed.content).toBe("Hello world");
  expect(
    (
      await result("resources/read", {
        uri: `slate://display-text/${encodeURIComponent("site/index.html")}`,
      })
    ).contents[0].text,
  ).toBe("Hello world");
  expect(
    (await call("read_display_text", { path: "folder/é%20.md" }))
      .structuredContent.content,
  ).toBe("original");
  const dependencies = (
    await call("get_html_dependencies", { path: "site/index.html" })
  ).structuredContent;
  expect(
    dependencies.dependencies
      .map((entry: { path: string }) => entry.path)
      .sort(),
  ).toEqual([
    "image.bin",
    "site/base.css",
    "site/child.js",
    "site/main.js",
    "site/theme.css",
  ]);
  expect(JSON.stringify(dependencies)).not.toContain("contentBase64");
  expect(dependencies.analysisComplete).toBe(true);
  expect(
    (
      await result("resources/read", {
        uri: `slate://dependencies/${encodeURIComponent("site/index.html")}`,
      })
    ).contents[0].text,
  ).toContain("site/child.js");
  expect(
    (await call("find_link_repairs")).structuredContent.targets,
  ).toBeArray();
  await writeFile(join(vaultRoot, "site/child.js"), "export {");
  const incomplete = await call("get_html_dependencies", {
    path: "site/index.html",
  });
  expect(incomplete.isError).not.toBe(true);
  expect(incomplete.structuredContent.analysisComplete).toBe(false);
  expect(
    incomplete.structuredContent.dependencies.map(
      (entry: { path: string }) => entry.path,
    ),
  ).toContain("site/child.js");
});

test("previews and confirms moves and link repairs once, rejects changed references and expiry, and explicitly reads binary history", async () => {
  const client = "test-agent";
  const original = (await call("read_file", { path: "note.html" }))
    .structuredContent;
  expect(
    (
      await call("save_text", {
        path: "note.html",
        baseRevision: original.revision,
        content: original.content,
        client,
        operationId: "retain-before-move",
      })
    ).isError,
  ).toBeUndefined();
  const moves = [{ sourcePath: "note.html", destinationPath: "moved.html" }];
  const preview = (await call("preview_move", { moves, client }))
    .structuredContent;
  expect(preview.totalOccurrences).toBe(1);
  await writeFile(
    join(vaultRoot, "folder/é%20.md"),
    "[changed](../note.html)\n",
  );
  expect(
    (
      await call("confirm_move", {
        moves,
        client,
        confirmationId: preview.confirmationId,
        operationId: "stale-move",
      })
    ).isError,
  ).toBe(true);
  expect(await readFile(join(vaultRoot, "note.html"), "utf8")).toContain(
    "original",
  );
  const fresh = (await call("preview_move", { moves, client }))
    .structuredContent;
  const input = {
    moves,
    client,
    confirmationId: fresh.confirmationId,
    operationId: "confirmed-move",
  };
  expect((await call("confirm_move", input)).isError).toBeUndefined();
  expect((await call("confirm_move", input)).structuredContent.replayed).toBe(
    true,
  );
  expect(
    (await call("confirm_move", { ...input, operationId: "reuse-move" }))
      .isError,
  ).toBe(true);
  expect(await readFile(join(vaultRoot, "folder/é%20.md"), "utf8")).toContain(
    "../moved.html",
  );
  await rename(
    join(vaultRoot, "moved.html"),
    join(vaultRoot, "recovered.html"),
  );
  const repairs = [
    { sourcePath: "moved.html", destinationPath: "recovered.html" },
  ];
  const repairResult = await call("preview_link_repair", {
    moves: repairs,
    client,
  });
  expect(repairResult).toHaveProperty("structuredContent");
  const repair = repairResult.structuredContent;
  expect(repair.totalOccurrences).toBe(1);
  expect(
    (
      await call("confirm_link_repair", {
        client,
        confirmationId: repair.confirmationId,
        operationId: "repair-links",
      })
    ).isError,
  ).toBeUndefined();
  expect(await readFile(join(vaultRoot, "folder/é%20.md"), "utf8")).toContain(
    "../recovered.html",
  );
  const finalMoves = [
    { sourcePath: "recovered.html", destinationPath: "final.html" },
  ];
  const expired = (await call("preview_move", { moves: finalMoves, client }))
    .structuredContent;
  now = new Date(now.getTime() + 5 * 60000);
  expect(
    (
      await call("confirm_move", {
        moves: finalMoves,
        client,
        confirmationId: expired.confirmationId,
        operationId: "expired-move",
      })
    ).isError,
  ).toBe(true);
  expect(await readFile(join(vaultRoot, "recovered.html"), "utf8")).toContain(
    "original",
  );
  const uploaded = await coordinator.uploadFile({
    path: "history.bin",
    content: new Uint8Array([0, 128, 255]),
    actor: "test",
    client,
    operationId: "history-upload",
    exactPath: true,
  });
  const history = { path: "history.bin", revision: uploaded.revision };
  expect(
    (await call("read_revision", history)).structuredContent.contentBase64,
  ).toBeUndefined();
  expect(
    (await call("read_revision", { ...history, includeBinary: true }))
      .structuredContent.contentBase64,
  ).toBe("AID/");
  expect(
    (await call("list_revisions", { path: "history.bin" })).structuredContent
      .revisions,
  ).toHaveLength(1);
});

test("confirms a whole Trash preview once and rejects changed files or expired previews without removing other targets", async () => {
  const client = "test-agent";
  const items = [{ path: "image.bin" }, { path: "folder" }];
  const stale = (await call("preview_trash", { items, client }))
    .structuredContent;
  await writeFile(join(vaultRoot, "image.bin"), new Uint8Array([0, 128, 254]));
  expect(
    (
      await call("confirm_trash", {
        items: stale.items,
        client,
        confirmationId: stale.confirmationId,
        operationId: "stale-trash",
      })
    ).isError,
  ).toBe(true);
  expect(await readFile(join(vaultRoot, "folder/é%20.md"), "utf8")).toContain(
    "original",
  );
  const fresh = (await call("preview_trash", { items, client }))
    .structuredContent;
  const input = {
    items: fresh.items,
    client,
    confirmationId: fresh.confirmationId,
    operationId: "confirmed-trash",
  };
  expect(
    (await call("confirm_trash", input)).structuredContent.trashedEntries,
  ).toHaveLength(2);
  expect((await call("confirm_trash", input)).structuredContent.replayed).toBe(
    true,
  );
  expect(
    (await call("confirm_trash", { ...input, operationId: "reuse-trash" }))
      .isError,
  ).toBe(true);
  expect((await call("list_trash")).structuredContent.items).toHaveLength(2);
  const expiring = (
    await call("preview_trash", { items: [{ path: "note.html" }], client })
  ).structuredContent;
  now = new Date(now.getTime() + 5 * 60000);
  expect(
    (
      await call("confirm_trash", {
        items: expiring.items,
        client,
        confirmationId: expiring.confirmationId,
        operationId: "expired-trash",
      })
    ).isError,
  ).toBe(true);
  expect(await readFile(join(vaultRoot, "note.html"), "utf8")).toContain(
    "original",
  );
});

test("uploads exact bytes through a single-use HTTPS URL with expiry and idempotent recovery using a fresh URL", async () => {
  const content = new Uint8Array([0, 128, 255]);
  const args = {
    path: "uploaded.bin",
    byteLength: content.byteLength,
    revision: createHash("sha256").update(content).digest("hex"),
    client: "test-agent",
    operationId: "mcp-upload",
  };
  const issue = async (input = args) =>
    (await call("create_upload_url", input)).structuredContent;
  expect(
    (
      await issue({
        ...args,
        byteLength: MAX_READ_BYTES + 1,
        operationId: "large-upload-url",
      })
    ).byteLength,
  ).toBe(MAX_READ_BYTES + 1);
  const ticket = await issue();
  expect(ticket.url).toStartWith(`${origin}/mcp/uploads/`);
  expect(
    (
      await app.fetch(
        new Request(ticket.url, {
          method: "PUT",
          headers: { Origin: "https://evil.example" },
          body: content,
        }),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await app.fetch(
        new Request(ticket.url.replace(origin, "https://evil.example"), {
          method: "PUT",
          body: content,
        }),
      )
    ).status,
  ).toBe(403);
  const uploaded = await app.fetch(
    new Request(ticket.url, { method: "PUT", body: content }),
  );
  expect(uploaded.status).toBe(200);
  expect((await uploaded.json()).revision).toBe(args.revision);
  expect(new Uint8Array(await readFile(join(vaultRoot, args.path)))).toEqual(
    content,
  );
  expect(
    (await app.fetch(new Request(ticket.url, { method: "PUT", body: content })))
      .status,
  ).toBe(410);
  const retry = await issue();
  expect(
    (
      await (
        await app.fetch(
          new Request(retry.url, { method: "PUT", body: content }),
        )
      ).json()
    ).replayed,
  ).toBe(true);
  const corrupt = await issue({
    ...args,
    path: "corrupt.bin",
    operationId: "corrupt-upload",
  });
  expect(
    (
      await app.fetch(
        new Request(corrupt.url, {
          method: "PUT",
          body: new Uint8Array([0, 128, 254]),
        }),
      )
    ).status,
  ).toBe(400);
  setSystemTime(now);
  const expired = await issue({
    ...args,
    path: "expired.bin",
    operationId: "expired-upload",
  });
  setSystemTime(new Date(now.getTime() + 5 * 60000));
  expect(
    (
      await app.fetch(
        new Request(expired.url, { method: "PUT", body: content }),
      )
    ).status,
  ).toBe(410);
  expect(
    (await call("list_files")).structuredContent.entries.some(
      (entry: { path: string }) =>
        ["corrupt.bin", "expired.bin"].includes(entry.path),
    ),
  ).toBe(false);
  expect(
    ledger
      .listMcpAudit()
      .some(
        (entry) =>
          entry.tool === "upload_file" &&
          entry.target === args.path &&
          entry.revision === args.revision &&
          entry.success,
      ),
  ).toBe(true);
});

test("discards a confirmed operation conflict without deleting Vault or recovery bytes and keeps the decision and replay across restart", async () => {
  ledger.recordPending({
    operationId: "failed-save",
    kind: "save",
    sourcePath: "note.html",
    actor: "test",
    client: "test-agent",
    observedAt: now.toISOString(),
    payload: { intendedContent: "retained conflict content" },
  });
  ledger.markConflict("failed-save");
  ledger.recordPending({
    operationId: "failed-upload",
    kind: "upload",
    sourcePath: "image.bin",
    actor: "test",
    client: "test-agent",
    observedAt: now.toISOString(),
  });
  ledger.markConflict("failed-upload");
  const args = {
    operationIds: ["failed-save", "failed-upload"],
    client: "test-agent",
  };
  const preview = (await call("preview_discard_conflicts", args))
    .structuredContent;
  await writeFile(join(vaultRoot, "note.html"), "changed after preview\n");
  expect(
    (
      await call("confirm_discard_conflicts", {
        confirmationId: preview.confirmationId,
        client: args.client,
        operationId: "stale-discard",
      })
    ).isError,
  ).toBe(true);
  expect(
    (await call("list_conflicts")).structuredContent.conflicts,
  ).toHaveLength(2);
  const expired = (await call("preview_discard_conflicts", args))
    .structuredContent;
  now = new Date(now.getTime() + 5 * 60000);
  expect(
    (
      await call("confirm_discard_conflicts", {
        confirmationId: expired.confirmationId,
        client: args.client,
        operationId: "expired-discard",
      })
    ).isError,
  ).toBe(true);
  expect(
    (await call("list_conflicts")).structuredContent.conflicts,
  ).toHaveLength(2);
  const fresh = (await call("preview_discard_conflicts", args))
    .structuredContent;
  const input = {
    confirmationId: fresh.confirmationId,
    client: args.client,
    operationId: "discard-failed-save",
  };
  expect(
    (await call("confirm_discard_conflicts", input)).structuredContent
      .discardedOperationIds,
  ).toEqual(args.operationIds);
  expect(
    (
      await call("confirm_discard_conflicts", {
        ...input,
        operationId: "reuse-discard",
      })
    ).isError,
  ).toBe(true);
  expect(await readFile(join(vaultRoot, "note.html"), "utf8")).toBe(
    "changed after preview\n",
  );
  expect(new Uint8Array(await readFile(join(vaultRoot, "image.bin")))).toEqual(
    new Uint8Array([0, 128, 255]),
  );
  expect(ledger.getOperation("failed-save")?.payload.intendedContent).toBe(
    "retained conflict content",
  );
  ledger.close();
  ledger = Ledger.open(join(root, "state/ledger.sqlite"));
  coordinator = new ChangeCoordinator({
    vaultRoot,
    stateRoot: config().stateRoot,
    ledger,
    now: () => now,
  });
  app = createApp(config(), { ledger, coordinator });
  expect((await call("list_conflicts")).structuredContent.conflicts).toEqual(
    [],
  );
  expect(
    (await call("confirm_discard_conflicts", input)).structuredContent.replayed,
  ).toBe(true);
});

test("serves published Vault resources and tools, exact binary reads and idempotent revision-checked editing", async () => {
  const scanner = new VaultScanner(new VaultReader(vaultRoot), { ledger });
  await scanner.start();
  app = createApp(config(), { ledger, coordinator, scanner });
  expect(await (await app.request("/api/v1/reference-index")).json()).toEqual(
    scanner.referenceIndex(),
  );
  const discovered = await rpc(
    "server/discover",
    {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": {
          name: "modern-agent",
          version: "1",
        },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
    { version: "2026-07-28" },
  );
  const discovery = await discovered.json();
  expect(discovery.error).toBeUndefined();
  expect(discovered.status).toBe(200);
  expect(JSON.stringify(discovery)).toContain("slate");
  const initialized = await result("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "slate-test", version: "1" },
  });
  expect(initialized.serverInfo.name).toBe("slate");
  expect(initialized.instructions).toContain("baseRevision");
  expect(initialized.instructions).toContain("preview_");
  expect(
    (await result("tools/list")).tools.map(
      (tool: { name: string }) => tool.name,
    ),
  ).toContain("save_text");
  expect(
    (await result("resources/list")).resources.map(
      (resource: { uri: string }) => resource.uri,
    ),
  ).toContain("slate://vault");
  const fileResource = await result("resources/read", {
    uri: "slate://vault/note.html",
  });
  expect(fileResource.contents[0].text).toBe("<p>original</p>\n");
  const nestedResource = await result("resources/read", {
    uri: `slate://vault/${encodeURIComponent("folder/é%20.md")}`,
  });
  expect(nestedResource.contents[0].text).toContain("mcp-readable");
  expect(
    (await call("get_frontmatter", { path: "folder/é%20.md" }))
      .structuredContent.frontmatter,
  ).toEqual({ kind: "mcp-readable" });
  expect(
    (await call("search", { query: "mcp-readable" })).structuredContent
      .results[0].path,
  ).toBe("folder/é%20.md");
  expect(
    (await call("search", { query: "mcp-readable" })).structuredContent
      .results[0],
  ).toMatchObject({ size: 52, mediaType: "text/plain; charset=utf-8" });
  await writeFile(join(vaultRoot, "late.md"), "[original](note.html)\n");
  expect(
    (await call("get_links", { path: "folder/é%20.md" })).structuredContent
      .outgoing[0].targetPath,
  ).toBe("note.html");
  expect(scanner.referencesFor("late.md").outgoing).toMatchObject([
    { targetPath: "note.html" },
  ]);
  expect(await (await app.request("/api/v1/reference-index")).json()).toEqual(
    scanner.referenceIndex(),
  );
  const files = await call("list_files");
  expect(
    files.structuredContent.entries.find(
      (entry: { path: string }) => entry.path === "note.html",
    ),
  ).toMatchObject({ mediaType: "text/html; charset=utf-8", size: 16 });
  expect(JSON.stringify(files)).toContain(".git/config");
  expect(
    (await call("read_file", { path: ".git/config" })).structuredContent
      .content,
  ).toBe("private internal data");
  expect(
    (await call("read_file", { path: "image.bin" })).structuredContent
      .contentBase64,
  ).toBeUndefined();
  expect(
    (await call("read_file", { path: "image.bin", includeBinary: true }))
      .structuredContent.contentBase64,
  ).toBe("AID/");
  expect(
    (await call("read_file", { path: "large.bin", includeBinary: true }))
      .structuredContent.contentBase64,
  ).toBeUndefined();
  const initial = (await call("read_file", { path: "note.html" }))
    .structuredContent;
  const edit = {
    operationId: "mcp-edit",
    client: "test-agent",
    path: "note.html",
    baseRevision: initial.revision,
    content: "<p>edited</p>\n",
  };
  const saved = (await call("save_text", edit)).structuredContent;
  expect(saved.revision).not.toBe(initial.revision);
  expect((await call("save_text", edit)).structuredContent.replayed).toBe(true);
  expect(
    (
      await call("save_text", {
        ...edit,
        operationId: "mcp-stale",
        content: "stale",
      })
    ).isError,
  ).toBe(true);
  expect(await readFile(join(vaultRoot, "note.html"), "utf8")).toBe(
    edit.content,
  );
  expect(
    (
      await call("read_revision", {
        path: "note.html",
        revision: initial.revision,
      })
    ).structuredContent.content,
  ).toBe(initial.content);
  const audit = ledger.listMcpAudit();
  expect(
    audit.some(
      (entry) =>
        entry.tool === "save_text" &&
        entry.operationId === "mcp-edit" &&
        entry.client === "test-agent" &&
        entry.revision === saved.revision &&
        entry.success,
    ),
  ).toBe(true);
  expect(JSON.stringify(audit)).not.toContain(edit.content);
});

test("replays a successful text save after the file moves without recreating its old path", async () => {
  const initial = (await call("read_file", { path: "note.html" }))
    .structuredContent;
  const edit = {
    path: "note.html",
    baseRevision: initial.revision,
    operationId: "mcp-save-before-move",
    client: "test-agent",
    content: "<p>saved before move</p>\n",
  };
  const saved = (await call("save_text", edit)).structuredContent;
  await rename(join(vaultRoot, "note.html"), join(vaultRoot, "moved.html"));
  const replay = await call("save_text", edit);
  expect(replay.isError).not.toBe(true);
  expect(replay.structuredContent.replayed).toBe(true);
  expect(replay.structuredContent.revision).toBe(saved.revision);
  expect(await Bun.file(join(vaultRoot, "note.html")).exists()).toBe(false);
  expect(await readFile(join(vaultRoot, "moved.html"), "utf8")).toBe(
    edit.content,
  );
});

test("returns metadata when external growth crosses the binary limit after opening", async () => {
  const openContent = VaultReader.prototype.openContent;
  const growing = spyOn(
    VaultReader.prototype,
    "openContent",
  ).mockImplementation(async function (this: VaultReader, path) {
    const opened = await openContent.call(this, path);
    await truncate(join(vaultRoot, path), MAX_READ_BYTES + 1);
    return opened;
  });
  try {
    const read = await call("read_file", {
      path: "image.bin",
      includeBinary: true,
    });
    expect(read.isError).not.toBe(true);
    expect("contentBase64" in read.structuredContent).toBe(false);
    expect(read.structuredContent.size).toBe(MAX_READ_BYTES + 1);
  } finally {
    growing.mockRestore();
  }
});

test("extracts display text from HTML above the search parsing limit within the MCP read limit", async () => {
  await writeFile(
    join(vaultRoot, "display-large.html"),
    `<style>${" ".repeat(11 * 1024 * 1024)}</style><p>visible text</p>`,
  );
  const displayed = await call("read_display_text", {
    path: "display-large.html",
  });
  expect(displayed.isError).not.toBe(true);
  expect(displayed.structuredContent.content).toBe("visible text");
});

test("keeps MCP current, historical and preview text reads within 50 MiB when normal text settings allow larger files", async () => {
  ledger.setServerSettings({
    assetDirectory: ledger.getAssetDirectory(),
    textWarningMiB: 10,
    textMaxMiB: 60,
  });
  const uploaded = await coordinator.uploadFile({
    path: "large-text.txt",
    content: new Uint8Array(MAX_READ_BYTES + 1).fill(97),
    exactPath: true,
    deduplicate: false,
    actor: "test",
    client: "test-agent",
    operationId: "large-text-upload",
  });
  expect(
    (
      await new VaultReader(vaultRoot, () => ledger.getTextReadSettings()).read(
        "large-text.txt",
      )
    ).kind,
  ).toBe("text");
  const current = (await call("read_file", { path: "large-text.txt" }))
    .structuredContent;
  expect("content" in current).toBe(false);
  expect(current.size).toBe(MAX_READ_BYTES + 1);
  const display = (await call("read_display_text", { path: "large-text.txt" }))
    .structuredContent;
  expect(display.size).toBe(MAX_READ_BYTES + 1);
  expect("content" in display).toBe(false);
  const historical = (
    await call("read_revision", {
      path: "large-text.txt",
      revision: uploaded.revision,
    })
  ).structuredContent;
  expect("content" in historical).toBe(false);
  const preview = (
    await call("preview_restore_revision", {
      path: "large-text.txt",
      revision: uploaded.revision,
      client: "test-agent",
    })
  ).structuredContent;
  expect("content" in preview.before).toBe(false);
  expect("content" in preview.after).toBe(false);
  const batch = (
    await call("preview_save_batch", {
      items: [
        {
          path: "large-text.txt",
          baseRevision: uploaded.revision,
          content: "small replacement",
        },
      ],
      client: "test-agent",
    })
  ).structuredContent;
  expect("before" in batch.files[0]).toBe(false);
  expect(batch.files[0].after).toBe("small replacement");
});

test("accepts the private reverse proxy and rejects foreign Origins and Hosts before dispatch", async () => {
  for (const options of [
    { origin: "https://evil.example" },
    { host: "https://evil.example" },
  ])
    expect((await rpc("tools/list", {}, options)).status).toBe(403);
  expect(
    (await rpc("tools/list", {}, { address: "172.18.0.1", origin })).status,
  ).toBe(200);
  expect(ledger.listMcpAudit()).toEqual([]);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => app.fetch(request),
  });
  try {
    let id = 0;
    const request = async (method: string, params = {}) => {
      const response = await fetch(`${server.url}mcp`, {
        method: "POST",
        headers: {
          Host: new URL(origin).host,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      const message = JSON.parse(
        response.headers.get("content-type")?.includes("text/event-stream")
          ? (text
              .split("\n")
              .find((line) => line.startsWith("data: "))
              ?.slice(6) ?? "null")
          : text,
      );
      expect(message.error).toBeUndefined();
      return message.result;
    };
    const initialized = await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "slate-plugin-test", version: "1" },
    });
    expect(initialized.instructions).toContain("baseRevision");
    const tools = (await request("tools/list")).tools;
    expect(
      tools.find((tool: { name: string }) => tool.name === "read_file")
        .annotations.readOnlyHint,
    ).toBe(true);
    expect(
      tools.find((tool: { name: string }) => tool.name === "save_text")
        .annotations.readOnlyHint,
    ).toBe(false);
    const path = "plugin-check.md";
    const client = "slate-plugin-test";
    expect(
      (
        await request("tools/call", {
          name: "create_file",
          arguments: {
            path,
            content: "created\n",
            client,
            operationId: "plugin-create",
          },
        })
      ).isError,
    ).not.toBe(true);
    const original = (
      await request("tools/call", {
        name: "read_file",
        arguments: { path },
      })
    ).structuredContent;
    expect(original.content).toEndWith("created\n");
    expect(
      (
        await request("tools/call", {
          name: "save_text",
          arguments: {
            path,
            content: original.content.replace("created\n", "updated\n"),
            baseRevision: original.revision,
            client,
            operationId: "plugin-update",
          },
        })
      ).isError,
    ).not.toBe(true);
    const updated = (
      await request("tools/call", {
        name: "read_file",
        arguments: { path },
      })
    ).structuredContent;
    expect(updated.content).toEndWith("updated\n");
    expect(await readFile(join(vaultRoot, path), "utf8")).toBe(updated.content);
  } finally {
    server.stop(true);
  }
  expect(ledger.listMcpAudit().map((entry) => entry.tool)).toContain(
    "save_text",
  );
});

test("serves MCP on a custom-domain origin and rejects a mismatched Host or Origin", async () => {
  const customOrigin = "https://notes.example.com";
  app = createApp(
    { ...config(), allowedOrigin: customOrigin },
    { ledger, coordinator },
  );
  expect(
    (await rpc("tools/list", {}, { host: customOrigin, origin: customOrigin }))
      .status,
  ).toBe(200);
  for (const options of [
    { host: customOrigin, origin: "https://evil.example" },
    { host: "https://evil.example" },
    { host: origin },
  ]) {
    const response = await rpc("tools/list", {}, options);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "mcp_origin_mismatch" });
  }
  const httpOrigin = "http://127.0.0.1:8787";
  app = createApp(
    { ...config(), allowedOrigin: httpOrigin },
    { ledger, coordinator },
  );
  expect(
    (
      await result("tools/list", {}, { host: httpOrigin, origin: httpOrigin })
    ).tools.map((tool: { name: string }) => tool.name),
  ).toContain("read_file");
  const readOnlyApp = createApp(
    { ...config(), allowedOrigin: customOrigin },
    { ledger },
  );
  expect(
    (await readOnlyApp.request(`${customOrigin}/mcp`, { method: "POST" }))
      .status,
  ).toBe(404);
});

test("bounds audit metadata to 90 days and 10000 records across restart with activity pagination", async () => {
  const now = new Date();
  ledger.recordMcpAudit(
    { client: "old", tool: "read_file", target: "note.html", success: true },
    new Date(now.getTime() - 91 * 86400000),
  );
  const fixture = new Database(join(root, "state/ledger.sqlite"));
  try {
    const insert = fixture.query(
      "INSERT INTO mcp_audit(occurred_at, client, operation_id, tool, target, success) VALUES (?, 'agent', ?, 'read_file', 'note.html', 1)",
    );
    fixture.transaction(() => {
      for (let index = 0; index < 10000; index++)
        insert.run(now.toISOString(), `${index}`);
    })();
  } finally {
    fixture.close();
  }
  ledger.recordMcpAudit(
    {
      client: "agent",
      operationId: "10000",
      tool: "read_file",
      target: "note.html",
      success: true,
    },
    now,
  );
  ledger.close();
  ledger = Ledger.open(join(root, "state/ledger.sqlite"));
  app = createApp(config(), { ledger });
  const records = ledger.listMcpAudit(10000, undefined, now);
  expect(records).toHaveLength(10000);
  expect(records[0]?.operationId).toBe("10000");
  expect(records.at(-1)?.operationId).toBe("1");
  const first = await (await app.request("/api/v1/activity")).json();
  expect(first.entries).toHaveLength(100);
  expect(first.entries[0].operationId).toBe("10000");
  const second = await (
    await app.request(`/api/v1/activity?beforeId=${first.nextCursor}`)
  ).json();
  expect(second.entries[0].operationId).toBe("9900");
  expect(
    second.entries.some((entry: { id: number }) =>
      first.entries.some(
        (previous: { id: number }) => previous.id === entry.id,
      ),
    ),
  ).toBe(false);
  expect(
    ledger.listMcpAudit(
      100,
      undefined,
      new Date(now.getTime() + 91 * 86400000),
    ),
  ).toEqual([]);
});
