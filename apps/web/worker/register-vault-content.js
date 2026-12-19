import {
  BLOB_SNAPSHOT_FORMAT,
  CONTENT_READER_QUERY,
} from "../src/sync/vault-content-worker";
import { serveVaultContent } from "./vault-content";

self.addEventListener("message", (event) => {
  if (
    event.data?.type === CONTENT_READER_QUERY &&
    event.data.format === BLOB_SNAPSHOT_FORMAT
  )
    event.ports[0]?.postMessage(BLOB_SNAPSHOT_FORMAT);
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    url.origin !== self.location.origin ||
    url.pathname !== "/api/v1/content" ||
    event.request.headers.get("X-Slate-Server-Content") === "true" ||
    !["GET", "HEAD"].includes(event.request.method)
  )
    return;
  event.respondWith(
    serveVaultContent(event.request, url.searchParams.get("path") ?? ""),
  );
});

// Only content reads need this worker among API requests. Sending the rest
// straight to the network keeps the frequent status checks of open pages
// from holding the outgoing worker busy, which in Chromium stalls
// skipWaiting() and leaves an applied update waiting.
self.addEventListener("install", (event) => {
  if (typeof event.addRoutes !== "function") return;
  event.waitUntil(
    event
      .addRoutes([
        {
          condition: { urlPattern: { pathname: "/api/v1/content" } },
          source: "fetch-event",
        },
        {
          condition: { urlPattern: { pathname: "/api/*" } },
          source: "network",
        },
      ])
      .catch(() => undefined),
  );
});
