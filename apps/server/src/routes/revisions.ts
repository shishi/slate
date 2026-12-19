import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { z } from "zod";
import {
  type ChangeCoordinator,
  ChangeError,
} from "../change/change-coordinator";
import { VaultError } from "../domain/errors";
import { contentResponse } from "./content-response";

const pathQuery = z.object({ path: z.string().min(1) });
const contentQuery = pathQuery.extend({
  revision: z.string().regex(/^[0-9a-f]{64}$/),
});
const errorSchema = z.object({ code: z.string() });
const errors = {
  400: {
    description: "Invalid path or revision",
    content: { "application/json": { schema: errorSchema } },
  },
  404: {
    description: "Revision content unavailable",
    content: { "application/json": { schema: errorSchema } },
  },
  500: {
    description: "Unexpected history read failure",
    content: { "application/json": { schema: errorSchema } },
  },
  503: {
    description: "History service unavailable",
    content: { "application/json": { schema: errorSchema } },
  },
} as const;
const listRoute = createRoute({
  method: "get",
  path: "/api/v1/revisions",
  request: { query: pathQuery },
  responses: {
    400: errors[400],
    404: errors[404],
    500: errors[500],
    503: errors[503],
    200: {
      description: "All path revisions, newest first",
      content: {
        "application/json": {
          schema: z
            .object({
              revisions: z.array(
                z.object({
                  path: z.string(),
                  revision: z.string(),
                  operationId: z.string(),
                  kind: z.string(),
                  actor: z.string(),
                  client: z.string(),
                  observedAt: z.string().datetime(),
                  available: z.boolean(),
                }),
              ),
            })
            .openapi("RevisionListResponse"),
        },
      },
    },
  },
});
const readRoute = createRoute({
  method: "get",
  path: "/api/v1/revisions/read",
  request: { query: contentQuery },
  responses: {
    400: errors[400],
    404: errors[404],
    500: errors[500],
    503: errors[503],
    200: {
      description: "Historical file metadata and decoded text",
      content: {
        "application/json": {
          schema: z
            .object({
              kind: z.enum(["text", "binary"]),
              content: z.string().optional(),
              frontmatterSource: z
                .string()
                .optional()
                .describe(
                  "Last valid YAML frontmatter for an incomplete header, without body content and including delimiters and line endings. BOM is preserved separately in the text format. After the header becomes valid, this field is omitted; clear any previously retained value.",
                ),
              revision: z.string(),
              updatedAt: z.string().datetime().optional(),
              size: z.number(),
              mediaType: z.string().optional(),
              reason: z
                .enum(["file_too_large", "unsupported_encoding"])
                .optional(),
              encoding: z.enum(["utf-8", "utf-16le", "utf-16be"]).optional(),
              bom: z.boolean().optional(),
              newline: z.enum(["lf", "crlf"]).optional(),
              warning: z.literal("large_file").optional(),
            })
            .openapi("RevisionReadResponse"),
        },
      },
    },
  },
});
const contentRoute = createRoute({
  method: "get",
  path: "/api/v1/revisions/content",
  request: { query: contentQuery },
  responses: {
    400: errors[400],
    404: errors[404],
    500: errors[500],
    503: errors[503],
    200: {
      description: "Exact historical bytes as an attachment",
      content: {
        "application/octet-stream": {
          schema: z.string().openapi({ format: "binary" }),
        },
      },
    },
  },
});
function failure(context: Context, error: unknown) {
  if (error instanceof ChangeError || error instanceof VaultError) {
    return context.json(
      { code: error.code },
      [
        "revision_not_found",
        "revision_content_unavailable",
        "vault_path_not_found",
      ].includes(error.code)
        ? 404
        : 400,
    );
  }
  console.error({
    level: "error",
    message: "unexpected revision read failure",
    requestId: context.req.header("x-request-id") ?? randomUUID(),
    error,
  });
  return context.json({ code: "internal_error" }, 500);
}
export function registerRevisionRoutes(
  app: OpenAPIHono,
  coordinator?: ChangeCoordinator,
): void {
  app.openapi(listRoute, async (context) => {
    if (!coordinator) return context.json({ code: "history_unavailable" }, 503);
    try {
      return context.json(
        await coordinator.listRevisions(context.req.valid("query").path),
        200,
      );
    } catch (error) {
      return failure(context, error);
    }
  });
  app.openapi(readRoute, async (context) => {
    if (!coordinator) return context.json({ code: "history_unavailable" }, 503);
    const { path, revision } = context.req.valid("query");
    try {
      return context.json(await coordinator.readRevision(path, revision), 200);
    } catch (error) {
      return failure(context, error);
    }
  });
  app.openapi(contentRoute, async (context) => {
    if (!coordinator) return context.json({ code: "history_unavailable" }, 503);
    const { path, revision } = context.req.valid("query");
    try {
      const content = await coordinator.openRevisionContent(path, revision);
      return await contentResponse(context, content, 200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(basename(path))}`,
        "Content-Length": String(content.size),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Cache-Control": "no-store",
      });
    } catch (error) {
      return failure(context, error);
    }
  });
}
