// @vitest-environment node

import { afterEach, describe, expect, test, vi } from "vitest";
import { browserApi } from "./client";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("browserApi", () => {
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
