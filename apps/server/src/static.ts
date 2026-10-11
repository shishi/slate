import { lstat, readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { OpenAPIHono } from "@hono/zod-openapi";

type FileLookup =
  | { kind: "file"; path: string }
  | { kind: "missing" }
  | { kind: "blocked" };

function isBelow(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return (
    fromRoot !== ".." &&
    !fromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(fromRoot)
  );
}

async function lookupFile(
  root: string,
  requestedPath: string,
): Promise<FileLookup> {
  const candidate = resolve(root, requestedPath);
  if (!isBelow(root, candidate)) return { kind: "blocked" };
  try {
    const status = await lstat(candidate);
    if (status.isSymbolicLink() || !status.isFile()) return { kind: "blocked" };
    const canonical = await realpath(candidate);
    if (canonical !== candidate || !isBelow(root, canonical)) {
      return { kind: "blocked" };
    }
    return { kind: "file", path: canonical };
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return { kind: "missing" };
    }
    return { kind: "blocked" };
  }
}

function contentType(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".webmanifest":
      return "application/manifest+json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".wasm":
      return "application/wasm";
    default:
      return "application/octet-stream";
  }
}

function cacheControl(requestedPath: string, fallback: boolean): string {
  if (fallback || requestedPath === "index.html") return "no-cache";
  if (
    requestedPath.startsWith(`assets${sep}`) ||
    requestedPath.startsWith("assets/")
  ) {
    return "public, max-age=31536000, immutable";
  }
  return "public, max-age=3600";
}

function decodePath(pathname: string): string | undefined {
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded.includes("\0") || decoded.includes("\\")) return undefined;
    return decoded.replace(/^\/+/, "");
  } catch {
    return undefined;
  }
}

export async function registerStaticWeb(
  app: OpenAPIHono,
  configuredRoot: string | undefined,
  runOrigin?: string,
): Promise<void> {
  if (!configuredRoot) return;

  let root: string;
  try {
    root = await realpath(configuredRoot);
    const status = await lstat(root);
    if (!status.isDirectory()) throw new Error("not_directory");
  } catch {
    throw new Error("web_root_unavailable");
  }

  const index = await lookupFile(root, "index.html");
  if (index.kind !== "file") throw new Error("web_index_unavailable");

  app.all("*", async (context) => {
    const pathname = new URL(context.req.url).pathname;
    const requestedPath = decodePath(pathname);
    if (requestedPath === undefined) return context.notFound();
    if (requestedPath === "api" || requestedPath.startsWith("api/")) {
      return context.notFound();
    }
    if (context.req.method !== "GET" && context.req.method !== "HEAD") {
      return context.body(null, 405, { Allow: "GET, HEAD" });
    }
    let fallback = requestedPath === "";
    let file = fallback ? index : await lookupFile(root, requestedPath);
    if (file.kind === "blocked") return context.notFound();
    if (file.kind === "missing") {
      if (
        requestedPath === "assets" ||
        requestedPath.startsWith("assets/") ||
        requestedPath.startsWith(".well-known/")
      ) {
        return context.notFound();
      }
      if (extname(requestedPath) !== "") return context.notFound();
      fallback = true;
      file = index;
    }
    if (file.kind !== "file") return context.notFound();

    const body = await readFile(file.path);
    const headers = {
      "Cache-Control": cacheControl(requestedPath, fallback),
      "Content-Length": String(body.byteLength),
      "Content-Type": contentType(file.path),
      "X-Content-Type-Options": "nosniff",
      ...(runOrigin
        ? { "Content-Security-Policy": `frame-src 'self' ${runOrigin}` }
        : {}),
    };
    if (context.req.method === "HEAD") {
      return context.body(null, 200, headers);
    }
    return context.body(body, 200, headers);
  });
}
