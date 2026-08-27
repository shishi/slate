import { lstat } from "node:fs/promises";
import { relative, resolve } from "node:path";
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

export async function resolveExistingVaultPath(
  root: string,
  path: string,
): Promise<string> {
  const safePath = validateVaultPath(path);
  const resolvedRoot = resolve(root);

  let rootStatus: Awaited<ReturnType<typeof lstat>>;
  try {
    rootStatus = await lstat(resolvedRoot);
  } catch {
    throw new VaultError("vault_path_not_found");
  }
  if (rootStatus.isSymbolicLink()) throw new VaultError("symlink_unsupported");

  let current = resolvedRoot;
  for (const segment of safePath.split("/")) {
    current = resolve(current, segment);
    const containment = relative(resolvedRoot, current);
    if (
      containment === "" ||
      containment === ".." ||
      containment.startsWith(`..${"/"}`)
    ) {
      throw new VaultError("invalid_vault_path");
    }
    let status: Awaited<ReturnType<typeof lstat>>;
    try {
      status = await lstat(current);
    } catch {
      throw new VaultError("vault_path_not_found");
    }
    if (status.isSymbolicLink()) throw new VaultError("symlink_unsupported");
  }

  return current;
}
