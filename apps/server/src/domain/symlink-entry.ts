import { createHash } from "node:crypto";
import { lstat, readlink } from "node:fs/promises";
import { VaultError } from "./errors";

export async function readSymlinkEntry(path: string) {
  const before = await lstat(path);
  if (!before.isSymbolicLink()) throw new VaultError("symlink_unsupported");
  const target = await readlink(path, { encoding: "buffer" });
  const after = await lstat(path);
  if (
    !after.isSymbolicLink() ||
    before.dev !== after.dev ||
    before.ino !== after.ino
  )
    throw new VaultError("symlink_unsupported");
  // Include the entry kind so a link cannot share a revision with ordinary text.
  const bytes = Buffer.concat([Buffer.from("symlink\0"), target]);
  const linkTarget = target.toString("utf8");
  return {
    targetBytes: target,
    dev: after.dev,
    ino: after.ino,
    linkTarget,
    ...(!Buffer.from(linkTarget).equals(target)
      ? { linkTargetBase64: target.toString("base64") }
      : {}),
    revision: createHash("sha256").update(bytes).digest("hex"),
    size: after.size,
    updatedAt: after.mtime.toISOString(),
  };
}
