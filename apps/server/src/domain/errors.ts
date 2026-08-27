export type VaultErrorCode =
  | "invalid_vault_path"
  | "symlink_unsupported"
  | "vault_path_not_found";

export class VaultError extends Error {
  constructor(
    readonly code: VaultErrorCode,
    message = code,
  ) {
    super(message);
    this.name = "VaultError";
  }
}
