import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";

const diagnostic = z
  .object({
    id: z
      .string()
      .min(1)
      .max(80)
      .regex(/^[a-zA-Z0-9-]+$/),
    occurredAt: z.string().datetime(),
    phase: z.enum(["status", "refresh", "rescan"]),
    name: z
      .string()
      .max(80)
      .regex(/^[a-zA-Z][a-zA-Z0-9]*$/),
    code: z
      .string()
      .max(80)
      .regex(/^[a-z][a-z0-9_]*$/),
    status: z.number().int().min(100).max(599).optional(),
    online: z.boolean(),
    userAgent: z.string().max(256),
  })
  .strict()
  .openapi("ScanDiagnosticEntry");

const route = createRoute({
  method: "post",
  path: "/api/v1/diagnostics/scan",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({ entries: z.array(diagnostic).min(1).max(20) })
            .strict(),
        },
      },
    },
  },
  responses: {
    204: { description: "Scan failure metadata recorded in the server log" },
  },
});

export function registerDiagnosticRoutes(
  app: OpenAPIHono,
  allowedOrigin: string,
): void {
  app.use(route.path, async (context, next) => {
    if (
      context.req.header("Origin") !== allowedOrigin ||
      context.req.header("Sec-Fetch-Site")?.toLowerCase() === "cross-site"
    ) {
      return context.json({ code: "origin_forbidden" }, 403);
    }
    await next();
  });
  app.use(route.path, bodyLimit({ maxSize: 16 * 1024 }));
  app.openapi(route, (context) => {
    for (const entry of context.req.valid("json").entries) {
      console.error(
        JSON.stringify({ event: "browser_scan_failure", ...entry }),
      );
    }
    return context.body(null, 204);
  });
}
