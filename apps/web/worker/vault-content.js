import { FOREGROUND_REQUEST_TIMEOUT_MS } from "../src/api/foreground-budget";
import { localFileView } from "../src/storage/local-file-view";

function idbResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function existingDatabase(name) {
  if (typeof indexedDB.databases !== "function") return null;
  if (!(await indexedDB.databases()).some((database) => database.name === name))
    return null;
  return idbResult(indexedDB.open(name));
}

async function cachedVaultContent(path, request, signal) {
  signal.throwIfAborted();
  const segments = path.split("/");
  if (
    path.includes("\\") ||
    path.includes("\0") ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  )
    return null;
  const database = await existingDatabase("slate");
  if (!database) return null;
  let replica;
  let bytes;
  let normalizedText = false;
  try {
    // Until the page converts the database, records still hold bytes inline.
    const snapshotStore = database.objectStoreNames.contains("byteSnapshots");
    const transaction = database.transaction(
      [
        "replica",
        "pendingOperations",
        "conflicts",
        "drafts",
        "moveIntents",
        ...(snapshotStore ? ["byteSnapshots"] : []),
      ],
      "readonly",
    );
    const storedBytes = async (value) => {
      if (ArrayBuffer.isView(value)) return value;
      if (!snapshotStore || typeof value?.byteSnapshotId !== "string")
        return undefined;
      return (
        await idbResult(
          transaction.objectStore("byteSnapshots").get(value.byteSnapshotId),
        )
      )?.bytes;
    };
    const [storedReplica, moves, operations, conflicts, draft] =
      await Promise.all([
        idbResult(transaction.objectStore("replica").get(path)),
        idbResult(transaction.objectStore("moveIntents").getAll()),
        idbResult(transaction.objectStore("pendingOperations").getAll()),
        idbResult(transaction.objectStore("conflicts").getAll()),
        idbResult(transaction.objectStore("drafts").get(path)),
      ]);
    signal.throwIfAborted();
    const view = localFileView(operations, moves, conflicts).at(path, draft);
    const original = view.original;
    replica = original?.replica ?? storedReplica;
    const editable = replica?.kind === "text" || replica?.kind === "html";
    if (editable && view.text !== undefined) {
      bytes = new TextEncoder().encode(view.text);
      normalizedText = true;
    } else if (original) {
      bytes = await storedBytes(original.content);
      normalizedText = editable;
    } else {
      const recovery =
        !view.write && replica?.uploadOperationId
          ? conflicts.find(
              (item) => item.operationId === replica.uploadOperationId,
            )?.upload
          : undefined;
      const upload =
        view.upload ??
        recovery?.files?.find((file) => file.path === path) ??
        recovery;
      if (upload) bytes = await storedBytes(upload.content);
    }
  } finally {
    database.close();
  }
  if (
    !replica ||
    replica.onlineOnly ||
    replica.entryType !== "file" ||
    !["binary", "text", "html"].includes(replica.kind)
  )
    return null;
  signal.throwIfAborted();
  if (!bytes) {
    if (typeof navigator.storage?.getDirectory === "function") {
      let directory = await navigator.storage.getDirectory();
      for (const segment of segments.slice(0, -1))
        directory = await directory.getDirectoryHandle(segment);
      const handle = await directory.getFileHandle(segments.at(-1));
      const file = await handle.getFile();
      signal.throwIfAborted();
      bytes = new Uint8Array(await file.arrayBuffer());
    } else {
      const fallback = await existingDatabase("slate-local-vault");
      if (!fallback) return null;
      try {
        bytes = (
          await idbResult(
            fallback
              .transaction("files", "readonly")
              .objectStore("files")
              .get(path),
          )
        )?.content;
      } finally {
        fallback.close();
      }
    }
    normalizedText = replica.kind === "text" || replica.kind === "html";
  }
  if (bytes && normalizedText) {
    const format = replica.textFormat;
    if (format?.encoding === "utf-16le" || format?.encoding === "utf-16be") {
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
      const offset = format.bom ? 2 : 0;
      bytes = new Uint8Array(offset + text.length * 2);
      const littleEndian = format.encoding === "utf-16le";
      if (format.bom) bytes.set(littleEndian ? [0xff, 0xfe] : [0xfe, 0xff]);
      for (let index = 0; index < text.length; index += 1) {
        const unit = text.charCodeAt(index);
        bytes[offset + index * 2] = littleEndian ? unit & 0xff : unit >> 8;
        bytes[offset + index * 2 + 1] = littleEndian ? unit >> 8 : unit & 0xff;
      }
    } else if (format?.bom) {
      const withBom = new Uint8Array(bytes.length + 3);
      withBom.set([0xef, 0xbb, 0xbf]);
      withBom.set(bytes, 3);
      bytes = withBom;
    }
  }
  if (!bytes) return null;
  const mediaType = /^(image\/|audio\/|video\/|application\/pdf$)/.test(
    replica.mediaType ?? "",
  )
    ? replica.mediaType
    : "application/octet-stream";
  const headers = {
    "Content-Type": mediaType,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Accept-Ranges": "bytes",
    ...(mediaType === "image/svg+xml"
      ? { "Content-Security-Policy": "sandbox; default-src 'none'" }
      : {}),
  };
  const range = request.headers.get("Range");
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const suffix = match && !match[1] ? Number(match[2]) : null;
    const start =
      suffix !== null ? Math.max(0, bytes.length - suffix) : Number(match?.[1]);
    const end =
      suffix !== null || !match?.[2] ? bytes.length - 1 : Number(match[2]);
    if (
      !match ||
      (!match[1] && !match[2]) ||
      (suffix !== null && (!Number.isSafeInteger(suffix) || suffix < 1)) ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start > end ||
      start >= bytes.length
    )
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${bytes.length}` },
      });
    const lastByte = Math.min(end, bytes.length - 1);
    return new Response(
      request.method === "HEAD" ? null : bytes.slice(start, lastByte + 1),
      {
        status: 206,
        headers: {
          ...headers,
          "Content-Length": String(lastByte - start + 1),
          "Content-Range": `bytes ${start}-${lastByte}/${bytes.length}`,
        },
      },
    );
  }
  return new Response(request.method === "HEAD" ? null : bytes, {
    headers: { ...headers, "Content-Length": String(bytes.length) },
  });
}

async function readDeviceResponse(path, request, signal) {
  const read = () => cachedVaultContent(path, request, signal);
  return navigator.locks
    ? navigator.locks.request(
        "slate-local-data-session",
        { mode: "shared", signal },
        () =>
          navigator.locks.request("slate-browser-mutation", { signal }, read),
      )
    : read();
}

function requireContent(response) {
  if (!response?.ok) throw new Error("content_unavailable");
  return response;
}

async function serveVaultContent(request, path) {
  request.signal.throwIfAborted();
  const network = new AbortController();
  const server = fetch(request, {
    // Adding a signal to a no-cors request would strip the browser’s Range header.
    mode: "same-origin",
    signal: AbortSignal.any([request.signal, network.signal]),
  }).then(requireContent);

  let timer;
  try {
    const early = await Promise.race([
      server.catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(resolve, FOREGROUND_REQUEST_TIMEOUT_MS);
      }),
    ]);
    if (early) return early;
  } finally {
    clearTimeout(timer);
  }

  request.signal.throwIfAborted();
  const device = new AbortController();
  const signal = AbortSignal.any([request.signal, device.signal]);
  const aborted = new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
  const local = readDeviceResponse(path, request, signal).catch(() => null);
  try {
    const available = Promise.any([
      server.then((response) => ({ response, local: false })),
      local.then(requireContent).then((response) => ({
        response,
        local: true,
      })),
    ]);
    const first = await Promise.race([available, aborted]);
    if (first.local) network.abort();
    return first.response;
  } catch {
    request.signal.throwIfAborted();
    return (await local) ?? new Response(null, { status: 503 });
  } finally {
    device.abort();
  }
}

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
