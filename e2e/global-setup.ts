import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export default async function globalSetup(): Promise<void> {
  const root = process.cwd();
  const vaultRoot = resolve(root, "data/e2e-vault");
  const stateRoot = resolve(root, "data/e2e-state");
  for (const directory of [vaultRoot, stateRoot]) {
    if (!directory.startsWith(`${resolve(root, "data/")}/`)) {
      throw new Error("unsafe_e2e_data_path");
    }
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
  }
  await writeFile(
    resolve(vaultRoot, "note.md"),
    "---\ncreated_at: 2026-08-28T00:00:00.000Z\nupdated_at: 2026-08-28T00:00:00.000Z\n---\nseed\n",
  );
}

if (import.meta.main) await globalSetup();
