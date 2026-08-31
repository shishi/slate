// @vitest-environment node

import { afterEach, describe, expect, test, vi } from "vitest";
import { browserApi } from "./client";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("browserApi", () => {
  test("uploads attachment bytes as an octet-stream with audit query fields", async () => {
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          operationId: "upload-1",
          kind: "upload",
          path: "_assets/image.png",
          replayed: false,
          warnings: [],
          revision: "asset-1",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", request);
    const content = new Blob([new Uint8Array([0, 255, 1])], {
      type: "image/png",
    });

    const result = await browserApi.uploadFile?.({
      operationId: "upload-1",
      actor: "user",
      client: "slate-web",
      path: "_assets/image.png",
      deduplicate: "false",
      content,
    });

    expect(result).toMatchObject({ kind: "upload", path: "_assets/image.png" });
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/api/v1/operations/upload?");
    expect(url).toContain("path=_assets%2Fimage.png");
    expect(url).toContain("deduplicate=false");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(content);
    expect(new Headers(init.headers).get("content-type")).toBe(
      "application/octet-stream",
    );
  });

  test("marks a fetch connectivity failure with an explicit network error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("fetch failed")),
    );

    const result = browserApi.saveText({
      operationId: "stable-operation",
      actor: "user",
      client: "slate-web",
      path: "note.md",
      baseRevision: "server-1",
      content: "local literal",
    });

    await expect(result).rejects.toMatchObject({ name: "NetworkError" });
  });

  test("marks a conflict-read connectivity failure with the same network error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("fetch failed")),
    );

    await expect(browserApi.readFile("note.md")).rejects.toMatchObject({
      name: "NetworkError",
    });
  });

  test("marks an ambiguous move connectivity failure with the same network error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("fetch failed")),
    );

    await expect(
      browserApi.moveEntry({
        operationId: "stable-move",
        actor: "user",
        client: "slate-web",
        sourcePath: "note.md",
        destinationPath: "renamed.md",
        baseRevision: "server-1",
      }),
    ).rejects.toMatchObject({ name: "NetworkError" });
  });

  test("sends batch Trash as one request with one stable operation ID", async () => {
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          operationId: "stable-batch-trash",
          kind: "batch_trash",
          path: "first.md",
          replayed: false,
          warnings: [],
          trashedEntries: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", request);

    await browserApi.trashEntries({
      operationId: "stable-batch-trash",
      actor: "user",
      client: "slate-web",
      items: [{ path: "first.md" }, { path: "second.md" }],
    });

    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/operations/trash-batch");
    expect(JSON.parse(String(init.body))).toEqual({
      operationId: "stable-batch-trash",
      actor: "user",
      client: "slate-web",
      items: [{ path: "first.md" }, { path: "second.md" }],
    });
  });

  test("does not mark response-processing TypeError as a network failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw new TypeError("response processing failed");
        },
      }),
    );

    const result = browserApi.saveText({
      operationId: "stable-operation",
      actor: "user",
      client: "slate-web",
      path: "note.md",
      baseRevision: "server-1",
      content: "local literal",
    });

    await expect(result).rejects.toMatchObject({
      name: "TypeError",
      message: "response processing failed",
    });
  });
});
