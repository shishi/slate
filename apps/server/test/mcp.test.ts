import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import { Ledger } from "../src/storage/ledger";

let root: string;
let vaultRoot: string;
let ledger: Ledger;
let app: ReturnType<typeof createApp>;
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
  const coordinator = new ChangeCoordinator({
    vaultRoot,
    stateRoot: config().stateRoot,
    ledger,
  });
  app = createApp(config(), { ledger, coordinator });
});
afterEach(async () => {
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
async function result(method: string, params: Record<string, unknown> = {}) {
  const response = await rpc(method, params);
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

test("serves published Vault resources and tools, exact binary reads and idempotent revision-checked editing", async () => {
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
    (await call("get_links", { path: "folder/é%20.md" })).structuredContent
      .outgoing[0].targetPath,
  ).toBe("note.html");
  const files = await call("list_files");
  expect(JSON.stringify(files)).not.toContain(".git/config");
  expect((await call("read_file", { path: ".git/config" })).isError).toBe(true);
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

test("accepts the private reverse proxy and rejects foreign Origins and Hosts before dispatch", async () => {
  for (const options of [
    { origin: "https://evil.example" },
    { host: "https://evil.example" },
  ])
    expect((await rpc("tools/list", {}, options)).status).toBe(403);
  expect(
    (await rpc("tools/list", {}, { address: "172.18.0.1", origin })).status,
  ).toBe(200);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => app.fetch(request),
  });
  try {
    const response = await fetch(`${server.url}mcp`, {
      method: "POST",
      headers: {
        Host: new URL(origin).host,
        Origin: origin,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("save_text");
  } finally {
    server.stop(true);
  }
  const localApp = createApp(
    { ...config(), allowedOrigin: "http://localhost:5173" },
    { ledger },
  );
  expect((await localApp.request("/mcp", { method: "POST" })).status).toBe(404);
  expect(ledger.listMcpAudit()).toEqual([]);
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
