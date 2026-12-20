// @vitest-environment node

import "fake-indexeddb/auto";
import { runInNewContext } from "node:vm";
import { openDB } from "idb";
import { afterEach, expect, test, vi } from "vitest";
import { encodeEditableText } from "../../../../shared/text-codec";
import { buildVaultContent } from "../../build-vault-content";
import { readDownloadBlob } from "../../worker/vault-content";
import type { BrowserApi } from "../app";
import {
  putConflict,
  putMoveIntent,
  putPendingOperation,
} from "../storage/byte-snapshots";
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

test("identifies the snapshot format supported by the installed content worker", () => {
  const postMessage = vi.fn();
  let message!: (event: {
    data: { type: string; format: number };
    ports: { postMessage: typeof postMessage }[];
  }) => void;
  runInNewContext(worker, {
    self: {
      addEventListener(type: string, listener: typeof message) {
        if (type === "message") message = listener;
      },
    },
  });
  message({
    data: { type: "SLATE_CONTENT_READER", format: 10 },
    ports: [{ postMessage }],
  });
  expect(postMessage).not.toHaveBeenCalled();
  message({
    data: { type: "SLATE_CONTENT_READER", format: 9 },
    ports: [{ postMessage }],
  });
  expect(postMessage).toHaveBeenCalledExactlyOnceWith(9);
});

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
  return {
    AbortController,
    AbortSignal,
    Blob,
    DOMException,
    clearTimeout,
    setTimeout,
  };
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
    const vault = await createLocalVault(database);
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

test("serves a migrated fallback file when OPFS exists but lacks that path", async () => {
  const database = await openSlateDatabase("slate");
  const path = "earlier.bin";
  await database.put("replica", {
    path,
    kind: "binary",
    entryType: "file",
    revision: "kept",
    size: 3,
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
  });
  const vault = await createLocalVault(database);
  await vault.write(path, new Uint8Array([44, 55, 66]));
  await vault.close();
  database.close();
  const response = await dispatchContent(
    new Request("http://slate.test/api/v1/content?path=earlier.bin", {
      headers: { Range: "bytes=1-2" },
    }),
    {
      navigator: {
        storage: {
          getDirectory: async () => ({
            getFileHandle: async () => {
              throw new DOMException("missing", "NotFoundError");
            },
          }),
        },
      },
    },
  );
  if (!response) throw new Error("content request was not handled");
  expect(response.status).toBe(206);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(
    new Uint8Array([55, 66]),
  );
});

test("serves a cached file offline in a window where the browser refuses OPFS", async () => {
  const refused = {
    storage: {
      getDirectory: async () => {
        throw new DOMException("private window", "UnknownError");
      },
    },
  };
  vi.stubGlobal("navigator", refused);
  const path = "private.bin";
  const database = await openSlateDatabase("slate");
  try {
    const vault = await createLocalVault(database);
    await database.put("replica", {
      path,
      kind: "binary",
      entryType: "file",
      revision: "kept",
      size: 3,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });
    await vault.write(path, new Uint8Array([61, 62, 63]));
    await vault.close();
  } finally {
    database.close();
    vi.unstubAllGlobals();
  }
  const response = await dispatchContent(
    new Request(`http://slate.test/api/v1/content?path=${path}`),
    { navigator: refused },
  );
  if (!response) throw new Error("content request was not handled");
  expect(response.status).toBe(200);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(
    new Uint8Array([61, 62, 63]),
  );
});

test("takes the OPFS bytes while the service worker still has its read lock", async () => {
  const database = await openSlateDatabase("slate");
  await database.put("replica", {
    path: "mutable.bin",
    kind: "binary",
    entryType: "file",
    revision: "held",
    size: 2,
    synced: true,
    onlineOnly: false,
    lastAccessed: 1,
  });
  database.close();
  const file = new Blob([new Uint8Array([14, 15])]);
  const read = vi.spyOn(file, "arrayBuffer");
  const response = await dispatchContent(
    new Request("http://slate.test/api/v1/content?path=mutable.bin"),
    {
      navigator: {
        storage: {
          getDirectory: async () => ({
            getFileHandle: async () => ({ getFile: async () => file }),
          }),
        },
      },
    },
  );
  expect(read).toHaveBeenCalledOnce();
  if (!response) throw new Error("content request was not handled");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(
    new Uint8Array([14, 15]),
  );
});

function readableOpfs(initial: Record<string, string> = {}) {
  const files = new Map(
    Object.entries(initial).map(([path, text]) => [path, new Blob([text])]),
  );
  const missing = () => new DOMException("missing", "NotFoundError");
  class ReadHandle {
    constructor(readonly path: string) {}
    async getFile() {
      return files.get(this.path);
    }
  }
  class WritableHandle extends ReadHandle {
    async createWritable() {
      let next = new Blob();
      return {
        write: async (body: BlobPart) => {
          next = new Blob([body]);
        },
        close: async () => {
          files.set(this.path, next);
        },
        abort: async () => {},
      };
    }
  }
  let Handle = ReadHandle;
  vi.stubGlobal("FileSystemFileHandle", Handle);
  const root = {
    getFileHandle: async (path: string, options?: { create: boolean }) => {
      if (!files.has(path)) {
        if (!options?.create) throw missing();
        files.set(path, new Blob());
      }
      return new Handle(path);
    },
    removeEntry: async (path: string) => {
      if (!files.delete(path)) throw missing();
    },
  };
  const storage = { getDirectory: async () => root };
  return {
    files,
    root,
    storage,
    allowWrites() {
      Handle = WritableHandle;
      vi.stubGlobal("FileSystemFileHandle", Handle);
    },
  };
}

