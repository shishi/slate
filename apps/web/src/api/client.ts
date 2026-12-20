import { matchesSearchPath } from "../../../../shared/vault-search";
import type { BrowserApi } from "../app";
import { FOREGROUND_REQUEST_TIMEOUT_MS } from "./foreground-budget";
import {
  getApiV1Files,
  getApiV1PropertyTypes,
  getApiV1ReferenceIndex,
  getApiV1References,
  getApiV1Revisions,
  getApiV1RevisionsRead,
  getApiV1ScanStatus,
  getApiV1Search,
  getApiV1Settings,
  getApiV1Status,
  getApiV1Trash,
  getApiV1TrashFiles,
  getApiV1TrashTree,
  getApiV1Tree,
  getPostApiV1OperationsUploadBatchFileUrl,
  postApiV1LinkMetadata,
  postApiV1OperationsCreateDirectory,
  postApiV1OperationsCreateFile,
  postApiV1OperationsDuplicate,
  postApiV1OperationsDuplicateBatch,
  postApiV1OperationsLinkRepair,
  postApiV1OperationsLinkRepairCandidates,
  postApiV1OperationsLinkRepairPreview,
  postApiV1OperationsMove,
  postApiV1OperationsMoveBatch,
  postApiV1OperationsMoveBatchPreview,
  postApiV1OperationsMovePreview,
  postApiV1OperationsPurgeTrash,
  postApiV1OperationsRestoreRevision,
  postApiV1OperationsRestoreTrash,
  postApiV1OperationsSave,
  postApiV1OperationsSaveBatch,
  postApiV1OperationsTimestampRepair,
  postApiV1OperationsTimestampRepairPreview,
  postApiV1OperationsTrash,
  postApiV1OperationsTrashBatch,
  postApiV1OperationsUndo,
  postApiV1OperationsUpload,
  postApiV1Scan,
  putApiV1PropertyTypes,
  putApiV1Settings,
} from "./generated";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = "ApiError";
  }
}

export class NetworkError extends Error {
  constructor(readonly original: TypeError) {
    super("network_request_failed");
    this.name = "NetworkError";
  }
}

export class RequestTimeoutError extends NetworkError {
  constructor(original?: unknown) {
    super(new TypeError("request_timed_out", { cause: original }));
    this.name = "RequestTimeoutError";
  }
}

const movePreviewTimeoutMs = 30_000;
const vaultSearchTimeoutMs = 30_000;
const revisionReadTimeoutMs = 30_000;
const onlineOnlyFileTimeoutMs = 30_000;
const selectedFileTimeoutMs = 2_000;
const selectionDeadlines = new WeakMap<AbortSignal, number>();

function selectedFileTimeout(signal?: AbortSignal, onlineOnly?: boolean) {
  const timeout = onlineOnly ? onlineOnlyFileTimeoutMs : selectedFileTimeoutMs;
  if (!signal) return timeout;
  signal.throwIfAborted();
  const now = performance.now();
  const deadline = selectionDeadlines.get(signal);
  if (deadline === undefined) {
    selectionDeadlines.set(signal, now + timeout);
    return timeout;
  }
  if (deadline <= now) throw new RequestTimeoutError();
  return deadline - now;
}

export class PendingMutationError extends NetworkError {
  constructor(readonly operationId: string) {
    super(new TypeError("operation_confirmation_pending"));
    this.name = "PendingMutationError";
  }
}

const sameOrigin: RequestInit = {
  credentials: "same-origin",
  headers: { Accept: "application/json" },
};

function unwrap<T>(
  response: { data: unknown; status: number },
  successfulStatus: number,
): T {
  if (response.status === successfulStatus) return response.data as T;
  const data = response.data;
  const code =
    data && typeof data === "object" && "code" in data
      ? String(data.code)
      : "api_request_failed";
  throw new ApiError(response.status, code);
}

