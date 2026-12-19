import { randomUUID } from "node:crypto";
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { z } from "zod";
import {
  type ChangeCoordinator,
  ChangeError,
} from "../change/change-coordinator";
import type { Ledger } from "../storage/ledger";
import { documentLink } from "./files";

const audit = {
  operationId: z.string().min(1),
  actor: z.string().min(1),
  client: z.string().min(1),
};
const authoredAt = z.string().datetime({ offset: true }).optional();
const saveRequest = z
  .object({
    ...audit,
    authoredAt,
    path: z.string().min(1),
    baseRevision: z.string().min(1),
    content: z.string(),
    autoMerge: z.boolean().optional(),
    frontmatterSource: z
      .string()
      .optional()
      .describe(
        "Last valid YAML frontmatter without body content, including delimiters and line endings. BOM is preserved separately in the text format. Send while editing an incomplete header to preserve its creation time and avoid inserting another header. Omit for complete source replacement.",
      ),
  })
  .openapi("SaveTextRequest");
const batchSaveRequest = z
  .object({
    ...audit,
    authoredAt,
    items: z
      .array(
        z.object({
          path: z.string().min(1),
          baseRevision: z.string().min(1),
          content: z.string(),
        }),
      )
      .min(1)
      .max(100_000),
  })
  .openapi("BatchSaveTextRequest");
const timestampRepairPreviewRequest = z
  .object({
    actor: z.string().min(1),
    client: z.string().min(1),
    path: z.string().min(1),
    baseRevision: z.string().min(1),
  })
  .openapi("TimestampRepairPreviewRequest");
const timestampRepairRequest = timestampRepairPreviewRequest
  .extend({ ...audit, confirmationId: z.string().uuid() })
  .openapi("TimestampRepairRequest");
const timestampRepairPreviewResponse = z
  .object({
    path: z.string(),
    baseRevision: z.string(),
    confirmationId: z.string().uuid(),
    expiresAt: z.string().datetime(),
    content: z.string(),
    estimates: z.array(
      z.object({
        field: z.enum(["created_at", "updated_at"]),
        value: z.string().datetime(),
        source: z.enum([
          "filesystem_birthtime",
          "earliest_retained_observation",
          "filesystem_mtime",
        ]),
      }),
    ),
  })
  .openapi("TimestampRepairPreviewResponse");
const createFileRequest = z
  .object({
    ...audit,
    authoredAt,
    path: z.string().min(1),
    content: z.string().optional(),
    frontmatterSource: z
      .string()
      .optional()
      .describe(
        "Last valid YAML frontmatter without body content, including delimiters and line endings. BOM is preserved separately in the text format. Send while editing an incomplete header to preserve its creation time and avoid inserting another header. Omit when creating a complete document.",
      ),
  })
  .openapi("CreateFileRequest");
const uploadFileRequest = z
  .object({
    ...audit,
    path: z.string().min(1),
    deduplicate: z.enum(["true", "false"]).optional(),
    exactPath: z.enum(["true", "false"]).optional(),
  })
  .openapi("UploadFileRequest");
const batchUploadRequest = z
  .object({
    ...audit,
    parentPath: z.string().optional(),
    exactPath: z.enum(["true", "false"]).optional(),
  })
  .openapi("BatchUploadRequest");
const multipartFile = z.file().openapi({ type: "string", format: "binary" });
const batchUploadForm = z.object({
  files: z.preprocess(
    (value) => (Array.isArray(value) ? value : [value]),
    z.array(multipartFile).min(1),
  ),
});
const createDirectoryRequest = z
  .object({ ...audit, path: z.string().min(1) })
  .openapi("CreateDirectoryRequest");
const moveRequest = z
  .object({
    ...audit,
    sourcePath: z.string().min(1),
    destinationPath: z.string().min(1),
    baseRevision: z.string().min(1).optional(),
    confirmationId: z.string().uuid().optional(),
  })
  .openapi("MoveEntryRequest");
