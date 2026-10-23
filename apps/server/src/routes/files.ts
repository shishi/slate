import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import {
  MAX_SEARCH_QUERY_BYTES,
  matchesSearchPath,
  type SearchDocument,
  searchVault,
  VaultSearchIndex,
} from "../../../../shared/vault-search";
import { VaultError } from "../domain/errors";
import { validateVaultPath } from "../domain/path-policy";
import { mediaTypeFor, type VaultReader } from "../vault/vault-reader";
import type { VaultScanner } from "../vault/vault-scanner";

const pathQuery = z
  .object({ path: z.string().min(1) })
  .openapi("VaultPathQuery");
const errorResponse = z
  .object({ code: z.string() })
  .openapi("VaultErrorResponse");
const searchResponse = z
  .object({
    results: z.array(
      z.object({
        path: z.string(),
        size: z.number().optional(),
        mediaType: z.string().optional(),
        score: z.number(),
        snippet: z.string(),
        highlightStart: z.number(),
        highlightEnd: z.number(),
        updatedAt: z.string().optional(),
        local: z.enum(["draft", "pending", "conflict"]).optional(),
      }),
    ),
    scope: z.enum(["vault", "local"]),
    unavailablePaths: z.array(z.string()),
  })
  .openapi("VaultSearchResponse");
const searchRoute = createRoute({
  method: "get",
  path: "/api/v1/search",
  request: {
    query: z.object({
      query: z.string().min(1).max(MAX_SEARCH_QUERY_BYTES),
      mode: z.enum(["text", "regex"]).optional(),
      path: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Vault-relative file or directory. Directories include all descendants, with or without a trailing slash. Omit for the entire Vault.",
        ),
    }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: searchResponse } },
      description: "Search file names, paths and text contents",
    },
    400: {
      content: { "application/json": { schema: errorResponse } },
      description: "Invalid search query",
    },
    503: {
      content: { "application/json": { schema: errorResponse } },
      description: "Vault search unavailable",
    },
  },
});
const treeEntry = z
  .object({
    path: z.string(),
    type: z.enum(["directory", "file", "symlink"]),
    hidden: z.boolean(),
    updatedAt: z.string().datetime().optional(),
    size: z.number().optional(),
    linkTarget: z.string().optional(),
    linkTargetBase64: z.string().optional(),
    revision: z.string().optional(),
  })
  .openapi("VaultEntry");
const treeResponse = z
  .object({ entries: z.array(treeEntry) })
  .openapi("VaultTreeResponse");
const fileResponse = z
  .object({
    kind: z.enum(["text", "binary", "symlink"]),
    linkTarget: z.string().optional(),
    linkTargetBase64: z.string().optional(),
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
    reason: z.enum(["file_too_large", "unsupported_encoding"]).optional(),
    encoding: z.enum(["utf-8", "utf-16le", "utf-16be"]).optional(),
    bom: z.boolean().optional(),
    newline: z.enum(["lf", "crlf"]).optional(),
    warning: z.literal("large_file").optional(),
  })
  .openapi("VaultFileResponse");
const scanIssue = z
  .object({ code: z.string(), path: z.string() })
  .openapi("ScanIssue");
const assetReferenceHistory = z
  .object({
    sourcePath: z.string(),
    kind: z.enum(["markdown", "html", "css"]),
    lastSeenAt: z.string().datetime(),
  })
  .openapi("AssetReferenceHistory");
const orphanAsset = z
  .object({
    path: z.string(),
    size: z.number(),
    updatedAt: z.string().datetime(),
    reason: z.literal("no_current_reference"),
    knownReferences: z.array(assetReferenceHistory),
  })
  .openapi("OrphanAsset");
const scanState = z
  .object({
    status: z.enum(["idle", "running", "complete"]),
    progress: z.object({ completed: z.number(), total: z.number() }),
    issues: z.array(scanIssue),
    limitations: z.array(z.string()),
    orphanAnalysisComplete: z.boolean(),
    orphanAssets: z.array(orphanAsset),
  })
  .openapi("ScanStatusResponse");
export const documentLink = z
  .object({
    kind: z.enum(["wiki", "markdown", "html", "css"]),
    sourcePath: z.string(),
    rawTarget: z.string(),
    targetPath: z.string().optional(),
    occurrences: z.number().int().positive(),
  })
  .openapi("DocumentLink");
const documentReferences = z
  .object({
    path: z.string(),
    status: z.enum(["idle", "running", "complete"]),
    analysisComplete: z.boolean(),
    outgoing: z.array(documentLink),
    backlinks: z.array(documentLink),
    broken: z.array(documentLink),
  })
  .openapi("DocumentReferencesResponse");
const documentReferenceIndex = z
  .object({
    status: z.enum(["idle", "running", "complete"]),
    analysisComplete: z.boolean(),
    documents: z.array(documentReferences),
  })
  .openapi("DocumentReferenceIndexResponse");