export const networkFetch: typeof globalThis.fetch = async (input, init) => {
  let response: Response;
  try {
    response = await fetch(input, init);
  } catch (error) {
    if (error instanceof TypeError) throw new NetworkError(error);
    if (init?.signal?.aborted)
      throw new NetworkError(
        new TypeError("request_aborted", { cause: error }),
      );
    throw error;
  }
  // Slate answers errors in JSON. A gateway answers these without it while
  // Slate is unreachable, such as during a restart, so the result is unknown.
  if (
    [502, 503, 504].includes(response.status) &&
    !response.headers.get("Content-Type")?.includes("json")
  )
    throw new NetworkError(new TypeError("gateway_unavailable"));
  return response;
};

async function foregroundRequest<T>(
  read: (options: RequestInit) => Promise<T>,
  timeoutMs = FOREGROUND_REQUEST_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.onLine === false)
    throw new NetworkError(new TypeError("offline"));
  const controller = new AbortController();
  const requestSignal = signal
    ? AbortSignal.any([controller.signal, signal])
    : controller.signal;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await read({ ...sameOrigin, signal: requestSignal });
  } catch (error) {
    if (
      controller.signal.aborted &&
      (typeof navigator === "undefined" || navigator.onLine !== false)
    )
      throw new RequestTimeoutError(error);
    if (requestSignal.aborted)
      throw new NetworkError(
        new TypeError("request_timed_out", { cause: error }),
      );
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export function readServerFile(api: BrowserApi, path: string) {
  return (api.readServerFile ?? api.readFile)(path);
}

export const browserApi: BrowserApi = {
  readLinkMetadata: async (url) =>
    foregroundRequest(async (options) =>
      unwrap(await postApiV1LinkMetadata({ url }, options, networkFetch), 200),
    ),
  readFileBytes: async (path, signal) => {
    const response = await networkFetch(
      `/api/v1/content?path=${encodeURIComponent(path)}`,
      { ...sameOrigin, signal, headers: { "X-Slate-Server-Content": "true" } },
    );
    if (!response.ok)
      throw new ApiError(response.status, "content_unavailable");
    return new Uint8Array(await response.arrayBuffer());
  },
  findLinkRepairs: async () =>
    foregroundRequest(async (options) =>
      unwrap(
        await postApiV1OperationsLinkRepairCandidates(options, networkFetch),
        200,
      ),
    ),
  previewLinkRepair: async (request) =>
    foregroundRequest(async (options) =>
      unwrap(
        await postApiV1OperationsLinkRepairPreview(
          request,
          options,
          networkFetch,
        ),
        200,
      ),
    ),
  repairLinks: async (request, _paths, signal) =>
    unwrap(
      await postApiV1OperationsLinkRepair(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  replaceTexts: async (request, signal) =>
    unwrap(
      await postApiV1OperationsSaveBatch(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  readReplacementDocuments: async function* (path) {
    const tree = await browserApi.getTree();
    for (const entry of tree.entries) {
      if (entry.type !== "file" || !matchesSearchPath(entry.path, path))
        continue;
      const file = await browserApi.readFile(entry.path);
      if (file.kind === "text" && file.content !== undefined)
        yield {
          path: entry.path,
          revision: file.revision,
          content: file.content,
        };
    }
  },
  search: async (query, options) =>
    foregroundRequest(
      async (requestOptions) =>
        unwrap(
          await getApiV1Search(
            { query, ...options },
            requestOptions,
            networkFetch,
          ),
          200,
        ),
      vaultSearchTimeoutMs,
    ),
  previewTimestampRepair: async (request) =>
    foregroundRequest(async (options) =>
      unwrap(
        await postApiV1OperationsTimestampRepairPreview(
          request,
          options,
          networkFetch,
        ),
        200,
      ),
    ),
  repairTimestamps: async (request, signal) =>
    unwrap(
      await postApiV1OperationsTimestampRepair(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  getPropertyTypes: async () =>
    foregroundRequest(async (options) =>
      unwrap(await getApiV1PropertyTypes(options, networkFetch), 200),
    ),
  serverAnswers: async (signal) => {
    try {
      await networkFetch("/api/v1/status", {
        ...sameOrigin,
        cache: "no-store",
        signal,
      });
      return true;
    } catch (error) {
      if (error instanceof NetworkError) return false;
      throw error;
    }
  },
  getRunOrigin: async () =>
    foregroundRequest(async (options) => {
      const response = await getApiV1Status(options, networkFetch);
      if (response.status !== 200)
        throw new ApiError(response.status, "run_host_unavailable");
      return response.data.runOrigin ?? null;
    }),
  setPropertyType: async (key, kind) =>
    foregroundRequest(async (options) =>
      unwrap(
        await putApiV1PropertyTypes({ key, kind }, options, networkFetch),
        200,
      ),
    ),
  getSettings: async () =>
    foregroundRequest(async (options) =>
      unwrap(await getApiV1Settings(options, networkFetch), 200),
    ),
  updateSettings: async (settings) =>
    foregroundRequest(async (options) =>
      unwrap(await putApiV1Settings(settings, options, networkFetch), 200),
    ),
  getTree: async (priority, signal) =>
    priority === "low"
      ? unwrap(
          await getApiV1Tree({ ...sameOrigin, priority, signal }, networkFetch),
          200,
        )
      : foregroundRequest(
          async (options) =>
            unwrap(await getApiV1Tree(options, networkFetch), 200),
          FOREGROUND_REQUEST_TIMEOUT_MS,
          signal,
        ),
  readFile: async (path, priority, signal, onlineOnly) =>
    priority === "low"
      ? unwrap(
          await getApiV1Files(
            { path },
            { ...sameOrigin, priority, signal },
            networkFetch,
          ),
          200,
        )
      : foregroundRequest(
          async (options) =>
            unwrap(
              await getApiV1Files(
                { path },
                { ...options, priority },
                networkFetch,
              ),
              200,
            ),
          priority === "high"
            ? selectedFileTimeout(signal, onlineOnly)
            : FOREGROUND_REQUEST_TIMEOUT_MS,
          signal,
        ),
  listRevisions: async (path) =>
    foregroundRequest(async (options) =>
      unwrap(await getApiV1Revisions({ path }, options, networkFetch), 200),
    ),
  readRevision: async (path, revision) =>
    foregroundRequest(
      async (options) =>
        unwrap(
          await getApiV1RevisionsRead(
            { path, revision },
            options,
            networkFetch,
          ),
          200,
        ),
      revisionReadTimeoutMs,
    ),
  restoreRevision: async (request, signal) =>
    unwrap(
      await postApiV1OperationsRestoreRevision(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  getScanStatus: async () =>
    foregroundRequest(async (options) =>
      unwrap(await getApiV1ScanStatus(options, networkFetch), 200),
    ),
  startScan: async () =>
    foregroundRequest(async (options) =>
      unwrap(await postApiV1Scan(options, networkFetch), 202),
    ),
  getReferences: async (path) =>
    foregroundRequest(async (options) =>
      unwrap(await getApiV1References({ path }, options, networkFetch), 200),
    ),
  getReferenceIndex: async () =>
    foregroundRequest(async (options) =>
      unwrap(await getApiV1ReferenceIndex(options, networkFetch), 200),
    ),
  saveText: async (
    { precedingOperationId: _, submittedDraftId: _draft, ...request },
    signal,
  ) =>
    unwrap(
      await postApiV1OperationsSave(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  createFile: async (request, signal) =>
    unwrap(
      await postApiV1OperationsCreateFile(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  uploadFile: async ({ content, attachment: _, ...request }, signal) =>
    unwrap(
      await postApiV1OperationsUpload(
        content,
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  uploadFiles: async ({ files, exactPath, ...request }, signal) => {
    const query = new URLSearchParams(request);
    if (exactPath) query.set("exactPath", "true");
    if (files.length === 1 && !/["\r\n/\\]/.test(files[0].name)) {
      const file = files[0];
      const response = await networkFetch(
        getPostApiV1OperationsUploadBatchFileUrl({
          operationId: request.operationId,
          actor: request.actor,
          client: request.client,
          path: request.parentPath
            ? `${request.parentPath}/${file.name}`
            : file.name,
          ...(exactPath ? { exactPath: "true" } : {}),
        }),
        {
          ...sameOrigin,
          signal,
          method: "POST",
          headers: {
            ...sameOrigin.headers,
            "Content-Type": "application/octet-stream",
          },
          body: file,
        },
      );
      if (
        response.status !== 404 ||
        response.headers.get("Content-Type")?.includes("json")
      )
        return unwrap(
          { data: await response.json(), status: response.status },
          200,
        );
    }
    const form = new FormData();
    for (const file of files) form.append("files", file);
    const response = await networkFetch(
      `/api/v1/operations/upload-batch?${query.toString()}`,
      { ...sameOrigin, signal, method: "POST", body: form },
    );
    const data = await response.json();
    return unwrap({ data, status: response.status }, 200);
  },
  createDirectory: async (request, signal) =>
    unwrap(
      await postApiV1OperationsCreateDirectory(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  moveEntry: async (request, signal) =>
    foregroundRequest(
      async (options) =>
        unwrap(
          await postApiV1OperationsMove(request, options, networkFetch),
          200,
        ),
      FOREGROUND_REQUEST_TIMEOUT_MS,
      signal,
    ),
  previewMove: async (request) =>
    foregroundRequest(
      async (options) =>
        unwrap(
          await postApiV1OperationsMovePreview(request, options, networkFetch),
          200,
        ),
      movePreviewTimeoutMs,
    ),
  moveEntries: async (request, signal) =>
    foregroundRequest(
      async (options) =>
        unwrap(
          await postApiV1OperationsMoveBatch(request, options, networkFetch),
          200,
        ),
      FOREGROUND_REQUEST_TIMEOUT_MS,
      signal,
    ),
  previewMoveEntries: async (request) =>
    foregroundRequest(
      async (options) =>
        unwrap(
          await postApiV1OperationsMoveBatchPreview(
            request,
            options,
            networkFetch,
          ),
          200,
        ),
      movePreviewTimeoutMs,
    ),
  duplicateEntry: async (request, signal) =>
    unwrap(
      await postApiV1OperationsDuplicate(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  duplicateEntries: async (request, signal) =>
    unwrap(
      await postApiV1OperationsDuplicateBatch(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  trashEntry: async (request, signal) =>
    unwrap(
      await postApiV1OperationsTrash(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  trashEntries: async (request, signal) =>
    unwrap(
      await postApiV1OperationsTrashBatch(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  readTrashFile: async (path) =>
    foregroundRequest(
      async (options) =>
        unwrap(await getApiV1TrashFiles({ path }, options, networkFetch), 200),
      30_000,
    ),
  listTrashTree: async () =>
    foregroundRequest(async (options) =>
      unwrap(await getApiV1TrashTree(options, networkFetch), 200),
    ),
  listTrash: async () =>
    foregroundRequest(async (options) =>
      unwrap(await getApiV1Trash(options, networkFetch), 200),
    ),
  restoreTrash: async (request, signal) =>
    unwrap(
      await postApiV1OperationsRestoreTrash(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  purgeTrash: async (request, signal) =>
    unwrap(
      await postApiV1OperationsPurgeTrash(
        request,
        { ...sameOrigin, signal },
        networkFetch,
      ),
      200,
    ),
  undoOperation: async (request, _contentPath, signal) =>
    foregroundRequest(
      async (options) =>
        unwrap(
          await postApiV1OperationsUndo(request, options, networkFetch),
          200,
        ),
      FOREGROUND_REQUEST_TIMEOUT_MS,
      signal,
    ),
};