const movePreviewRequest = z
  .object({
    actor: z.string().min(1),
    client: z.string().min(1),
    sourcePath: z.string().min(1),
    destinationPath: z.string().min(1),
    baseRevision: z.string().min(1).optional(),
    referenceRevisions: z.record(z.string(), z.string().min(1)).optional(),
    autoUpdateLinks: z.boolean().optional(),
  })
  .openapi("MovePreviewRequest");
const batchMoveItem = z.object({
  sourcePath: z.string().min(1),
  destinationPath: z.string().min(1),
  baseRevision: z.string().min(1).optional(),
});
const batchMoveRequest = z
  .object({
    ...audit,
    moves: z.array(batchMoveItem).min(1),
    confirmationId: z.string().uuid().optional(),
  })
  .openapi("BatchMoveRequest");
const batchMovePreviewRequest = z
  .object({
    actor: z.string().min(1),
    client: z.string().min(1),
    moves: z.array(batchMoveItem).min(1),
    referenceRevisions: z.record(z.string(), z.string().min(1)).optional(),
    autoUpdateLinks: z.boolean().optional(),
  })
  .openapi("BatchMovePreviewRequest");
const linkRewrite = z.object({
  kind: z.enum(["markdown", "wiki", "html", "css"]),
  oldTarget: z.string(),
  newTarget: z.string(),
  occurrences: z.number().int().positive(),
});
const linkRepairMove = z.object({
  sourcePath: z.string().min(1),
  destinationPath: z.string().min(1),
});
const linkRepairCandidatesResponse = z
  .object({
    targets: z.array(
      z.object({
        oldPath: z.string(),
        references: z.array(documentLink),
        candidates: z.array(
          z.object({
            path: z.string(),
            revision: z.string(),
            evidence: z.enum([
              "latest_retained_revision",
              "older_retained_revision",
              "shared_retained_revision",
            ]),
          }),
        ),
      }),
    ),
  })
  .openapi("LinkRepairCandidatesResponse");
const linkRepairPreviewRequest = z
  .object({
    actor: z.string().min(1),
    client: z.string().min(1),
    moves: z.array(linkRepairMove).min(1),
  })
  .openapi("LinkRepairPreviewRequest");
const linkRepairPreviewResponse = z
  .object({
    confirmationId: z.string().uuid(),
    expiresAt: z.string().datetime(),
    moves: z.array(linkRepairMove),
    totalOccurrences: z.number().int().nonnegative(),
    files: z.array(
      z.object({
        path: z.string(),
        revision: z.string(),
        before: z.string(),
        after: z.string(),
        beforeSize: z.number().int().nonnegative(),
        afterSize: z.number().int().nonnegative(),
        rewrites: z.array(linkRewrite),
      }),
    ),
  })
  .openapi("LinkRepairPreviewResponse");
const linkRepairRequest = z
  .object({
    ...audit,
    confirmationId: z.string().uuid(),
  })
  .openapi("LinkRepairRequest");
const movePreviewResponse = z
  .object({
    confirmationId: z.string().uuid(),
    expiresAt: z.string().datetime(),
    sourcePath: z.string(),
    destinationPath: z.string(),
    files: z.array(
      z.object({
        path: z.string(),
        movedPath: z.string(),
        rewrites: z.array(linkRewrite),
      }),
    ),
    totalOccurrences: z.number().int().nonnegative(),
  })
  .openapi("MovePreviewResponse");
const batchMovePreviewResponse = z
  .object({
    confirmationId: z.string().uuid(),
    expiresAt: z.string().datetime(),
    moves: z.array(batchMoveItem),
    files: z.array(
      z.object({
        path: z.string(),
        movedPath: z.string(),
        rewrites: z.array(linkRewrite),
      }),
    ),
    totalOccurrences: z.number().int().nonnegative(),
  })
  .openapi("BatchMovePreviewResponse");
