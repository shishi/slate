import type { BrowserApi } from "../app";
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

const networkFetch: typeof globalThis.fetch = async (input, init) => {
  try {
    return await fetch(input, init);
  } catch (error) {
    if (error instanceof TypeError) throw new NetworkError(error);
    throw error;
  }
};

export const browserApi: BrowserApi = {
  readLinkMetadata: async (url) =>
    unwrap(await postApiV1LinkMetadata({ url }, sameOrigin, networkFetch), 200),
  readFileBytes: async (path) => {
    const response = await networkFetch(
      `/api/v1/content?path=${encodeURIComponent(path)}`,
      { ...sameOrigin, headers: { "X-Slate-Server-Content": "true" } },
    );
    if (!response.ok)
      throw new ApiError(response.status, "content_unavailable");
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes;
  },
  findLinkRepairs: async () =>
    unwrap(
      await postApiV1OperationsLinkRepairCandidates(sameOrigin, networkFetch),
      200,
    ),
  previewLinkRepair: async (request) =>
    unwrap(
      await postApiV1OperationsLinkRepairPreview(
        request,
        sameOrigin,
        networkFetch,
      ),
      200,
    ),
  repairLinks: async (request) =>
    unwrap(
      await postApiV1OperationsLinkRepair(request, sameOrigin, networkFetch),
      200,
    ),
  replaceTexts: async (request) =>
    unwrap(
      await postApiV1OperationsSaveBatch(request, sameOrigin, networkFetch),
      200,
    ),
  readReplacementDocuments: async function* () {
    const tree = await browserApi.getTree();
    for (const entry of tree.entries) {
      if (entry.type !== "file") continue;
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
    unwrap(
      await getApiV1Search({ query, ...options }, sameOrigin, networkFetch),
      200,
    ),
  previewTimestampRepair: async (request) =>
    unwrap(
      await postApiV1OperationsTimestampRepairPreview(
        request,
        sameOrigin,
        networkFetch,
      ),
      200,
    ),
  repairTimestamps: async (request) =>
    unwrap(
      await postApiV1OperationsTimestampRepair(
        request,
        sameOrigin,
        networkFetch,
      ),
      200,
    ),
  getPropertyTypes: async () =>
    unwrap(await getApiV1PropertyTypes(sameOrigin, networkFetch), 200),
  getRunOrigin: async () => {
    const response = await getApiV1Status(sameOrigin, networkFetch);
    if (response.status !== 200)
      throw new ApiError(response.status, "run_host_unavailable");
    return response.data.runOrigin ?? null;
  },
  setPropertyType: async (key, kind) =>
    unwrap(
      await putApiV1PropertyTypes({ key, kind }, sameOrigin, networkFetch),
      200,
    ),
  getSettings: async () =>
    unwrap(await getApiV1Settings(sameOrigin, networkFetch), 200),
  updateSettings: async (settings) =>
    unwrap(await putApiV1Settings(settings, sameOrigin, networkFetch), 200),
  getTree: async () => unwrap(await getApiV1Tree(sameOrigin), 200),
  readFile: async (path, priority) =>
    unwrap(
      await getApiV1Files({ path }, { ...sameOrigin, priority }, networkFetch),
      200,
    ),
  listRevisions: async (path) =>
    unwrap(await getApiV1Revisions({ path }, sameOrigin, networkFetch), 200),
  readRevision: async (path, revision) =>
    unwrap(
      await getApiV1RevisionsRead({ path, revision }, sameOrigin, networkFetch),
      200,
    ),
  restoreRevision: async (request) =>
    unwrap(
      await postApiV1OperationsRestoreRevision(
        request,
        sameOrigin,
        networkFetch,
      ),
      200,
    ),
  getScanStatus: async () =>
    unwrap(await getApiV1ScanStatus(sameOrigin, networkFetch), 200),
  startScan: async () =>
    unwrap(await postApiV1Scan(sameOrigin, networkFetch), 202),
  getReferences: async (path) =>
    unwrap(await getApiV1References({ path }, sameOrigin, networkFetch), 200),
  getReferenceIndex: async () =>
    unwrap(await getApiV1ReferenceIndex(sameOrigin, networkFetch), 200),
  saveText: async (request) =>
    unwrap(
      await postApiV1OperationsSave(request, sameOrigin, networkFetch),
      200,
    ),
  createFile: async (request) =>
    unwrap(
      await postApiV1OperationsCreateFile(request, sameOrigin, networkFetch),
      200,
    ),
  uploadFile: async ({ content, ...request }) =>
    unwrap(
      await postApiV1OperationsUpload(
        content,
        request,
        sameOrigin,
        networkFetch,
      ),
      200,
    ),
  uploadFiles: async ({ files, exactPath, ...request }) => {
    const query = new URLSearchParams(request);
    if (exactPath) query.set("exactPath", "true");
    const form = new FormData();
    for (const file of files) form.append("files", file);
    const response = await networkFetch(
      `/api/v1/operations/upload-batch?${query.toString()}`,
      { ...sameOrigin, method: "POST", body: form },
    );
    const data = await response.json();
    return unwrap({ data, status: response.status }, 200);
  },
  createDirectory: async (request) =>
    unwrap(
      await postApiV1OperationsCreateDirectory(
        request,
        sameOrigin,
        networkFetch,
      ),
      200,
    ),
  moveEntry: async (request) =>
    unwrap(
      await postApiV1OperationsMove(request, sameOrigin, networkFetch),
      200,
    ),
  previewMove: async (request) =>
    unwrap(
      await postApiV1OperationsMovePreview(request, sameOrigin, networkFetch),
      200,
    ),
  moveEntries: async (request) =>
    unwrap(
      await postApiV1OperationsMoveBatch(request, sameOrigin, networkFetch),
      200,
    ),
  previewMoveEntries: async (request) =>
    unwrap(
      await postApiV1OperationsMoveBatchPreview(
        request,
        sameOrigin,
        networkFetch,
      ),
      200,
    ),
  duplicateEntry: async (request) =>
    unwrap(await postApiV1OperationsDuplicate(request, sameOrigin), 200),
  duplicateEntries: async (request) =>
    unwrap(
      await postApiV1OperationsDuplicateBatch(
        request,
        sameOrigin,
        networkFetch,
      ),
      200,
    ),
  trashEntry: async (request) =>
    unwrap(await postApiV1OperationsTrash(request, sameOrigin), 200),
  trashEntries: async (request) =>
    unwrap(
      await postApiV1OperationsTrashBatch(request, sameOrigin, networkFetch),
      200,
    ),
  readTrashFile: async (path) =>
    unwrap(await getApiV1TrashFiles({ path }, sameOrigin, networkFetch), 200),
  listTrashTree: async () =>
    unwrap(await getApiV1TrashTree(sameOrigin, networkFetch), 200),
  listTrash: async () =>
    unwrap(await getApiV1Trash(sameOrigin, networkFetch), 200),
  restoreTrash: async (request) =>
    unwrap(
      await postApiV1OperationsRestoreTrash(request, sameOrigin, networkFetch),
      200,
    ),
  purgeTrash: async (request) =>
    unwrap(
      await postApiV1OperationsPurgeTrash(request, sameOrigin, networkFetch),
      200,
    ),
  undoOperation: async (request) =>
    unwrap(
      await postApiV1OperationsUndo(request, sameOrigin, networkFetch),
      200,
    ),
};
