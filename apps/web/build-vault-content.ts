import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function buildVaultContent(): string {
  const source = fileURLToPath(
    new URL("./worker/register-vault-content.js", import.meta.url),
  );
  return execFileSync(
    "bun",
    ["build", source, "--format=iife", "--target=browser"],
    { encoding: "utf8" },
  );
}
