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

const config = loadConfig();
let ledger: Ledger | undefined;
let watcher: VaultWatcher | undefined;

try {
  ledger = await openRuntimeLedger(config.vaultRoot, config.stateRoot, config);
  const coordinator = new ChangeCoordinator({
    vaultRoot: config.vaultRoot,
    stateRoot: config.stateRoot,
    ledger,
  });
  await recoverPendingChanges(coordinator);
  watcher = await startVaultWatcher({
    vaultRoot: config.vaultRoot,
    ledger,
    revisionStore: coordinator.revisionStore,
    readAccess: (operation) => coordinator.readVault(operation),
    onRevision: (record) => coordinator.normalizeExternalRevision(record),
    onError: (error) =>
      console.error({
        level: "error",
        message: "Vault history capture failed; reconciliation will retry",
        error,
      }),
  });
  const app = createApp(config, { coordinator, ledger });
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
  console.log(`Slate server listening on http://${config.host}:${config.port}`);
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
