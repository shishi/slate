import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import type { Ledger } from "../storage/ledger";

const activityRoute = createRoute({
  method: "get",
  path: "/api/v1/activity",
  request: {
    query: z.object({
      beforeId: z.coerce.number().int().positive().optional(),
    }),
  },
  responses: {
    200: {
      description: "MCP audit metadata, newest first, 100 records per page",
      content: {
        "application/json": {
          schema: z
            .object({
              entries: z.array(
                z.object({
                  id: z.number().int(),
                  occurredAt: z.string().datetime(),
                  client: z.string(),
                  operationId: z.string().nullable().optional(),
                  tool: z.string(),
                  target: z.string(),
                  success: z.boolean(),
                  revision: z.string().nullable().optional(),
                }),
              ),
              nextCursor: z.number().int().optional(),
            })
            .openapi("McpActivityResponse"),
        },
      },
    },
    400: {
      description: "Invalid cursor",
      content: {
        "application/json": { schema: z.object({ code: z.string() }) },
      },
    },
    503: {
      description: "Audit storage unavailable",
      content: {
        "application/json": { schema: z.object({ code: z.string() }) },
      },
    },
  },
});

export function registerActivityRoutes(
  app: OpenAPIHono,
  ledger?: Ledger,
): void {
  app.openapi(activityRoute, (context) => {
    if (!ledger) return context.json({ code: "activity_unavailable" }, 503);
    const records = ledger.listMcpAudit(
      101,
      context.req.valid("query").beforeId,
    );
    const entries = records.slice(0, 100);
    return context.json(
      {
        entries,
        ...(records.length > 100 ? { nextCursor: entries.at(-1)?.id } : {}),
      },
      200,
    );
  });
}
