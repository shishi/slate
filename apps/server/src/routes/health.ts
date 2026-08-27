import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { Ledger } from "../storage/ledger";

const livenessResponse = z
  .object({ status: z.literal("ok") })
  .openapi("LivenessResponse");
const readinessResponse = z
  .object({ status: z.literal("ready") })
  .openapi("ReadinessResponse");
const readinessError = z
  .object({ code: z.literal("not_ready") })
  .openapi("ReadinessErrorResponse");

const healthRoute = createRoute({
  method: "get",
  path: "/healthz",
  responses: {
    200: {
      content: { "application/json": { schema: livenessResponse } },
      description: "Process liveness",
    },
  },
});

const readinessRoute = createRoute({
  method: "get",
  path: "/readyz",
  responses: {
    200: {
      content: { "application/json": { schema: readinessResponse } },
      description: "Vault and ledger readiness",
    },
    503: {
      content: { "application/json": { schema: readinessError } },
      description: "Vault or ledger unavailable",
    },
  },
});

async function vaultReady(vaultRoot: string): Promise<boolean> {
  try {
    const status = await lstat(vaultRoot);
    if (status.isSymbolicLink() || !status.isDirectory()) return false;
    await access(vaultRoot, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function ledgerReady(ledger: Ledger | undefined): boolean {
  if (!ledger) return false;
  try {
    const health = ledger.health();
    return (
      health.open &&
      health.journalMode === "wal" &&
      health.synchronous === 2 &&
      health.foreignKeys
    );
  } catch {
    return false;
  }
}

export function registerHealthRoutes(
  app: OpenAPIHono,
  vaultRoot: string,
  ledger?: Ledger,
): void {
  app.openapi(healthRoute, (context) => context.json({ status: "ok" }, 200));
  app.openapi(readinessRoute, async (context) => {
    if ((await vaultReady(vaultRoot)) && ledgerReady(ledger)) {
      return context.json({ status: "ready" }, 200);
    }
    return context.json({ code: "not_ready" as const }, 503);
  });
}
