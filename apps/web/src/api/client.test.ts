// @vitest-environment node

import { afterEach, describe, expect, test, vi } from "vitest";
import { browserApi } from "./client";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("browserApi", () => {
  test("keeps offline handling when connectivity is lost during a move preview", async () => {
    vi.useFakeTimers();
    const connection = { onLine: true };
    vi.stubGlobal("navigator", connection);
    vi.stubGlobal(
      "fetch",
      (_input: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        }),
    );
    const reading = browserApi
      .previewMove({
        actor: "user",
        client: "slate-web",
        sourcePath: "travel/_evidence",
        destinationPath: "travel/_documents",
      })
      .catch((error) => error);
    connection.onLine = false;
    await vi.runAllTimersAsync();
    expect(await reading).toMatchObject({ name: "NetworkError" });
  });

  test.each([false, true])(
    "reports a stalled move preview as a timeout rather than a disconnection (batch: %s)",
    async (batch) => {
      vi.useFakeTimers();
      vi.stubGlobal(
        "fetch",
        (_input: unknown, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason),
            );
          }),
      );
      const move = {
        sourcePath: "travel/_evidence",
        destinationPath: "travel/_documents",
      };
      const audit = { actor: "user", client: "slate-web" };
      const reading = (
        batch
          ? browserApi.previewMoveEntries({ ...audit, moves: [move] })
          : browserApi.previewMove({ ...audit, ...move })
      ).catch((error) => error);
      await vi.runAllTimersAsync();
      expect(await reading).toMatchObject({ name: "RequestTimeoutError" });
    },
  );

  test.each([false, true])(
    "keeps a slow online move preview authoritative (batch: %s)",
    async (batch) => {
      vi.useFakeTimers();
      const response = Promise.withResolvers<Response>();
      vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => {
        init?.signal?.addEventListener("abort", () =>
          response.reject(init.signal?.reason),
        );
        return response.promise;
      });
      const move = {
        sourcePath: "travel/_evidence",
        destinationPath: "travel/_documents",
      };
      const audit = { actor: "user", client: "slate-web" };
      const reading = (
        batch
          ? browserApi.previewMoveEntries({ ...audit, moves: [move] })
          : browserApi.previewMove({ ...audit, ...move })
      ).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await vi.advanceTimersByTimeAsync(2_500);
      response.resolve(
        new Response(
          JSON.stringify({
            confirmationId: "server-preview",
            expiresAt: "2026-11-15T07:00:00Z",
            ...move,
            files: [],
            totalOccurrences: 0,
          }),
          { status: 200 },
        ),
      );
      await expect(reading).resolves.toMatchObject({
        value: { confirmationId: "server-preview" },
      });
    },
  );

  test("lets background tree transfers complete after the foreground deadline", async () => {
    vi.useFakeTimers();
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () =>
        response.reject(init.signal?.reason),
      );
      return response.promise;
    });
    const reading = browserApi.getTree("low").then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(3_000);
    response.resolve(
      new Response(
        JSON.stringify({
          entries: [{ path: "slow.md", type: "file", hidden: false }],
        }),
        { status: 200 },
      ),
    );
    await expect(reading).resolves.toEqual({
      value: { entries: [{ path: "slow.md", type: "file", hidden: false }] },
    });
  });

  test("returns the server's full-text results when a Vault search takes several seconds", async () => {
    vi.useFakeTimers();
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () =>
        response.reject(init.signal?.reason),
      );
      return response.promise;
    });
    const result = {
      scope: "vault",
      results: [
        {
          path: "readme.md",
          score: 2,
          snippet: "A note in the Vault.",
          highlightStart: 2,
          highlightEnd: 6,
        },
      ],
      unavailablePaths: [],
    };
    const reading = browserApi.search?.("note").then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(8_000);
    response.resolve(Response.json(result));
    await expect(reading).resolves.toEqual({ value: result });
  });

  test.each([
    ["tree", () => browserApi.getTree()],
    ["file", () => browserApi.readFile("note.md")],
    [
      "selected file",
      () =>
        browserApi.readFile("note.md", "high", new AbortController().signal),
    ],
    ["scan status", () => browserApi.getScanStatus()],
    ["scan start", () => browserApi.startScan()],
    ["run origin", () => browserApi.getRunOrigin?.()],
    ["references", () => browserApi.getReferences("note.md")],
    ["reference index", () => browserApi.getReferenceIndex()],
    ["search", () => browserApi.search?.("note")],
    ["revisions", () => browserApi.listRevisions?.("note.md")],
    ["revision body", () => browserApi.readRevision?.("note.md", "rev")],
    ["trash", () => browserApi.listTrash()],
    ["trash tree", () => browserApi.listTrashTree?.()],
    ["repair candidates", () => browserApi.findLinkRepairs?.()],
    [
      "settings write",
      () => browserApi.updateSettings?.({ assetDirectory: "_assets" }),
    ],
    ["property write", () => browserApi.setPropertyType?.("status", "text")],
  ] as const)("ends a stalled %s read with a timeout", async (name, read) => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      (_input: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        }),
    );
    const timedOut = vi.fn();
    void read()?.catch(timedOut);
    const deadline =
      name === "search" || name === "revision body"
        ? 30_000
        : name === "selected file"
          ? 2_000
          : 1_500;
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(timedOut).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(timedOut).toHaveBeenCalledWith(
      expect.objectContaining({ name: "RequestTimeoutError" }),
    );
  });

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

  test("uploads Explorer files as one multipart operation", async () => {
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          operationId: "upload-many",
          kind: "batch_upload",
          path: "folder/first.txt",
          replayed: false,
          warnings: [],
          uploadedEntries: [
            { path: "folder/first.txt", revision: "first-revision" },
            { path: "folder/second.bin", revision: "second-revision" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", request);
    const files = [
      new File(["first\n"], "first.txt"),
      new File([new Uint8Array([0, 255])], "second.bin"),
    ];

    const result = await browserApi.uploadFiles?.({
      operationId: "upload-many",
      actor: "user",
      client: "slate-web",
      parentPath: "folder",
      files,
    });

    expect(result).toMatchObject({
      operationId: "upload-many",
      kind: "batch_upload",
    });
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/api/v1/operations/upload-batch?");
    expect(url).toContain("parentPath=folder");
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).getAll("files")).toEqual(files);
    expect(new Headers(init.headers).has("content-type")).toBe(false);
  });

  test("preserves multipart filename handling when a name contains a quote", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ operationId: "quoted" }));
    vi.stubGlobal("fetch", fetch);
    const file = new File(["test"], 'a"b.txt');
    await browserApi.uploadFiles?.({
      operationId: "quoted",
      actor: "user",
      client: "slate-web",
      parentPath: "",
      files: [file],
    });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/api/v1/operations/upload-batch?");
    const part = (init.body as FormData).get("files") as File;
    expect(part.name).toBe(file.name);
    expect(await part.text()).toBe("test");
  });

  test("resends the same Explorer batch as multipart to a server that lacks the single-file route", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("404 Not Found", { status: 404 }))
      .mockResolvedValueOnce(
        Response.json({
          kind: "batch_upload",
          operationId: "same-id",
          path: "photo.bin",
          warnings: [],
          replayed: false,
        }),
      );
    vi.stubGlobal("fetch", fetch);
    const file = new File([new Uint8Array([0, 255])], "photo.bin");
    const result = await browserApi.uploadFiles?.({
      files: [file],
      parentPath: "",
      operationId: "same-id",
      actor: "user",
      client: "slate-web",
    });
    expect(result?.operationId).toBe("same-id");
    const [[raw, first], [multipart, second]] = fetch.mock.calls as [
      [string, RequestInit],
      [string, RequestInit],
    ];
    expect(raw).toContain("/operations/upload-batch-file?");
    expect(first.body).toBe(file);
    expect(multipart).toContain("/operations/upload-batch?");
    expect(
      new URL(raw, "http://localhost").searchParams.get("operationId"),
    ).toBe("same-id");
    expect(
      new URL(multipart, "http://localhost").searchParams.get("operationId"),
    ).toBe("same-id");
    const replayed = (second.body as FormData).get("files") as File;
    expect(replayed.name).toBe("photo.bin");
    expect(new Uint8Array(await replayed.arrayBuffer())).toEqual(
      new Uint8Array([0, 255]),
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

  test.each([502, 503, 504])(
    "marks a gateway %i that never reached Slate as a network error",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("Bad gateway", { status })),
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
    },
  );

  test("keeps Slate's own 503 as an API error", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ code: "vault_unavailable" }, { status: 503 }),
        ),
    );

    await expect(browserApi.readFile("note.md")).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
      code: "vault_unavailable",
    });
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

  test("sends batch Duplicate as one request with one stable operation ID", async () => {
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          operationId: "stable-batch-duplicate",
          kind: "batch_duplicate",
          path: "copies/first.md",
          replayed: false,
          warnings: [],
          duplicatedEntries: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", request);
    const items = [
      { sourcePath: "first.md", destinationPath: "copies/first.md" },
      { sourcePath: "second.md", destinationPath: "copies/second.md" },
    ];

    await browserApi.duplicateEntries({
      operationId: "stable-batch-duplicate",
      actor: "user",
      client: "slate-web",
      items,
    });

    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/operations/duplicate-batch");
    expect(JSON.parse(String(init.body))).toEqual({
      operationId: "stable-batch-duplicate",
      actor: "user",
      client: "slate-web",
      items,
    });
  });

  test.each([
    [
      "answers",
      () => Promise.resolve(Response.json({ status: "ok" }, { status: 200 })),
      true,
    ],
    [
      "answers with an error",
      () =>
        Promise.resolve(
          Response.json({ code: "internal_error" }, { status: 500 }),
        ),
      true,
    ],
    [
      "is behind an unavailable gateway",
      () => Promise.resolve(new Response("Bad Gateway", { status: 502 })),
      false,
    ],
    [
      "cannot be reached",
      () => Promise.reject(new TypeError("Failed to fetch")),
      false,
    ],
  ] as const)(
    "reports whether Slate answers when it %s",
    async (_case, respond, answers) => {
      const request = vi.fn(respond);
      vi.stubGlobal("fetch", request);
      await expect(browserApi.serverAnswers?.()).resolves.toBe(answers);
      expect(request).toHaveBeenCalledWith(
        "/api/v1/status",
        expect.objectContaining({ cache: "no-store" }),
      );
    },
  );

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
