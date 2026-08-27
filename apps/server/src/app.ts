import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { ServerConfig } from "./config";
import {
  registerVaultReadRoutes,
  registerVaultScanRoutes,
} from "./routes/files";
import { VaultReader } from "./vault/vault-reader";
import { VaultScanner } from "./vault/vault-scanner";

const statusResponse = z
  .object({
    name: z.literal("Slate"),
    version: z.string(),
    apiVersion: z.literal("v1"),
    status: z.literal("ok"),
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

export function createApp(config: ServerConfig) {
  const app = new OpenAPIHono();
  app.openapi(statusRoute, (c) =>
    c.json(
      {
        name: "Slate",
        version: config.version,
        apiVersion: "v1",
        status: "ok",
      },
      200,
    ),
  );
  const reader = new VaultReader(config.vaultRoot);
  registerVaultReadRoutes(app, reader);
  registerVaultScanRoutes(app, new VaultScanner(reader));
  return app;
}
