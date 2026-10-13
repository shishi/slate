import { lstat, realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import { VaultError } from "./errors";

export function validateVaultPath(path: string): string {
  if (
    path.length === 0 ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.startsWith("/")
  ) {
    throw new VaultError("invalid_vault_path");
  }

  const segments = path.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    throw new VaultError("invalid_vault_path");
  }

  return path;
}

function isContained(root: string, candidate: string): boolean {
  const containment = relative(root, candidate);
  return (
    containment === "" ||
    (!isAbsolute(containment) &&
      containment !== ".." &&
      !containment.startsWith(`..${sep}`))
  );
}

async function canonicalizeWriteTarget(path: string): Promise<string> {
  const absolute = resolve(path);
  const unresolved: string[] = [];
  let existing = absolute;
  let existingStatus: Awaited<ReturnType<typeof lstat>>;

  while (true) {
    try {
      existingStatus = await lstat(existing);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      unresolved.unshift(basename(existing));
      existing = parent;
    }
  }

  if (existingStatus.isSymbolicLink()) {
    throw new VaultError("symlink_unsupported");
  }
  if (unresolved.length > 0 && !existingStatus.isDirectory()) {
    throw new VaultError("vault_path_not_found");
  }
  const canonical = await realpath(existing);
  // A canonical path identical to the absolute input has no symlink segments.
  // Keep the explicit walk when spelling/case differs across filesystems.
  if (canonical === existing) return resolve(canonical, ...unresolved);

  const parsed = parse(existing);
  let current = parsed.root;
  const segments = relative(parsed.root, existing).split(sep).filter(Boolean);
  for (const [index, segment] of segments.entries()) {
    current = resolve(current, segment);
    const status = await lstat(current);
    if (status.isSymbolicLink()) {
      throw new VaultError("symlink_unsupported");
    }
    if (index < segments.length - 1 && !status.isDirectory()) {
      throw new VaultError("vault_path_not_found");
    }
  }
  return resolve(await realpath(existing), ...unresolved);
}

export async function resolveWriteSafePath(
  root: string,
  path: string,
): Promise<string> {
  const safePath = validateVaultPath(path);
  const canonicalRoot = await canonicalizeWriteTarget(root);
  const canonicalTarget = await canonicalizeWriteTarget(
    resolve(root, safePath),
  );
  if (!isContained(canonicalRoot, canonicalTarget)) {
    throw new VaultError("invalid_vault_path");
  }
  return canonicalTarget;
}

export async function resolveWriteSafeRoot(root: string): Promise<string> {
  return canonicalizeWriteTarget(root);
}

export async function assertWriteRootsSeparated(
  vaultRoot: string,
  stateRoot: string,
): Promise<void> {
  const canonicalVault = await canonicalizeWriteTarget(vaultRoot);
  const canonicalState = await canonicalizeWriteTarget(stateRoot);
  if (
    isContained(canonicalVault, canonicalState) ||
    isContained(canonicalState, canonicalVault)
  ) {
    throw new Error("state_root_inside_vault");
  }
}

export async function resolveExistingVaultPath(
  root: string,
  path: string,
): Promise<string> {
  const candidate = await resolveWriteSafePath(root, path);
  try {
    await lstat(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new VaultError("vault_path_not_found");
    }
    throw error;
  }
  return candidate;
}

export async function resolveVaultEntryPath(
  root: string,
  path: string,
): Promise<string> {
  const safePath = validateVaultPath(path);
  const parent = dirname(safePath);
  const canonicalParent =
    parent === "."
      ? await resolveWriteSafeRoot(root)
      : await resolveWriteSafePath(root, parent);
  return resolve(canonicalParent, basename(safePath));
}
