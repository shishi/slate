import { lstat } from "node:fs/promises";
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import { VaultError } from "../domain/errors";
import { resolveWriteSafePath } from "../domain/path-policy";
import type { Ledger } from "../storage/ledger";

const serverSettings = z
  .object({ assetDirectory: z.string().min(1) })
  .openapi("ServerSettings");
const settingsError = z.object({ code: z.string() }).openapi("SettingsError");
const errorResponse = {
  content: { "application/json": { schema: settingsError } },
};
const responses = {
  200: {
    content: { "application/json": { schema: serverSettings } },
    description: "Server settings",
  },
  500: { ...errorResponse, description: "Unexpected settings failure" },
  503: { ...errorResponse, description: "Settings storage unavailable" },
} as const;
const getSettingsRoute = createRoute({
  method: "get",
  path: "/api/v1/settings",
  responses,
});
const putSettingsRoute = createRoute({
  method: "put",
  path: "/api/v1/settings",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: serverSettings } },
    },
  },
  responses: {
    ...responses,
    400: { ...errorResponse, description: "Invalid asset directory" },
    403: { ...errorResponse, description: "Mutation origin rejected" },
  } as const,
});

export function registerSettingsRoutes(
  app: OpenAPIHono,
  vaultRoot: string,
  allowedOrigin: string,
  ledger?: Ledger,
): void {
  app.use("/api/v1/settings", async (context, next) => {
    if (context.req.method === "PUT") {
      const origin = context.req.header("Origin");
      const fetchSite = context.req.header("Sec-Fetch-Site");
      if (
        (origin !== undefined && origin !== allowedOrigin) ||
        fetchSite?.toLowerCase() === "cross-site"
      ) {
        return context.json({ code: "origin_forbidden" }, 403);
      }
    }
    await next();
  });
  app.openapi(getSettingsRoute, (context) => {
    if (!ledger) return context.json({ code: "settings_unavailable" }, 503);
    try {
      return context.json({ assetDirectory: ledger.getAssetDirectory() }, 200);
    } catch {
      return context.json({ code: "internal_error" }, 500);
    }
  });
  app.openapi(putSettingsRoute, async (context) => {
    if (!ledger) return context.json({ code: "settings_unavailable" }, 503);
    const { assetDirectory } = context.req.valid("json");
    try {
      const absolute = await resolveWriteSafePath(vaultRoot, assetDirectory);
      if (
        assetDirectory
          .split("/")
          .some(
            (name) =>
              name === ".git" ||
              name === ".DS_Store" ||
              name === "Thumbs.db" ||
              name.endsWith(".swp") ||
              name.endsWith("~") ||
              name.startsWith(".slate-tmp-"),
          )
      ) {
        return context.json({ code: "invalid_asset_directory" }, 400);
      }
      try {
        if (!(await lstat(absolute)).isDirectory()) {
          return context.json({ code: "invalid_asset_directory" }, 400);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      ledger.setAssetDirectory(assetDirectory);
      return context.json({ assetDirectory }, 200);
    } catch (error) {
      if (error instanceof VaultError)
        return context.json({ code: error.code }, 400);
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
        return context.json({ code: "invalid_asset_directory" }, 400);
      }
      return context.json({ code: "internal_error" }, 500);
    }
  });
}
