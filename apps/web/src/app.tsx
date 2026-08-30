import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CreateDirectoryRequest,
  CreateFileRequest,
  DuplicateEntryRequest,
  MoveEntryRequest,
  OperationResult,
  PostApiV1OperationsUploadParams,
  SaveTextRequest,
  ScanStatusResponse,
  TrashEntryRequest,
  VaultFileResponse,
  VaultTreeResponse,
} from "./api/generated";
import {
  attachmentMarkup,
  safeAttachmentName,
} from "./features/attachments/attachment-markup";
import {
  FileTree,
  type FileTreeOperation,
} from "./features/explorer/file-tree";
import {
  htmlOutline,
  markdownOutline,
} from "./features/preview/document-outline";
import { HtmlSafePreview } from "./features/preview/html-safe-preview";
import { MarkdownPreview } from "./features/preview/markdown-preview";
import { MarkdownProperties } from "./features/properties/markdown-properties";
import { StatusPage } from "./features/status/status-page";
import { ImageViewer } from "./features/viewers/image-viewer";
import { PdfViewer } from "./features/viewers/pdf-viewer";
import { DocumentToc } from "./features/workspace/document-toc";
import { SaveState } from "./features/workspace/save-state";
import {
  SourceEditor,
  type SourceLanguage,
} from "./features/workspace/source-editor";
import { useLogicalAutosave } from "./features/workspace/use-logical-autosave";
import { ConflictPanel } from "./sync/conflict-panel";
import type {
  RecoveredStaleDocument,
  SyncServices,
} from "./sync/sync-provider";

export type BrowserApi = {
  getTree: () => Promise<VaultTreeResponse>;
  readFile: (path: string) => Promise<VaultFileResponse>;
  getScanStatus: () => Promise<ScanStatusResponse>;
  startScan: () => Promise<ScanStatusResponse>;
  saveText: (request: SaveTextRequest) => Promise<OperationResult>;
  createFile: (request: CreateFileRequest) => Promise<OperationResult>;
  uploadFile?: (
    request: PostApiV1OperationsUploadParams & { content: Blob },
  ) => Promise<OperationResult>;
  createDirectory: (
    request: CreateDirectoryRequest,
  ) => Promise<OperationResult>;
  moveEntry: (request: MoveEntryRequest) => Promise<OperationResult>;
  duplicateEntry: (request: DuplicateEntryRequest) => Promise<OperationResult>;
  trashEntry: (request: TrashEntryRequest) => Promise<OperationResult>;
};

type OpenDocument = {
  path: string;
  sessionId: string;
  value: string;
  revision: string;
  readOnly: boolean;
  mediaType?: string;
  warning?: string;
  addExternalChangesToHistory?: boolean;
};

type DocumentIdentity = Pick<OpenDocument, "path" | "value" | "revision">;

type DocumentViewMode = "source" | "safe" | "split";

const audit = { actor: "user", client: "slate-web" } as const;
const STALE_RECOVERY_PREVIEW_CHARACTER_LIMIT = 512;

function operationId(): string {
  if (typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
    .slice(6, 8)
    .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

function staleRecoveryIdentity(
  claimId: string,
  kind: "draft" | "pending",
): string {
  return `${kind}:${claimId}`;
}

function languageFor(path: string): SourceLanguage {
  const extension = path.split(".").at(-1)?.toLowerCase();
  if (extension === "md" || extension === "markdown") return "markdown";
  if (extension === "html" || extension === "htm") return "html";
  return "plain";
}

function initialDocumentViewMode(path: string): DocumentViewMode {
  return languageFor(path) === "html" ? "safe" : "source";
}

function viewerFor(mediaType: string | undefined): "image" | "pdf" | null {
  const normalized = mediaType?.split(";", 1)[0]?.trim().toLowerCase();
  if (normalized?.startsWith("image/")) return "image";
  if (normalized === "application/pdf") return "pdf";
  return null;
}

function contentUrl(path: string): string {
  return `/api/v1/content?path=${encodeURIComponent(path)}`;
}

function internalLink(path: string): string {
  return `[[${path.replace(/\.(?:md|markdown)$/i, "")}]]`;
}

function pathParent(path: string): string {
  const separator = path.lastIndexOf("/");
  return separator === -1 ? "" : path.slice(0, separator);
}

function pathBasename(path: string): string {
  return path.split("/").at(-1) ?? path;
}

function inDirectory(parentPath: string, name: string): string {
  return parentPath ? `${parentPath}/${name}` : name;
}

function copyDestinationPath(
  sourcePath: string,
  parentPath: string,
  entries: VaultTreeResponse["entries"],
  reservedPaths: Iterable<string> = [],
): string {
  const name = pathBasename(sourcePath);
  const occupied = new Set(
    entries.map((entry) => entry.path.toLocaleLowerCase("en-US")),
  );
  for (const path of reservedPaths) {
    occupied.add(path.toLocaleLowerCase("en-US"));
  }
  const direct = inDirectory(parentPath, name);
  if (!occupied.has(direct.toLocaleLowerCase("en-US"))) return direct;

  const source = entries.find((entry) => entry.path === sourcePath);
  const dot = source?.type === "file" ? name.lastIndexOf(".") : -1;
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let suffix = 1; ; suffix += 1) {
    const copySuffix = suffix === 1 ? " copy" : ` copy ${suffix}`;
    const candidate = inDirectory(
      parentPath,
      `${stem}${copySuffix}${extension}`,
    );
    if (!occupied.has(candidate.toLocaleLowerCase("en-US"))) return candidate;
  }
}

async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // Fall back for LAN HTTP and denied Clipboard API permissions.
  }
  const textarea = globalThis.document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  globalThis.document.body.append(textarea);
  textarea.select();
  try {
    if (!globalThis.document.execCommand("copy")) {
      throw new Error("clipboard_unavailable");
    }
  } finally {
    textarea.remove();
  }
}

