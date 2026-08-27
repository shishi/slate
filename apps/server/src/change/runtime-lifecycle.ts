import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Ledger } from "../storage/ledger";
import { assertStateRootOutsideVaultCanonical } from "./change-coordinator";

type RuntimeResources = {
  server?: { stop: () => Promise<void> | void };
  watcher?: { close: () => Promise<void> };
  ledger?: { close: () => void };
};

export async function openRuntimeLedger(
  vaultRoot: string,
  stateRoot: string,
): Promise<Ledger> {
  await assertStateRootOutsideVaultCanonical(vaultRoot, stateRoot);
  await mkdir(stateRoot, { recursive: true });
  return Ledger.open(join(stateRoot, "ledger.sqlite"));
}

export function createRuntimeStop(
  resources: RuntimeResources,
): () => Promise<void> {
  let stopping: Promise<void> | undefined;
  return () => {
    stopping ??= (async () => {
      try {
        await resources.server?.stop();
      } finally {
        try {
          await resources.watcher?.close();
        } finally {
          resources.ledger?.close();
        }
      }
    })();
    return stopping;
  };
}
