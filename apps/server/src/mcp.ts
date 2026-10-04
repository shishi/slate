import { createHash, randomUUID } from "node:crypto";
import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createMcpHandler,
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import type { MiddlewareHandler } from "hono";
import { parseDocument } from "yaml";
import { z } from "zod";
import { splitFrontmatter } from "../../../shared/frontmatter";
import { hasMarkdownExtension } from "../../../shared/markdown-path";
import {
  type ChangeCoordinator,
  ChangeError,
} from "./change/change-coordinator";
import type { ServerConfig } from "./config";
import { VaultError } from "./domain/errors";
import { validateVaultPath } from "./domain/path-policy";
import type { Ledger } from "./storage/ledger";
import {
  isExcludedVaultEntry,
  MAX_READ_BYTES,
  type VaultReader,
} from "./vault/vault-reader";
import type { VaultScanner } from "./vault/vault-scanner";

function errorCode(error: unknown): string {
  return error instanceof ChangeError || error instanceof VaultError
    ? error.code
    : error instanceof Error && /^[a-z_]+$/.test(error.message)
      ? error.message
      : "mcp_request_failed";
}

export function registerMcpRoutes(
  app: OpenAPIHono,
  config: ServerConfig,
  reader: VaultReader,
  scanner: VaultScanner,
  ledger?: Ledger,
  coordinator?: ChangeCoordinator,
): void {
  const origin = new URL(config.allowedOrigin);
  if (
    origin.protocol !== "https:" ||
    !origin.hostname.endsWith(".ts.net") ||
    !ledger ||
    !coordinator
  )
    return;
  const pathSchema = z.string().min(1);
  const uploads = new Map<
    string,
    {
      path: string;
      byteLength: number;
      revision: string;
      client: string;
      operationId: string;
      expiresAtMs: number;
    }
  >();
  const publishedPath = (path: string) => {
    validateVaultPath(path);
    if (path.split("/").some(isExcludedVaultEntry))
      throw new Error("vault_path_not_found");
  };
  const published = async (path: string) => {
    publishedPath(path);
    if (
      !(await reader.listTree()).some(
        (entry) => entry.path === path && entry.type !== "directory",
      )
    )
      throw new Error("vault_path_not_found");
  };
  const read = async (path: string, includeBinary = false) => {
    await published(path);
    const file = await reader.read(path);
    if (!includeBinary || file.kind !== "binary" || file.size > MAX_READ_BYTES)
      return file;
    const opened = await reader.openContent(path);
    try {
      if (opened.size > MAX_READ_BYTES)
        return { ...file, size: opened.size, revision: opened.revision };
      const bytes = await new Response(
        opened.stream([0, MAX_READ_BYTES]),
      ).arrayBuffer();
      if (bytes.byteLength > MAX_READ_BYTES) return reader.read(path);
      return {
        ...file,
        revision: opened.revision,
        size: bytes.byteLength,
        contentBase64: Buffer.from(bytes).toString("base64"),
      };
    } finally {
      await opened.close();
    }
  };
  const api = async (route: string, query: Record<string, string> = {}) => {
    const response = await app.request(
      `${route}?${new URLSearchParams(query)}`,
    );
    const body = await response.json();
    if (!response.ok)
      throw new Error(
        typeof body.code === "string" ? body.code : "mcp_request_failed",
      );
    return body;
  };
  const handler = createMcpHandler(({ requestInfo }) => {
    const server = new McpServer({ name: "slate", version: config.version });
    const audit = async <T>(
      tool: string,
      target: string,
      operation: () => Promise<T>,
      operationId?: string,
      client?: string,
    ): Promise<T> => {
      const identity =
        client ??
        server.server.getClientVersion()?.name ??
        requestInfo?.headers.get("User-Agent") ??
        "mcp";
      try {
        const result = await operation();
        ledger.recordMcpAudit({
          tool,
          target,
          operationId,
          client: identity,
          success: true,
          revision:
            typeof result === "object" &&
            result &&
            "revision" in result &&
            typeof result.revision === "string"
              ? result.revision
              : undefined,
        });
        return result;
      } catch (error) {
        ledger.recordMcpAudit({
          tool,
          target,
          operationId,
          client: identity,
          success: false,
        });
        throw new Error(errorCode(error));
      }
    };
    const tool = <T extends z.ZodRawShape>(
      name: string,
      description: string,
      shape: T,
      run: (args: z.infer<z.ZodObject<T>>) => Promise<unknown>,
      writes = false,
    ) => {
      server.registerTool(
        name,
        {
          description,
          inputSchema: z.object(shape),
          annotations: {
            readOnlyHint: !writes,
            destructiveHint: writes,
            idempotentHint:
              !name.startsWith("preview_") && name !== "create_upload_url",
            openWorldHint: false,
          },
        },
        async (args) => {
          try {
            const value = await audit(
              name,
              "path" in args && typeof args.path === "string"
                ? args.path
                : "moves" in args && Array.isArray(args.moves)
                  ? JSON.stringify(
                      args.moves.map((move) => ({
                        sourcePath: move.sourcePath,
                        destinationPath: move.destinationPath,
                      })),
                    )
                  : "items" in args && Array.isArray(args.items)
                    ? JSON.stringify(args.items.map((item) => item.path))
                    : "vault",
              () => run(args),
              "operationId" in args && typeof args.operationId === "string"
                ? args.operationId
                : undefined,
              "client" in args && typeof args.client === "string"
                ? args.client
                : undefined,
            );
            const structuredContent =
              typeof value === "object" && value !== null ? value : { value };
            return {
              content: [{ type: "text" as const, text: JSON.stringify(value) }],
              structuredContent: structuredContent as Record<string, unknown>,
            };
          } catch (error) {
            const code =
              error instanceof Error ? error.message : "mcp_request_failed";
            return {
              content: [{ type: "text" as const, text: code }],
              isError: true,
            };
          }
        },
      );
    };
    tool(
      "list_files",
      "List the published Vault tree; excludes internal management files.",
      {},
      async () => ({ entries: await reader.listTree() }),
    );
    tool(
      "read_file",
      "Read text or metadata. Binary bytes require includeBinary and are limited to 50 MiB.",
      { path: pathSchema, includeBinary: z.boolean().optional() },
      ({ path, includeBinary }) => read(path, includeBinary),
    );
    tool(
      "search",
      "Search published file names and text using the Slate search semantics.",
      {
        query: z.string().min(1),
        mode: z.enum(["text", "regex"]).optional(),
        path: pathSchema.optional(),
      },
      (args) =>
        api("/api/v1/search", {
          query: args.query,
          ...(args.mode ? { mode: args.mode } : {}),
          ...(args.path ? { path: args.path } : {}),
        }),
    );
    tool(
      "get_frontmatter",
      "Read Markdown frontmatter without changing file bytes.",
      { path: pathSchema },
      async ({ path }) => {
        if (!hasMarkdownExtension(path))
          throw new Error("unsupported_file_type");
        const file = await read(path);
        if (file.kind !== "text") throw new Error("unsupported_file_type");
        const yaml = splitFrontmatter(file.content);
        const document = parseDocument(yaml?.yaml ?? "");
        if (document.errors.length) throw new Error("invalid_frontmatter");
        return { path, revision: file.revision, frontmatter: document.toJS() };
      },
    );
    tool(
      "get_links",
      "Read outgoing links, backlinks and broken links with analysis status.",
      { path: pathSchema },
      async ({ path }) => {
        await published(path);
        if (scanner.state.status !== "running") await scanner.start();
        return scanner.referencesFor(path);
      },
    );
    tool(
      "list_revisions",
      "List retained revisions for a published Vault file.",
      { path: pathSchema },
      async ({ path }) => {
        publishedPath(path);
        return coordinator.listRevisions(path);
      },
    );
    tool(
      "read_revision",
      "Explicitly read a historical revision. Binary bytes require includeBinary and are limited to 50 MiB.",
      {
        path: pathSchema,
        revision: z.string().regex(/^[0-9a-f]{64}$/),
        includeBinary: z.boolean().optional(),
      },
      async ({ path, revision, includeBinary }) => {
        publishedPath(path);
        const file = await coordinator.readRevision(path, revision);
        if (
          !includeBinary ||
          file.kind !== "binary" ||
          file.size > 50 * 1024 * 1024
        )
          return file;
        const opened = await coordinator.openRevisionContent(path, revision);
        try {
          if (opened.size > 50 * 1024 * 1024) return file;
          return {
            ...file,
            contentBase64: Buffer.from(
              await new Response(opened.stream()).arrayBuffer(),
            ).toString("base64"),
          };
        } finally {
          await opened.close();
        }
      },
    );
    tool(
      "list_trash",
      "Explicitly list recoverable Trash entries without purging them.",
      {},
      () => coordinator.listTrash(),
    );
    tool(
      "list_conflicts",
      "Explicitly list server operation conflicts; browser drafts stay on their device.",
      {},
      async () => ({
        conflicts: ledger
          .listOperations()
          .filter(
            (operation) =>
              operation.state === "conflict" &&
              !operation.payload.conflictDiscardedBy,
          )
          .map(
            ({
              operationId,
              kind,
              sourcePath,
              destinationPath,
              intendedRevision,
              observedAt,
            }) => ({
              operationId,
              kind,
              sourcePath,
              destinationPath,
              revision: intendedRevision,
              observedAt,
            }),
          ),
      }),
    );
    tool(
      "list_orphan_assets",
      "Explicitly list unreferenced asset candidates with analysis status.",
      {},
      async () => {
        if (scanner.state.status !== "running") await scanner.start();
        const state = scanner.state;
        return {
          analysisComplete: state.orphanAnalysisComplete,
          candidates: state.orphanAssets,
        };
      },
    );
    tool(
      "save_text",
      "Immediately save text using its base revision and an idempotent operation ID. Does not force overwrite.",
      {
        path: pathSchema,
        baseRevision: z.string().min(1),
        operationId: z.string().min(1),
        client: z.string().min(1),
        content: z.string(),
      },
      async (args) => {
        publishedPath(args.path);
        return coordinator.saveText({ ...args, actor: "mcp" });
      },
      true,
    );
    const moveSchema = z.object({
      sourcePath: pathSchema,
      destinationPath: pathSchema,
      baseRevision: z.string().optional(),
    });
    const movesSchema = z.array(moveSchema).min(1);
    const clientSchema = z.string().min(1);
    const confirmationSchema = z.string().uuid();
    tool(
      "create_upload_url",
      "Create a single-use HTTPS PUT URL for raw attachment bytes, valid for five minutes and up to 50 MiB. Declare byteLength and SHA-256 revision. A fresh URL with the same operation ID and identical bytes can recover a lost response.",
      {
        path: pathSchema,
        byteLength: z
          .number()
          .int()
          .min(0)
          .max(50 * 1024 * 1024),
        revision: z.string().regex(/^[0-9a-f]{64}$/),
        client: clientSchema,
        operationId: z.string().min(1),
      },
      async (args) => {
        publishedPath(args.path);
        const now = Date.now();
        for (const [id, ticket] of uploads)
          if (ticket.expiresAtMs <= now) uploads.delete(id);
        const id = randomUUID();
        const expiresAtMs = now + 5 * 60_000;
        uploads.set(id, { ...args, expiresAtMs });
        return {
          url: `${origin.origin}/mcp/uploads/${id}`,
          method: "PUT",
          expiresAt: new Date(expiresAtMs).toISOString(),
          byteLength: args.byteLength,
          revision: args.revision,
        };
      },
    );
    const validateMoves = (
      moves: Array<{ sourcePath: string; destinationPath: string }>,
    ) => {
      for (const move of moves) {
        publishedPath(move.sourcePath);
        publishedPath(move.destinationPath);
      }
    };
    tool(
      "preview_move",
      "Preview moves and all affected links. Confirmation is bound to the client and current file revisions for at most five minutes.",
      {
        moves: movesSchema,
        client: clientSchema,
        autoUpdateLinks: z.boolean().optional(),
      },
      async (args) => {
        validateMoves(args.moves);
        return coordinator.previewMoveEntries({ ...args, actor: "mcp" });
      },
    );
    tool(
      "confirm_move",
      "Execute a previewed move once. Reject the entire plan if any target or affected link source changed.",
      {
        moves: movesSchema,
        client: clientSchema,
        confirmationId: confirmationSchema,
        operationId: z.string().min(1),
      },
      async (args) => {
        validateMoves(args.moves);
        return coordinator.moveEntries({ ...args, actor: "mcp" });
      },
      true,
    );
    tool(
      "preview_link_repair",
      "Preview batch link repair for externally moved files with retained revision evidence. Confirmation expires in five minutes.",
      { moves: movesSchema, client: clientSchema },
      async (args) => {
        validateMoves(args.moves);
        return coordinator.previewLinkRepair({ ...args, actor: "mcp" });
      },
    );
    tool(
      "confirm_link_repair",
      "Apply a previewed batch link repair once, only while every affected revision and target still matches.",
      {
        client: clientSchema,
        confirmationId: confirmationSchema,
        operationId: z.string().min(1),
      },
      (args) => coordinator.repairLinks({ ...args, actor: "mcp" }),
      true,
    );
    const trashItemSchema = z.object({
      path: pathSchema,
      baseRevision: z.string().optional(),
    });
    tool(
      "preview_trash",
      "Preview Trash for files or directories with their current revisions. Confirmation expires in five minutes.",
      { items: z.array(trashItemSchema).min(1), client: clientSchema },
      async (args) => {
        for (const item of args.items) publishedPath(item.path);
        return coordinator.previewTrashEntries({ ...args, actor: "mcp" });
      },
    );
    tool(
      "confirm_trash",
      "Move the exact previewed files or directories to Trash once. Reject all targets if any revision changed.",
      {
        items: z
          .array(trashItemSchema.extend({ baseRevision: z.string().min(1) }))
          .min(1),
        client: clientSchema,
        confirmationId: confirmationSchema,
        operationId: z.string().min(1),
      },
      async (args) => {
        for (const item of args.items) publishedPath(item.path);
        return coordinator.trashEntries({ ...args, actor: "mcp" });
      },
      true,
    );
    tool(
      "preview_discard_conflicts",
      "Preview removal of server operation conflicts from the conflict list. Preserve Vault files, retained history and recovery content. Confirmation expires in five minutes.",
      { operationIds: z.array(z.string().min(1)).min(1), client: clientSchema },
      (args) => coordinator.previewDiscardConflicts({ ...args, actor: "mcp" }),
    );
    tool(
      "confirm_discard_conflicts",
      "Discard the previewed operation conflicts once if their records and affected Vault targets still match. Preserve all Vault and recovery bytes; browser drafts are not affected.",
      {
        confirmationId: confirmationSchema,
        operationId: z.string().min(1),
        client: clientSchema,
      },
      (args) => coordinator.discardConflicts({ ...args, actor: "mcp" }),
      true,
    );
    server.registerResource(
      "vault",
      "slate://vault",
      { description: "Published Vault tree", mimeType: "application/json" },
      async (uri) => {
        const value = await audit("resources/read", uri.href, async () => ({
          entries: await reader.listTree(),
        }));
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(value),
            },
          ],
        };
      },
    );
    server.registerResource(
      "file",
      new ResourceTemplate("slate://vault/{path}", {
        list: async () => ({
          resources: (await reader.listTree())
            .filter((entry) => entry.type !== "directory")
            .map((entry) => ({
              name: entry.path,
              uri: `slate://vault/${encodeURIComponent(entry.path)}`,
            })),
        }),
      }),
      {
        description:
          "Text file or file metadata; no automatic binary embedding",
      },
      async (uri, variables) => {
        const path = decodeURIComponent(String(variables.path));
        const file = await audit("resources/read", path, () => read(path));
        return {
          contents: [
            {
              uri: uri.href,
              mimeType:
                file.kind === "text"
                  ? /\.md$/i.test(path)
                    ? "text/markdown"
                    : /\.html?$/i.test(path)
                      ? "text/html"
                      : "text/plain"
                  : "application/json",
              text: file.kind === "text" ? file.content : JSON.stringify(file),
              _meta: { revision: file.revision },
            },
          ],
        };
      },
    );
    return server;
  });
  const enforceOrigin: MiddlewareHandler = async (context, next) => {
    // Tailnet membership is enforced by the host's private Tailscale Serve
    // listener. A container sees the bridge peer, not the original tailnet IP.
    if (
      new URL(context.req.url).host !== origin.host ||
      (context.req.header("Origin") &&
        context.req.header("Origin") !== origin.origin)
    )
      return context.json({ code: "mcp_tailnet_required" }, 403);
    await next();
  };
  app.use("/mcp", enforceOrigin);
  app.use("/mcp/*", enforceOrigin);
  app.all("/mcp", (context) => handler.fetch(context.req.raw));
  app.put("/mcp/uploads/:id", async (context) => {
    const id = context.req.param("id");
    const ticket = uploads.get(id);
    uploads.delete(id);
    if (!ticket) return context.json({ code: "upload_url_invalid" }, 410);
    try {
      if (ticket.expiresAtMs <= Date.now())
        throw new Error("upload_url_expired");
      const bytes = new Uint8Array(ticket.byteLength);
      let offset = 0;
      const stream = context.req.raw.body?.getReader();
      if (stream) {
        try {
          for (;;) {
            const chunk = await stream.read();
            if (chunk.done) break;
            if (offset + chunk.value.byteLength > bytes.byteLength)
              throw new Error("upload_content_mismatch");
            bytes.set(chunk.value, offset);
            offset += chunk.value.byteLength;
          }
        } finally {
          await stream.cancel().catch(() => {});
          stream.releaseLock();
        }
      }
      if (
        offset !== bytes.byteLength ||
        createHash("sha256").update(bytes).digest("hex") !== ticket.revision
      )
        throw new Error("upload_content_mismatch");
      const result = await coordinator.uploadFile({
        path: ticket.path,
        content: bytes,
        client: ticket.client,
        operationId: ticket.operationId,
        actor: "mcp",
        exactPath: true,
        deduplicate: false,
      });
      ledger.recordMcpAudit({
        tool: "upload_file",
        target: ticket.path,
        client: ticket.client,
        operationId: ticket.operationId,
        success: true,
        revision: result.revision,
      });
      return context.json(result);
    } catch (error) {
      ledger.recordMcpAudit({
        tool: "upload_file",
        target: ticket.path,
        client: ticket.client,
        operationId: ticket.operationId,
        success: false,
      });
      const code = errorCode(error);
      return context.json(
        { code },
        code === "upload_url_expired"
          ? 410
          : code === "upload_content_mismatch"
            ? 400
            : error instanceof ChangeError
              ? 409
              : 500,
      );
    }
  });
}
