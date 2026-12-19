// @vitest-environment jsdom

import "fake-indexeddb/auto";
import { Blob as NativeBlob } from "node:buffer";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { putPendingOperation } from "../../storage/byte-snapshots";
import "../../test/setup";
import { deleteSlateDatabase, openSlateDatabase } from "../../storage/database";
import { downloadFile, FileInfoViewer, MediaViewer } from "./media-viewer";

describe("MediaViewer", () => {
  test.each([
    ["audio", "音声ビューアー", "audio"],
    ["video", "動画ビューアー", "video"],
  ] as const)(
    "renders %s with native controls and download",
    (kind, label, tag) => {
      const contentUrl = `/api/v1/content?path=media%2Fsample.${kind}`;
      const { container, rerender } = render(
        <MediaViewer
          contentUrl={contentUrl}
          kind={kind}
          path={`media/sample.${kind}`}
        />,
      );

      expect(screen.getByRole("region", { name: label })).toBeVisible();
      const media = container.querySelector(tag);
      expect(media).toHaveAttribute("controls");
      expect(media).toHaveAttribute("preload", "metadata");
      expect(media).toHaveAttribute("src", contentUrl);
      if (!media) throw new Error("media_element_missing");
      fireEvent.error(media);
      expect(screen.getByRole("alert")).toBeVisible();
      expect(
        screen.getByRole("link", { name: "ダウンロード" }),
      ).toHaveAttribute("href", contentUrl);
      rerender(
        <MediaViewer
          contentUrl="/api/v1/content?path=other"
          kind={kind}
          path="other"
        />,
      );
      rerender(
        <MediaViewer
          contentUrl={contentUrl}
          kind={kind}
          path={`media/sample.${kind}`}
        />,
      );
      fireEvent.loadedData(media);
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );
});

describe("FileInfoViewer", () => {
  test("shows binary metadata in the device time zone and offers a download", () => {
    vi.stubEnv("TZ", "America/New_York");
    const contentUrl = "/api/v1/content?path=archive.bin";
    render(
      <FileInfoViewer
        contentUrl={contentUrl}
        mediaType="application/octet-stream"
        path="archive.bin"
        size={2048}
        updatedAt="2026-08-31T00:00:00.000Z"
      />,
    );

    expect(screen.getByRole("region", { name: "ファイル情報" })).toBeVisible();
    expect(screen.getByText("archive.bin")).toBeVisible();
    expect(screen.getByText("application/octet-stream")).toBeVisible();
    expect(screen.getByText("2,048 バイト (2 KiB)")).toBeVisible();
    expect(screen.getByText("2026/08/30 20:00:00")).toBeVisible();
    expect(screen.getByRole("link", { name: "ダウンロード" })).toHaveAttribute(
      "href",
      contentUrl,
    );
    vi.unstubAllEnvs();
  });
});

test.each([
  "pending upload",
  "confirmed cache",
  "external server edit",
] as const)("downloads the original with %s", async (source) => {
  vi.stubGlobal("Blob", NativeBlob);
  const path = "folder/stored file.bin";
  const db = await openSlateDatabase("slate");
  await db.put("replica", {
    path,
    kind: "binary",
    entryType: "file",
    revision: "local",
    size: 4,
    synced: source !== "pending upload",
    onlineOnly: false,
    lastAccessed: 1,
  });
  if (source === "pending upload") {
    await putPendingOperation(db, {
      path,
      operationId: "new",
      createdAt: 1,
      content: "",
      baseRevision: "local",
      upload: {
        actor: "user",
        client: "web",
        content: new TextEncoder().encode("test"),
        mediaType: "application/octet-stream",
      },
    });
  }
  db.close();
  const original = new Blob(["disk"]);
  const getFile = vi.fn(async () => original);
  vi.stubGlobal("navigator", {
    storage: {
      getDirectory: async () => ({
        getDirectoryHandle: async () => ({
          getFileHandle: async () => ({ getFile }),
        }),
      }),
    },
  });
  const server = Promise.withResolvers<Response>();
  const fetched = vi.spyOn(globalThis, "fetch").mockReturnValue(server.promise);
  const reread = vi.spyOn(Response.prototype, "blob");
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  let selected: Blob | undefined;
  URL.createObjectURL = (blob) => {
    selected = blob as Blob;
    return "blob:captured";
  };
  URL.revokeObjectURL = () => {};
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => {});
  try {
    const downloading =
      source === "pending upload"
        ? downloadFile(path)
        : downloadFile(
            path,
            undefined,
            `/api/v1/content?path=${encodeURIComponent(path)}`,
          );
    if (source !== "pending upload") {
      await vi.waitFor(() => expect(getFile).toHaveBeenCalledOnce());
      expect(click).not.toHaveBeenCalled();
    }
    if (source === "pending upload") {
      await vi.waitFor(() => expect(click).toHaveBeenCalledOnce());
    }
    const externalEdit = source === "external server edit";
    server.resolve(
      externalEdit
        ? new Response("external")
        : new Response(null, { status: 503 }),
    );
    await downloading;
    expect(await selected?.text()).toBe(
      externalEdit ? "external" : source === "pending upload" ? "test" : "disk",
    );
    expect(click).toHaveBeenCalledOnce();
    expect(reread).toHaveBeenCalledTimes(externalEdit ? 1 : 0);
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    click.mockRestore();
    reread.mockRestore();
    fetched.mockRestore();
    vi.unstubAllGlobals();
    await deleteSlateDatabase("slate");
  }
});

test.each([
  "/api/v1/trash/content?path=archive/item.bin",
  "/api/v1/revisions/content?path=item.bin&revision=earlier",
  "/api/v1/content?path=item.bin&revision=earlier",
  "/api/v1/content?path=another.bin",
  "https://elsewhere.invalid/api/v1/content?path=item.bin",
  "blob:https://slate.invalid/reference",
])("downloads the explicit source %s", async (url) => {
  const fetchFile = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 404 }));
  try {
    await expect(downloadFile("item.bin", undefined, url)).rejects.toThrow();
    expect(fetchFile).toHaveBeenCalledExactlyOnceWith(url);
  } finally {
    fetchFile.mockRestore();
  }
});
