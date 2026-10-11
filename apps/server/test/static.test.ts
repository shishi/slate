import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { registerStaticWeb } from "../src/static";

const roots: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "slate-static-"));
  roots.push(root);
  return root;
}

function app(vaultRoot: string) {
  return createApp({
    host: "127.0.0.1",
    port: 8787,
    vaultRoot,
    stateRoot: vaultRoot,
    allowedOrigin: "http://localhost:5173",
    version: "0.1.0",
  });
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true })),
  );
});

describe("registerStaticWeb", () => {
  test("serves regular assets and SPA routes without exposing non-files or API paths", async () => {
    const root = await temporaryRoot();
    const webRoot = join(root, "web");
    const outside = join(root, "outside-secret.txt");
    await mkdir(join(webRoot, "assets"), { recursive: true });
    await writeFile(
      join(webRoot, "index.html"),
      "<!doctype html><h1>Slate</h1>",
    );
    await writeFile(
      join(webRoot, "assets", "app-a1b2c3.js"),
      "export const slate = true;",
    );
    await writeFile(outside, "do not expose");
    await symlink(outside, join(webRoot, "escape.txt"));
    const server = app(root);
    await registerStaticWeb(server, webRoot, "https://run.example.test");

    const index = await server.request("/");
    const asset = await server.request("/assets/app-a1b2c3.js");
    const clientRoute = await server.request("/notes/today");
    const head = await server.request("/assets/app-a1b2c3.js", {
      method: "HEAD",
    });
    const post = await server.request("/notes/today", { method: "POST" });
    const directory = await server.request("/assets/");
    const symlinked = await server.request("/escape.txt");
    const missingAsset = await server.request("/missing.js");
    const missingExtensionlessAsset = await server.request("/assets/missing");
    const unknownApi = await server.request("/api/not-a-route");
    const encodedApi = await server.request("/api%2Fv1%2Ftree");
    const oauthMetadata = await server.request(
      "/.well-known/oauth-protected-resource/mcp",
    );

    expect(index.status).toBe(200);
    expect(index.headers.get("Content-Security-Policy")).toBe(
      "frame-src 'self' https://run.example.test",
    );
    expect(await index.text()).toContain("<h1>Slate</h1>");
    expect(index.headers.get("content-type")).toStartWith("text/html");
    expect(index.headers.get("cache-control")).toBe("no-cache");
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("export const slate = true;");
    expect(asset.headers.get("content-type")).toStartWith("text/javascript");
    expect(asset.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(clientRoute.status).toBe(200);
    expect(await clientRoute.text()).toContain("<h1>Slate</h1>");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("content-length")).toBe(
      String("export const slate = true;".length),
    );
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    expect(encodedApi.status).toBe(404);
    expect(missingExtensionlessAsset.status).toBe(404);
    for (const response of [
      directory,
      symlinked,
      missingAsset,
      unknownApi,
      oauthMetadata,
    ]) {
      const body = await response.text();
      expect(response.status).toBe(404);
      expect(body).not.toContain("do not expose");
      expect(body).not.toContain("<h1>Slate</h1>");
    }
  });

  test("does nothing when unconfigured and rejects missing roots without exposing paths", async () => {
    const root = await temporaryRoot();
    const server = app(root);
    await registerStaticWeb(server, undefined);

    expect((await server.request("/notes/today")).status).toBe(404);

    const missingRoot = join(root, "private-missing-web-root");
    const failure = registerStaticWeb(server, missingRoot);
    await expect(failure).rejects.toThrow("web_root_unavailable");
    await expect(failure).rejects.not.toThrow(missingRoot);

    const noIndex = join(root, "no-index");
    await mkdir(noIndex);
    await expect(registerStaticWeb(server, noIndex)).rejects.toThrow(
      "web_index_unavailable",
    );
  });
});
