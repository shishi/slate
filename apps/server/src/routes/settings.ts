import { lstat } from "node:fs/promises";
import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";
import { PROPERTY_TYPES } from "../../../../shared/property-types";
import {
  ChangeError,
  validateMutationPath,
} from "../change/change-coordinator";
import { VaultError } from "../domain/errors";
import { resolveWriteSafePath } from "../domain/path-policy";
import type { Ledger } from "../storage/ledger";

const serverSettings = z
  .object({
    assetDirectory: z.string().min(1),
    autoUpdateLinks: z.boolean().optional(),
    textWarningMiB: z.number().positive().optional(),
    textMaxMiB: z.number().positive().optional(),
  })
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

const propertyTypesResponse = z
  .record(z.string(), z.enum(PROPERTY_TYPES))
  .openapi("PropertyTypes");
const propertyTypeRequest = z
  .object({
    key: z
      .string()
      .refine(
        (key) =>
          !!key.trim() &&
          !/[\r\n]/.test(key) &&
          key !== "created_at" &&
          key !== "updated_at",
      ),
    kind: z.enum(PROPERTY_TYPES).nullable(),
  })
  .openapi("PropertyTypeRequest");
const propertyTypesResponses = {
  200: {
    content: { "application/json": { schema: propertyTypesResponse } },
    description: "Vault property display types",
  },
  503: { ...errorResponse, description: "Settings storage unavailable" },
} as const;
const getPropertyTypes = createRoute({
  method: "get",
  path: "/api/v1/property-types",
  responses: propertyTypesResponses,
});
const putPropertyType = createRoute({
  method: "put",
  path: "/api/v1/property-types",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: propertyTypeRequest } },
    },
  },
  responses: {
    ...propertyTypesResponses,
    400: { ...errorResponse, description: "Invalid property type" },
    403: { ...errorResponse, description: "Mutation origin rejected" },
  } as const,
});

export function registerSettingsRoutes(
  app: OpenAPIHono,
  vaultRoot: string,
  allowedOrigin: string,
  ledger?: Ledger,
): void {
  for (const path of ["/api/v1/settings", "/api/v1/property-types"])
    app.use(path, async (context, next) => {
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
  app.openapi(getPropertyTypes, (context) => {
    if (!ledger) return context.json({ code: "settings_unavailable" }, 503);
    return context.json(ledger.getPropertyTypes(), 200);
  });
  app.openapi(putPropertyType, (context) => {
    if (!ledger) return context.json({ code: "settings_unavailable" }, 503);
    const { key, kind } = context.req.valid("json");
    ledger.setPropertyType(key, kind);
    return context.json(ledger.getPropertyTypes(), 200);
  });
  app.openapi(getSettingsRoute, (context) => {
    if (!ledger) return context.json({ code: "settings_unavailable" }, 503);
    try {
      return context.json(
        {
          assetDirectory: ledger.getAssetDirectory(),
          autoUpdateLinks: ledger.getAutoUpdateLinks(),
          ...ledger.getTextReadSettings(),
        },
        200,
      );
    } catch {
      return context.json({ code: "internal_error" }, 500);
    }
  });
  app.openapi(putSettingsRoute, async (context) => {
    if (!ledger) return context.json({ code: "settings_unavailable" }, 503);
    const { assetDirectory, autoUpdateLinks, textWarningMiB, textMaxMiB } =
      context.req.valid("json");
    try {
      const current = ledger.getTextReadSettings();
      if (
        (textWarningMiB ?? current.textWarningMiB) >
        (textMaxMiB ?? current.textMaxMiB)
      )
        return context.json({ code: "invalid_text_size_limits" }, 400);
      validateMutationPath(assetDirectory);
      const absolute = await resolveWriteSafePath(vaultRoot, assetDirectory);
      if (
        assetDirectory
          .split("/")
          .some(
            (name) =>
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
      ledger.setServerSettings({
        assetDirectory,
        autoUpdateLinks,
        textWarningMiB,
        textMaxMiB,
      });
      return context.json(
        {
          assetDirectory,
          autoUpdateLinks: ledger.getAutoUpdateLinks(),
          ...ledger.getTextReadSettings(),
        },
        200,
      );
    } catch (error) {
      if (error instanceof VaultError || error instanceof ChangeError)
        return context.json({ code: error.code }, 400);
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
        return context.json({ code: "invalid_asset_directory" }, 400);
      }
      return context.json({ code: "internal_error" }, 500);
    }
  });
}