const treeRoute = createRoute({
  method: "get",
  path: "/api/v1/tree",
  responses: {
    200: {
      content: { "application/json": { schema: treeResponse } },
      description: "Vault tree",
    },
    400: {
      content: { "application/json": { schema: errorResponse } },
      description: "Vault error",
    },
    404: {
      content: { "application/json": { schema: errorResponse } },
      description: "Vault path not found",
    },
    503: {
      content: { "application/json": { schema: errorResponse } },
      description: "Vault temporarily unavailable",
    },
  },
});
const fileRoute = createRoute({
  method: "get",
  path: "/api/v1/files",
  request: { query: pathQuery },
  responses: {
    200: {
      content: { "application/json": { schema: fileResponse } },
      description: "File metadata and editable text",
    },
    400: {
      content: { "application/json": { schema: errorResponse } },
      description: "Vault error",
    },
    404: {
      content: { "application/json": { schema: errorResponse } },
      description: "Vault path not found",
    },
    503: {
      content: { "application/json": { schema: errorResponse } },
      description: "Vault temporarily unavailable",
    },
  },
});
const contentRoute = createRoute({
  method: "get",
  path: "/api/v1/content",
  request: { query: pathQuery },
  responses: {
    200: {
      content: {
        "application/octet-stream": {
          schema: z.string().openapi({ format: "binary" }),
        },
      },
      description: "Complete file bytes",
    },
    206: {
      content: {
        "application/octet-stream": {
          schema: z.string().openapi({ format: "binary" }),
        },
      },
      description: "Single byte range",
    },
    400: {
      content: { "application/json": { schema: errorResponse } },
      description: "Vault error",
    },
    404: {
      content: { "application/json": { schema: errorResponse } },
      description: "Vault path not found",
    },
    503: {
      content: { "application/json": { schema: errorResponse } },
      description: "Vault temporarily unavailable",
    },
    416: {
      content: { "application/json": { schema: errorResponse } },
      description: "Invalid byte range",
    },
  },
});
const scanStatusRoute = createRoute({
  method: "get",
  path: "/api/v1/scan/status",
  responses: {
    200: {
      content: { "application/json": { schema: scanState } },
      description: "Current initial scan state",
    },
  },
});
const scanRoute = createRoute({
  method: "post",
  path: "/api/v1/scan",
  responses: {
    202: {
      content: { "application/json": { schema: scanState } },
      description: "Initial scan started",
    },
    409: {
      content: { "application/json": { schema: errorResponse } },
      description: "A scan is already running",
    },
  },
});
const referencesRoute = createRoute({
  method: "get",
  path: "/api/v1/references",
  request: { query: pathQuery },
  responses: {
    200: {
      content: { "application/json": { schema: documentReferences } },
      description: "Outgoing, incoming, and broken Vault references for a file",
    },
    400: {
      content: { "application/json": { schema: errorResponse } },
      description: "Invalid Vault path",
    },
  },
});
const referenceIndexRoute = createRoute({
  method: "get",
  path: "/api/v1/reference-index",
  responses: {
    200: {
      content: { "application/json": { schema: documentReferenceIndex } },
      description: "Complete per-file reference snapshot from the last scan",
    },
  },
});

function errorStatus(error: unknown): 400 | 404 | 503 {
  if (!(error instanceof VaultError)) return 503;
  return error.code === "vault_path_not_found" ? 404 : 400;
}

function rangeFor(
  header: string | undefined,
  size: number,
): [number, number] | null | undefined {
  if (!header) return undefined;
  if (size === 0) return null;
  const match = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix < 1) return null;
    return [Math.max(0, size - suffix), size - 1];
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    start >= size
  ) {
    return null;
  }
  return [start, Math.min(end, size - 1)];
}

