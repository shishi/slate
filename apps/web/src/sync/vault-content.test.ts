// @vitest-environment node

import "fake-indexeddb/auto";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { afterEach, expect, test } from "vitest";
import { encodeEditableText } from "../../../../shared/text-codec";
import { deleteSlateDatabase, openSlateDatabase } from "../storage/database";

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
      await database.put("moveIntents", {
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
    runInNewContext(
      await readFile(
        new URL("../../public/vault-content.js", import.meta.url),
        "utf8",
      ),
      {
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
      },
    );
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
  runInNewContext(
    await readFile(
      new URL("../../public/vault-content.js", import.meta.url),
      "utf8",
    ),
    {
      self: {
        location: { origin: "http://slate.test" },
        addEventListener: (type: string, listener: typeof handleInstall) => {
          if (type === "install") handleInstall = listener;
        },
      },
    },
  );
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
