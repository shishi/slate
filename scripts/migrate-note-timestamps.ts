import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ChangeCoordinator } from "../apps/server/src/change/change-coordinator";
import { openRuntimeLedger } from "../apps/server/src/change/runtime-lifecycle";
import { loadConfig } from "../apps/server/src/config";
import { migrateManagedTimestampsToJst } from "../shared/frontmatter";
import { decodeEditableText } from "../shared/text-codec";

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { apply: { type: "boolean", default: false } },
});
const config = loadConfig();
const ledger = values.apply
  ? await openRuntimeLedger(config.vaultRoot, config.stateRoot, config)
  : undefined;
try {
  if (ledger?.listPending().length)
    throw new Error("migration_pending_operations");
  const changes: Array<{ path: string; baseRevision: string }> = [];
  let examined = 0;
  let symlinks = 0;
  async function inspect(directory: string) {
    for (const entry of await readdir(join(config.vaultRoot, directory), {
      withFileTypes: true,
    })) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        symlinks += 1;
        continue;
      }
      if (entry.isDirectory()) {
        await inspect(path);
        continue;
      }
      if (!/\.(md|markdown)$/i.test(entry.name)) continue;
      examined += 1;
      const bytes = await readFile(join(config.vaultRoot, path));
      const decoded = decodeEditableText(bytes);
      if (!decoded.editable) throw new Error(`unsupported_encoding: ${path}`);
      let content: string;
      try {
        content = migrateManagedTimestampsToJst(decoded.text, decoded.newline);
      } catch (error) {
        throw new Error(
          `${error instanceof Error ? error.message : "migration_failed"}: ${path}`,
        );
      }
      if (content !== decoded.text)
        changes.push({
          path,
          baseRevision: createHash("sha256").update(bytes).digest("hex"),
        });
    }
  }
  await inspect("");
  let migrated = 0;
  if (ledger) {
    const coordinator = new ChangeCoordinator({
      vaultRoot: config.vaultRoot,
      stateRoot: config.stateRoot,
      ledger,
    });
    for (const change of changes) {
      await coordinator.migrateTimestampsToJst({
        ...change,
        actor: "user",
        client: "slate-timestamp-migration",
        operationId: randomUUID(),
      });
      migrated += 1;
    }
  }
  console.log(
    JSON.stringify({
      mode: values.apply ? "apply" : "preview",
      examined,
      changed: changes.length,
      migrated,
      symlinks,
    }),
  );
} finally {
  ledger?.close();
}