test.each(["remote note", "upload"] as const)(
  "caches the %s when OPFS handles can read but cannot write",
  async (operation) => {
    const { files, storage } = readableOpfs();
    vi.stubGlobal("navigator", {
      onLine: operation === "remote note",
      storage,
    });
    const database = await openSlateDatabase("slate");
    const vault = await createLocalVault(database);
    const text = "# cached";
    const remote = {
      readFile: async () => ({
        kind: "text",
        content: text,
        revision: "v1",
        size: text.length,
        textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
      }),
      uploadFiles: async () => {
        throw new TypeError("offline");
      },
    } as unknown as BrowserApi;
    const engine = new SyncEngine({
      database,
      vault,
      transport: new BrowserSyncTransport(remote),
    });
    const api = createOfflineApi(
      remote,
      database,
      vault,
      engine,
      new DraftQueue({ database }),
    );
    try {
      const path = operation === "remote note" ? "cache.md" : "chosen.bin";
      const payload =
        operation === "remote note"
          ? new TextEncoder().encode(text)
          : new Uint8Array([255, 18, 11]);
      if (operation === "remote note")
        expect((await api.readFile(path)).content).toBe(text);
      else
        await api.uploadFiles?.({
          actor: "user",
          client: "web",
          operationId: "picked",
          parentPath: "",
          files: [new File([payload], path)],
        });
      expect(await vault.read(path)).toEqual(payload);
      expect(await database.count("fileContents")).toBe(1);
      expect(files.has(path)).toBe(false);
    } finally {
      await engine.stop();
      await vault.close();
      database.close();
      vi.unstubAllGlobals();
    }
  },
);

