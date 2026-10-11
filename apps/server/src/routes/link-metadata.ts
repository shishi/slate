import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import { fetchLinkMetadata } from "../link-metadata";

const metadata = z
  .object({
    title: z.string(),
    cardTitle: z.string().optional(),
    description: z.string().optional(),
    image: z.string().optional(),
    siteName: z.string().optional(),
  })
  .openapi("LinkMetadata");
const errorResponse = {
  content: { "application/json": { schema: z.object({ code: z.string() }) } },
};
const route = createRoute({
  method: "post",
  path: "/api/v1/link-metadata",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            url: z
              .string()
              .url()
              .max(8192)
              .refine((value) => /^https?:\/\//i.test(value)),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: metadata } },
      description: "Page title and Open Graph metadata",
    },
    400: { ...errorResponse, description: "Invalid web URL" },
    403: { ...errorResponse, description: "Origin rejected" },
    502: { ...errorResponse, description: "Metadata unavailable" },
  },
});

export function registerLinkMetadataRoutes(
  app: OpenAPIHono,
  allowedOrigin: string,
  readMetadata = fetchLinkMetadata,
): void {
  app.use(route.path, async (context, next) => {
    const origin = context.req.header("Origin");
    if (
      (origin !== undefined && origin !== allowedOrigin) ||
      context.req.header("Sec-Fetch-Site")?.toLowerCase() === "cross-site"
    ) {
      return context.json({ code: "origin_forbidden" }, 403);
    }
    await next();
  });
  app.openapi(route, async (context) => {
    context.header("Cache-Control", "no-store");
    try {
      return context.json(
        await readMetadata(context.req.valid("json").url),
        200,
      );
    } catch {
      return context.json({ code: "link_metadata_unavailable" }, 502);
    }
  });
}
