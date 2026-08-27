import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app";

describe("GET /api/v1/status", () => {
  test("publishes a named StatusResponse schema", () => {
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
    expect(document.components?.schemas?.StatusResponse).toBeDefined();
  });

  test("reports the API version without touching the Vault", async () => {
    const app = createApp({
      host: "127.0.0.1",
      port: 8787,
      vaultRoot: "/does/not/exist",
      stateRoot: "/does/not/exist",
      allowedOrigin: "http://localhost:5173",
      version: "0.1.0",
    });
    const response = await app.request("/api/v1/status");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      name: "Slate",
      version: "0.1.0",
      apiVersion: "v1",
      status: "ok",
    });
  });

  test("maps missing and empty file paths to a stable error", async () => {
    const app = createApp({
      host: "127.0.0.1",
      port: 8787,
      vaultRoot: "/does/not/exist",
      stateRoot: "/does/not/exist",
      allowedOrigin: "http://localhost:5173",
      version: "0.1.0",
    });
    for (const url of [
      "/api/v1/files",
      "/api/v1/files?path=",
      "/api/v1/content",
      "/api/v1/content?path=",
    ]) {
      const response = await app.request(url);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: "invalid_vault_path" });
    }
  });
});