test("reads a committed replacement after interrupted OPFS cleanup, then removes obsolete bytes and resumes OPFS writes", async () => {
  const path = "cache.md";
  const { files, root, storage, allowWrites } = readableOpfs({
    [path]: "old",
    "kept.md": "untouched",
    "deleted.md": "removed",
  });
  vi.stubGlobal("navigator", { storage });
  const db = await openSlateDatabase("slate");
  const encoder = new TextEncoder();
  let vault = await createLocalVault(db);
  const server = {
    readFile: async () => ({
      kind: "text",
      content: "new",
      revision: "updated",
      size: 3,
      textFormat: { encoding: "utf-8", bom: false, newline: "lf" },
    }),
  } as unknown as BrowserApi;
  const engine = new SyncEngine({
    database: db,
    vault,
    transport: new BrowserSyncTransport(server),
  });
  const api = createOfflineApi(
    server,
    db,
    vault,
    engine,
    new DraftQueue({ database: db }),
  );
  try {
    await db.put("replica", {
      path,
      kind: "text",
      entryType: "file",
      revision: "previous",
      size: 3,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
    });
    expect(await vault.read(path)).toEqual(encoder.encode("old"));
    await vault.remove("deleted.md");
    expect(files.has("deleted.md")).toBe(false);
    const interrupted = vi
      .spyOn(root, "removeEntry")
      .mockRejectedValue(new DOMException("interrupted", "AbortError"));
    expect(await api.readFile(path)).toMatchObject({
      content: "new",
      revision: "updated",
    });
    expect((await db.get("replica", path))?.revision).toBe("updated");
    expect(await files.get(path)?.text()).toBe("old");
    await vault.close();
    vault = await createLocalVault(db);
    expect(await vault.read(path)).toEqual(encoder.encode("new"));
    const response = await dispatchContent(
      new Request("http://slate.test/api/v1/content?path=cache.md"),
      { navigator: { storage } },
    );
    expect(await response?.text()).toBe("new");
    await expect(vault.remove(path)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(await vault.read(path)).toEqual(encoder.encode("new"));
    await vault.close();
    interrupted.mockRestore();
    allowWrites();
    vault = await createLocalVault(db);
    expect(files.has(path)).toBe(false);
    expect(await vault.read(path)).toEqual(encoder.encode("new"));
    expect(await vault.read("kept.md")).toEqual(encoder.encode("untouched"));
    expect(await vault.read("deleted.md")).toBeUndefined();
    expect((await db.get("localFiles", path))?.replacesOpfs).toBeUndefined();
    await vault.write(path, encoder.encode("on OPFS"));
    expect(await files.get(path)?.text()).toBe("on OPFS");
    expect(await db.get("localFiles", path)).toBeUndefined();
    expect(await db.count("fileContents")).toBe(0);
    await vault.remove(path);
    expect(await vault.read(path)).toBeUndefined();
  } finally {
    await engine.stop();
    await vault.close();
    db.close();
    vi.unstubAllGlobals();
  }
});

test.each([
  "local upload",
  "slow ownership",
  "unreadable ownership",
  "removed while waiting",
  "missing original",
  "upload conflict",
  "moved upload",
  "edited upload",
  "confirmed path",
  "server-assigned name",
] as const)(
  "selects the original with a different tab holding the file mutation lock (%s)",
  async (source) => {
    const path = "same.bin";
    const db = await openSlateDatabase("slate");
    const held = Promise.withResolvers<void>();
    const mutationWait = Promise.withResolvers<void>();
    const identifying = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    try {
      const originalPath = source === "moved upload" ? "before.bin" : path;
      const upload = await putPendingOperation(db, {
        path: originalPath,
        deviceWriteOrder: 1,
        operationId: "new",
        content: "",
        baseRevision: "local",
        createdAt: 1,
        upload: {
          actor: "user",
          client: "web",
          mediaType: "application/octet-stream",
          content: new Uint8Array([97]),
          ...(source === "server-assigned name"
            ? { request: { kind: "upload" as const, path } }
            : {}),
        },
      });
      const replica = {
        path,
        kind: source === "edited upload" ? "text" : "binary",
        entryType: "file",
        revision: "local",
        size: 1,
        synced:
          source === "confirmed path" || source === "removed while waiting",
        onlineOnly: false,
        lastAccessed: 1,
        uploadOperationId: upload.operationId,
      } as const;
      await db.put("replica", replica);
      if (source === "removed while waiting" || source === "confirmed path")
        await db.delete("pendingOperations", upload.operationId);
      if (source === "edited upload")
        await putPendingOperation(db, {
          operationId: "edit",
          path,
          content: "edited",
          deviceWriteOrder: 2,
          baseRevision: "local",
          createdAt: 2,
        });
      if (source === "moved upload") {
        await putMoveIntent(db, {
          operationId: "move",
          actor: "user",
          client: "web",
          sourcePath: originalPath,
          destinationPath: path,
          status: "queued",
          deviceWriteOrder: 2,
          createdAt: 2,
          mappings: [],
          offline: {
            applied: true,
            autoUpdateLinks: true,
            referenceRevisions: {},
            previewFiles: [],
            entries: [
              {
                replica: { ...replica, path: originalPath },
                destinationPath: path,
                content: new TextEncoder().encode("moved"),
              },
            ],
          },
        });
      }
      if (source === "upload conflict") {
        await putConflict(db, {
          operationId: upload.operationId,
          path,
          localValue: "",
          serverValue: "",
          baseRevision: "local",
          serverRevision: "server",
          createdAt: 1,
          upload: {
            actor: "user",
            client: "web",
            content: new TextEncoder().encode("conflict"),
            mediaType: "application/octet-stream",
          },
        });
        await db.delete("pendingOperations", upload.operationId);
      }
      if (source === "missing original" && upload.upload)
        await db.delete("fileContents", upload.upload.content.byteSnapshotId);
      vi.stubGlobal("document", { baseURI: "http://slate.test/" });
      vi.stubGlobal("location", new URL("http://slate.test/"));
      vi.stubGlobal("fetch", async () =>
        source === "removed while waiting"
          ? new Response(null, { status: 503 })
          : new Response("b"),
      );
      if (source === "slow ownership" || source === "unreadable ownership") {
        const list = indexedDB.databases.bind(indexedDB);
        vi.spyOn(indexedDB, "databases").mockImplementation(async () => {
          identifying.resolve();
          if (source === "unreadable ownership")
            throw new Error("database unavailable");
          await checked.promise;
          return list();
        });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      }
      vi.stubGlobal("navigator", {
        locks: {
          request: async (
            name: string,
            ...rest: Array<() => Promise<unknown>>
          ) => {
            if (name === "slate-browser-mutation") {
              mutationWait.resolve();
              await held.promise;
            }
            return rest.at(-1)?.();
          },
        },
      });
      const downloading = readDownloadBlob(path);
      if (source === "slow ownership") {
        await identifying.promise;
        const completed = vi.fn();
        void downloading.then(completed, completed);
        await vi.advanceTimersByTimeAsync(1650);
        expect(completed).not.toHaveBeenCalled();
        checked.resolve();
      }
      if (source === "removed while waiting") {
        await mutationWait.promise;
        await db.delete("replica", path);
        held.resolve();
      }
      if (
        source === "missing original" ||
        source === "unreadable ownership" ||
        source === "removed while waiting"
      ) {
        await expect(downloading).rejects.toThrow();
      } else {
        expect(await (await downloading).text()).toBe(
          {
            "local upload": "a",
            "slow ownership": "a",
            "moved upload": "moved",
            "edited upload": "edited",
            "upload conflict": "conflict",
            "confirmed path": "b",
            "server-assigned name": "b",
          }[source],
        );
      }
    } finally {
      held.resolve();
      checked.resolve();
      vi.useRealTimers();
      vi.restoreAllMocks();
      db.close();
      vi.unstubAllGlobals();
    }
  },
);
