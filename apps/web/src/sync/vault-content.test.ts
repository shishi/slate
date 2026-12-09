// @vitest-environment node

import "fake-indexeddb/auto";
import { runInNewContext } from "node:vm";
import { openDB } from "idb";
import { afterEach, expect, test, vi } from "vitest";
import { encodeEditableText } from "../../../../shared/text-codec";
import { buildVaultContent } from "../../build-vault-content";
import type { BrowserApi } from "../app";
import { putMoveIntent, putPendingOperation } from "../storage/byte-snapshots";
import { deleteSlateDatabase, openSlateDatabase } from "../storage/database";
import { DraftQueue } from "../storage/draft-queue";
import { createLocalVault } from "../storage/local-vault";
import { SyncEngine } from "./sync-engine";
import { BrowserSyncTransport, createOfflineApi } from "./sync-provider";

const worker = buildVaultContent();

afterEach(async () => {
  await deleteSlateDatabase("slate");
});

test.each(
  (
    [
      { path: "cached.html", encoding: "utf-8", bom: false },
      { path: "cached.md", encoding: "utf-8", bom: true },
      { path: "cached.html", encoding: "utf-16le", bom: true },
      { path: "cached.txt", encoding: "utf-16be", bom: true },
    ] as const
  ).flatMap((format) =>
    (
      ["cached", "pending", "draft", "resolved", "moving", "conflict"] as const
    ).map((state) => ({
      ...format,
      state,
    })),
  ),
)(
  "downloads $state $path in $encoding (BOM $bom) while the server is stopped",
  async ({ path, encoding, bom, state }) => {
    const content = "<p>保存済み本文</p>\r\n";
    const format = { encoding, bom, newline: "crlf" as const };
    const original = encodeEditableText(content, format);
    const database = await openSlateDatabase("slate");
    const replica = {
      path,
      kind: path.endsWith("html") ? "html" : "text",
      entryType: "file",
      revision: "saved",
      size: original.length,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
      textFormat: format,
    } as const;
    await database.put("replica", replica);
    if (state === "moving")
      await putMoveIntent(database, {
        operationId: "partial-move",
        actor: "user",
        client: "web",
        sourcePath: "source.bin",
        destinationPath: "destination.bin",
        status: "queued",
        createdAt: 1,
        mappings: [],
        offline: {
          autoUpdateLinks: true,
          referenceRevisions: { [path]: "saved" },
          previewFiles: [],
          entries: [
            {
              replica,
              destinationPath: path,
              content: new TextEncoder().encode(content),
              rewrittenContent: "partial rewrite",
            },
          ],
        },
      });
    if (state === "conflict") {
      for (const [operationId, localValue, createdAt] of [
        ["older-conflict", "old conflict", 1],
        ["latest-conflict", content, 2],
      ] as const)
        await database.put("conflicts", {
          operationId,
          path,
          baseRevision: "base",
          serverRevision: "saved",
          serverValue: "old cached text",
          localValue,
          createdAt,
        });
    }
    if (state !== "cached" && state !== "moving" && state !== "conflict")
      await database.put("pendingOperations", {
        operationId: "pending-save",
        path,
        baseRevision: "saved",
        content: state === "pending" ? content : "older pending text",
        createdAt: 1,
        ...(state === "resolved"
          ? { resolvedContent: content, resolvedBaseRevision: "merged" }
          : {}),
      });
    if (state === "draft")
      await database.put("drafts", {
        path,
        baseRevision: "saved",
        content,
        revision: 1,
        updatedAt: 2,
      });
    database.close();
    let handleFetch!: (event: {
      request: Request;
      respondWith: (response: Promise<Response>) => void;
    }) => void;
    runInNewContext(worker, {
      ...workerGlobals(),
      indexedDB,
      URL,
      Request,
      Response,
      Uint8Array,
      TextEncoder,
      TextDecoder,
      navigator: {
        storage: {
          getDirectory: async () => ({
            getFileHandle: async () => ({
              getFile: async () =>
                new Blob([
                  new TextEncoder().encode(
                    state === "cached" ? content : "old cached text",
                  ),
                ]),
            }),
          }),
        },
      },
      fetch: async () => {
        throw new TypeError("server stopped");
      },
      self: {
        location: { origin: "http://slate.test" },
        addEventListener: (type: string, listener: typeof handleFetch) => {
          if (type === "fetch") handleFetch = listener;
        },
      },
    });
    let response!: Promise<Response>;
    handleFetch({
      request: new Request(`http://slate.test/api/v1/content?path=${path}`),
      respondWith: (result) => {
        response = result;
      },
    });
    const downloaded = await response;
    expect(downloaded.status).toBe(200);
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(original);
    expect(downloaded.headers.get("Content-Length")).toBe(
      String(original.length),
    );
    expect(downloaded.headers.get("Content-Type")).toBe(
      "application/octet-stream",
    );
  },
);

