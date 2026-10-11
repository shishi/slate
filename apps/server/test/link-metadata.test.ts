import { expect, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { createApp } from "../src/app";
import { fetchLinkMetadata, parseLinkMetadata } from "../src/link-metadata";
import { registerLinkMetadataRoutes } from "../src/routes/link-metadata";

test("extracts page titles and OGP using decoded HTML and relative image URLs", () => {
  expect(
    parseLinkMetadata(
      `<!doctype html><title>記事 &amp; 詳細</title><meta content='カード &amp; 紹介' property='og:title'><meta property='og:description' content='説明 &lt;内容&gt;'><meta property='og:image' content='../cover.png'><meta property='og:site_name' content='Example'>`,
      new URL("https://example.com/posts/1"),
    ),
  ).toEqual({
    title: "記事 & 詳細",
    cardTitle: "カード & 紹介",
    description: "説明 <内容>",
    image: "https://example.com/cover.png",
    siteName: "Example",
  });
  expect(
    parseLinkMetadata(
      "<title>普通の記事</title><meta name='description' content='説明'>",
      new URL("https://example.com/"),
    ),
  ).toMatchObject({
    title: "普通の記事",
    cardTitle: "普通の記事",
    description: "説明",
  });
});

test("serves link metadata and rejects cross-origin requests", async () => {
  const app = new OpenAPIHono();
  registerLinkMetadataRoutes(app, "http://localhost:5173", async () => ({
    title: "Title",
    cardTitle: "OG title",
  }));
  const request = (origin: string) =>
    app.request("/api/v1/link-metadata", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ url: "https://example.com/" }),
    });
  const response = await request("http://localhost:5173");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    title: "Title",
    cardTitle: "OG title",
  });
  expect((await request("https://other.example")).status).toBe(403);
});

test("registers the endpoint and rejects non-web and private network destinations", async () => {
  const app = createApp({
    host: "127.0.0.1",
    port: 8787,
    vaultRoot: "/tmp",
    stateRoot: "/tmp",
    allowedOrigin: "http://localhost:5173",
    version: "test",
  });
  const response = await app.request("/api/v1/link-metadata", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: "file:///etc/hosts" }),
  });
  expect(response.status).toBe(400);
  for (const url of [
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://169.254.169.254/",
    "http://192.168.1.1/",
    "http://[::ffff:127.0.0.1]/",
  ]) {
    await expect(fetchLinkMetadata(url)).rejects.toThrow();
  }
});
