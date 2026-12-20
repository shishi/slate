import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { VaultReader } from "../src/vault/vault-reader";
import { openDescriptorCount } from "./descriptors";

test("lists symlink entries and reads their own targets without following or downloading them", async () => {
  await withVault(async (root) => {
    for (const [path, target] of [
      ["alias.md", "Alpha/note.md"],
      ["alias-dir", "Alpha"],
      ["dangling.md", "../missing.md"],
    ]) {
      await symlink(target, join(root, path));
      const reader = new VaultReader(root);
      expect(
        (await reader.listTree()).find((entry) => entry.path === path),
      ).toMatchObject({ type: "symlink", linkTarget: target });
      const file = await reader.read(path);
      expect(file).toMatchObject({ kind: "symlink", linkTarget: target });
      expect("content" in file).toBe(false);
      await expect(reader.readRaw(path)).rejects.toMatchObject({
        code: "symlink_unsupported",
      });
    }
    const reader = new VaultReader(root);
    expect(
      (await reader.listTree()).some((entry) =>
        entry.path.startsWith("alias-dir/"),
      ),
    ).toBe(false);
    await expect(reader.read("alias-dir/note.md")).rejects.toMatchObject({
      code: "symlink_unsupported",
    });
  });
});

async function withVault(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "slate-reader-"));
  try {
    await mkdir(join(root, ".git"));
    await mkdir(join(root, ".obsidian"));
    await mkdir(join(root, "Alpha"));
    await writeFile(join(root, ".git", "config"), "excluded");
    await writeFile(join(root, ".obsidian", "app.json"), "{}");
    await writeFile(join(root, "Alpha", "note.md"), "hello\n");
    await writeFile(join(root, "zeta.txt"), "zeta");
    await writeFile(join(root, "binary.bin"), new Uint8Array([0, 255, 1, 2]));
    await writeFile(join(root, "empty.bin"), new Uint8Array());
    await writeFile(join(root, "large.txt"), new Uint8Array(11 * 1024 * 1024));
    await writeFile(
      join(root, "too-large.txt"),
      new Uint8Array(51 * 1024 * 1024),
    );
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("VaultReader", () => {
  test.each(["read", "readRaw"] as const)(
    "%s rejects an external rewrite during its read",
    async (method) => {
      await withVault(async (root) => {
        const path = join(root, "zeta.txt");
        const handle = await open(path);
        const prototype = Object.getPrototypeOf(handle);
        await handle.close();
        const originalRead = prototype.read;
        for (const replacement of ["NEW!", "LONGER CONTENT", "X"]) {
          await writeFile(path, "OLD!");
          let changed = false;
          const read = spyOn(prototype, "read").mockImplementation(
            async function (this: typeof handle, ...args: unknown[]) {
              const result = await originalRead.apply(this, args);
              if (!changed) {
                changed = true;
                await writeFile(path, replacement);
              }
              return result;
            },
          );
          try {
            await expect(
              new VaultReader(root)[method]("zeta.txt"),
            ).rejects.toThrow("file_changed_during_read");
            expect(changed).toBe(true);
          } finally {
            read.mockRestore();
          }
        }
      });
    },
  );

  test("reads search text and unavailable metadata without revisions", async () => {
    await withVault(async (root) => {
      const reader = new VaultReader(root);
      for (const path of ["Alpha/note.md", "binary.bin", "too-large.txt"]) {
        const { revision: _revision, ...expected } = await reader.read(path);
        expect(await reader.readForSearch(path)).toEqual(expected);
      }
      await symlink("/etc/passwd", join(root, "outside"));
      await expect(reader.readForSearch("outside/file")).rejects.toMatchObject({
        code: "symlink_unsupported",
      });
    });
  });

  test("lists a deterministic tree while marking .git and .obsidian as hidden", async () => {
    await withVault(async (root) => {
      await writeFile(join(root, ".__smb0006"), "pending deletion");
      await writeFile(join(root, "Alpha", ".__smb00AF"), "pending deletion");
      await writeFile(join(root, ".__smb0006.md"), "ordinary note");
      const entries = await new VaultReader(root).listTree();

      expect(entries.map((entry) => entry.path)).toEqual([
        ".git",
        ".obsidian",
        "Alpha",
        ".git/config",
        ".obsidian/app.json",
        "Alpha/note.md",
        ".__smb0006.md",
        "binary.bin",
        "empty.bin",
        "large.txt",
        "too-large.txt",
        "zeta.txt",
      ]);
      expect(entries.find((entry) => entry.path === ".obsidian")).toMatchObject(
        {
          type: "directory",
          hidden: true,
        },
      );
      expect(entries.find((entry) => entry.path === "zeta.txt")).toMatchObject({
        updatedAt: (await lstat(join(root, "zeta.txt"))).mtime.toISOString(),
      });
      expect(entries.some((entry) => entry.path.startsWith(".git"))).toBe(true);
    });
  });

  test("returns editable text metadata and enforces file-size limits", async () => {
    await withVault(async (root) => {
      const reader = new VaultReader(root);
      const note = await reader.read("Alpha/note.md");
      const large = await reader.read("large.txt");
      const tooLarge = await reader.read("too-large.txt");

      expect(note).toMatchObject({
        kind: "text",
        content: "hello\n",
        revision: createHash("sha256").update("hello\n").digest("hex"),
      });
      expect(large).toMatchObject({ kind: "text", warning: "large_file" });
      expect(tooLarge).toMatchObject({
        kind: "binary",
        reason: "file_too_large",
      });
      const source = "export const message: string = 'hello';\n";
      for (const extension of ["ts", "mts", "cts", "tsx"]) {
        const path = `source.${extension}`;
        await writeFile(join(root, path), source);
        expect(await reader.read(path)).toMatchObject({
          kind: "text",
          content: source,
          editable: true,
        });
      }
      const configured = new VaultReader(root, () => ({
        textWarningMiB: 20,
        textMaxMiB: 60,
      }));
      const configuredLarge = await configured.read("large.txt");
      expect({
        kind: configuredLarge.kind,
        warning:
          configuredLarge.kind === "text" ? configuredLarge.warning : undefined,
      }).toEqual({ kind: "text", warning: undefined });
      const configuredTooLarge = await configured.read("too-large.txt");
      expect({
        kind: configuredTooLarge.kind,
        warning:
          configuredTooLarge.kind === "text"
            ? configuredTooLarge.warning
            : undefined,
      }).toEqual({ kind: "text", warning: "large_file" });
    });
  });

  test("keeps a PDF binary even when all of its bytes are valid UTF-8", async () => {
    await withVault(async (root) => {
      await writeFile(join(root, "document.pdf"), "%PDF-1.4\n%%EOF\n");

      expect(await new VaultReader(root).read("document.pdf")).toMatchObject({
        kind: "binary",
        mediaType: "application/pdf",
      });
    });
  });

  test("keeps an image binary even when all of its bytes are valid UTF-8", async () => {
    await withVault(async (root) => {
      await writeFile(join(root, "image.png"), "valid UTF-8 bytes");

      expect(await new VaultReader(root).read("image.png")).toMatchObject({
        kind: "binary",
        mediaType: "image/png",
      });
    });
  });

  test("keeps browser media binary and serves each declared media type", async () => {
    await withVault(async (root) => {
      const fixtures = [
        ["diagram.svg", "image/svg+xml"],
        ["animation.gif", "image/gif"],
        ["photo.webp", "image/webp"],
        ["photo.avif", "image/avif"],
        ["photo.heic", "image/heic"],
        ["photo.heif", "image/heif"],
        ["scan.tiff", "image/tiff"],
        ["clip.mkv", "video/x-matroska"],
        ["clip.avi", "video/x-msvideo"],
        ["bitmap.bmp", "image/bmp"],
        ["favicon.ico", "image/vnd.microsoft.icon"],
        ["recording.mp3", "audio/mpeg"],
        ["recording.m4a", "audio/mp4"],
        ["recording.aac", "audio/aac"],
        ["recording.wav", "audio/wav"],
        ["recording.ogg", "audio/ogg"],
        ["recording.oga", "audio/ogg"],
        ["recording.opus", "audio/ogg"],
        ["recording.flac", "audio/x-flac"],
        ["clip.mp4", "video/mp4"],
        ["clip.m4v", "video/x-m4v"],
        ["clip.webm", "video/webm"],
        ["clip.ogv", "video/ogg"],
        ["clip.mov", "video/quicktime"],
      ] as const;
      for (const [path] of fixtures) {
        await writeFile(join(root, path), "valid UTF-8 media bytes");
      }

      const reader = new VaultReader(root);
      for (const [path, mediaType] of fixtures) {
        expect(await reader.read(path)).toMatchObject({
          kind: "binary",
          mediaType,
        });
      }

      const app = createApp({
        host: "127.0.0.1",
        port: 8787,
        vaultRoot: root,
        stateRoot: root,
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      });
      for (const [path, mediaType] of fixtures) {
        const response = await app.request(
          `/api/v1/content?path=${encodeURIComponent(path)}`,
        );
        try {
          expect(response.headers.get("content-type")).toBe(mediaType);
          if (mediaType === "image/svg+xml") {
            expect(response.headers.get("content-security-policy")).toBe(
              "sandbox; default-src 'none'",
            );
            const ranged = await app.request(
              `/api/v1/content?path=${encodeURIComponent(path)}`,
              { headers: { Range: "bytes=0-0" } },
            );
            try {
              expect(ranged.status).toBe(206);
              expect(ranged.headers.get("content-security-policy")).toBe(
                "sandbox; default-src 'none'",
              );
            } finally {
              await ranged.body?.cancel();
            }
          }
        } finally {
          await response.body?.cancel();
        }
      }
    });
  });

  test("serves exactly one valid binary byte range", async () => {
    await withVault(async (root) => {
      const app = createApp({
        host: "127.0.0.1",
        port: 8787,
        vaultRoot: root,
        stateRoot: root,
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      });
      const ranged = await app.request("/api/v1/content?path=binary.bin", {
        headers: { Range: "bytes=1-2" },
      });
      const invalid = await app.request("/api/v1/content?path=binary.bin", {
        headers: { Range: "bytes=8-9" },
      });
      const empty = await app.request("/api/v1/content?path=empty.bin", {
        headers: { Range: "bytes=-1" },
      });
      const multiple = await app.request("/api/v1/content?path=binary.bin", {
        headers: { Range: "bytes=0-1,2-3" },
      });
      const full = await app.request("/api/v1/content?path=binary.bin");
      const suffix = await app.request("/api/v1/content?path=binary.bin", {
        headers: { Range: "bytes=-2" },
      });
      const openEnded = await app.request("/api/v1/content?path=binary.bin", {
        headers: { Range: "bytes=2-" },
      });

      expect(ranged.status).toBe(206);
      expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(
        new Uint8Array([255, 1]),
      );
      expect(ranged.headers.get("content-range")).toBe("bytes 1-2/4");
      expect(invalid.status).toBe(416);
      expect(empty.status).toBe(416);
      expect(multiple.status).toBe(416);
      expect(full.headers.get("etag")).toBe(
        `"${createHash("sha256")
          .update(new Uint8Array([0, 255, 1, 2]))
          .digest("hex")}"`,
      );
      expect(full.headers.get("content-type")).toBe("application/octet-stream");
      expect(new Uint8Array(await full.arrayBuffer())).toEqual(
        new Uint8Array([0, 255, 1, 2]),
      );
      for (const response of [suffix, openEnded]) {
        expect(response.status).toBe(206);
        expect(response.headers.get("accept-ranges")).toBe("bytes");
        expect(response.headers.get("content-length")).toBe("2");
        expect(response.headers.get("content-range")).toBe("bytes 2-3/4");
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(
          new Uint8Array([1, 2]),
        );
      }
    });
  });

  test("keeps ETag, length, and streamed bytes on the inode opened for the response", async () => {
    await withVault(async (root) => {
      const target = join(root, "atomic.md");
      const replacement = join(root, "replacement.md");
      await writeFile(target, "AAAA");
      await writeFile(replacement, "BBBB");
      const app = createApp({
        host: "127.0.0.1",
        port: 8787,
        vaultRoot: root,
        stateRoot: root,
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      });

      const response = await app.request("/api/v1/content?path=atomic.md");
      await rename(replacement, target);

      expect(response.status).toBe(200);
      expect(response.headers.get("etag")).toBe(
        `"${createHash("sha256").update("AAAA").digest("hex")}"`,
      );
      expect(response.headers.get("content-length")).toBe("4");
      expect(await response.text()).toBe("AAAA");
    });
  });

  test("serves UTF-16 raw bytes without claiming UTF-8", async () => {
    await withVault(async (root) => {
      const utf16le = new Uint8Array([0xff, 0xfe, 0x41, 0x00]);
      const utf16be = new Uint8Array([0xfe, 0xff, 0x00, 0x41]);
      await writeFile(join(root, "little-endian.md"), utf16le);
      await writeFile(join(root, "big-endian.md"), utf16be);
      await writeFile(join(root, "image.png"), new Uint8Array([1]));
      await writeFile(join(root, "document.pdf"), new Uint8Array([2]));
      const app = createApp({
        host: "127.0.0.1",
        port: 8787,
        vaultRoot: root,
        stateRoot: root,
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      });

      const full = await app.request("/api/v1/content?path=little-endian.md");
      const ranged = await app.request("/api/v1/content?path=big-endian.md", {
        headers: { Range: "bytes=2-3" },
      });

      expect(full.headers.get("content-type")).toBe("application/octet-stream");
      expect(new Uint8Array(await full.arrayBuffer())).toEqual(utf16le);
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get("content-type")).toBe(
        "application/octet-stream",
      );
      expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(
        new Uint8Array([0x00, 0x41]),
      );
      for (const [path, mediaType] of [
        ["image.png", "image/png"],
        ["document.pdf", "application/pdf"],
      ]) {
        const response = await app.request(`/api/v1/content?path=${path}`);
        await response.arrayBuffer();
        expect(response.headers.get("content-type")).toBe(mediaType);
      }
    });
  });

  test.each([undefined, [0, 1] as [number, number]])(
    "rejects changed streamed content with range %j",
    async (range) => {
      await withVault(async (root) => {
        const content = await new VaultReader(root).openContent("zeta.txt");
        try {
          await writeFile(join(root, "zeta.txt"), "changed");
          await expect(
            new Response(content.stream(range)).arrayBuffer(),
          ).rejects.toThrow("file_changed_during_read");
        } finally {
          await content.close();
        }
      });
    },
  );

  test("closes a small file's descriptor when its stream is cancelled after the source finished reading", async () => {
    await withVault(async (root) => {
      const target = join(root, "binary.bin");
      if ((await openDescriptorCount(target)) === undefined) return;
      const content = await new VaultReader(root).openContent("binary.bin");
      const stream = content.stream();
      await Bun.sleep(50);

      await stream.cancel();

      expect(await openDescriptorCount(target)).toBe(0);
    });
  });

  test("closes opened content descriptors on cancellation, EOF, and invalid Range", async () => {
    await withVault(async (root) => {
      const target = join(root, "large.txt");
      if ((await openDescriptorCount(target)) === undefined) return;
      const content = await new VaultReader(root).openContent("large.txt");
      expect(await openDescriptorCount(target)).toBe(1);
      const stream = content.stream().getReader();
      expect((await stream.read()).done).toBe(false);

      await stream.cancel();
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if ((await openDescriptorCount(target)) === 0) break;
        await Bun.sleep(5);
      }

      expect(await openDescriptorCount(target)).toBe(0);

      const binaryTarget = join(root, "binary.bin");
      const complete = await new VaultReader(root).openContent("binary.bin");
      await new Response(complete.stream()).arrayBuffer();
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if ((await openDescriptorCount(binaryTarget)) === 0) break;
        await Bun.sleep(5);
      }
      expect(await openDescriptorCount(binaryTarget)).toBe(0);

      const app = createApp({
        host: "127.0.0.1",
        port: 8787,
        vaultRoot: root,
        stateRoot: root,
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      });
      expect(
        (
          await app.request("/api/v1/content?path=binary.bin", {
            headers: { Range: "bytes=99-100" },
          })
        ).status,
      ).toBe(416);
      expect(await openDescriptorCount(binaryTarget)).toBe(0);

      for (const range of [undefined, "bytes=1-2"]) {
        const headers = range ? { Range: range } : undefined;
        const get = await app.request("/api/v1/content?path=large.txt", {
          headers,
        });
        await get.body?.cancel();
        const head = await app.request("/api/v1/content?path=large.txt", {
          method: "HEAD",
          headers,
        });
        expect(head.status).toBe(get.status);
        expect(Object.fromEntries(head.headers)).toEqual(
          Object.fromEntries(get.headers),
        );
        expect(await head.arrayBuffer()).toHaveLength(0);
        expect(await openDescriptorCount(target)).toBe(0);
      }
    });
  });
});
