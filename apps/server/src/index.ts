import { serve } from "bun";
import { createApp } from "./app";
import { ChangeCoordinator } from "./change/change-coordinator";
import { recoverPendingChanges } from "./change/recovery";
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

try {
  ledger = await openRuntimeLedger(config.vaultRoot, config.stateRoot, config);
  const coordinator = new ChangeCoordinator({
    vaultRoot: config.vaultRoot,
    stateRoot: config.stateRoot,
    ledger,
    onMutation: () => searchCorpus?.invalidate(),
  });
  const readAccess = <T>(operation: () => Promise<T>) =>
    coordinator.readVault(operation);
  await recoverPendingChanges(coordinator);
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
  console.error({
    level: "error",
    message: "server startup failed",
    error,
  });
  process.exitCode = 1;
}
