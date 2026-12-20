import { access, constants, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { serve } from "bun";
import { createApp } from "./app";
import { ChangeCoordinator } from "./change/change-coordinator";
import {
  createRuntimeStop,
  openRuntimeLedger,
} from "./change/runtime-lifecycle";
import { startVaultWatcher, type VaultWatcher } from "./change/watcher";
import { loadConfig } from "./config";
import { registerStaticWeb } from "./static";
import type { Ledger } from "./storage/ledger";
import { VaultSearchCorpus } from "./vault/search-corpus";
import { VaultReader } from "./vault/vault-reader";
import { VaultScanner } from "./vault/vault-scanner";

const config = loadConfig();
let ledger: Ledger | undefined;
let watcher: VaultWatcher | undefined;
// Watcher and coordinator events start before the corpus exists.
let searchCorpus: VaultSearchCorpus | undefined;

class FolderProblemError extends Error {}
const permissionCodes = ["EACCES", "EPERM", "EROFS"];

try {
  const folderProblem = await describeFolderProblems();
  if (folderProblem) throw new FolderProblemError(folderProblem);
  ledger = await openRuntimeLedger(config.vaultRoot, config.stateRoot, config);
  const coordinator = new ChangeCoordinator({
    vaultRoot: config.vaultRoot,
    stateRoot: config.stateRoot,
    ledger,
    onMutation: () => searchCorpus?.invalidate(),
  });
  const readAccess = <T>(operation: () => Promise<T>) =>
    coordinator.readVault(operation);
  await coordinator.startRecovery();
  watcher = await startVaultWatcher({
    vaultRoot: config.vaultRoot,
    ledger,
    revisionStore: coordinator.revisionStore,
    readAccess,
    onChange: () => searchCorpus?.invalidate(),
    onRevision: (record) => coordinator.normalizeExternalRevision(record),
    onError: (error) =>
      console.error({
        level: "error",
        message: "Vault history capture failed; reconciliation will retry",
        error,
      }),
  });
  const reader = new VaultReader(
    config.vaultRoot,
    () => coordinator.ledger.getTextReadSettings(),
    readAccess,
  );
  searchCorpus = new VaultSearchCorpus(reader, { watched: true });
  const scanner = new VaultScanner(reader, { ledger, readAccess });
  const initialScanStartedAt = performance.now();
  await scanner.start();
  const initialScanMs = Math.round(performance.now() - initialScanStartedAt);
  const app = createApp(config, { coordinator, ledger, scanner, searchCorpus });
  await registerStaticWeb(app, process.env.SLATE_WEB_ROOT, config.runOrigin);
  const server = serve({
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: Infinity,
  });

  const shutdown = createRuntimeStop({ server, watcher, ledger });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void shutdown().catch((error) => {
        console.error({
          level: "error",
          message: "server shutdown failed",
          error,
        });
        process.exitCode = 1;
      });
    });
  }
  console.log(
    JSON.stringify({
      message: `Slate server listening on http://${config.host}:${config.port}`,
      initialScanMs,
      vaultUnavailable: scanner.state.issues.some(
        (issue) => issue.code === "vault_unavailable",
      ),
    }),
  );
  void searchCorpus.warm().catch((error) =>
    console.error({
      level: "error",
      message: "search warm-up failed; searches load the Vault on demand",
      error,
    }),
  );
} catch (error) {
  try {
    await watcher?.close();
  } catch {
    // The startup error remains the terminal failure reported below.
  } finally {
    ledger?.close();
  }
  console.error(
    error instanceof FolderProblemError
      ? { level: "error", message: error.message }
      : { level: "error", message: "server startup failed", error },
  );
  process.exitCode = 1;
}

// Checks only the causes that a missing or wrongly owned mount produces, so that
// other failures, such as an unreachable network share, keep their original error.
async function describeFolderProblems() {
  const problems = [
    await describeVaultProblem(resolve(config.vaultRoot)),
    await describeStateProblem(resolve(config.stateRoot)),
  ].filter(Boolean);
  return problems.join(" ");
}

async function describeVaultProblem(vaultRoot: string) {
  const missing = await errorCode(stat(vaultRoot));
  if (missing === "ENOENT")
    return `The vault folder ${vaultRoot} does not exist. Create or mount it, or set SLATE_VAULT_ROOT to an existing folder, then start Slate again.`;
  if (missing) return;
  // Matches the access that /readyz requires of the vault.
  const code = await errorCode(
    access(vaultRoot, constants.R_OK | constants.W_OK),
  );
  if (!code || !permissionCodes.includes(code)) return;
  return `Slate cannot read and write the vault folder ${vaultRoot} (${code}). Change its owner or permissions so that ${slateUser()} can read and write it, or set SLATE_VAULT_ROOT to a folder it can, then start Slate again.`;
}

async function describeStateProblem(stateRoot: string) {
  let folder = stateRoot;
  while ((await errorCode(stat(folder))) === "ENOENT") {
    if (dirname(folder) === folder) return;
    folder = dirname(folder);
  }
  const code = await errorCode(access(folder, constants.W_OK | constants.X_OK));
  if (!code || !permissionCodes.includes(code)) return;
  const user = slateUser();
  if (folder === stateRoot)
    return `Slate cannot write to the state folder ${stateRoot} (${code}). Change its owner or permissions so that ${user} can write to it, or set SLATE_STATE_ROOT to a writable folder, then start Slate again.`;
  return `Slate cannot create the state folder ${stateRoot} because ${user} cannot write to ${folder} (${code}). Create or mount a folder there that ${user} can write to, or set SLATE_STATE_ROOT to one, then start Slate again.`;
}

function slateUser() {
  return process.getuid ? `UID ${process.getuid()}` : "Slate's user";
}

async function errorCode(operation: Promise<unknown>) {
  return operation.then(
    () => undefined,
    (error: NodeJS.ErrnoException) => error.code,
  );
}
