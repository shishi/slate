import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertWriteRootsSeparated,
  resolveExistingVaultPath,
  resolveWriteSafePath,
  validateVaultPath,
} from "../src/domain/path-policy";

describe("Vault path policy", () => {
  test("accepts a POSIX Vault-relative path", () => {
    expect(validateVaultPath("notes/day.md")).toBe("notes/day.md");
  });

  test("rejects traversal and Windows separators", () => {
    for (const path of ["", "../secret", "/absolute", "nul\0path"]) {
      expect(() => validateVaultPath(path)).toThrow("invalid_vault_path");
    }
    expect(() => validateVaultPath("dir\\note.md")).toThrow(
      "invalid_vault_path",
    );
  });

  test("rejects a symlink in an existing Vault path", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "slate-path-policy-"));
    const root = join(sandbox, "vault");
    const outside = join(sandbox, "outside");
    await mkdir(root);
    await mkdir(join(root, ".obsidian"));
    await writeFile(join(root, "note.md"), "note");
    await mkdir(outside);
    await writeFile(join(outside, "secret.md"), "secret");
    await symlink(outside, join(root, "escape"));

    try {
      await expect(
        resolveExistingVaultPath(root, "escape/secret.md"),
      ).rejects.toThrow("symlink_unsupported");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("rejects a direct target symlink", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "slate-path-target-"));
    const root = join(sandbox, "vault");
    const outside = join(sandbox, "outside.md");
    await mkdir(root);
    await writeFile(outside, "outside");
    await symlink(outside, join(root, "link.md"));
    try {
      await expect(resolveExistingVaultPath(root, "link.md")).rejects.toThrow(
        "symlink_unsupported",
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("resolves a missing write target only through non-symlink ancestors", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "slate-path-write-"));
    const root = join(sandbox, "vault");
    const outside = join(sandbox, "outside");
    await mkdir(join(root, "notes"), { recursive: true });
    await mkdir(outside);
    await symlink(outside, join(root, "escape"), "dir");
    try {
      expect(await resolveWriteSafePath(root, "notes/new.md")).toBe(
        join(root, "notes", "new.md"),
      );
      await expect(resolveWriteSafePath(root, "escape/new.md")).rejects.toThrow(
        "symlink_unsupported",
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("rejects a state-root symlink chain into the Vault", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "slate-root-policy-"));
    const vaultRoot = join(sandbox, "vault");
    const stateAlias = join(sandbox, "state-alias");
    await mkdir(vaultRoot);
    await symlink(vaultRoot, stateAlias, "dir");
    const stateRoot = join(stateAlias, "state");
    try {
      await expect(
        assertWriteRootsSeparated(vaultRoot, stateRoot),
      ).rejects.toThrow("symlink_unsupported");
      expect(await Bun.file(join(vaultRoot, "state")).exists()).toBe(false);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