test("sends API requests other than content reads straight to the network", async () => {
  let handleInstall!: (event: {
    addRoutes: (rules: unknown) => Promise<void>;
    waitUntil: (promise: Promise<unknown>) => void;
  }) => void;
  runInNewContext(worker, {
    self: {
      location: { origin: "http://slate.test" },
      addEventListener: (type: string, listener: typeof handleInstall) => {
        if (type === "install") handleInstall = listener;
      },
    },
  });
  let routes: unknown;
  const waits: Promise<unknown>[] = [];
  handleInstall({
    addRoutes: async (rules) => {
      routes = rules;
    },
    waitUntil: (promise) => waits.push(promise),
  });
  await Promise.all(waits);

  expect(routes).toEqual([
    {
      condition: { urlPattern: { pathname: "/api/v1/content" } },
      source: "fetch-event",
    },
    { condition: { urlPattern: { pathname: "/api/*" } }, source: "network" },
  ]);
});

function workerGlobals() {
  return { AbortController, AbortSignal, clearTimeout, setTimeout };
}

function dispatchContent(
  request: Request,
  overrides: Record<string, unknown> = {},
) {
  let handleFetch!: (event: {
    request: Request;
    respondWith: (response: Promise<Response>) => void;
  }) => void;
  runInNewContext(worker, {
    ...workerGlobals(),
    indexedDB,
    URL,
    Request,
    Response,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    navigator: { storage: {} },
    fetch: async () => {
      throw new TypeError("server stopped");
    },
    ...overrides,
    self: {
      location: { origin: "http://slate.test" },
      addEventListener: (type: string, listener: typeof handleFetch) => {
        if (type === "fetch") handleFetch = listener;
      },
    },
  });
  let response: Promise<Response> | undefined;
  handleFetch({
    request,
    respondWith: (result) => {
      response = result;
    },
  });
  return response;
}

function serveOffline(path: string): Promise<Response> {
  const response = dispatchContent(
    new Request(`http://slate.test/api/v1/content?path=${path}`),
  );
  if (!response) throw new Error("content request was not handled");
  return response;
}

