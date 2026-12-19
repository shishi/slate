import { FOREGROUND_REQUEST_TIMEOUT_MS } from "../src/api/foreground-budget";
import { localFileView } from "../src/storage/local-file-view";
import { readOpfsFile } from "../src/storage/opfs-file";

function idbResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function existingDatabase(name) {
  if (typeof indexedDB === "undefined") return null;
  if (typeof indexedDB.databases !== "function") {
    const opening = indexedDB.open(name);
    let missing = false;
    opening.onupgradeneeded = () => {
      missing = true;
      opening.transaction.abort();
    };
    try {
      return await idbResult(opening);
    } catch (error) {
      if (missing) return null;
      throw error;
    }
  }
  if (!(await indexedDB.databases()).some((database) => database.name === name))
    return null;
  return idbResult(indexedDB.open(name));
}

async function readDeviceSnapshot(path, signal, identify) {
  signal.throwIfAborted();
  const database = await existingDatabase("slate");
  if (!database) return null;
  let replica;
  let localOriginal;
  let bytes;
  let normalizedText = false;
  let cachedBlob;
  let skipsOpfs = false;
  let sharedVault = false;
  let legacyVaultPending = false;
  try {
    // Until the page converts the database, records still hold bytes inline.
    const snapshotStore = database.objectStoreNames.contains("byteSnapshots");
    sharedVault = database.objectStoreNames.contains("fileContents");
    const contentStore = sharedVault ? "fileContents" : "byteSnapshots";
    const transaction = database.transaction(
      [
        "replica",
        "pendingOperations",
        "conflicts",
        "drafts",
        "moveIntents",
        ...(sharedVault ? ["localFiles", "settings"] : []),
        ...(snapshotStore ? [contentStore] : []),
      ],
      "readonly",
    );
    const storedBytes = async (value) => {
      if (ArrayBuffer.isView(value)) return value;
      if (!snapshotStore || typeof value?.byteSnapshotId !== "string")
        return undefined;
      return (
        await idbResult(
          transaction.objectStore(contentStore).get(value.byteSnapshotId),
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
    const owner = replica?.uploadOperationId;
    const recovery =
      owner && conflicts.find((item) => item.operationId === owner)?.upload;
    const uploadOwner =
      view.pending?.upload ??
      (owner &&
        operations.find((operation) => operation.operationId === owner)
          ?.upload) ??
      recovery;
    localOriginal = Boolean(
      replica && !replica.synced && uploadOwner && !uploadOwner.request,
    );
    identify?.(localOriginal);
    const editable = replica?.kind === "text" || replica?.kind === "html";
    if (editable && view.text !== undefined) {
      bytes = new TextEncoder().encode(view.text);
      normalizedText = true;
    } else if (original) {
      bytes = await storedBytes(original.content);
      normalizedText = editable;
    } else {
      const moved = view.write?.offline?.entries.find(
        (entry) => entry.destinationPath === path,
      );
      const upload =
        view.upload ??
        (!view.write &&
          (recovery?.files?.find((file) => file.path === path) ?? recovery));
      if (moved && localOriginal) {
        bytes =
          moved.rewrittenContent === undefined
            ? await storedBytes(moved.content)
            : new TextEncoder().encode(moved.rewrittenContent);
        normalizedText = editable;
      }
      if (upload) bytes = await storedBytes(upload.content);
    }
    if (!bytes && sharedVault && !(identify && localOriginal)) {
      const file = await idbResult(
        transaction.objectStore("localFiles").get(path),
      );
      skipsOpfs = Boolean(
        file &&
          (file.replacesOpfs ||
            (
              await idbResult(
                transaction.objectStore("settings").get("fileStorage"),
              )
            )?.value === "indexeddb"),
      );
      if (file)
        cachedBlob = (
          await idbResult(
            transaction.objectStore(contentStore).get(file.contentId),
          )
        )?.bytes;
      if (!cachedBlob)
        legacyVaultPending = Boolean(
          await idbResult(
            transaction
              .objectStore("settings")
              .get("localFilesMigrationPending"),
          ),
        );
    }
  } finally {
    database.close();
  }
  return {
    replica,
    bytes,
    cachedBlob,
    normalizedText,
    sharedVault,
    skipsOpfs,
    legacyVaultPending,
    localOriginal,
  };
}

async function deviceResponse(snapshot, segments, request, signal, download) {
  if (!snapshot) return null;
  const {
    replica,
    cachedBlob,
    sharedVault,
    skipsOpfs,
    legacyVaultPending,
    localOriginal,
  } = snapshot;
  let { bytes, normalizedText } = snapshot;
  if (
    !replica ||
    replica.onlineOnly ||
    replica.entryType !== "file" ||
    !["binary", "text", "html"].includes(replica.kind)
  )
    return null;
  signal.throwIfAborted();
  if (!bytes) {
    if (download && localOriginal) return null;
    if (!skipsOpfs && typeof navigator.storage?.getDirectory === "function") {
      const file = await readOpfsFile(
        await navigator.storage.getDirectory(),
        segments,
      );
      signal.throwIfAborted();
      if (file) bytes = new Uint8Array(await file.arrayBuffer());
    }
    bytes ??= cachedBlob;
    if (!bytes && !skipsOpfs && (!sharedVault || legacyVaultPending)) {
      const fallback = await existingDatabase("slate-local-vault");
      if (!fallback) return null;
      try {
        bytes = (
          await idbResult(
            fallback
              .transaction("files", "readonly")
              .objectStore("files")
              .get(replica.path),
          )
        )?.content;
      } finally {
        fallback.close();
      }
    }
    normalizedText = replica.kind === "text" || replica.kind === "html";
  }
  if (
    bytes &&
    normalizedText &&
    (replica.textFormat?.bom ||
      replica.textFormat?.encoding?.startsWith("utf-16"))
  ) {
    if (!ArrayBuffer.isView(bytes))
      bytes = new Uint8Array(await bytes.arrayBuffer());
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
  if (download) {
    return ArrayBuffer.isView(bytes)
      ? new Blob([bytes], { type: mediaType })
      : bytes.slice(0, bytes.size, mediaType);
  }
  const headers = {
    "Content-Type": mediaType,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Accept-Ranges": "bytes",
    ...(mediaType === "image/svg+xml"
      ? { "Content-Security-Policy": "sandbox; default-src 'none'" }
      : {}),
  };
  const size = ArrayBuffer.isView(bytes) ? bytes.byteLength : bytes.size;
  const range = request.headers.get("Range");
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const suffix = match && !match[1] ? Number(match[2]) : null;
    const start =
      suffix !== null ? Math.max(0, size - suffix) : Number(match?.[1]);
    const end = suffix !== null || !match?.[2] ? size - 1 : Number(match[2]);
    if (
      !match ||
      (!match[1] && !match[2]) ||
      (suffix !== null && (!Number.isSafeInteger(suffix) || suffix < 1)) ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start > end ||
      start >= size
    )
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${size}` },
      });
    const lastByte = Math.min(end, size - 1);
    return new Response(
      request.method === "HEAD" ? null : bytes.slice(start, lastByte + 1),
      {
        status: 206,
        headers: {
          ...headers,
          "Content-Length": String(lastByte - start + 1),
          "Content-Range": `bytes ${start}-${lastByte}/${size}`,
        },
      },
    );
  }
  return new Response(request.method === "HEAD" ? null : bytes, {
    headers: { ...headers, "Content-Length": String(size) },
  });
}

async function readDeviceResponse(path, request, signal, identify) {
  const segments = path.split("/");
  if (
    path.includes("\\") ||
    path.includes("\0") ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  )
    return null;
  const download = Boolean(identify);
  const readLocked = async () =>
    deviceResponse(
      await readDeviceSnapshot(path, signal),
      segments,
      request,
      signal,
      download,
    );
  const read = async () => {
    if (download) {
      const snapshot = await readDeviceSnapshot(path, signal, identify);
      if (!snapshot?.replica || snapshot.replica.onlineOnly) return null;
      if (
        !navigator.locks ||
        snapshot.localOriginal ||
        snapshot.bytes ||
        snapshot.skipsOpfs
      )
        return deviceResponse(snapshot, segments, request, signal, true);
    }
    return navigator.locks
      ? navigator.locks.request(
          "slate-browser-mutation",
          { signal },
          readLocked,
        )
      : readLocked();
  };
  return navigator.locks
    ? navigator.locks.request(
        "slate-local-data-session",
        { mode: "shared", signal },
        read,
      )
    : read();
}

function requireContent(response) {
  if (!(response instanceof Blob) && !response?.ok)
    throw new Error("content_unavailable");
  return response;
}

export async function serveVaultContent(request, path, download = false) {
  request.signal.throwIfAborted();
  const network = new AbortController();
  const server = fetch(request, {
    // Adding a signal to a no-cors request would strip the browser’s Range header.
    mode: "same-origin",
    signal: AbortSignal.any([request.signal, network.signal]),
  }).then(requireContent);

  const device = new AbortController();
  const signal = AbortSignal.any([request.signal, device.signal]);
  const origin = download ? Promise.withResolvers() : undefined;
  const prepareLocal = () =>
    readDeviceResponse(path, request, signal, origin?.resolve).then(
      (result) => {
        origin?.resolve(false);
        return result;
      },
      (error) => {
        origin?.reject(error);
        return null;
      },
    );
  let local = download ? prepareLocal() : undefined;
  let timer;
  try {
    const deadline = new Promise((resolve) => {
      timer = setTimeout(resolve, FOREGROUND_REQUEST_TIMEOUT_MS);
    });
    const preferred = Promise.race([server.catch(() => undefined), deadline]);
    if (
      origin &&
      (await Promise.race([
        origin.promise,
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        ),
      ]).catch((error) => {
        network.abort();
        throw error;
      }))
    ) {
      network.abort();
      return requireContent(await local);
    }
    const early = await preferred;
    if (early) return early;
    request.signal.throwIfAborted();
    const aborted = new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
    local ??= prepareLocal();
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
    clearTimeout(timer);
    device.abort();
  }
}

export async function readDownloadBlob(
  path,
  source = `/api/v1/content?path=${encodeURIComponent(path)}`,
) {
  const url = new URL(source, document.baseURI);
  if (
    url.origin !== location.origin ||
    url.pathname !== "/api/v1/content" ||
    url.searchParams.size !== 1 ||
    url.searchParams.get("path") !== path
  ) {
    const response = await fetch(source);
    if (!response.ok) throw new Error("download_failed");
    return response.blob();
  }
  const request = new Request(url, {
    headers: { "X-Slate-Server-Content": "true" },
  });
  const selected = await serveVaultContent(request, path, true);
  return selected instanceof Blob ? selected : requireContent(selected).blob();
}