const copySnapshot = z
  .array(
    z.discriminatedUnion("kind", [
      z.object({ path: z.string(), kind: z.literal("directory") }),
      z.object({
        path: z.string(),
        kind: z.literal("file"),
        contentBase64: z.string(),
        frontmatterSource: z
          .string()
          .optional()
          .describe(
            "Last valid YAML frontmatter for this incomplete copy, without body content and including delimiters and line endings. BOM is preserved separately in the text format. Its managed timestamps must already represent the copy creation time.",
          ),
      }),
      z.object({
        path: z.string(),
        kind: z.literal("symlink"),
        target: z.string().min(1),
        targetBase64: z.string().optional(),
      }),
    ]),
  )
  .min(1)
  .max(100_000);
const duplicateRequest = z
  .object({
    ...audit,
    authoredAt,
    sourcePath: z.string().min(1),
    destinationPath: z.string().min(1),
    snapshot: copySnapshot.optional(),
  })
  .openapi("DuplicateEntryRequest");
const batchDuplicateItem = z.object({
  sourcePath: z.string().min(1),
  destinationPath: z.string().min(1),
  snapshot: copySnapshot.optional(),
});
const batchDuplicateRequest = z
  .object({
    ...audit,
    authoredAt,
    items: z.array(batchDuplicateItem).min(1),
  })
  .openapi("BatchDuplicateRequest");
const trashRequest = z
  .object({
    ...audit,
    path: z.string().min(1),
    baseRevision: z.string().min(1).optional(),
  })
  .openapi("TrashEntryRequest");
const batchTrashItem = z.object({
  path: z.string().min(1),
  baseRevision: z.string().min(1).optional(),
});
const batchTrashRequest = z
  .object({
    ...audit,
    items: z.array(batchTrashItem).min(1),
  })
  .openapi("BatchTrashRequest");
const restoreTrashRequest = z
  .object({
    ...audit,
    trashId: z.string().min(1),
    baseRevision: z.string().min(1),
    destinationPath: z.string().min(1).optional(),
  })
  .openapi("RestoreTrashRequest");
const purgeTrashRequest = z
  .object({
    ...audit,
    trashId: z.string().min(1),
    baseRevision: z.string().min(1),
  })
  .openapi("PurgeTrashRequest");
const trashItem = z.object({
  trashId: z.string(),
  originalPath: z.string().optional(),
  trashedAt: z.string().datetime().optional(),
  type: z.enum(["file", "directory", "symlink", "unsupported"]),
  size: z.number().int().nonnegative().optional(),
  revision: z.string().optional(),
});
const trashListResponse = z
  .object({ items: z.array(trashItem) })
  .openapi("TrashListResponse");
const undoRequest = z
  .object({
    ...audit,
    targetOperationId: z.string().min(1),
  })
  .openapi("UndoOperationRequest");
const operationResponse = z
  .object({
    operationId: z.string(),
    kind: z.enum([
      "save",
      "batch_save",
      "restore_revision",
      "create_file",
      "upload",
      "batch_upload",
      "batch_duplicate",
      "create_directory",
      "move",
      "batch_move",
      "batch_trash",
      "undo",
      "duplicate",
      "trash",
      "restore",
      "purge",
      "external",
      "discard_conflict",
    ]),
    path: z.string(),
    replayed: z.boolean(),
    warnings: z.array(z.string()),
    revision: z.string().optional(),
    updatedAt: z.string().datetime().optional(),
    content: z.string().optional(),
    frontmatterSource: z
      .string()
      .optional()
      .describe(
        "Last valid YAML frontmatter for an incomplete header, without body content and including delimiters and line endings. BOM is preserved separately in the text format. After the header becomes valid, this field is omitted; clear any previously retained value.",
      ),
    merged: z.boolean().optional(),
    destinationPath: z.string().optional(),
    originalPath: z.string().optional(),
    trashId: z.string().optional(),
    updatedLinkFiles: z.number().int().nonnegative().optional(),
    updatedLinkOccurrences: z.number().int().nonnegative().optional(),
    updatedLinks: z
      .array(z.object({ path: z.string(), revision: z.string() }))
      .optional(),
    undoneOperationId: z.string().optional(),
    movedEntries: z.array(batchMoveItem).optional(),
    trashedEntries: z
      .array(
        z.object({
          trashId: z.string(),
          originalPath: z.string(),
          revision: z.string(),
        }),
      )
      .optional(),
    uploadedEntries: z
      .array(z.object({ path: z.string(), revision: z.string() }))
      .optional(),
    duplicatedEntries: z
      .array(batchDuplicateItem.omit({ snapshot: true }))
      .optional(),
    savedEntries: z
      .array(z.object({ path: z.string(), revision: z.string() }))
      .optional(),
  })
  .openapi("OperationResult");
