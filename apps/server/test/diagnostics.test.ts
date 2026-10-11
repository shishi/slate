import { expect, spyOn, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { registerDiagnosticRoutes } from "../src/routes/diagnostics";

test("records bounded scan failure metadata and rejects foreign origins and response bodies", async () => {
  const app = new OpenAPIHono();
  registerDiagnosticRoutes(app, "https://slate.example.test");
  const log = spyOn(console, "error").mockImplementation(() => {});
  const entry = {
    id: "00000000-0000-4000-8000-000000000001",
    occurredAt: "2026-10-11T00:00:00.000Z",
    phase: "status",
    name: "ApiError",
    code: "scanner_unavailable",
    status: 503,
    online: true,
    userAgent: "test-browser",
  };
  const send = (origin: string, value: unknown) =>
    app.request("/api/v1/diagnostics/scan", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ entries: [value] }),
    });
  try {
    expect((await send("https://foreign.example.test", entry)).status).toBe(
      403,
    );
    expect(
      (
        await send("https://slate.example.test", {
          ...entry,
          responseBody: "private",
        })
      ).status,
    ).toBe(400);
    expect(log).not.toHaveBeenCalled();
    expect((await send("https://slate.example.test", entry)).status).toBe(204);
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({ event: "browser_scan_failure", ...entry }),
    );
  } finally {
    log.mockRestore();
  }
});
