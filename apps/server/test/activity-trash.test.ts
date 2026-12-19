import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LANGUAGE_KEY } from "../../../shared/language";
import { createApp } from "../src/app";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import { Ledger } from "../src/storage/ledger";

let root: string;
let ledger: Ledger;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "slate-activity-trash-"));
  const vaultRoot = join(root, "vault");
  const stateRoot = join(root, "state");
  await mkdir(vaultRoot);
  ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
  const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
  app = createApp(
    {
      host: "127.0.0.1",
      port: 8787,
      vaultRoot,
      stateRoot,
      allowedOrigin: "http://localhost:5173",
      version: "test",
    },
    { ledger, coordinator },
  );
});
afterEach(async () => {
  ledger.close();
  await rm(root, { recursive: true, force: true });
});

test("records browser mutations and failures beside MCP activity without storing content", async () => {
  const input = {
    path: "note.md",
    content: "private body",
    operationId: "00000000-0000-4000-8000-000000000001",
    actor: "user",
    client: "slate-web",
  };
  for (const operationId of [
    input.operationId,
    "00000000-0000-4000-8000-000000000002",
  ]) {
    const response = await app.request("/api/v1/operations/create-file", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...input, operationId }),
    });
    expect({
      status: response.status,
      code: (await response.json()).code,
    }).toEqual({
      status: operationId === input.operationId ? 200 : 409,
      code:
        operationId === input.operationId ? undefined : "destination_exists",
    });
  }
  ledger.recordMcpAudit({
    client: "agent",
    tool: "read_file",
    target: "note.md",
    success: true,
  });
  const page = await (await app.request("/api/v1/activity")).json();
  expect(page.entries).toHaveLength(3);
  expect(page.entries[1]).toMatchObject({
    client: "slate-web",
    tool: "create-file",
    target: "note.md",
    success: false,
  });
  expect(page.entries[2]).toMatchObject({
    operationId: "00000000-0000-4000-8000-000000000001",
    success: true,
  });
  expect(JSON.stringify(page)).not.toContain("private body");
  const rendered = await app.request("/activity?lang=ja");
  expect(rendered.status).toBe(200);
  expect(rendered.headers.get("Content-Type")).toContain("text/html");
  expect(rendered.headers.get("Cache-Control")).toBe("no-store");
  const renderedText = await rendered.text();
  expect(renderedText).toContain("note.md");
  expect(renderedText).toContain("create-file");
  expect(renderedText).toContain("3件");
  expect(renderedText).not.toContain("private body");
  await writeFile(join(root, "vault/second.md"), "second private body");
  const batch = await app.request("/api/v1/operations/trash-batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      actor: "user",
      client: "slate-web",
      operationId: "batch",
      items: [{ path: "note.md" }, { path: "second.md" }],
    }),
  });
  expect(batch.status).toBe(200);
  const failedMove = await app.request("/api/v1/operations/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      actor: "user",
      client: "slate-web",
      operationId: "move",
      sourcePath: "missing.md",
      destinationPath: "other.md",
    }),
  });
  expect(failedMove.status).toBe(404);
  const updated = await (await app.request("/api/v1/activity")).json();
  expect(updated.entries[0]).toMatchObject({
    tool: "move",
    target: "missing.md → other.md",
    success: false,
  });
  expect(updated.entries[1]).toMatchObject({
    tool: "trash-batch",
    target: "note.md, second.md",
    success: true,
  });
  expect(JSON.stringify(updated)).not.toContain("private body");
});

