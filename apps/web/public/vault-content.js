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

async function cachedVaultContent(path, request) {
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
    replica = await idbResult(transaction.objectStore("replica").get(path));
    const moves = await idbResult(
      transaction.objectStore("moveIntents").getAll(),
    );
    const original = moves
      .filter((intent) => intent.offline && !intent.offline.applied)
      .flatMap((intent) => intent.offline.entries)
      .find((entry) => entry.replica.path === path);
    if (original) {
      replica = original.replica;
      bytes = await storedBytes(original.content);
      normalizedText = replica.kind === "text" || replica.kind === "html";
    }
    if (!bytes && replica?.uploadOperationId) {
      const [pending, conflict] = await Promise.all([
        idbResult(
          transaction
            .objectStore("pendingOperations")
            .get(replica.uploadOperationId),
        ),
        idbResult(
          transaction.objectStore("conflicts").get(replica.uploadOperationId),
        ),
      ]);
      const upload = pending?.upload ?? conflict?.upload;
      bytes = await storedBytes(
        upload?.files
          ? upload.files.find((file) => file.path === path)?.content
          : upload?.content,
      );
    }
    if (replica?.kind === "text" || replica?.kind === "html") {
      const [draft, operations, conflicts] = await Promise.all([
        idbResult(transaction.objectStore("drafts").get(path)),
        idbResult(transaction.objectStore("pendingOperations").getAll()),
        idbResult(transaction.objectStore("conflicts").getAll()),
      ]);
      const pending = operations
        .filter(
          (operation) =>
            !operation.serverRequest &&
            !operation.upload?.request &&
            !operation.trash &&
            (operation.path === path ||
              operation.upload?.files?.some((file) => file.path === path)),
        )
        .sort((left, right) => right.createdAt - left.createdAt)[0];
      const conflict = conflicts
        .filter(
          (entry) =>
            entry.path === path &&
            !entry.serverRequest &&
            !entry.upload &&
            !entry.trash &&
            !entry.localBytes,
        )
        .sort((left, right) => right.createdAt - left.createdAt)[0];
      const content =
        draft && (!pending || draft.updatedAt >= pending.createdAt)
          ? draft.content
          : pending && !pending.upload
            ? (pending.resolvedContent ?? pending.content)
            : !pending
              ? conflict?.localValue
              : undefined;
      if (content !== undefined) {
        bytes = new TextEncoder().encode(content);
        normalizedText = true;
      }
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
  if (!bytes) {
    if (typeof navigator.storage?.getDirectory === "function") {
      let directory = await navigator.storage.getDirectory();
      for (const segment of segments.slice(0, -1))
        directory = await directory.getDirectoryHandle(segment);
      const handle = await directory.getFileHandle(segments.at(-1));
      const file = await handle.getFile();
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
    (async () => {
      try {
        const response = await fetch(event.request);
        if (response.ok) return response;
      } catch {
        // Local bytes also serve documents that have not reached the server yet.
      }
      const read = () =>
        cachedVaultContent(url.searchParams.get("path") ?? "", event.request);
      try {
        const response = navigator.locks
          ? await navigator.locks.request(
              "slate-local-data-session",
              { mode: "shared" },
              () => navigator.locks.request("slate-browser-mutation", read),
            )
          : await read();
        if (response) return response;
      } catch {
        // Missing, erased, evicted, or unavailable local bytes remain unavailable.
      }
      return new Response(null, { status: 503 });
    })(),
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
