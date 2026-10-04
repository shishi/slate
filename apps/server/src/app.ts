import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { ChangeCoordinator } from "./change/change-coordinator";
import type { ServerConfig } from "./config";
import { registerMcpRoutes } from "./mcp";
import { registerActivityRoutes } from "./routes/activity";
import {
  registerVaultReadRoutes,
  registerVaultScanRoutes,
} from "./routes/files";
import { registerHealthRoutes } from "./routes/health";
import { registerOperationRoutes } from "./routes/operations";
import { registerRevisionRoutes } from "./routes/revisions";
import { registerSettingsRoutes } from "./routes/settings";
import type { Ledger } from "./storage/ledger";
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
  const reader = new VaultReader(
    config.vaultRoot,
    services.ledger ? () => services.ledger!.getTextReadSettings() : undefined,
  );
  const scanner = new VaultScanner(reader, { ledger: services.ledger });
  registerVaultReadRoutes(app, reader);
  registerVaultScanRoutes(app, scanner);
  registerOperationRoutes(app, config.allowedOrigin, services.coordinator);
  registerRevisionRoutes(app, services.coordinator);
  registerSettingsRoutes(
    app,
    config.vaultRoot,
    config.allowedOrigin,
    services.ledger,
  );
  registerHealthRoutes(app, config.vaultRoot, services.ledger);
  registerActivityRoutes(app, services.ledger);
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