test.each([
  "cached range",
  "range only on server",
  "range unavailable on both",
  "server only file",
  "late server headers",
  "cancel",
] as const)(
  "reads content with unresponsive server headers (%s)",
  async (scenario) => {
    const path = "sample.bin";
    const database = await openSlateDatabase("slate");
    await database.put("replica", {
      path,
      entryType: "file",
      kind: "binary",
      revision: "cached",
      size: 4,
      synced: true,
      onlineOnly: scenario === "server only file",
      lastAccessed: 1,
    });
    database.close();
    const network = Promise.withResolvers<Response>();
    const localFile = Promise.withResolvers<Blob>();
    const getFile = vi.fn(() => localFile.promise);
    const readDatabase = vi.spyOn(indexedDB, "databases");
    const closeDatabase = vi.spyOn(IDBDatabase.prototype, "close");
    const caller = new AbortController();
    let networkSignal: AbortSignal | undefined;
    const pastCachedEnd =
      scenario === "range only on server" ||
      scenario === "range unavailable on both";
    const request = new Request(
      "http://slate.test/api/v1/content?path=sample.bin",
      {
        signal: caller.signal,
        headers: { Range: pastCachedEnd ? "bytes=4-5" : "bytes=1-2" },
      },
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = dispatchContent(request, {
        fetch: (request: Request, options?: RequestInit) => {
          networkSignal = options?.signal ?? request.signal;
          networkSignal.addEventListener(
            "abort",
            () => network.reject(networkSignal?.reason),
            { once: true },
          );
          return network.promise;
        },
        navigator: {
          storage: {
            getDirectory: async () => ({
              getFileHandle: async () => ({ getFile }),
            }),
          },
        },
      });
      if (!result) throw new Error("content request was not handled");
      await vi.advanceTimersByTimeAsync(1499);
      expect(readDatabase).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(readDatabase).toHaveBeenCalledOnce();
      vi.useRealTimers();
      if (scenario === "server only file") {
        await vi.waitFor(() => expect(closeDatabase).toHaveBeenCalledOnce());
        const response = new Response("server bytes");
        network.resolve(response);
        expect(await result).toBe(response);
        expect(getFile).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(getFile).toHaveBeenCalledOnce());
        if (pastCachedEnd) {
          localFile.resolve(new Blob(["abcd"]));
          await new Promise((resolve) => setTimeout(resolve, 0));
          const available = scenario === "range only on server";
          network.resolve(
            available
              ? new Response("ef", {
                  status: 206,
                  headers: { "Content-Range": "bytes 4-5/6" },
                })
              : new Response(null, { status: 404 }),
          );
          const response = await result;
          expect(response.status).toBe(available ? 206 : 416);
          expect(response.headers.get("Content-Range")).toBe(
            available ? "bytes 4-5/6" : "bytes */4",
          );
          expect(await response.text()).toBe(available ? "ef" : "");
          expect(networkSignal?.aborted).toBe(false);
        } else if (scenario === "cancel") {
          caller.abort();
          await expect(result).rejects.toMatchObject({ name: "AbortError" });
        } else if (scenario === "late server headers") {
          const response = new Response(new ReadableStream({ start() {} }));
          network.resolve(response);
          expect(await result).toBe(response);
          localFile.resolve(new Blob(["abcd"]));
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(networkSignal?.aborted).toBe(false);
          await response.body?.cancel();
        } else {
          localFile.resolve(new Blob(["abcd"]));
          const response = await result;
          expect(response.status).toBe(206);
          expect(await response.text()).toBe("bc");
          expect(networkSignal?.aborted).toBe(true);
        }
      }
    } finally {
      vi.useRealTimers();
      readDatabase.mockRestore();
      closeDatabase.mockRestore();
      localFile.resolve(new Blob(["abcd"]));
      network.resolve(new Response("server bytes"));
    }
  },
);

test.each(["no-cors", "cors", "same-origin"] as const)(
  "forwards %s byte requests to the same-origin content route",
  async (mode) => {
    const url = "http://slate.test/api/v1/content?path=recording.webm";
    const incoming = new Request(url, {
      mode,
      headers: { Range: "bytes=4-5" },
    });
    let outgoing: Request | undefined;
    const response = await dispatchContent(incoming, {
      fetch: async (input: Request, init?: RequestInit) => {
        outgoing = new Request(input, init);
        return new Response("ef", {
          status: 206,
          headers: { "Content-Range": "bytes 4-5/6" },
        });
      },
    });
    expect(outgoing?.mode).toBe("same-origin");
    expect(outgoing?.url).toBe(url);
    expect(outgoing?.headers.get("Range")).toBe("bytes=4-5");
    expect(response?.status).toBe(206);
    expect(await response?.text()).toBe("ef");
  },
);