const operationError = z
  .object({ code: z.string() })
  .openapi("OperationErrorResponse");

const responseDefinitions = {
  200: {
    content: { "application/json": { schema: operationResponse } },
    description: "Completed Vault operation",
  },
  400: {
    content: { "application/json": { schema: operationError } },
    description: "Invalid operation",
  },
  403: {
    content: { "application/json": { schema: operationError } },
    description: "Mutation origin rejected",
  },
  404: {
    content: { "application/json": { schema: operationError } },
    description: "Vault entry not found",
  },
  409: {
    content: { "application/json": { schema: operationError } },
    description: "Revision or destination conflict",
  },
  500: {
    content: { "application/json": { schema: operationError } },
    description: "Unexpected operation failure",
  },
  503: {
    content: { "application/json": { schema: operationError } },
    description: "Mutation service unavailable",
  },
} as const;

const saveRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/save",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: saveRequest } },
    },
  },
  responses: responseDefinitions,
});
const batchSaveRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/save-batch",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: batchSaveRequest } },
    },
  },
  responses: responseDefinitions,
});
const linkRepairCandidatesRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/link-repair-candidates",
  responses: {
    400: responseDefinitions[400],
    403: responseDefinitions[403],
    404: responseDefinitions[404],
    409: responseDefinitions[409],
    500: responseDefinitions[500],
    503: responseDefinitions[503],
    200: {
      content: { "application/json": { schema: linkRepairCandidatesResponse } },
      description: "Retained content hash matches for missing link targets",
    },
  },
});
const linkRepairPreviewRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/link-repair-preview",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: linkRepairPreviewRequest } },
    },
  },
  responses: {
    400: responseDefinitions[400],
    403: responseDefinitions[403],
    404: responseDefinitions[404],
    409: responseDefinitions[409],
    500: responseDefinitions[500],
    503: responseDefinitions[503],
    200: {
      content: { "application/json": { schema: linkRepairPreviewResponse } },
      description: "Link repair diff with one-time confirmation",
    },
  },
});
const linkRepairRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/link-repair",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: linkRepairRequest } },
    },
  },
  responses: responseDefinitions,
});
const timestampRepairPreviewRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/timestamp-repair-preview",
  request: {
    body: {
      required: true,
      content: {
        "application/json": { schema: timestampRepairPreviewRequest },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: timestampRepairPreviewResponse },
      },
      description:
        "Missing managed timestamp estimates with one-time confirmation",
    },
    400: responseDefinitions[400],
    403: responseDefinitions[403],
    404: responseDefinitions[404],
    409: responseDefinitions[409],
    500: responseDefinitions[500],
    503: responseDefinitions[503],
  },
});
const timestampRepairRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/timestamp-repair",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: timestampRepairRequest } },
    },
  },
  responses: responseDefinitions,
});
const restoreRevisionRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/restore-revision",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              ...audit,
              path: z.string().min(1),
              revision: z.string().regex(/^[0-9a-f]{64}$/),
              baseRevision: z.string().min(1),
            })
            .openapi("RestoreRevisionRequest"),
        },
      },
    },
  },
  responses: responseDefinitions,
});
const createFileRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/create-file",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createFileRequest } },
    },
  },
  responses: responseDefinitions,
});
const createDirectoryRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/create-directory",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createDirectoryRequest } },
    },
  },
  responses: responseDefinitions,
});
const uploadFileRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/upload",
  request: {
    query: uploadFileRequest,
    body: {
      required: true,
      content: {
        "application/octet-stream": {
          schema: z.string().openapi({ format: "binary" }),
        },
      },
    },
  },
  responses: responseDefinitions,
});
const batchUploadFileRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/upload-batch-file",
  request: {
    query: z.object({
      ...audit,
      path: z.string().min(1),
      exactPath: z.enum(["true", "false"]).optional(),
    }),
    body: {
      required: true,
      content: {
        "application/octet-stream": {
          schema: z.string().openapi({ format: "binary" }),
        },
      },
    },
  },
  responses: responseDefinitions,
});
const batchUploadRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/upload-batch",
  request: {
    query: batchUploadRequest,
    body: {
      required: true,
      content: {
        "multipart/form-data": { schema: batchUploadForm },
      },
    },
  },
  responses: responseDefinitions,
});
const moveRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/move",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: moveRequest } },
    },
  },
  responses: responseDefinitions,
});
const movePreviewRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/move-preview",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: movePreviewRequest } },
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: movePreviewResponse } },
      description: "Move impact preview with a one-time confirmation ID",
    },
    400: responseDefinitions[400],
    403: responseDefinitions[403],
    404: responseDefinitions[404],
    409: responseDefinitions[409],
    500: responseDefinitions[500],
    503: responseDefinitions[503],
  },
});
const batchMoveRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/move-batch",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: batchMoveRequest } },
    },
  },
  responses: responseDefinitions,
});
const batchMovePreviewRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/move-batch-preview",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: batchMovePreviewRequest } },
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: batchMovePreviewResponse } },
      description: "Batch move impact preview with a one-time confirmation ID",
    },
    400: responseDefinitions[400],
    403: responseDefinitions[403],
    404: responseDefinitions[404],
    409: responseDefinitions[409],
    500: responseDefinitions[500],
    503: responseDefinitions[503],
  },
});
const duplicateRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/duplicate",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: duplicateRequest } },
    },
  },
  responses: responseDefinitions,
});
const batchDuplicateRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/duplicate-batch",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: batchDuplicateRequest } },
    },
  },
  responses: responseDefinitions,
});
const trashRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/trash",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: trashRequest } },
    },
  },
  responses: responseDefinitions,
});
const batchTrashRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/trash-batch",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: batchTrashRequest } },
    },
  },
  responses: responseDefinitions,
});
const restoreTrashRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/restore-trash",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: restoreTrashRequest } },
    },
  },
  responses: responseDefinitions,
});
const purgeTrashRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/purge-trash",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: purgeTrashRequest } },
    },
  },
  responses: responseDefinitions,
});
const trashListRoute = createRoute({
  method: "get",
  path: "/api/v1/trash",
  responses: {
    200: {
      content: { "application/json": { schema: trashListResponse } },
      description: "Physical Trash entries",
    },
    400: responseDefinitions[400],
    404: responseDefinitions[404],
    409: responseDefinitions[409],
    500: responseDefinitions[500],
    503: responseDefinitions[503],
  },
});
const undoRoute = createRoute({
  method: "post",
  path: "/api/v1/operations/undo",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: undoRequest } },
    },
  },
  responses: responseDefinitions,
});

