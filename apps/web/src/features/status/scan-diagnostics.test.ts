import { afterEach, expect, test, vi } from "vitest";
import { ApiError } from "../../api/client";
import { flushScanDiagnostics, recordScanFailure } from "./scan-diagnostics";

afterEach(() => vi.unstubAllGlobals());

test("retains failed scan diagnostics across reloads and sends them after reconnection", async () => {
  const request = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
  vi.stubGlobal("fetch", request);
  recordScanFailure(new ApiError(503, "scanner_unavailable"), "status");
  await flushScanDiagnostics();
  const retained = JSON.parse(
    localStorage.getItem("slate.scan-errors.v1") ?? "[]",
  );
  expect(retained).toHaveLength(1);
  expect(retained[0]).toMatchObject({
    phase: "status",
    status: 503,
    code: "scanner_unavailable",
  });
  vi.resetModules();
  const reloaded = await import("./scan-diagnostics");
  request.mockResolvedValue(new Response(null, { status: 204 }));
  await reloaded.flushScanDiagnostics();
  expect(JSON.parse(request.mock.lastCall?.[1].body)).toEqual({
    entries: retained,
  });
  expect(
    JSON.parse(localStorage.getItem("slate.scan-errors.v1") ?? "[]"),
  ).toEqual([]);
});

test("bounds retained failures and excludes response text from JSON parsing errors", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
  );
  for (let index = 0; index < 21; index += 1) {
    recordScanFailure(
      new SyntaxError("Unexpected token PRIVATE_DOCUMENT_BODY"),
      "refresh",
    );
  }
  await flushScanDiagnostics();
  const stored = localStorage.getItem("slate.scan-errors.v1") ?? "[]";
  expect(JSON.parse(stored)).toHaveLength(20);
  expect(stored).not.toContain("PRIVATE_DOCUMENT_BODY");
  expect(JSON.parse(stored)[0]).toMatchObject({
    name: "SyntaxError",
    code: "invalid_json",
    phase: "refresh",
  });
});