function downloadFile(path: string): void {
  const anchor = globalThis.document.createElement("a");
  anchor.href = contentUrl(path);
  anchor.download = path.split("/").at(-1) ?? path;
  globalThis.document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

function operationTitle(operation: FileTreeOperation): string {
  switch (operation.kind) {
    case "create_file":
      return "ファイルを作成";
    case "create_directory":
      return "ディレクトリを作成";
    case "upload":
      return "ファイルをアップロード";
    case "move":
      return "名前変更・移動";
    case "duplicate":
      return "複製";
    case "cut":
      return "切り取り";
    case "copy":
      return "コピー";
    case "paste":
      return "貼り付け";
    case "trash":
      return "Trashへの移動を確認";
    case "copy_path":
      return "パスをコピー";
    case "copy_internal_link":
      return "内部リンクをコピー";
    case "download":
      return "ダウンロード";
  }
}

function initialOperationPath(operation: FileTreeOperation): string {
  if (
    operation.kind === "create_file" ||
    operation.kind === "create_directory" ||
    operation.kind === "upload"
  ) {
    return operation.parentPath ? `${operation.parentPath}/` : "";
  }
  if (
    operation.kind === "move" ||
    operation.kind === "duplicate" ||
    operation.kind === "cut" ||
    operation.kind === "copy"
  ) {
    return operation.sourcePath;
  }
  if (operation.kind === "paste") return operation.parentPath;
  return operation.path;
}

function isPathAtOrBelow(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

function movePath(path: string, source: string, destination: string): string {
  return path === source
    ? destination
    : `${destination}${path.slice(source.length)}`;
}

function toOpenDocument(path: string, file: VaultFileResponse): OpenDocument {
  const sessionId = operationId();
  if (file.kind === "text" && file.content !== undefined) {
    return {
      path,
      sessionId,
      value: file.content,
      revision: file.revision,
      readOnly: false,
      warning:
        file.warning === "large_file"
          ? "大きなファイルです。編集時の負荷に注意してください。"
          : undefined,
    };
  }
  return {
    path,
    sessionId,
    value: "",
    revision: file.revision,
    readOnly: true,
    mediaType: file.mediaType,
    warning:
      file.reason === "file_too_large"
        ? "ファイルが大きすぎるため読み取り専用です。"
        : viewerFor(file.mediaType)
          ? undefined
          : "このファイル形式はソース編集できません。",
  };
}

function documentIdentity(
  document: OpenDocument | null,
): DocumentIdentity | null {
  return document
    ? {
        path: document.path,
        value: document.value,
        revision: document.revision,
      }
    : null;
}

function isSameDocumentIdentity(
  document: OpenDocument | null,
  identity: DocumentIdentity | null,
): boolean {
  return document === null || identity === null
    ? document === null && identity === null
    : document.path === identity.path &&
        document.value === identity.value &&
        document.revision === identity.revision;
}

export function App({
  api,
  sync = null,
}: {
  api: BrowserApi;
  sync?:
    | (Pick<SyncServices, "enqueueDraft" | "flushDrafts"> &
        Partial<
          Pick<
            SyncServices,
            | "discardStaleMutation"
            | "draftStatus"
            | "recoverStaleMutation"
            | "resolveConflict"
            | "staleRecoveries"
            | "state"
          >
        >)
    | null;
}) {
  const [tree, setTree] = useState<VaultTreeResponse>({ entries: [] });
  const [scan, setScan] = useState<ScanStatusResponse | null>(null);
  const [document, setDocument] = useState<OpenDocument | null>(null);
  const [documentViewMode, setDocumentViewMode] =
    useState<DocumentViewMode>("source");
  const [treeLoading, setTreeLoading] = useState(true);
  const [fileLoading, setFileLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [operation, setOperation] = useState<FileTreeOperation | null>(null);
  const [operationPath, setOperationPath] = useState("");
  const [explorerClipboard, setExplorerClipboard] = useState<{
    kind: "copy" | "cut";
    sourcePath: string;
  } | null>(null);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [tocOpen, setTocOpen] = useState(false);
  const [tocCollapsed, setTocCollapsed] = useState(false);
  const [activeHeading, setActiveHeading] = useState<{
    id: string;
    sessionId: string;
  } | null>(null);
  const [pendingTocNavigation, setPendingTocNavigation] = useState<{
    id: string;
    sessionId: string;
  } | null>(null);
  const [conflictServer, setConflictServer] = useState<OpenDocument | null>(
    null,
  );
  const [conflictLoading, setConflictLoading] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [conflictResolving, setConflictResolving] = useState(false);
  const [conflictReload, setConflictReload] = useState(0);
  const [conflictPanelClosed, setConflictPanelClosed] = useState(false);
  const [recoveryDestinations, setRecoveryDestinations] = useState<
    Record<string, string>
  >({});
  const [expandedRecoveries, setExpandedRecoveries] = useState<
    Record<string, boolean>
  >({});
  const [recoveryBusy, setRecoveryBusy] = useState<Record<string, true>>({});
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const selectionRequestRef = useRef(0);
  const documentGenerationRef = useRef(0);
  const currentDocumentRef = useRef<OpenDocument | null>(null);
  const operationDialogRef = useRef<HTMLDialogElement>(null);
  const explorerUploadInputRef = useRef<HTMLInputElement>(null);
  const explorerUploadParentRef = useRef("");
  const markdownPreviewRef = useRef<HTMLDivElement>(null);
  const operationTriggerRef = useRef<HTMLElement | null>(null);
  const assetDirectoryPromiseRef = useRef<Promise<void> | null>(null);
  const attachmentBusyRef = useRef(0);
  const fileMutationBusyRef = useRef(0);
  const copyReservationsRef = useRef(new Set<string>());
  const draftRevisionRef = useRef(0);
  const displayedDocumentPathRef = useRef<string | null>(null);
  const effectiveSavePathRef = useRef<string | null>(null);
  currentDocumentRef.current = document;
  displayedDocumentPathRef.current = document?.path ?? null;

  useEffect(() => {
    effectiveSavePathRef.current = document?.path ?? null;
  }, [document?.path]);

  useEffect(() => {
    const visiblePaths = new Set(
      tree.entries.map((entry) => entry.path.toLocaleLowerCase("en-US")),
    );
    for (const reservedPath of copyReservationsRef.current) {
      if (visiblePaths.has(reservedPath.toLocaleLowerCase("en-US"))) {
        copyReservationsRef.current.delete(reservedPath);
      }
    }
  }, [tree.entries]);

  const refreshTree = useCallback(async () => {
    const nextTree = await api.getTree();
    setTree(nextTree);
  }, [api]);

  const ensureAssetDirectory = useCallback(async () => {
    if (
      tree.entries.some(
        (entry) => entry.type === "directory" && entry.path === "_assets",
      )
    ) {
      return;
    }
    if (!assetDirectoryPromiseRef.current) {
      assetDirectoryPromiseRef.current = (async () => {
        try {
          await api.createDirectory({
            ...audit,
            operationId: operationId(),
            path: "_assets",
          });
        } catch (creationError) {
          const refreshed = await api.getTree();
          setTree(refreshed);
          if (
            !refreshed.entries.some(
              (entry) => entry.type === "directory" && entry.path === "_assets",
            )
          ) {
            throw creationError;
          }
        }
      })().finally(() => {
        assetDirectoryPromiseRef.current = null;
      });
    }
    await assetDirectoryPromiseRef.current;
  }, [api, tree.entries]);

  useEffect(() => {
    let active = true;
    void api
      .getTree()
      .then((nextTree) => {
        if (active) setTree(nextTree);
      })
      .catch(() => {
        if (active) setError("Vaultを読み込めませんでした。");
      })
      .finally(() => {
        if (active) setTreeLoading(false);
      });
    void api
      .getScanStatus()
      .then((nextScan) => {
        if (active) {
          setScan(nextScan);
          setScanError(null);
        }
      })
      .catch(() => {
        if (active) setScanError("スキャン状態を確認できませんでした。");
      });
    return () => {
      active = false;
    };
  }, [api]);

  const scanStatus = scan?.status;

  useEffect(() => {
    if (!scanStatus) return;
    if (scanStatus === "idle") {
      let active = true;
      void api
        .startScan()
        .then((next) => {
          if (active) {
            setScan(next);
            setScanError(null);
          }
        })
        .catch(() => {
          if (active) setScanError("スキャンを開始できませんでした。");
        });
      return () => {
        active = false;
      };
    }
    if (scanStatus !== "running") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer = setTimeout(() => {
        void api
          .getScanStatus()
          .then((next) => {
            if (!active) return;
            setScan(next);
            setScanError(null);
            if (next.status === "running") schedule();
          })
          .catch(() => {
            if (!active) return;
            setScanError("スキャン状態を更新できませんでした。");
            schedule();
          });
      }, 1_000);
    };
    schedule();
    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [api, scanStatus]);

  const saveDocument = useCallback(
    async ({ value, revision }: { value: string; revision: string }) => {
      const generation = documentGenerationRef.current;
      const identity = documentIdentity(currentDocumentRef.current);
      const displayedPath = displayedDocumentPathRef.current;
      const path = effectiveSavePathRef.current ?? displayedPath;
      if (!path) throw new Error("missing_document_path");
      const result = await api.saveText({
        ...audit,
        operationId: operationId(),
        path,
        baseRevision: revision,
        content: value,
      });
      const savedRevision = result.revision;
      if (typeof savedRevision !== "string" || savedRevision.length === 0) {
        throw new Error("missing_saved_revision");
      }
      const savedContent =
        result.content === undefined
          ? value
          : typeof result.content === "string"
            ? result.content
            : null;
      if (savedContent === null) throw new Error("invalid_saved_content");
      const current = currentDocumentRef.current;
      if (
        generation !== documentGenerationRef.current ||
        !current ||
        !identity ||
        current.path !== identity.path ||
        current.revision !== identity.revision
      ) {
        return { revision: savedRevision, content: savedContent };
      }
      effectiveSavePathRef.current = result.path;
      if (result.path !== current.path) {
        currentDocumentRef.current = { ...current, path: result.path };
        displayedDocumentPathRef.current = result.path;
        setDocument((current) =>
          current?.path === identity.path &&
          current.revision === identity.revision
            ? { ...current, path: result.path }
            : current,
        );
      }
      return { revision: savedRevision, content: savedContent };
    },
    [api],
  );

  const autosave = useLogicalAutosave({
    value: document?.value ?? "",
    revision: document?.revision ?? "unavailable",
    enabled: Boolean(
      document &&
        !document.readOnly &&
        !fileLoading &&
        Object.keys(recoveryBusy).length === 0,
    ),
    path: document?.sessionId,
    save: saveDocument,
    onCanonicalContent: (content, savedValue) => {
      const current = currentDocumentRef.current;
      if (!current || current.value !== savedValue) return;
      const nextDocument = {
        ...current,
        value: content,
        addExternalChangesToHistory: false,
      };
      currentDocumentRef.current = nextDocument;
      setDocument((candidate) =>
        candidate?.sessionId === current.sessionId &&
        candidate.value === savedValue
          ? nextDocument
          : candidate,
      );
    },
  });

  const flushDocument = useCallback(async () => {
    await sync?.flushDrafts();
    return autosave.flush();
  }, [autosave, sync]);

  const updateDocumentValue = useCallback(
    (value: string, addExternalChangesToHistory = true) => {
      const current = currentDocumentRef.current;
      if (!current || current.readOnly || current.value === value) return;
      if (sync) {
        draftRevisionRef.current += 1;
        void sync
          .enqueueDraft({
            path: current.path,
            revision: draftRevisionRef.current,
            baseRevision: autosave.revision,
            content: value,
            updatedAt: Date.now(),
          })
          .catch(() => undefined);
      }
      const nextDocument = {
        ...current,
        value,
        addExternalChangesToHistory,
      };
      currentDocumentRef.current = nextDocument;
      setDocument((candidate) =>
        candidate?.sessionId === current.sessionId &&
        candidate.path === current.path &&
        candidate.value === current.value &&
        candidate.revision === current.revision
          ? nextDocument
          : candidate,
      );
    },
    [autosave.revision, sync],
  );

  useEffect(() => {
    const flush = () => void flushDocument();
    const handleVisibility = () => {
      if (globalThis.document.visibilityState === "hidden") flush();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        flush();
      }
    };
    globalThis.document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", flush);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      globalThis.document.removeEventListener(
        "visibilitychange",
        handleVisibility,
      );
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [flushDocument]);

  const openFile = useCallback(
    async (path: string) => {
      if (
        attachmentBusyRef.current > 0 &&
        path !== currentDocumentRef.current?.path
      ) {
        setNotice("添付処理中のため、ファイルを切り替えませんでした。");
        return;
      }
      const request = selectionRequestRef.current + 1;
      selectionRequestRef.current = request;
      if (path === document?.path) {
        setFileLoading(false);
        return;
      }
      const generation = documentGenerationRef.current + 1;
      documentGenerationRef.current = generation;
      setRecoveryBusy({});
      setNotice(null);
      try {
        if (document) {
          if (autosave.status === "conflict" || autosave.status === "error") {
            setNotice(
              "未解決の編集があるため、ファイルを切り替えませんでした。",
            );
            return;
          }
          await sync?.flushDrafts();
          const flushed = await autosave.flush();
          if (
            request !== selectionRequestRef.current ||
            generation !== documentGenerationRef.current
          ) {
            return;
          }
          if (flushed.status === "error" || flushed.status === "conflict") {
            setNotice(
              "未解決の編集があるため、ファイルを切り替えませんでした。",
            );
            return;
          }
        }
        if (
          request !== selectionRequestRef.current ||
          generation !== documentGenerationRef.current
        ) {
          return;
        }
        setFileLoading(true);
        const file = await api.readFile(path);
        if (
          request !== selectionRequestRef.current ||
          generation !== documentGenerationRef.current
        ) {
          return;
        }
        if (
          attachmentBusyRef.current > 0 &&
          path !== currentDocumentRef.current?.path
        ) {
          setNotice("添付処理中のため、ファイルを切り替えませんでした。");
          return;
        }
        const nextDocument = toOpenDocument(path, file);
        currentDocumentRef.current = nextDocument;
        setDocument(nextDocument);
        setDocumentViewMode(initialDocumentViewMode(nextDocument.path));
      } catch {
        if (
          request === selectionRequestRef.current &&
          generation === documentGenerationRef.current
        ) {
          setError("ファイルを読み込めませんでした。");
        }
      } finally {
        if (
          request === selectionRequestRef.current &&
          generation === documentGenerationRef.current
        ) {
          setFileLoading(false);
        }
      }
    },
    [api, autosave, document, sync],
  );

  const conflictPath = document?.path;
  const syncConflict = sync?.state?.conflicts.find(
    (conflict) => conflict.path === conflictPath,
  );
  const syncConflictId = syncConflict?.operationId;

  useEffect(() => {
    if (syncConflictId) {
      setConflictServer(null);
      setConflictError(null);
      setConflictLoading(false);
      setConflictPanelClosed(false);
      return;
    }
    if (autosave.status !== "conflict" || !conflictPath) {
      setConflictServer(null);
      setConflictError(null);
      setConflictLoading(false);
      setConflictPanelClosed(false);
      return;
    }
    let active = true;
    const path = conflictPath;
    const requestedReload = conflictReload;
    setConflictLoading(true);
    setConflictServer(null);
    setConflictError(null);
    void api
      .readFile(path)
      .then((file) => {
        if (active && requestedReload === conflictReload) {
          setConflictServer(toOpenDocument(path, file));
          setConflictPanelClosed(false);
        }
      })
      .catch(() => {
        if (active) {
          setConflictServer(null);
          setConflictError("サーバーの最新版を取得できませんでした。");
        }
      })
      .finally(() => {
        if (active) setConflictLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, autosave.status, conflictPath, conflictReload, syncConflictId]);

  const adoptServerConflict = () => {
    if (!conflictServer) return;
    setDocument((current) =>
      current?.path === conflictServer.path
        ? { ...conflictServer, sessionId: current.sessionId }
        : current,
    );
    setConflictServer(null);
    setConflictError(null);
  };

  const overwriteConflict = async () => {
    if (!document || !conflictServer || document.path !== conflictServer.path) {
      return;
    }
    const path = document.path;
    const localValue = document.value;
    setConflictResolving(true);
    setConflictError(null);
    try {
      const result = await api.saveText({
        ...audit,
        operationId: operationId(),
        path,
        baseRevision: conflictServer.revision,
        content: localValue,
      });
      const savedRevision = result.revision;
      if (typeof savedRevision !== "string" || savedRevision.length === 0) {
        throw new Error("missing_saved_revision");
      }
      const savedContent =
        result.content === undefined
          ? localValue
          : typeof result.content === "string"
            ? result.content
            : null;
      if (savedContent === null) throw new Error("invalid_saved_content");
      autosave.resolveConflict({
        value: localValue,
        revision: savedRevision,
        content: savedContent,
      });
      setConflictServer(null);
    } catch (resolutionError) {
      if (
        resolutionError &&
        typeof resolutionError === "object" &&
        "status" in resolutionError &&
        resolutionError.status === 409
      ) {
        setConflictReload((reload) => reload + 1);
        setConflictError(
          "再び競合しました。サーバーの最新版を再取得しています。",
        );
      } else {
        setConflictError("ローカル版を保存できませんでした。");
      }
    } finally {
      setConflictResolving(false);
    }
  };

  const resolveSyncConflict = async (choice: "local" | "server") => {
    if (!document || !syncConflict || !sync?.resolveConflict) return;
    setConflictResolving(true);
    setConflictError(null);
    try {
      const resolved = await sync.resolveConflict(
        syncConflict.operationId,
        choice,
      );
      const nextDocument = {
        ...document,
        value: resolved.value,
        revision: resolved.revision,
      };
      setDocument(nextDocument);
      autosave.resolveConflict(resolved);
      setConflictPanelClosed(true);
    } catch {
      setConflictError(
        "競合を解決できませんでした。もう一度選択してください。",
      );
    } finally {
      setConflictResolving(false);
    }
  };

  const beginOperation = (nextOperation: FileTreeOperation) => {
    if (nextOperation.kind === "move" && nextOperation.destinationPath) {
      setError(null);
      void submitDirectMove(
        nextOperation.sourcePath,
        nextOperation.destinationPath,
      );
      return;
    }
    if (nextOperation.kind === "upload") {
      explorerUploadParentRef.current = nextOperation.parentPath;
      explorerUploadInputRef.current?.click();
      return;
    }
    if (nextOperation.kind === "cut" || nextOperation.kind === "copy") {
      setExplorerClipboard(nextOperation);
      setError(null);
      setNotice(
        `${nextOperation.sourcePath} を${
          nextOperation.kind === "cut" ? "切り取りました" : "コピーしました"
        }。`,
      );
      return;
    }
    if (nextOperation.kind === "paste") {
      setError(null);
      void pasteExplorerClipboard(nextOperation.parentPath);
      return;
    }
    if (
      nextOperation.kind === "copy_path" ||
      nextOperation.kind === "copy_internal_link"
    ) {
      const text =
        nextOperation.kind === "copy_path"
          ? nextOperation.path
          : internalLink(nextOperation.path);
      setError(null);
      void copyText(text)
        .then(() => setNotice(`${text} をコピーしました。`))
        .catch(() => setError("クリップボードへコピーできませんでした。"));
      return;
    }
    if (nextOperation.kind === "download") {
      downloadFile(nextOperation.path);
      setNotice(`${nextOperation.path} のダウンロードを開始しました。`);
      return;
    }
    operationTriggerRef.current =
      globalThis.document.activeElement instanceof HTMLElement
        ? globalThis.document.activeElement
        : null;
    setOperation(nextOperation);
    setOperationPath(initialOperationPath(nextOperation));
    setError(null);
  };

  const finishOperationClose = useCallback(() => {
    setOperation(null);
    setOperationPath("");
    queueMicrotask(() => operationTriggerRef.current?.focus());
  }, []);

  const closeOperation = useCallback(() => {
    const dialog = operationDialogRef.current;
    if (dialog?.open && typeof dialog.close === "function") {
      dialog.close();
      return;
    }
    finishOperationClose();
  }, [finishOperationClose]);

  async function performMove(
    sourcePath: string,
    destinationPath: string,
    requestAudit: Pick<MoveEntryRequest, "actor" | "client" | "operationId">,
  ): Promise<boolean> {
    if (attachmentBusyRef.current > 0) {
      setNotice("添付処理中のため、移動を中止しました。");
      return false;
    }
    fileMutationBusyRef.current += 1;
    try {
      const selectedPath = document?.path;
      const affectsDocument = Boolean(
        selectedPath && isPathAtOrBelow(selectedPath, sourcePath),
      );
      let savedRevision = autosave.revision;
      if (affectsDocument) {
        if (autosave.status === "error" || autosave.status === "conflict") {
          setNotice("未解決の編集があるため、移動を中止しました。");
          return false;
        }
        const flushed = await autosave.flush();
        if (flushed.status === "error" || flushed.status === "conflict") {
          setNotice("保存できなかったため、移動を中止しました。");
          return false;
        }
        savedRevision = flushed.revision;
      }
      if (attachmentBusyRef.current > 0) {
        setNotice("添付処理中のため、移動を中止しました。");
        return false;
      }
      await api.moveEntry({
        ...requestAudit,
        sourcePath,
        destinationPath,
        baseRevision: selectedPath === sourcePath ? savedRevision : undefined,
      });
      if (affectsDocument && selectedPath) {
        setDocument((current) =>
          current?.path === selectedPath
            ? {
                ...current,
                path: movePath(selectedPath, sourcePath, destinationPath),
                revision: savedRevision,
              }
            : current,
        );
      }
      return true;
    } finally {
      fileMutationBusyRef.current -= 1;
    }
  }

  async function performDuplicate(
    sourcePath: string,
    destinationPath: string,
    requestAudit: Pick<
      DuplicateEntryRequest,
      "actor" | "client" | "operationId"
    >,
  ): Promise<boolean> {
    if (attachmentBusyRef.current > 0) {
      setNotice("添付処理中のため、コピーを中止しました。");
      return false;
    }
    fileMutationBusyRef.current += 1;
    try {
      const selectedPath = document?.path;
      const affectsDocument = Boolean(
        selectedPath && isPathAtOrBelow(selectedPath, sourcePath),
      );
      if (affectsDocument) {
        if (autosave.status === "error" || autosave.status === "conflict") {
          setNotice("未解決の編集があるため、コピーを中止しました。");
          return false;
        }
        const flushed = await autosave.flush();
        if (flushed.status === "error" || flushed.status === "conflict") {
          setNotice("保存できなかったため、コピーを中止しました。");
          return false;
        }
      }
      if (attachmentBusyRef.current > 0) {
        setNotice("添付処理中のため、コピーを中止しました。");
        return false;
      }
      await api.duplicateEntry({
        ...requestAudit,
        sourcePath,
        destinationPath,
      });
      return true;
    } finally {
      fileMutationBusyRef.current -= 1;
    }
  }

  async function pasteExplorerClipboard(parentPath: string): Promise<void> {
    const clipboard = explorerClipboard;
    if (!clipboard) return;
    const source = tree.entries.find(
      (entry) => entry.path === clipboard.sourcePath,
    );
    if (
      source?.type === "directory" &&
      (parentPath === source.path || parentPath.startsWith(`${source.path}/`))
    ) {
      setError("ディレクトリを自分自身の配下へ貼り付けることはできません。");
      return;
    }

    const destinationPath =
      clipboard.kind === "copy"
        ? copyDestinationPath(
            clipboard.sourcePath,
            parentPath,
            tree.entries,
            copyReservationsRef.current,
          )
        : inDirectory(parentPath, pathBasename(clipboard.sourcePath));
    if (
      clipboard.kind === "cut" &&
      pathParent(clipboard.sourcePath) === parentPath
    ) {
      setNotice("切り取り元と貼り付け先が同じため、移動しませんでした。");
      return;
    }
    if (
      clipboard.kind === "cut" &&
      tree.entries.some(
        (entry) =>
          entry.path.toLocaleLowerCase("en-US") ===
          destinationPath.toLocaleLowerCase("en-US"),
      )
    ) {
      setError(`${destinationPath} は既に存在します。`);
      return;
    }

    const requestAudit = { ...audit, operationId: operationId() };
    if (clipboard.kind === "copy") {
      copyReservationsRef.current.add(destinationPath);
    }
    try {
      const completed =
        clipboard.kind === "copy"
          ? await performDuplicate(
              clipboard.sourcePath,
              destinationPath,
              requestAudit,
            )
          : await performMove(
              clipboard.sourcePath,
              destinationPath,
              requestAudit,
            );
      if (!completed) {
        copyReservationsRef.current.delete(destinationPath);
        return;
      }
      if (clipboard.kind === "cut") {
        setExplorerClipboard((current) =>
          current?.kind === "cut" && current.sourcePath === clipboard.sourcePath
            ? null
            : current,
        );
      }
      setNotice(
        `${clipboard.sourcePath} を ${destinationPath} へ${
          clipboard.kind === "copy" ? "コピー" : "移動"
        }しました。`,
      );
      try {
        await refreshTree();
      } catch {
        setError("Explorerを更新できませんでした。");
      }
    } catch {
      if (clipboard.kind === "copy") {
        copyReservationsRef.current.delete(destinationPath);
      }
      try {
        await refreshTree();
      } catch {
        // Keep the paste error as the actionable feedback.
      }
      setError("貼り付けを完了できませんでした。");
    }
  }

  async function submitDirectMove(sourcePath: string, destinationPath: string) {
    try {
      const moved = await performMove(sourcePath, destinationPath, {
        ...audit,
        operationId: operationId(),
      });
      if (moved) await refreshTree();
    } catch (operationError) {
      setError(
        operationError instanceof Error &&
          operationError.message === "move_blocked_by_unsynced_work"
          ? "未解決のローカル編集があるため、移動を中止しました。"
          : "操作を完了できませんでした。",
      );
    }
  }

  useEffect(() => {
    if (!operation) return;
    const dialog = operationDialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    const initialFocus = dialog.querySelector<HTMLElement>(
      "[data-initial-focus]",
    );
    initialFocus?.focus();
  }, [operation]);

  const submitOperation = async () => {
    if (!operation) return;
    const requestAudit = { ...audit, operationId: operationId() };
    try {
      switch (operation.kind) {
        case "create_file":
          await api.createFile({
            ...requestAudit,
            path: operationPath,
            content: "",
          });
          break;
        case "create_directory":
          await api.createDirectory({ ...requestAudit, path: operationPath });
          break;
        case "move":
          {
            const moved = await performMove(
              operation.sourcePath,
              operationPath,
              requestAudit,
            );
            if (!moved) return;
          }
          break;
        case "duplicate":
          if (
            !(await performDuplicate(
              operation.sourcePath,
              operationPath,
              requestAudit,
            ))
          ) {
            return;
          }
          break;
        case "trash":
          {
            if (attachmentBusyRef.current > 0) {
              setNotice("添付処理中のため、Trashへの移動を中止しました。");
              return;
            }
            fileMutationBusyRef.current += 1;
            try {
              const selectedPath = document?.path;
              const affectsDocument = Boolean(
                selectedPath && isPathAtOrBelow(selectedPath, operation.path),
              );
              let savedRevision = autosave.revision;
              if (affectsDocument) {
                if (
                  autosave.status === "error" ||
                  autosave.status === "conflict"
                ) {
                  setNotice(
                    "未解決の編集があるため、Trashへの移動を中止しました。",
                  );
                  return;
                }
                const flushed = await autosave.flush();
                if (
                  flushed.status === "error" ||
                  flushed.status === "conflict"
                ) {
                  setNotice(
                    "保存できなかったため、Trashへの移動を中止しました。",
                  );
                  return;
                }
                savedRevision = flushed.revision;
              }
              if (attachmentBusyRef.current > 0) {
                setNotice("添付処理中のため、Trashへの移動を中止しました。");
                return;
              }
              await api.trashEntry({
                ...requestAudit,
                path: operation.path,
                baseRevision:
                  selectedPath === operation.path ? savedRevision : undefined,
              });
              if (affectsDocument) setDocument(null);
            } finally {
              fileMutationBusyRef.current -= 1;
            }
          }
          break;
        case "copy_path":
        case "copy_internal_link":
        case "download":
        case "upload":
        case "cut":
        case "copy":
        case "paste":
          return;
      }
      closeOperation();
      await refreshTree();
    } catch (operationError) {
      setError(
        operationError instanceof Error &&
          operationError.message === "move_blocked_by_unsynced_work"
          ? "未解決のローカル編集があるため、移動を中止しました。"
          : "操作を完了できませんでした。",
      );
    }
  };

  const adoptRecoveredDocument = (recovered: RecoveredStaleDocument) => {
    effectiveSavePathRef.current = recovered.path;
    draftRevisionRef.current = 0;
    const nextDocument = {
      path: recovered.path,
      sessionId: operationId(),
      value: recovered.content,
      revision: recovered.revision,
      readOnly: false,
    };
    currentDocumentRef.current = nextDocument;
    setDocument(nextDocument);
    setDocumentViewMode(initialDocumentViewMode(nextDocument.path));
    setNotice(`${recovered.path} に復旧内容を適用しました。`);
  };

  const recoverStaleMutation = async (
    claimId: string,
    kind: "draft" | "pending",
    mode: "reapply" | "copy",
    destinationPath: string,
  ) => {
    if (!sync?.recoverStaleMutation || !destinationPath.trim()) return;
    const recoveryIdentity = staleRecoveryIdentity(claimId, kind);
    const generation = documentGenerationRef.current + 1;
    documentGenerationRef.current = generation;
    selectionRequestRef.current += 1;
    const identity = documentIdentity(currentDocumentRef.current);
    setFileLoading(false);
    setRecoveryBusy((current) => ({
      ...current,
      [recoveryIdentity]: true,
    }));
    setRecoveryError(null);
    try {
      const recovered = await sync.recoverStaleMutation({
        claimId,
        kind,
        mode,
        destinationPath: destinationPath.trim(),
      });
      if (
        generation !== documentGenerationRef.current ||
        !isSameDocumentIdentity(currentDocumentRef.current, identity)
      ) {
        return;
      }
      adoptRecoveredDocument(recovered);
      await refreshTree();
    } catch {
      if (
        generation === documentGenerationRef.current &&
        isSameDocumentIdentity(currentDocumentRef.current, identity)
      ) {
        setRecoveryError(
          "復旧内容を適用できませんでした。対象パスと接続状態を確認してください。",
        );
      }
    } finally {
      setRecoveryBusy((current) => {
        if (!current[recoveryIdentity]) return current;
        const next = { ...current };
        delete next[recoveryIdentity];
        return next;
      });
    }
  };

  const discardStaleMutation = async (
    claimId: string,
    kind: "draft" | "pending",
  ) => {
    if (!sync?.discardStaleMutation) return;
    if (
      !globalThis.confirm(
        "復旧用に保持した編集内容を完全に破棄します。この操作は取り消せません。",
      )
    ) {
      return;
    }
    const recoveryIdentity = staleRecoveryIdentity(claimId, kind);
    setRecoveryBusy((current) => ({
      ...current,
      [recoveryIdentity]: true,
    }));
    setRecoveryError(null);
    try {
      await sync.discardStaleMutation(claimId, kind);
      setNotice("復旧用の編集内容を破棄しました。");
    } catch {
      setRecoveryError("復旧用の編集内容を破棄できませんでした。");
    } finally {
      setRecoveryBusy((current) => {
        if (!current[recoveryIdentity]) return current;
        const next = { ...current };
        delete next[recoveryIdentity];
        return next;
      });
    }
  };

  const documentLanguage = document ? languageFor(document.path) : "plain";
  const documentViewer = viewerFor(document?.mediaType);
  const safePreviewAvailable = Boolean(
    document &&
      !document.readOnly &&
      (documentLanguage === "markdown" || documentLanguage === "html"),
  );
  const documentOutline = useMemo(() => {
    if (!document || document.readOnly) return [];
    if (documentLanguage === "markdown") {
      return markdownOutline(document.value);
    }
    if (documentLanguage === "html") return htmlOutline(document.value);
    return [];
  }, [document, documentLanguage]);
  const activeHeadingCandidateId =
    activeHeading && activeHeading.sessionId === document?.sessionId
      ? activeHeading.id
      : null;
  const activeHeadingId =
    activeHeadingCandidateId &&
    documentOutline.some(({ id }) => id === activeHeadingCandidateId)
      ? activeHeadingCandidateId
      : null;

  useEffect(() => {
    setActiveHeading((current) => {
      if (!current) return null;
      if (
        current.sessionId !== document?.sessionId ||
        !documentOutline.some(({ id }) => id === current.id)
      ) {
        return null;
      }
      return current;
    });
  }, [document?.sessionId, documentOutline]);

  useEffect(() => {
    if (!pendingTocNavigation) return;
    if (
      pendingTocNavigation.sessionId !== document?.sessionId ||
      documentLanguage !== "markdown"
    ) {
      setPendingTocNavigation(null);
      return;
    }
    if (documentViewMode === "source") return;
    const target = [
      ...(markdownPreviewRef.current?.querySelectorAll("[id]") ?? []),
    ].find((element) => element.id === pendingTocNavigation.id);
    target?.scrollIntoView({ block: "start" });
    setPendingTocNavigation(null);
  }, [
    document?.sessionId,
    documentLanguage,
    documentViewMode,
    pendingTocNavigation,
  ]);

  const navigateToc = (id: string) => {
    if (!document) return;
    if (safePreviewAvailable && documentViewMode === "source") {
      setDocumentViewMode("safe");
    }
    if (documentLanguage === "markdown") {
      setPendingTocNavigation({ id, sessionId: document.sessionId });
    }
    setActiveHeading({ id, sessionId: document.sessionId });
    setTocOpen(false);
  };
  const uploadExplorerFiles = useCallback(
    async (files: File[], parentPath: string): Promise<void> => {
      setError(null);
      setNotice(null);
      const upload = api.uploadFile;
      if (!upload) {
        setError("ファイルをアップロードできません。");
        return;
      }
      if (fileMutationBusyRef.current > 0) {
        setNotice("ファイル操作中のため、アップロードを中止しました。");
        return;
      }
      attachmentBusyRef.current += 1;
      try {
        let uploaded = 0;
        let failed = 0;
        for (const file of files) {
          try {
            await upload({
              ...audit,
              operationId: operationId(),
              path: inDirectory(parentPath, safeAttachmentName(file.name)),
              content: file,
              deduplicate: "false",
            });
            uploaded += 1;
          } catch {
            failed += 1;
          }
        }
        if (uploaded === 0) {
          setError("ファイルをアップロードできませんでした。");
          return;
        }
        try {
          await refreshTree();
        } catch {
          setError("Explorerを更新できませんでした。");
        }
        if (failed > 0) {
          setError(`${failed}件のファイルをアップロードできませんでした。`);
        }
        setNotice(
          `${parentPath ? `${parentPath} に` : "Vaultルートへ"}${uploaded}件のファイルをアップロードしました。`,
        );
      } finally {
        attachmentBusyRef.current -= 1;
      }
    },
    [api.uploadFile, refreshTree],
  );
  const documentContentUrl = document ? contentUrl(document.path) : "";
  const uploadAttachments = useCallback(
    async (files: File[]): Promise<string> => {
      const current = currentDocumentRef.current;
      if (
        !current ||
        current.readOnly ||
        !api.uploadFile ||
        fileMutationBusyRef.current > 0
      ) {
        throw new Error("attachment_unavailable");
      }
      attachmentBusyRef.current += 1;
      try {
        await ensureAssetDirectory();
        const uploaded = [];
        let failed = 0;
        for (const file of files) {
          try {
            const result = await api.uploadFile({
              ...audit,
              operationId: operationId(),
              path: `_assets/${safeAttachmentName(file.name)}`,
              content: file,
            });
            uploaded.push({
              name: file.name,
              type: file.type,
              path: result.path,
            });
          } catch {
            failed += 1;
          }
        }
        if (uploaded.length === 0) throw new Error("attachment_upload_failed");
        let refreshFailed = false;
        try {
          await refreshTree();
        } catch {
          refreshFailed = true;
          setError("Explorerを更新できませんでした。");
        }
        if (failed > 0) {
          setError(`${failed}件のファイルを添付できませんでした。`);
        } else if (!refreshFailed) {
          setError(null);
        }
        setNotice(`${uploaded.length}件のファイルを添付しました。`);
        const latest = currentDocumentRef.current;
        if (!latest || latest.sessionId !== current.sessionId) {
          throw new Error("attachment_document_changed");
        }
        return attachmentMarkup(
          latest.path,
          languageFor(latest.path),
          uploaded,
        );
      } finally {
        attachmentBusyRef.current -= 1;
      }
    },
    [api, ensureAssetDirectory, refreshTree],
  );
  const sourceEditor = document ? (
    <SourceEditor
      addExternalChangesToHistory={document.addExternalChangesToHistory ?? true}
      documentKey={document.sessionId}
      key={document.sessionId}
      language={documentLanguage}
      onBlur={() => void flushDocument()}
      onAttachFiles={api.uploadFile ? uploadAttachments : undefined}
      onAttachmentError={() => setError("ファイルを添付できませんでした。")}
      onChange={(value) => updateDocumentValue(value)}
      readOnly={document.readOnly}
      value={document.value}
    />
  ) : null;

  return (
    <div className="app-shell">
      <header className="app-header">
        <h1>Slate</h1>
        <nav aria-label="モバイルパネル">
          <button
            onClick={() => setExplorerOpen((open) => !open)}
            type="button"
          >
            Explorerを開く
          </button>
          <button
            aria-controls="document-toc-panel"
            aria-expanded={tocOpen}
            onClick={() => setTocOpen((open) => !open)}
            type="button"
          >
            {tocOpen ? "目次を閉じる" : "目次を開く"}
          </button>
        </nav>
      </header>
      {error ? <p role="alert">{error}</p> : null}
      {scanError ? <p role="alert">{scanError}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {sync?.staleRecoveries?.length ? (
        <section
          aria-labelledby="stale-recovery-heading"
          className="stale-recovery-list"
        >
          <h2 id="stale-recovery-heading">移動前の編集を復旧</h2>
          <p>
            自動保存できなかった内容です。現在のファイルへ再適用するか、別のパスへコピーしてください。
          </p>
          {recoveryError ? <p role="alert">{recoveryError}</p> : null}
          {sync.staleRecoveries.map((recovery) => {
            const recoveryIdentity = staleRecoveryIdentity(
              recovery.claimId,
              recovery.kind,
            );
            const destination = recoveryDestinations[recoveryIdentity] ?? "";
            const busy = recoveryBusy[recoveryIdentity] === true;
            const expanded = expandedRecoveries[recoveryIdentity] === true;
            const truncated =
              recovery.content.length > STALE_RECOVERY_PREVIEW_CHARACTER_LIMIT;
            const preview = truncated
              ? `${recovery.content.slice(
                  0,
                  STALE_RECOVERY_PREVIEW_CHARACTER_LIMIT,
                )}…`
              : recovery.content;
            return (
              <section
                aria-label={`移動前の編集 ${recovery.requestedPath}`}
                className="stale-recovery-item"
                key={recoveryIdentity}
              >
                <p>
                  元のパス: <code>{recovery.requestedPath}</code>
                </p>
                <p
                  aria-label="復旧内容のプレビュー"
                  className="stale-recovery-preview"
                  role="note"
                >
                  {preview}
                </p>
                <button
                  aria-expanded={expanded}
                  onClick={() =>
                    setExpandedRecoveries((current) => ({
                      ...current,
                      [recoveryIdentity]: !expanded,
                    }))
                  }
                  type="button"
                >
                  {expanded ? "復旧内容を閉じる" : "復旧内容をすべて表示"}
                </button>
                {expanded ? (
                  <label>
                    復旧内容
                    <textarea readOnly value={recovery.content} />
                  </label>
                ) : null}
                <fieldset disabled={busy || undefined}>
                  <button
                    disabled={!document || busy}
                    onClick={() => {
                      if (document) {
                        void recoverStaleMutation(
                          recovery.claimId,
                          recovery.kind,
                          "reapply",
                          document.path,
                        );
                      }
                    }}
                    type="button"
                  >
                    現在のファイルへ再適用
                  </button>
                  <label>
                    コピー先のパス
                    <input
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        setRecoveryDestinations((current) => ({
                          ...current,
                          [recoveryIdentity]: value,
                        }));
                      }}
                      value={destination}
                    />
                  </label>
                  <button
                    disabled={!destination.trim() || busy}
                    onClick={() =>
                      void recoverStaleMutation(
                        recovery.claimId,
                        recovery.kind,
                        "copy",
                        destination,
                      )
                    }
                    type="button"
                  >
                    指定先へコピー
                  </button>
                  <p>
                    破棄すると、保持している編集内容をローカルから削除します。
                  </p>
                  <button
                    onClick={() =>
                      void discardStaleMutation(recovery.claimId, recovery.kind)
                    }
                    type="button"
                  >
                    破棄
                  </button>
                </fieldset>
              </section>
            );
          })}
        </section>
      ) : null}
      <div
        className={`workspace-layout ${tocCollapsed ? "status-collapsed" : ""}`}
      >
        <aside
          className={`explorer-panel ${explorerOpen ? "drawer-open" : ""}`}
        >
          <h2>Explorer</h2>
          <input
            aria-label="Explorerへファイルをアップロード"
            hidden
            multiple
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              if (files.length > 0) {
                void uploadExplorerFiles(
                  files,
                  explorerUploadParentRef.current,
                );
              }
            }}
            ref={explorerUploadInputRef}
            type="file"
          />
          {treeLoading ? (
            <p>ファイル一覧を読み込み中</p>
          ) : (
            <FileTree
              clipboard={explorerClipboard}
              entries={tree.entries}
              onOpen={(path) => {
                setExplorerOpen(false);
                void openFile(path);
              }}
              onOperation={beginOperation}
              selectedPath={document?.path ?? null}
              showHidden
            />
          )}
        </aside>
        <main className="editor-panel">
          <div className="editor-toolbar">
            <strong>{document?.path ?? "ファイルを選択してください"}</strong>
            {safePreviewAvailable ? (
              <fieldset aria-label="表示モード" className="view-mode-switch">
                <button
                  aria-pressed={documentViewMode === "source"}
                  onClick={() => setDocumentViewMode("source")}
                  type="button"
                >
                  編集
                </button>
                <button
                  aria-pressed={documentViewMode === "safe"}
                  onClick={() => setDocumentViewMode("safe")}
                  type="button"
                >
                  プレビュー
                </button>
                <button
                  aria-pressed={documentViewMode === "split"}
                  onClick={() => setDocumentViewMode("split")}
                  type="button"
                >
                  分割
                </button>
              </fieldset>
            ) : null}
            {sync?.draftStatus === "quota_error" ||
            sync?.state?.status === "quota_error" ? (
              <output
                aria-live="polite"
                className="save-state save-state-error"
              >
                容量エラー
              </output>
            ) : sync?.draftStatus === "stale_path_error" ? (
              <output
                aria-live="polite"
                className="save-state save-state-error"
              >
                移動前の編集を復旧用に保持しました。ファイルを開き直してください。
              </output>
            ) : sync?.draftStatus === "draft_error" ? (
              <output
                aria-live="polite"
                className="save-state save-state-error"
              >
                下書き保存エラー
              </output>
            ) : sync?.draftStatus === "draft_saving" ? (
              <output
                aria-live="polite"
                className="save-state save-state-pending"
              >
                下書き保存中
              </output>
            ) : sync?.draftStatus === "draft_saved" &&
              autosave.status === "pending" ? (
              <output
                aria-live="polite"
                className="save-state save-state-pending"
              >
                下書き保存済み
              </output>
            ) : sync?.state?.status === "save_error" ? (
              <output
                aria-live="polite"
                className="save-state save-state-error"
              >
                保存エラー
              </output>
            ) : sync?.state?.status === "conflict" ? (
              <output
                aria-live="polite"
                className="save-state save-state-error"
              >
                競合
              </output>
            ) : sync?.state && sync.state.pendingCount > 0 ? (
              <output
                aria-live="polite"
                className="save-state save-state-pending"
              >
                ローカル保留
              </output>
            ) : sync?.state?.status === "offline" ? (
              <output
                aria-live="polite"
                className="save-state save-state-pending"
              >
                オフライン
              </output>
            ) : (
              <SaveState status={autosave.status} />
            )}
          </div>
          {fileLoading ? <p>ファイルを読み込み中</p> : null}
          {document?.warning ? <p role="status">{document.warning}</p> : null}
          {(autosave.status === "conflict" || syncConflict) && document ? (
            <section
              aria-labelledby="conflict-resolution-title"
              className="conflict-resolution"
            >
              <h2 id="conflict-resolution-title">保存競合の解決</h2>
              <p>
                ローカル編集を保持しています。サーバー版を確認して解決方法を選んでください。
              </p>
              {conflictLoading ? <p>サーバーの最新版を取得中</p> : null}
              {conflictError ? <p role="alert">{conflictError}</p> : null}
              {conflictError && !conflictLoading && !conflictServer ? (
                <button
                  onClick={() => setConflictReload((reload) => reload + 1)}
                  type="button"
                >
                  サーバー版を再取得
                </button>
              ) : null}
              {(syncConflict || conflictServer) && !conflictPanelClosed ? (
                <fieldset disabled={conflictResolving || undefined}>
                  <ConflictPanel
                    conflict={
                      syncConflict ?? {
                        operationId: `${document.path}:${document.revision}:${conflictServer?.revision}`,
                        path: document.path,
                        baseRevision: document.revision,
                        localValue: document.value,
                        serverValue: conflictServer?.value ?? "",
                        serverRevision: conflictServer?.revision ?? "",
                        createdAt: 0,
                      }
                    }
                    onClose={() => setConflictPanelClosed(true)}
                    onKeepLocal={() => {
                      if (syncConflict) void resolveSyncConflict("local");
                      else if (!conflictServer?.readOnly)
                        void overwriteConflict();
                    }}
                    onUseServer={() => {
                      if (syncConflict) void resolveSyncConflict("server");
                      else adoptServerConflict();
                    }}
                  />
                </fieldset>
              ) : null}
            </section>
          ) : null}
          {documentViewer === "image" && document ? (
            <ImageViewer
              contentUrl={documentContentUrl}
              key={document.path}
              path={document.path}
            />
          ) : documentViewer === "pdf" && document ? (
            <PdfViewer contentUrl={documentContentUrl} path={document.path} />
          ) : document ? (
            <section
              className={`document-workspace ${
                safePreviewAvailable
                  ? "document-workspace-split"
                  : "document-workspace-single"
              }`}
              data-view-mode={documentViewMode}
            >
              <div className="document-source-pane">
                {documentLanguage === "markdown" && !document.readOnly ? (
                  <MarkdownProperties
                    key={`properties:${document.sessionId}`}
                    onChange={(value) => updateDocumentValue(value, true)}
                    source={document.value}
                  />
                ) : null}
                {sourceEditor}
              </div>
              {safePreviewAvailable ? (
                <div className="document-preview-pane" ref={markdownPreviewRef}>
                  {documentLanguage === "markdown" ? (
                    <MarkdownPreview
                      onOpenVaultFile={(path) => void openFile(path)}
                      path={document.path}
                      source={document.value}
                    />
                  ) : (
                    <HtmlSafePreview
                      path={document.path}
                      source={document.value}
                    />
                  )}
                </div>
              ) : null}
            </section>
          ) : (
            <p className="empty-workspace">
              Explorerからファイルを選択してください。
            </p>
          )}
        </main>
        <aside
          className={`status-panel ${tocOpen ? "drawer-open" : ""} ${
            tocCollapsed ? "panel-collapsed" : ""
          }`}
          id="document-toc-panel"
        >
          <button
            aria-expanded={!tocCollapsed}
            onClick={() => setTocCollapsed((collapsed) => !collapsed)}
            type="button"
          >
            {tocCollapsed ? "目次パネルを展開" : "目次パネルを折りたたむ"}
          </button>
          {!tocCollapsed ? (
            <>
              <DocumentToc
                activeId={activeHeadingId}
                headings={documentOutline}
                kind={documentLanguage === "html" ? "html" : "markdown"}
                onNavigate={navigateToc}
              />
              <details className="diagnostics-disclosure">
                <summary>診断情報</summary>
                <StatusPage scan={scan} />
              </details>
            </>
          ) : null}
        </aside>
      </div>
      {operation ? (
        <dialog
          aria-labelledby="operation-title"
          aria-modal="true"
          className="operation-dialog"
          onClose={finishOperationClose}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              closeOperation();
            }
          }}
          ref={operationDialogRef}
        >
          <h2 id="operation-title">{operationTitle(operation)}</h2>
          {operation.kind === "trash" ? (
            <p>{operation.path} を物理削除せず Trash へ移動します。</p>
          ) : (
            <label>
              {operation.kind === "create_file"
                ? "新しいファイルのパス"
                : operation.kind === "create_directory"
                  ? "新しいディレクトリのパス"
                  : operation.kind === "move"
                    ? "移動先のパス"
                    : "複製先のパス"}
              <input
                data-initial-focus="true"
                onChange={(event) =>
                  setOperationPath(event.currentTarget.value)
                }
                value={operationPath}
              />
            </label>
          )}
          <div className="dialog-actions">
            <button onClick={closeOperation} type="button">
              キャンセル
            </button>
            <button
              data-initial-focus={operation.kind === "trash" || undefined}
              onClick={() => void submitOperation()}
              type="button"
            >
              {operation.kind === "trash"
                ? "Trashへ移動する"
                : operation.kind === "move"
                  ? "移動"
                  : operation.kind === "duplicate"
                    ? "複製"
                    : "作成"}
            </button>
          </div>
        </dialog>
      ) : null}
    </div>
  );
}