function statusFor(error: ChangeError): 400 | 404 | 409 | 503 {
  if (
    [
      "vault_path_not_found",
      "revision_not_found",
      "revision_content_unavailable",
    ].includes(error.code)
  )
    return 404;
  if (error.code === "operation_pending") return 503;
  if (
    error.code === "revision_conflict" ||
    error.code === "batch_duplicate_partial" ||
    error.code === "batch_move_partial" ||
    error.code === "batch_upload_partial" ||
    error.code === "batch_trash_partial" ||
    error.code === "batch_undo_partial" ||
    error.code === "destination_exists" ||
    error.code === "operation_id_conflict" ||
    error.code === "operation_not_undoable" ||
    error.code === "confirmation_expired" ||
    error.code === "confirmation_invalid" ||
    error.code === "confirmation_required" ||
    error.code === "confirmation_stale" ||
    error.code === "reference_analysis_incomplete"
  ) {
    return 409;
  }
  return 400;
}

async function handle<T extends Record<string, unknown>>(
  context: Context,
  coordinator: ChangeCoordinator | undefined,
  operation: (coordinator: ChangeCoordinator) => Promise<T>,
) {
  if (!coordinator) {
    return context.json({ code: "mutation_unavailable" }, 503);
  }
  try {
    return context.json(await operation(coordinator), 200);
  } catch (error) {
    if (error instanceof ChangeError) {
      return context.json({ code: error.code }, statusFor(error));
    }
    const requestId = context.req.header("x-request-id") ?? randomUUID();
    console.error({
      level: "error",
      message: "unexpected mutation failure",
      requestId,
      error,
    });
    return context.json({ code: "internal_error" }, 500);
  }
}