test("returns online headers without touching storage or waiting for the body", async () => {
  const response = new Response(new ReadableStream({ start() {} }));
  const before = vi.spyOn(indexedDB, "databases");
  try {
    const url = "http://slate.test/api/v1/content?path=sample.bin";
    expect(
      await dispatchContent(new Request(url), { fetch: async () => response }),
    ).toBe(response);
    expect(
      dispatchContent(
        new Request(url, { headers: { "X-Slate-Server-Content": "true" } }),
      ),
    ).toBeUndefined();
    expect(before).not.toHaveBeenCalled();
  } finally {
    before.mockRestore();
    await response.body?.cancel();
  }
});

test.each(["stored once by reference", "inline from an earlier version"])(
  "serves a pending upload %s while the server is stopped",
  async (layout) => {
    const bytes = new Uint8Array([0, 1, 254, 255]);
    const replica = {
      path: "upload.bin",
      kind: "binary",
      entryType: "file",
      revision: "local-create:queued-upload",
      size: bytes.byteLength,
      synced: false,
      onlineOnly: false,
      lastAccessed: 1,
      uploadOperationId: "queued-upload",
    } as const;
    const operation = {
      operationId: "queued-upload",
      path: "upload.bin",
      baseRevision: "local-create:queued-upload",
      content: "",
      createdAt: 1,
      upload: {
        actor: "user",
        client: "web",
        content: bytes,
        mediaType: "application/octet-stream",
      },
    };
    if (layout === "stored once by reference") {
      const database = await openSlateDatabase("slate");
      await database.put("replica", replica);
      await putPendingOperation(database, operation);
      database.close();
    } else {
      const legacy = await openDB("slate", 6, {
        upgrade(database) {
          for (const store of ["drafts", "replica"])
            database.createObjectStore(store, { keyPath: "path" });
          for (const store of [
            "pendingOperations",
            "conflicts",
            "moveIntents",
            "undoIntents",
          ])
            database.createObjectStore(store, { keyPath: "operationId" });
          database.createObjectStore("settings", { keyPath: "key" });
        },
      });
      await legacy.put("replica", replica);
      await legacy.put("pendingOperations", operation);
      legacy.close();
    }

    const downloaded = await serveOffline("upload.bin");

    expect(downloaded.status).toBe(200);
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(bytes);
  },
);

test.each([
  "device positions",
  "legacy revision dependency",
  "unordered legacy edits",
] as const)(
  "opens, searches and downloads the last applied edit using %s",
  async (order) => {
    vi.stubGlobal("navigator", { onLine: false });
    const database = await openSlateDatabase("slate");
    const vault = await createLocalVault();
    const remote = {} as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const path = "note.md";
    try {
      await database.put("replica", {
        path,
        kind: "text",
        entryType: "file",
        revision: "server",
        synced: false,
        onlineOnly: false,
        size: 10,
        lastAccessed: 1,
      });
      await database.put("pendingOperations", {
        operationId: "first",
        path,
        content: "#first",
        createdAt: 20,
        baseRevision: "server",
        ...(order === "device positions" ? { deviceWriteOrder: 1 } : {}),
      });
      await database.put("pendingOperations", {
        operationId: "recovered",
        path,
        content: "#recovered",
        createdAt: 10,
        baseRevision:
          order === "legacy revision dependency"
            ? "local-create:first:note.md"
            : "server",
        ...(order === "device positions" ? { deviceWriteOrder: 2 } : {}),
      });
      await vault.write(
        path,
        new TextEncoder().encode(
          order === "unordered legacy edits" ? "#recovered" : "#first",
        ),
      );
      const api = createOfflineApi(
        remote,
        database,
        vault,
        engine,
        new DraftQueue({ database }),
      );
      expect((await api.readFile(path)).content).toBe("#recovered");
      expect(
        (await api.search?.("recovered"))?.results.map((result) => result.path),
      ).toEqual([path]);
      expect(await api.listTags?.()).toEqual(["recovered"]);
      const download = await serveOffline(path);
      expect(await download.text()).toBe("#recovered");
    } finally {
      await engine.stop();
      database.close();
      await vault.close();
      await deleteSlateDatabase("slate-local-vault");
      vi.unstubAllGlobals();
    }
  },
);
