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

test.each([
  { path: "cached.html", encoding: "utf-8", bom: false },
  { path: "cached.md", encoding: "utf-8", bom: true },
  { path: "cached.html", encoding: "utf-16le", bom: true },
  { path: "cached.txt", encoding: "utf-16be", bom: true },
] as const)(
  "downloads cached $path in $encoding (BOM $bom) while the server is stopped",
  async ({ path, encoding, bom }) => {
    const content = "<p>保存済み本文</p>\r\n";
    const format = { encoding, bom, newline: "crlf" as const };
    const original = encodeEditableText(content, format);
    const database = await openSlateDatabase("slate");
    await database.put("replica", {
      path,
      kind: path.endsWith("html") ? "html" : "text",
      entryType: "file",
      revision: "saved",
      size: original.length,
      synced: true,
      onlineOnly: false,
      lastAccessed: 1,
      textFormat: format,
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
                  new Blob([new TextEncoder().encode(content)]),
              }),
            }),
          },
        },
        fetch: async () => {
          throw new TypeError("server stopped");
        },
        self: {
          location: { origin: "http://slate.test" },
          addEventListener: (_type: string, listener: typeof handleFetch) => {
            handleFetch = listener;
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
