import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOutageMarkerPath, removeOutageMarker } from "./outage-marker";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { force: true, recursive: true });
  }
});

describe("E2E outage marker", () => {
  test("creates a distinct process-qualified path for every run", () => {
    const first = createOutageMarkerPath({
      processId: 123,
      randomUUID: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      temporaryDirectory: "/tmp",
    });
    const second = createOutageMarkerPath({
      processId: 123,
      randomUUID: () => "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      temporaryDirectory: "/tmp",
    });

    expect(first).toBe(
      "/tmp/slate-e2e-backend-outage-123-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    expect(second).toBe(
      "/tmp/slate-e2e-backend-outage-123-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    );
    expect(first).not.toBe(second);
  });

  test("removes only the exact marker owned by one run", async () => {
    const directory = await mkdtemp(join(tmpdir(), "slate-outage-marker-"));
    temporaryDirectories.push(directory);
    const first = join(directory, "first");
    const second = join(directory, "second");
    await writeFile(first, "first\n");
    await writeFile(second, "second\n");

    await removeOutageMarker(first);

    await expect(readFile(first, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(second, "utf8")).resolves.toBe("second\n");
  });

  test("ignores ENOENT and propagates every other cleanup error", async () => {
    await expect(
      removeOutageMarker("/tmp/missing", async () => {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }),
    ).resolves.toBeUndefined();
    await expect(
      removeOutageMarker("/tmp/denied", async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }),
    ).rejects.toMatchObject({ code: "EACCES" });
  });
});