export function registerOperationRoutes(
  app: OpenAPIHono,
  allowedOrigin: string,
  coordinator?: ChangeCoordinator,
  ledger?: Ledger,
): void {
  app.use("/api/v1/operations/*", async (context, next) => {
    const origin = context.req.header("Origin");
    const fetchSite = context.req.header("Sec-Fetch-Site");
    if (origin !== undefined && origin !== allowedOrigin) {
      return context.json({ code: "origin_forbidden" }, 403);
    }
    if (fetchSite?.toLowerCase() === "cross-site") {
      return context.json({ code: "origin_forbidden" }, 403);
    }
    await next();
    const tool = context.req.path.split("/").at(-1) ?? "";
    if (
      !ledger ||
      context.req.method !== "POST" ||
      tool.endsWith("-preview") ||
      tool.endsWith("-candidates")
    )
      return;
    const input = context.req
      .header("Content-Type")
      ?.startsWith("application/json")
      ? await context.req.json().catch(() => ({}))
      : context.req.query();
    const result = await context.res
      .clone()
      .json()
      .catch(() => ({}));
    if (
      result.replayed ||
      result.code === "invalid_request" ||
      !input ||
      typeof input !== "object"
    )
      return;
    const entries =
      input.items ??
      input.moves ??
      result.uploadedEntries ??
      result.movedEntries ??
      result.duplicatedEntries ??
      result.trashedEntries ??
      result.savedEntries;
    const paths = Array.isArray(entries)
      ? entries
          .map(
            (item: {
              path?: string;
              sourcePath?: string;
              destinationPath?: string;
              originalPath?: string;
            }) =>
              item.sourcePath
                ? `${item.sourcePath} → ${item.destinationPath}`
                : (item.path ?? item.originalPath),
          )
          .filter(Boolean)
          .join(", ")
      : input.sourcePath
        ? `${input.sourcePath} → ${input.destinationPath}`
        : undefined;
    const revisionEntries = result.savedEntries ?? result.uploadedEntries;
    ledger.recordMcpAudit({
      client: typeof input.client === "string" ? input.client : "browser",
      tool,
      target:
        paths ??
        result.path ??
        input.path ??
        input.trashId ??
        input.targetOperationId ??
        input.parentPath ??
        "",
      operationId:
        typeof input.operationId === "string" ? input.operationId : undefined,
      revision:
        result.revision ??
        (Array.isArray(revisionEntries)
          ? JSON.stringify(
              revisionEntries.map(
                (entry: { revision: string }) => entry.revision,
              ),
            )
          : undefined),
      success: context.res.ok,
    });
  });
  app.openapi(saveRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.saveText(context.req.valid("json")),
    ),
  );
  app.openapi(batchSaveRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.saveTexts(context.req.valid("json")),
    ),
  );
  app.openapi(linkRepairCandidatesRoute, (context) =>
    handle(context, coordinator, (service) => service.findLinkRepairs()),
  );
  app.openapi(linkRepairPreviewRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.previewLinkRepair(context.req.valid("json")),
    ),
  );
  app.openapi(linkRepairRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.repairLinks(context.req.valid("json")),
    ),
  );
  app.openapi(timestampRepairPreviewRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.previewTimestampRepair(context.req.valid("json")),
    ),
  );
  app.openapi(timestampRepairRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.repairTimestamps(context.req.valid("json")),
    ),
  );
  app.openapi(restoreRevisionRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.restoreRevision(context.req.valid("json")),
    ),
  );
  app.openapi(createFileRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.createFile(context.req.valid("json")),
    ),
  );
  app.openapi(uploadFileRoute, async (context) => {
    if (
      context.req
        .header("Content-Type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase() !== "application/octet-stream"
    ) {
      return context.json({ code: "invalid_request" }, 400);
    }
    const { deduplicate, exactPath, ...input } = context.req.valid("query");
    const content = new Uint8Array(await context.req.arrayBuffer());
    return handle(context, coordinator, (service) =>
      service.uploadFile({
        ...input,
        content,
        deduplicate: deduplicate !== "false",
        exactPath: exactPath === "true",
      }),
    );
  });
  app.openapi(batchUploadFileRoute, async (context) => {
    if (
      context.req
        .header("Content-Type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase() !== "application/octet-stream"
    )
      return context.json({ code: "invalid_request" }, 400);
    const { exactPath, ...request } = context.req.valid("query");
    return handle(context, coordinator, (service) =>
      service.uploadBatchFile({
        ...request,
        exactPath: exactPath === "true",
        stream: context.req.raw.body ?? new Blob([]).stream(),
      }),
    );
  });
  app.openapi(batchUploadRoute, async (context) => {
    const { parentPath = "", exactPath, ...input } = context.req.valid("query");
    const validated = context.req.valid("form");
    const files = Array.isArray(validated.files)
      ? validated.files
      : [validated.files];
    const items = await Promise.all(
      files.map(async (file) => ({
        path: parentPath ? `${parentPath}/${file.name}` : file.name,
        content: new Uint8Array(await file.arrayBuffer()),
      })),
    );
    return handle(context, coordinator, (service) =>
      service.uploadFiles({ ...input, items, exactPath: exactPath === "true" }),
    );
  });
  app.openapi(createDirectoryRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.createDirectory(context.req.valid("json")),
    ),
  );
  app.openapi(moveRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.moveEntry(context.req.valid("json")),
    ),
  );
  app.openapi(movePreviewRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.previewMove(context.req.valid("json")),
    ),
  );
  app.openapi(batchMoveRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.moveEntries(context.req.valid("json")),
    ),
  );
  app.openapi(batchMovePreviewRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.previewMoveEntries(context.req.valid("json")),
    ),
  );
  app.openapi(duplicateRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.duplicateEntry(context.req.valid("json")),
    ),
  );
  app.openapi(batchDuplicateRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.duplicateEntries(context.req.valid("json")),
    ),
  );
  app.openapi(trashRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.trashEntry(context.req.valid("json")),
    ),
  );
  app.openapi(batchTrashRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.trashEntries(context.req.valid("json")),
    ),
  );
  app.openapi(restoreTrashRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.restoreTrash(context.req.valid("json")),
    ),
  );
  app.openapi(purgeTrashRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.purgeTrash(context.req.valid("json")),
    ),
  );
  app.openapi(trashListRoute, (context) =>
    handle(context, coordinator, (service) => service.listTrash()),
  );
  app.openapi(undoRoute, (context) =>
    handle(context, coordinator, (service) =>
      service.undoOperation(context.req.valid("json")),
    ),
  );
}
