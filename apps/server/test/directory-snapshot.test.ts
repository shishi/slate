import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directoryTreeSnapshot } from "../src/change/atomic-file";

test("snapshots independent files without waiting for a blocked sibling and preserves traversal order", async () => {
  const root = await mkdtemp(join(tmpdir(), "slate-directory-snapshot-"));
  await mkdir(join(root, "nested"));
  await writeFile(join(root, "a.bin"), "first");
  await writeFile(join(root, "z.bin"), "last");
  await writeFile(join(root, "nested/child.bin"), "child");
  await symlink("a.bin", join(root, "link"));
  const handle = await open(join(root, "a.bin"), "r");
  const prototype = Object.getPrototypeOf(handle);
  const read = prototype.read;
  await handle.close();
  const release = Promise.withResolvers<void>();
  const readers = new Set<unknown>();
  const mock = spyOn(prototype, "read").mockImplementation(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    readers.add(this);
    if (readers.size > 1) release.resolve();
    await release.promise;
    return Reflect.apply(read, this, args);
  });
  const snapshot = directoryTreeSnapshot(root, true);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      snapshot,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "independent file reads stayed serialized beyond the 2-second file-operation budget",
              ),
            ),
          2_000,
        );
      }),
    ]);
    expect(result.entries.map(([path, kind]) => [path, kind])).toEqual([
      ["a.bin", "file"],
      ["link", "symlink"],
      ["nested", "directory"],
      ["nested/child.bin", "file"],
      ["z.bin", "file"],
    ]);
    const digest = (value: string) =>
      createHash("sha256").update(value).digest("hex");
    expect(result.entries.filter(([, kind]) => kind === "file")).toEqual([
      ["a.bin", "file", digest("first")],
      ["nested/child.bin", "file", digest("child")],
      ["z.bin", "file", digest("last")],
    ]);
    expect((await directoryTreeSnapshot(root, true)).revision).toBe(
      result.revision,
    );
    await writeFile(join(root, "z.bin"), "changed");
    expect((await directoryTreeSnapshot(root, true)).revision).not.toBe(
      result.revision,
    );
  } finally {
    clearTimeout(timer);
    release.resolve();
    await snapshot.catch(() => undefined);
    mock.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
