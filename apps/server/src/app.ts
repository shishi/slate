import { join } from "node:path";
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { ChangeCoordinator } from "./change/change-coordinator";
import type { ServerConfig } from "./config";
import { registerMcpRoutes } from "./mcp";
import { registerActivityRoutes } from "./routes/activity";
import { registerDiagnosticRoutes } from "./routes/diagnostics";
import {
  registerVaultReadRoutes,
  registerVaultScanRoutes,
} from "./routes/files";
import { registerHealthRoutes } from "./routes/health";
import { registerLinkMetadataRoutes } from "./routes/link-metadata";
import { registerOperationRoutes } from "./routes/operations";
import { registerRevisionRoutes } from "./routes/revisions";
import { registerSettingsRoutes } from "./routes/settings";
import type { Ledger } from "./storage/ledger";
import type { VaultSearchCorpus } from "./vault/search-corpus";
import { VaultReader } from "./vault/vault-reader";
import { VaultScanner } from "./vault/vault-scanner";

const statusResponse = z
  .object({
    name: z.literal("Slate"),
    version: z.string(),
    apiVersion: z.literal("v1"),
    status: z.literal("ok"),
    runOrigin: z.string().optional(),
  })
  .openapi("StatusResponse");

const statusRoute = createRoute({
  method: "get",
  path: "/api/v1/status",
  responses: {
    200: {
      content: { "application/json": { schema: statusResponse } },
      description: "Service status",
    },
  },
});

export type AppServices = {
  coordinator?: ChangeCoordinator;
  ledger?: Ledger;
  scanner?: VaultScanner;
  searchCorpus?: VaultSearchCorpus;
};

export function createApp(config: ServerConfig, services: AppServices = {}) {
  const app = new OpenAPIHono({
    defaultHook: (result, context) => {
      if (!result.success) {
        return context.json({ code: "invalid_request" }, 400);
      }
    },
  });
  app.openapi(statusRoute, (c) =>
    c.json(
      {
        name: "Slate",
        version: config.version,
        apiVersion: "v1",
        status: "ok",
        ...(config.runOrigin ? { runOrigin: config.runOrigin } : {}),
      },
      200,
    ),
  );
  const ledger = services.ledger;
  const coordinator = services.coordinator;
  const readAccess = coordinator
    ? <T>(operation: () => Promise<T>) => coordinator.readVault(operation)
    : undefined;
  const reader = new VaultReader(
    config.vaultRoot,
    ledger ? () => ledger.getTextReadSettings() : undefined,
    readAccess,
    ledger
      ? (path, revision) => ledger.frontmatterSource(path, revision)
      : undefined,
  );
  const scanner =
    services.scanner ?? new VaultScanner(reader, { ledger, readAccess });
  registerVaultReadRoutes(app, reader, "/api/v1", services.searchCorpus);
  registerLinkMetadataRoutes(app, config.allowedOrigin);
  registerVaultReadRoutes(
    app,
    new VaultReader(
      join(config.stateRoot, "trash"),
      ledger ? () => ledger.getTextReadSettings() : undefined,
      readAccess,
    ),
    "/api/v1/trash",
  );
  registerVaultScanRoutes(app, scanner);
  registerOperationRoutes(
    app,
    config.allowedOrigin,
    services.coordinator,
    services.ledger,
  );
  registerRevisionRoutes(app, services.coordinator);
  registerSettingsRoutes(
    app,
    config.vaultRoot,
    config.allowedOrigin,
    services.ledger,
  );
  registerHealthRoutes(app, config.vaultRoot, services.ledger);
  registerActivityRoutes(app, services.ledger);
  registerDiagnosticRoutes(app, config.allowedOrigin);
  registerMcpRoutes(
    app,
    config,
    reader,
    scanner,
    services.ledger,
    services.coordinator,
  );
  return app;
}
