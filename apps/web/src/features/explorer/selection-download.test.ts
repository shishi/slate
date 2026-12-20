// @vitest-environment node

import { BlobReader, Uint8ArrayWriter, ZipReader } from "@zip.js/zip.js";
import { afterEach, expect, test, vi } from "vitest";
import { reportTiming } from "../../../../../shared/test-timing";
import type { VaultEntry } from "../../api/generated";
import { downloadFile } from "../viewers/media-viewer";
import { downloadSelection } from "./selection-download";

vi.mock("../viewers/media-viewer", () => ({ downloadFile: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test("downloads mixed selections as one ZIP preserving paths, empty directories, bytes and symlinks without following them", async () => {
  const entries: VaultEntry[] = [
    { path: "notes", type: "directory", hidden: false },
    { path: "notes/empty", type: "directory", hidden: false },
    { path: "notes/day.md", type: "file", hidden: false },
    { path: "notes/image.bin", type: "file", hidden: false },
    { path: "day.md", type: "file", hidden: false },
    {
      path: "notes/link",
      type: "symlink",
      hidden: false,
      linkTarget: "../outside",
      linkTargetBase64: "Li4vb3V0c2lkZQ==",
    },
    { path: "unselected.md", type: "file", hidden: false },
  ];
  const fetchContent = vi.fn(async (url: string) => {
    const path = new URL(url, "https://slate.test").searchParams.get("path");
    return new Response(
      path === "notes/image.bin" ? new Uint8Array([0, 255, 128]) : path,
    );
  });
  vi.stubGlobal("fetch", fetchContent);

  await downloadSelection(["notes", "notes/day.md", "day.md"], entries);

  expect(downloadFile).toHaveBeenCalledTimes(1);
  const [filename, bytes] = vi.mocked(downloadFile).mock.calls[0] ?? [];
  expect(filename).toBe("slate-selection.zip");
  const reader = new ZipReader(new BlobReader(bytes as Blob));
  const files = await reader.getEntries();
  expect(files.map((file) => file.filename).sort()).toEqual([
    "day.md",
    "notes/",
    "notes/day.md",
    "notes/empty/",
    "notes/image.bin",
    "notes/link",
  ]);
  const contents = new Map<string, Uint8Array>();
  for (const file of files) {
    if (!file.directory)
      contents.set(file.filename, await file.getData(new Uint8ArrayWriter()));
  }
  expect(new TextDecoder().decode(contents.get("notes/day.md"))).toBe(
    "notes/day.md",
  );
  expect(new TextDecoder().decode(contents.get("day.md"))).toBe("day.md");
  expect(contents.get("notes/image.bin")).toEqual(
    new Uint8Array([0, 255, 128]),
  );
  expect(
    files.find((file) => file.filename === "notes/empty/")?.directory,
  ).toBe(true);
  expect(new TextDecoder().decode(contents.get("notes/link"))).toBe(
    "../outside",
  );
  expect(files.find((file) => file.filename === "notes/link")?.unixMode).toBe(
    0o120777,
  );
  await reader.close();
  expect(fetchContent.mock.calls.map(([url]) => url)).toEqual([
    "/api/v1/content?path=notes%2Fday.md",
    "/api/v1/content?path=notes%2Fimage.bin",
    "/api/v1/content?path=day.md",
  ]);
});

test("does not save a partial ZIP when selected content is unavailable", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(null, { status: 503 })),
  );

  await expect(
    downloadSelection(
      ["notes.md"],
      [{ path: "notes.md", type: "file", hidden: false }],
    ),
  ).rejects.toThrow("download_failed");
  expect(downloadFile).not.toHaveBeenCalled();
});

test("downloads 336 files despite content request latency and preserves every original", async () => {
  const entries: VaultEntry[] = [
    { path: "assets", type: "directory", hidden: false },
    ...Array.from({ length: 336 }, (_, index) => ({
      path: `assets/${index}.bin`,
      type: "file" as const,
      hidden: false,
    })),
  ];
  let active = 0;
  let peak = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    const path = new URL(url, "https://slate.test").searchParams.get("path");
    const index = Number(path?.match(/\/(\d+)\.bin$/)?.[1]);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 8));
    active--;
    return new Response(new Uint8Array([index % 251, 0, 255, 128]));
  });

  const started = performance.now();
  await downloadSelection(["assets"], entries);
  expect(peak).toBeGreaterThan(1);
  reportTiming("download selection", performance.now() - started, 2_000);

  const [filename, archive] = vi.mocked(downloadFile).mock.calls[0] ?? [];
  expect(filename).toBe("slate-selection.zip");
  const reader = new ZipReader(new BlobReader(archive as Blob));
  const files = (await reader.getEntries()).filter((file) => !file.directory);
  expect(files).toHaveLength(336);
  for (const [index, file] of files.entries()) {
    expect(file.filename).toBe(`assets/${index}.bin`);
    expect(await file.getData(new Uint8ArrayWriter())).toEqual(
      new Uint8Array([index % 251, 0, 255, 128]),
    );
  }
  await reader.close();
}, 15_000);