export function registerVaultReadRoutes(
  app: OpenAPIHono,
  reader: VaultReader,
  prefix = "/api/v1",
): void {
  const searchIndex = new VaultSearchIndex();
  if (prefix === "/api/v1")
    app.openapi(searchRoute, async (context) => {
      const { query, ...options } = context.req.valid("query");
      try {
        searchVault([], query, options);
      } catch (error) {
        return context.json(
          {
            code:
              error instanceof Error ? error.message : "search_pattern_invalid",
          },
          400,
        );
      }
      try {
        const documents: SearchDocument[] = [];
        const metadata = new Map<
          string,
          { size?: number; mediaType: string }
        >();
        const unavailablePaths: string[] = [];
        const entries = (await reader.listTree()).filter(
          (entry) =>
            entry.type === "file" &&
            matchesSearchPath(entry.path, options.path),
        );
        // Limit concurrent NAS reads to eight open files per search.
        for (let offset = 0; offset < entries.length; offset += 8) {
          await Promise.all(
            entries.slice(offset, offset + 8).map(async (entry) => {
              metadata.set(entry.path, {
                size: entry.size,
                mediaType: mediaTypeFor(entry.path),
              });
              try {
                const file = await reader.readForSearch(entry.path);
                metadata.set(entry.path, {
                  size: file.size,
                  mediaType: mediaTypeFor(entry.path),
                });
                documents.push({
                  path: entry.path,
                  ...(file.kind === "text" ? { content: file.content } : {}),
                  updatedAt: file.updatedAt,
                });
                if (file.kind === "binary" && file.reason)
                  unavailablePaths.push(entry.path);
              } catch (error) {
                if (
                  error instanceof VaultError &&
                  error.code === "vault_path_not_found"
                )
                  return;
                documents.push({
                  path: entry.path,
                  updatedAt: entry.updatedAt,
                });
                unavailablePaths.push(entry.path);
              }
            }),
          );
        }
        return context.json(
          {
            results: searchIndex
              .search(documents, query, options)
              .map((result) => ({
                ...result,
                ...metadata.get(result.path),
              })),
            scope: "vault" as const,
            unavailablePaths: unavailablePaths.sort(),
          },
          200,
        );
      } catch {
        return context.json({ code: "vault_search_unavailable" }, 503);
      }
    });
  app.use(`${prefix}/files`, async (context, next) => {
    if (!context.req.query("path"))
      return context.json({ code: "invalid_vault_path" }, 400);
    await next();
  });
  app.use(`${prefix}/content`, async (context, next) => {
    if (!context.req.query("path"))
      return context.json({ code: "invalid_vault_path" }, 400);
    await next();
  });
  app.openapi({ ...treeRoute, path: `${prefix}/tree` }, async (context) => {
    try {
      return context.json({ entries: await reader.listTree() }, 200);
    } catch (error) {
      return context.json(
        {
          code: error instanceof VaultError ? error.code : "vault_unavailable",
        },
        errorStatus(error),
      );
    }
  });
  app.openapi({ ...fileRoute, path: `${prefix}/files` }, async (context) => {
    const { path } = context.req.valid("query");
    try {
      return context.json(await reader.read(path), 200);
    } catch (error) {
      return context.json(
        {
          code: error instanceof VaultError ? error.code : "vault_unavailable",
        },
        errorStatus(error),
      );
    }
  });
  app.openapi(
    { ...contentRoute, path: `${prefix}/content` },
    async (context) => {
      const { path } = context.req.valid("query");
      let content: Awaited<ReturnType<VaultReader["openContent"]>> | undefined;
      try {
        content = await reader.openContent(path);
        const securityHeaders = {
          "X-Content-Type-Options": "nosniff",
          ...(content.mediaType === "image/svg+xml"
            ? { "Content-Security-Policy": "sandbox; default-src 'none'" }
            : {}),
        };
        const range = rangeFor(context.req.header("Range"), content.size);
        if (context.req.header("Range") && !range) {
          await content.close();
          return context.json({ code: "invalid_byte_range" }, 416, {
            "Content-Range": `bytes */${content.size}`,
          });
        }
        if (range) {
          const [start, end] = range;
          return context.body(content.stream(range), 206, {
            "Accept-Ranges": "bytes",
            "Content-Length": String(end - start + 1),
            "Content-Range": `bytes ${start}-${end}/${content.size}`,
            "Content-Type": content.mediaType,
            ETag: `"${content.revision}"`,
            ...securityHeaders,
          });
        }
        return context.body(content.stream(), 200, {
          "Accept-Ranges": "bytes",
          "Content-Length": String(content.size),
          "Content-Type": content.mediaType,
          ETag: `"${content.revision}"`,
          ...securityHeaders,
        });
      } catch (error) {
        await content?.close();
        return context.json(
          {
            code:
              error instanceof VaultError ? error.code : "vault_unavailable",
          },
          errorStatus(error),
        );
      }
    },
  );
}

export function registerVaultScanRoutes(
  app: OpenAPIHono,
  scanner: VaultScanner,
): void {
  app.use("/api/v1/references", async (context, next) => {
    if (!context.req.query("path")) {
      return context.json({ code: "invalid_vault_path" }, 400);
    }
    await next();
  });
  app.openapi(scanStatusRoute, (context) => context.json(scanner.state, 200));
  app.openapi(scanRoute, (context) => {
    if (scanner.state.status === "running") {
      return context.json({ code: "scan_in_progress" }, 409);
    }
    void scanner.start();
    return context.json(scanner.state, 202);
  });
  app.openapi(referencesRoute, (context) => {
    try {
      const path = validateVaultPath(context.req.valid("query").path);
      return context.json(scanner.referencesFor(path), 200);
    } catch {
      return context.json({ code: "invalid_vault_path" }, 400);
    }
  });
  app.openapi(referenceIndexRoute, (context) =>
    context.json(scanner.referenceIndex(), 200),
  );
}