test("records every generated revision for browser batch saves, undo, link repair and uploads", async () => {
  const audit = { actor: "user", client: "slate-web" };
  const post = (tool: string, input: Record<string, unknown>) =>
    app.request(`/api/v1/operations/${tool}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...audit, ...input }),
    });
  const items = [];
  for (const path of ["first.md", "second.md"]) {
    const content = "[target](old.md)\n";
    await writeFile(join(root, "vault", path), content);
    items.push({
      path,
      baseRevision: createHash("sha256").update(content).digest("hex"),
      content: `${content}edited\n`,
    });
  }
  const save = await post("save-batch", { operationId: "batch-save", items });
  expect(save.status).toBe(200);
  const saved = await save.json();
  const undo = await post("undo", {
    operationId: "batch-undo",
    targetOperationId: "batch-save",
  });
  expect(undo.status).toBe(200);
  const undone = await undo.json();
  const target = await post("create-file", {
    operationId: "create-target",
    path: "old.md",
    content: "target\n",
  });
  expect(target.status).toBe(200);
  await rename(join(root, "vault/old.md"), join(root, "vault/new.md"));
  const preview = await post("link-repair-preview", {
    moves: [{ sourcePath: "old.md", destinationPath: "new.md" }],
  });
  expect(preview.status).toBe(200);
  const repair = await post("link-repair", {
    operationId: "batch-repair",
    confirmationId: (await preview.json()).confirmationId,
  });
  expect(repair.status).toBe(200);
  const repaired = await repair.json();
  const form = new FormData();
  form.append("files", new File(["first upload"], "first.txt"));
  form.append("files", new File(["second upload"], "second.txt"));
  const upload = await app.request(
    "/api/v1/operations/upload-batch?operationId=batch-upload&actor=user&client=slate-web",
    { method: "POST", body: form },
  );
  expect(upload.status).toBe(200);
  const uploaded = await upload.json();
  const activity = await (await app.request("/api/v1/activity")).json();
  for (const [operationId, entries] of [
    ["batch-save", saved.savedEntries],
    ["batch-undo", undone.savedEntries],
    ["batch-repair", repaired.savedEntries],
    ["batch-upload", uploaded.uploadedEntries],
  ] as const) {
    expect(entries).toHaveLength(2);
    expect(activity.entries).toContainEqual(
      expect.objectContaining({
        operationId,
        revision: JSON.stringify(
          entries.map((entry: { revision: string }) => entry.revision),
        ),
        success: true,
      }),
    );
  }
});

test("reads trashed text, directory children and ranged binary content without restoration or symlink traversal", async () => {
  const trash = join(root, "state/trash");
  await mkdir(join(trash, "folder"), { recursive: true });
  await writeFile(join(trash, "folder/note.md"), "trashed body");
  await writeFile(join(trash, "image.png"), new Uint8Array([137, 80, 78, 71]));
  await writeFile(join(root, "state/private.txt"), "outside trash");
  await symlink("../private.txt", join(trash, "link"));
  const tree = await (await app.request("/api/v1/trash/tree")).json();
  expect(tree.entries).toContainEqual(
    expect.objectContaining({ path: "folder/note.md" }),
  );
  const file = await app.request("/api/v1/trash/files?path=folder%2Fnote.md");
  expect(file.status).toBe(200);
  expect(await file.json()).toMatchObject({
    kind: "text",
    content: "trashed body",
  });
  const binary = await app.request("/api/v1/trash/content?path=image.png", {
    headers: { Range: "bytes=1-2" },
  });
  expect(binary.status).toBe(206);
  expect(new Uint8Array(await binary.arrayBuffer())).toEqual(
    new Uint8Array([80, 78]),
  );
  expect(
    (await app.request("/api/v1/trash/files?path=..%2Fprivate.txt")).status,
  ).toBe(400);
  expect((await app.request("/api/v1/trash/content?path=link")).status).toBe(
    400,
  );
  expect(await readFile(join(trash, "folder/note.md"), "utf8")).toBe(
    "trashed body",
  );
});

test("renders real empty state, escaped audit values and cursor pages without scripts", async () => {
  const empty = await app.request("/activity?lang=ja");
  expect(empty.status).toBe(200);
  expect(await empty.text()).toContain("記録はまだありません");
  for (let index = 0; index < 101; index++)
    ledger.recordMcpAudit({
      client: "<script>alert(1)</script>",
      tool: "read_file",
      target: `file-${index}.md`,
      success: true,
    });
  const latest = await (await app.request("/activity?lang=ja")).text();
  expect(latest).toContain("file-100.md");
  expect(latest).not.toContain("file-0.md");
  expect(latest).toContain("&lt;script&gt;");
  // Only the page's own language script may exist; the audit value is text.
  expect(latest.match(/<script>/g)).toHaveLength(1);
  expect(latest).not.toContain('http-equiv="refresh"');
  const embedded = await (
    await app.request("/activity?embedded=1&lang=ja")
  ).text();
  expect(embedded).toContain("file-100.md");
  expect(embedded).not.toContain("Slateへ戻る");
  expect(embedded).toContain("embedded=1");
  expect(embedded).not.toContain('http-equiv="refresh"');
  const cursor = ledger.listMcpAudit(100).at(-1)?.id;
  expect(latest).toContain(`/activity?lang=ja&amp;beforeId=${cursor}`);
  const older = await (
    await app.request(`/activity?lang=ja&beforeId=${cursor}`)
  ).text();
  expect(older).toContain("file-0.md");
  expect(older).not.toContain("file-100.md");
  expect((await app.request("/activity?beforeId=invalid")).status).toBe(400);
});

test("filters retained activity by source and operation kind before pagination", async () => {
  for (let index = 0; index < 101; index++)
    ledger.recordMcpAudit({
      client: "slate-web",
      tool: "read_file",
      target: `mcp-${index}.md`,
      success: true,
    });
  for (let index = 0; index < 101; index++)
    ledger.recordMcpAudit({
      client: "slate-web",
      tool: "save",
      target: `web-${index}.md`,
      success: true,
    });
  ledger.recordMcpAudit({
    client: "custom",
    tool: "unknown-action",
    target: "unknown.md",
    success: true,
  });
  const response = await app.request(
    "/activity?embedded=1&lang=ja&source=mcp&kind=read",
  );
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain("mcp-100.md");
  expect(body).not.toContain("web-100.md");
  expect(body).not.toContain("unknown.md");
  expect(body).toContain("ファイルの読み取り");
  expect(body).toContain("対象 101件");
  const href = body.match(/href="([^"]+)"[^>]*>古い記録/);
  expect(href).not.toBeNull();
  const olderUrl = href?.[1].replaceAll("&amp;", "&") ?? "";
  expect(olderUrl).toContain("source=mcp");
  expect(olderUrl).toContain("kind=read");
  expect(olderUrl).toContain("embedded=1");
  const older = await (await app.request(olderUrl)).text();
  expect(older).toContain("mcp-0.md");
  expect(older).not.toContain("mcp-100.md");
  const web = await (
    await app.request("/activity?lang=ja&source=web&kind=save")
  ).text();
  expect(web).toContain("web-100.md");
  expect(web).not.toContain("mcp-100.md");
  const unmatched = await (
    await app.request("/activity?lang=ja&source=web&kind=read")
  ).text();
  expect(unmatched).toContain("条件に一致する記録はありません");
  const other = await (
    await app.request("/activity?lang=ja&source=other&kind=other")
  ).text();
  expect(other).toContain("unknown-action");
  expect(other).toContain("unknown.md");
});

test("shows the activity page in the requested or the browser's language", async () => {
  ledger.recordMcpAudit({
    client: "agent",
    tool: "read_file",
    target: "note.md",
    success: true,
  });
  const open = async (path: string, languages?: string) =>
    (
      await app.request(
        path,
        languages ? { headers: { "Accept-Language": languages } } : undefined,
      )
    ).text();

  const english = await open("/activity", "fr, en-US;q=0.9, ja;q=0.5");
  expect(english).toContain('<html lang="en">');
  expect(english).toContain("<h2>note.md</h2>");
  expect(english).toContain("<span>Read file</span><span>Succeeded</span>");
  expect(english).not.toMatch(/[\u3040-\u30ff\u3400-\u9fff]/);

  const japanese = await open("/activity", "ja, en;q=0.9");
  expect(japanese).toContain('<html lang="ja">');
  expect(japanese).toContain(
    "<span>ファイルの読み取り</span><span>成功</span>",
  );

  const chosen = await open("/activity?embedded=1&lang=en", "ja");
  expect(chosen).toContain('<html lang="en">');
  // Filters and links must keep the language the app asked for.
  expect(chosen).toContain('<input type="hidden" name="lang" value="en">');
  expect(chosen).toContain('href="/activity?embedded=1&amp;lang=en"');

  expect(await open("/activity?lang=xx", "ja")).toContain('<html lang="ja">');
});

test("redirects a standalone activity page to the stored language with a script the CSP allows", async () => {
  const open = async (path: string) => app.request(path);
  const standalone = await open("/activity");
  const page = await standalone.text();
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)?.[1];
  expect(script).toBeDefined();
  const digest = new Bun.CryptoHasher("sha256")
    .update(script ?? "")
    .digest("base64");
  const policy = standalone.headers.get("Content-Security-Policy") ?? "";
  expect(policy).toContain(`script-src 'sha256-${digest}'`);
  expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);
  // The script must run before the body so the page does not flash.
  expect(page.indexOf("<script>")).toBeLessThan(page.indexOf("<body"));

  const embedded = await open("/activity?embedded=1&lang=en");
  expect(await embedded.text()).not.toContain("<script");
  expect(embedded.headers.get("Content-Security-Policy")).not.toContain(
    "script-src",
  );

  // Run the page's script against a stand-in for the browser.
  const run = (stored: string | "throws" | null, lang: string, url: string) => {
    const replaced: string[] = [];
    const location = {
      href: url,
      replace: (value: string | URL) => replaced.push(String(value)),
    };
    const storage = {
      getItem: (key: string) => {
        if (key !== LANGUAGE_KEY) throw new Error("unexpected key");
        if (stored === "throws") throw new Error("blocked");
        return stored;
      },
    };
    new Function("location", "localStorage", "document", script ?? "")(
      location,
      storage,
      { documentElement: { lang } },
    );
    return replaced;
  };
  const base = "http://slate.test/activity";
  expect(run("en", "ja", `${base}?source=mcp`)).toEqual([
    `${base}?source=mcp&lang=en`,
  ]);
  expect(run("ja", "en", `${base}?lang=en&kind=save#top`)).toEqual([
    `${base}?lang=ja&kind=save#top`,
  ]);
  expect(run("ja", "ja", `${base}?lang=ja`)).toEqual([]);
  expect(run("ja", "ja", base)).toEqual([]);
  expect(run(null, "ja", `${base}?lang=ja&source=web`)).toEqual([
    `${base}?source=web`,
  ]);
  expect(run("fr", "en", `${base}?lang=en`)).toEqual([`${base}`]);
  expect(run(null, "en", base)).toEqual([]);
  expect(run("throws", "en", `${base}?lang=en`)).toEqual([]);
});
