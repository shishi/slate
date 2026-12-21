import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import {
  applyManagedTimestamps,
  localTimestamp,
  timestampFrontmatterSource,
} from "../../../shared/frontmatter";
import { mediaKind, mediaTypeForPath } from "../../../shared/media-kind";
import type {
  PropertyType,
  PropertyTypes,
} from "../../../shared/property-types";
import { mergeText } from "../../../shared/text-merge";
import type {
  SearchOptions,
  SearchResponse,
} from "../../../shared/vault-search";
import {
  NetworkError,
  PendingMutationError,
  readServerFile,
} from "./api/client";
import type {
  BatchDuplicateRequest,
  BatchMovePreviewRequest,
  BatchMovePreviewResponse,
  BatchMoveRequest,
  BatchSaveTextRequest,
  BatchTrashRequest,
  CreateDirectoryRequest,
  CreateFileRequest,
  DocumentReferenceIndexResponse,
  DocumentReferencesResponse,
  DuplicateEntryRequest,
  LinkRepairCandidatesResponse,
  LinkRepairPreviewRequest,
  LinkRepairPreviewResponse,
  LinkRepairRequest,
  MoveEntryRequest,
  MovePreviewRequest,
  MovePreviewResponse,
  OperationResult,
  PostApiV1OperationsUploadParams,
  PurgeTrashRequest,
  RestoreRevisionRequest,
  RestoreTrashRequest,
  RevisionListResponse,
  RevisionReadResponse,
  SaveTextRequest,
  ScanStatusResponse,
  ServerSettings,
  TimestampRepairPreviewRequest,
  TimestampRepairPreviewResponse,
  TimestampRepairRequest,
  TrashEntryRequest,
  TrashListResponse,
  UndoOperationRequest,
  VaultFileResponse,
  VaultTreeResponse,
} from "./api/generated";
import { ActivityPanel } from "./features/activity/activity-panel";
import { OrphanAssetsPane } from "./features/assets/orphan-assets-pane";
import {
  attachmentMarkup,
  availableFilePath,
  safeAttachmentName,
} from "./features/attachments/attachment-markup";
import { pathBasename } from "./features/explorer/file-name";
import {
  FileTree,
  type FileTreeOperation,
} from "./features/explorer/file-tree";
import { downloadSelection } from "./features/explorer/selection-download";
import { TrashPane } from "./features/explorer/trash-pane";
import {
  type HistoryDocument,
  RevisionHistoryPane,
} from "./features/history/revision-history-pane";
import {
  currentPreviewHeading,
  htmlOutline,
  markdownHeadingIdsByOffset,
  markdownOutline,
} from "./features/preview/document-outline";
import { HtmlRunDialog } from "./features/preview/html-run-dialog";
import { HtmlSafePreview } from "./features/preview/html-safe-preview";
import { MarkdownPreview } from "./features/preview/markdown-preview";
import {
  ManagedTimestamps,
  MarkdownProperties,
} from "./features/properties/markdown-properties";
import { PropertyConversionDialog } from "./features/properties/property-conversion-dialog";
import { DocumentReferencesPane } from "./features/references/document-references-pane";
import { LinkRepairDialog } from "./features/references/link-repair-dialog";
import { AssetSettings } from "./features/settings/asset-settings";
import {
  flushScanDiagnostics,
  recordScanFailure,
} from "./features/status/scan-diagnostics";
import { StatusPage } from "./features/status/status-page";
import { ImageViewer } from "./features/viewers/image-viewer";
import {
  downloadFile,
  FileInfoViewer,
  MediaViewer,
} from "./features/viewers/media-viewer";
import { PdfViewer } from "./features/viewers/pdf-viewer";
import {
  CommandSwitcher,
  type SwitcherItem,
  type WorkspaceCommand,
} from "./features/workspace/command-switcher";
import {
  claimDocument,
  DocumentOwnership,
  editingProtectionAvailable,
  type OwnershipState,
  type SharedDocument,
} from "./features/workspace/document-ownership";
import { DocumentToc } from "./features/workspace/document-toc";
import {
  adjustPanelWidth,
  adjustSplitPercent,
  loadLayoutState,
  saveLayoutState,
  setLayoutViewMode,
  setPanelWidth,
  setSplitPercent,
  togglePanel,
  type WorkspacePanel,
} from "./features/workspace/layout-state";
import { applyMarkdownLinkEdit } from "./features/workspace/markdown-link";
import {
  previewOffsetForSource,
  sourceOffsetAtPreviewTop,
} from "./features/workspace/markdown-scroll-sync";
import { SaveState } from "./features/workspace/save-state";
import {
  type SharedAttachmentContext,
  SharedAttachments,
} from "./features/workspace/shared-attachments";
import { ShortcutHelp } from "./features/workspace/shortcut-help";
import {
  type ClickedPoint,
  SourceEditor,
  type SourceNavigation,
} from "./features/workspace/source-editor";
import { sourceLanguageForPath } from "./features/workspace/source-language";
import { TabMenu } from "./features/workspace/tab-menu";
import {
  type StoredEdit,
  useLogicalAutosave,
} from "./features/workspace/use-logical-autosave";
import { VaultSearch } from "./features/workspace/vault-search";
import {
  closeWorkspacePath,
  loadWorkspaceState,
  moveWorkspacePaths,
  openWorkspacePath,
  reconcileWorkspaceState,
  removeWorkspacePaths,
  reorderWorkspaceTab,
  saveWorkspaceState,
  setWorkspaceScroll,
  toggleWorkspacePin,
} from "./features/workspace/workspace-state";
import { ConflictPanel } from "./sync/conflict-panel";
import type {
  RecoveredStaleDocument,
  SyncServices,
} from "./sync/sync-provider";
import { operationId } from "./ui/browser-crypto";
import { Icon } from "./ui/icon";
import { messages } from "./ui/messages";
import { useTouchLongPress } from "./ui/use-touch-long-press";

export type BrowserApi = {
  readLinkMetadata?: (
    url: string,
  ) => Promise<import("./api/generated").LinkMetadata>;
  getRunOrigin?: () => Promise<string | null>;
  /** Whether Slate answers a request now; a gateway answering for it does not count. */
  serverAnswers?: (signal?: AbortSignal) => Promise<boolean>;
  readRunDependency?: (path: string) => Promise<Uint8Array>;
  readFileBytes?: (path: string, signal?: AbortSignal) => Promise<Uint8Array>;
  getPropertyTypes?: () => Promise<PropertyTypes>;
  setPropertyType?: (
    key: string,
    kind: PropertyType | null,
  ) => Promise<PropertyTypes>;
  findLinkRepairs?: () => Promise<LinkRepairCandidatesResponse>;
  previewLinkRepair?: (
    request: LinkRepairPreviewRequest,
  ) => Promise<LinkRepairPreviewResponse>;
  repairLinks?: (
    request: LinkRepairRequest,
    paths: string[],
    signal?: AbortSignal,
  ) => Promise<OperationResult>;
  search?: (query: string, options?: SearchOptions) => Promise<SearchResponse>;
  listTags?: () => Promise<readonly string[]>;
  previewTimestampRepair?: (
    request: TimestampRepairPreviewRequest,
  ) => Promise<TimestampRepairPreviewResponse>;
  repairTimestamps?: (
    request: TimestampRepairRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult>;
  getSettings?: () => Promise<ServerSettings>;
  recoverOfflineMoves?: (destinationPath: string) => Promise<{ path: string }>;
  updateSettings?: (settings: ServerSettings) => Promise<ServerSettings>;
  getTree: (
    priority?: RequestPriority,
    signal?: AbortSignal,
  ) => Promise<VaultTreeResponse>;
  getCachedTree?: () => Promise<VaultTreeResponse>;
  readCachedFile?: BrowserApi["readFile"];
  readFile: (
    path: string,
    priority?: RequestPriority,
    signal?: AbortSignal,
    onlineOnly?: boolean,
  ) => Promise<
    VaultFileResponse & {
      queuedOperationId?: string;
      authoredAt?: string;
      draftId?: string;
    }
  >;
  readServerFile?: (path: string) => Promise<VaultFileResponse>;
  retireDraft?: (
    path: string,
    draftId: string,
    expected: string | VaultFileResponse,
  ) => Promise<StoredEdit | undefined>;
  readEditingFile?: (
    path: string,
    refreshRemote?: boolean,
    openSignal?: AbortSignal,
  ) => Promise<
    VaultFileResponse & {
      queuedOperationId?: string;
      draftId?: string;
      baselineValue?: string;
      authoredAt?: string;
      frontmatterSource?: string;
      // The text is this browser's unsynced draft, queued save or conflict.
      localEdit?: boolean;
    }
  >;
  releaseEditingFile?: (path: string) => void;
  listRevisions?: (path: string) => Promise<RevisionListResponse>;
  readRevision?: (
    path: string,
    revision: string,
  ) => Promise<RevisionReadResponse>;
  restoreRevision?: (
    request: RestoreRevisionRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult>;
  getScanStatus: () => Promise<ScanStatusResponse>;
  startScan: () => Promise<ScanStatusResponse>;
  getReferences: (path: string) => Promise<DocumentReferencesResponse>;
  getReferenceIndex: () => Promise<DocumentReferenceIndexResponse>;
  saveText: (
    request: SaveTextRequest & {
      precedingOperationId?: string;
      submittedDraftId?: string;
    },
    signal?: AbortSignal,
  ) => Promise<OperationResult & { queued?: boolean }>;
  replaceText?: (request: SaveTextRequest) => Promise<OperationResult>;
  replaceTexts?: (
    request: BatchSaveTextRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult>;
  readReplacementDocuments?: (
    path?: string,
  ) => AsyncIterable<HistoryDocument & { content: string }>;
  createFile: (
    request: CreateFileRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult & { queued?: boolean }>;
  uploadFile?: (
    request: PostApiV1OperationsUploadParams & {
      content: Blob;
      attachment?: true;
    },
    signal?: AbortSignal,
  ) => Promise<
    OperationResult & {
      queued?: boolean;
      canonicalPending?: true;
      completion?: Promise<OperationResult>;
    }
  >;
  attachmentBatch?: () => {
    createDirectory: BrowserApi["createDirectory"];
    upload: (
      request: Omit<PostApiV1OperationsUploadParams, "path"> & {
        content: File;
        attachment: true;
      },
      destination: () => Promise<string>,
    ) => ReturnType<NonNullable<BrowserApi["uploadFile"]>>;
  };
  uploadFiles?: (
    request: {
      operationId: string;
      actor: string;
      client: string;
      parentPath: string;
      files: File[];
      exactPath?: boolean;
    },
    signal?: AbortSignal,
  ) => Promise<
    OperationResult & {
      queued?: boolean;
      canonicalPending?: true;
      completion?: Promise<OperationResult>;
    }
  >;
  createDirectory: (
    request: CreateDirectoryRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult & { queued?: boolean }>;
  moveEntry: (
    request: MoveEntryRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult & { queued?: boolean }>;
  previewMove: (request: MovePreviewRequest) => Promise<MovePreviewResponse>;
  moveEntries: (
    request: BatchMoveRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult & { queued?: boolean }>;
  previewMoveEntries: (
    request: BatchMovePreviewRequest,
  ) => Promise<BatchMovePreviewResponse>;
  duplicateEntry: (
    request: DuplicateEntryRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult & { queued?: boolean }>;
  duplicateEntries: (
    request: BatchDuplicateRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult & { queued?: boolean }>;
  trashEntry: (
    request: TrashEntryRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult & { queued?: boolean }>;
  trashEntries: (
    request: BatchTrashRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult & { queued?: boolean }>;
  listTrash: () => Promise<TrashListResponse>;
  readTrashFile?: (path: string) => Promise<VaultFileResponse>;
  listTrashTree?: () => Promise<VaultTreeResponse>;
  restoreTrash: (
    request: RestoreTrashRequest,
    signal?: AbortSignal,
    originalPath?: string,
  ) => Promise<OperationResult>;
  purgeTrash: (
    request: PurgeTrashRequest,
    signal?: AbortSignal,
  ) => Promise<OperationResult>;
  undoOperation: (
    request: UndoOperationRequest,
    contentPath?: string | string[],
    signal?: AbortSignal,
  ) => Promise<OperationResult>;
};

type OpenDocument = {
  draftId?: string;
  authoredAt?: string;
  frontmatterSource?: string;
  path: string;
  sessionId: string;
  /** Outlives the session while the same document is read again, so the editor keeps its focus and selection. */
  editorId: string;
  /** Where the user clicked in the previous document's editor while this one was loading. */
  clickedPoint?: ClickedPoint;
  value: string;
  revision: string;
  readOnly: boolean;
  largeFileWarning?: boolean;
  mediaType?: string;
  size?: number;
  updatedAt?: string;
  linkTarget?: string;
  warning?: string;
  addExternalChangesToHistory?: boolean;
  queuedOperationId?: string;
  baselineValue?: string;
};

type DocumentIdentity = Pick<OpenDocument, "path" | "value" | "revision">;

type DocumentViewMode = "source" | "safe" | "split";
type SwitcherMode = "commands" | "quick-open";
type RightPaneView =
  | "toc"
  | "orphan-assets"
  | "properties"
  | "links"
  | "history"
  | "diagnostics";

type UndoableMove =
  | {
      kind: "single";
      operationId: string;
      sourcePath: string;
      destinationPath: string;
      preview: MovePreviewResponse;
      queued?: boolean;
    }
  | {
      kind: "batch";
      operationId: string;
      moves: BatchMovePreviewResponse["moves"];
      preview: BatchMovePreviewResponse;
      queued?: boolean;
    };

type UndoableOperation =
  | UndoableMove
  | {
      kind: "file";
      operationId: string;
      action:
        | typeof messages.app.create
        | typeof messages.explorer.duplicate
        | typeof messages.app.copyBatch
        | typeof messages.app.upload
        | typeof messages.app.trashAction
        | typeof messages.app.trashBatch
        | typeof messages.app.replaceBatch
        | typeof messages.app.convertBatch
        | typeof messages.app.repairBatch
        | typeof messages.app.restore
        | typeof messages.app.fileOperation;
      path: string;
      paths?: string[];
      queued?: boolean;
    };

function fileUndoForResult(
  result: OperationResult,
): Extract<UndoableOperation, { kind: "file" }> | null {
  if (result.warnings.includes("asset_reused")) return null;
  let action: Extract<UndoableOperation, { kind: "file" }>["action"];
  switch (result.kind) {
    case "duplicate":
      action = messages.explorer.duplicate;
      break;
    case "batch_duplicate":
      action = messages.app.copyBatch;
      break;
    case "trash":
      action = messages.app.trashAction;
      break;
    case "batch_trash":
      action = messages.app.trashBatch;
      break;
    case "create_file":
    case "create_directory":
      action = messages.app.create;
      break;
    case "restore":
      action = messages.app.restore;
      break;
    case "batch_save":
      action = messages.app.fileOperation;
      break;
    default:
      return null;
  }
  const paths =
    result.savedEntries?.map((entry) => entry.path) ??
    result.duplicatedEntries?.map((entry) => entry.destinationPath) ??
    result.trashedEntries?.map((entry) => entry.originalPath);
  return {
    kind: "file",
    operationId: result.operationId,
    action,
    path: paths ? messages.common.list(paths) : result.path,
    ...(paths ? { paths } : {}),
  };
}

const RIGHT_PANE_VIEWS: readonly RightPaneView[] = [
  "toc",
  "orphan-assets",
  "history",
  "properties",
  "links",
  "diagnostics",
];

function handleRightPaneTabKeyDown(
  event: ReactKeyboardEvent<HTMLButtonElement>,
  current: RightPaneView,
  select: (view: RightPaneView) => void,
): void {
  const currentIndex = RIGHT_PANE_VIEWS.indexOf(current);
  let nextIndex: number;
  switch (event.key) {
    case "ArrowLeft":
      nextIndex =
        (currentIndex - 1 + RIGHT_PANE_VIEWS.length) % RIGHT_PANE_VIEWS.length;
      break;
    case "ArrowRight":
      nextIndex = (currentIndex + 1) % RIGHT_PANE_VIEWS.length;
      break;
    case "Home":
      nextIndex = 0;
      break;
    case "End":
      nextIndex = RIGHT_PANE_VIEWS.length - 1;
      break;
    default:
      return;
  }
  event.preventDefault();
  const next = RIGHT_PANE_VIEWS[nextIndex];
  if (!next) return;
  select(next);
  event.currentTarget.parentElement
    ?.querySelector<HTMLButtonElement>(`#right-pane-tab-${next}`)
    ?.focus();
}

const audit = { actor: "user", client: "slate-web" } as const;
const STALE_RECOVERY_PREVIEW_CHARACTER_LIMIT = 512;

function isScanInProgressError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === 409
  );
}

function staleRecoveryIdentity(
  claimId: string,
  kind: "draft" | "pending",
): string {
  return `${kind}:${claimId}`;
}

function initialDocumentViewMode(path: string): DocumentViewMode {
  return sourceLanguageForPath(path) === "html" ? "safe" : "source";
}

function viewerFor(
  mediaType: string | undefined,
): "image" | "pdf" | "audio" | "video" | "file" | null {
  return mediaType ? (mediaKind(mediaType) ?? "file") : null;
}

function contentUrl(path: string): string {
  return `/api/v1/content?path=${encodeURIComponent(path)}`;
}

function internalLink(path: string): string {
  const edit = applyMarkdownLinkEdit(
    "",
    { from: 0, to: 0 },
    {
      style: "markdown",
      target: `/${path}`,
      vaultTarget: true,
    },
  );
  return edit?.changes[0]?.insert ?? "";
}

function pathParent(path: string): string {
  const separator = path.lastIndexOf("/");
  return separator === -1 ? "" : path.slice(0, separator);
}

function workspacePathLabel(path: string, paths: readonly string[]): string {
  const basename = pathBasename(path);
  return paths.filter((candidate) => pathBasename(candidate) === basename)
    .length > 1
    ? path
    : basename;
}

/** Whether the device holds this move until it can reach the server. */
function isOfflineMove(preview: { confirmationId: string }): boolean {
  return preview.confirmationId.startsWith("offline-move:");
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
    entries.map((entry) =>
      entry.path.normalize("NFC").toLocaleLowerCase("en-US"),
    ),
  );
  for (const path of reservedPaths) {
    occupied.add(path.normalize("NFC").toLocaleLowerCase("en-US"));
  }
  const direct = inDirectory(parentPath, name);
  if (!occupied.has(direct.normalize("NFC").toLocaleLowerCase("en-US")))
    return direct;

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
    if (!occupied.has(candidate.normalize("NFC").toLocaleLowerCase("en-US")))
      return candidate;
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

function operationTitle(operation: FileTreeOperation): string {
  switch (operation.kind) {
    case "create_file":
      return messages.explorer.createFile;
    case "create_directory":
      return messages.explorer.createDirectory;
    case "upload":
      return messages.explorer.upload;
    case "move":
      return messages.explorer.renameMove;
    case "duplicate":
      return messages.explorer.duplicate;
    case "cut":
      return messages.explorer.cut;
    case "copy":
      return messages.explorer.copy;
    case "paste":
      return messages.explorer.paste;
    case "trash":
      return messages.app.confirmTrash;
    case "copy_path":
      return messages.explorer.copyPath;
    case "copy_internal_link":
      return messages.explorer.copyLink;
    case "download":
    case "batch_download":
      return messages.common.download;
    case "batch_move":
      return messages.app.moveItems(operation.sourcePaths.length);
    case "batch_trash":
      return messages.app.confirmTrashItems(operation.paths.length);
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
  if (operation.kind === "move") {
    return operation.destinationPath ?? operation.sourcePath;
  }
  if (
    operation.kind === "duplicate" ||
    operation.kind === "cut" ||
    operation.kind === "copy"
  ) {
    return operation.kind === "cut" || operation.kind === "copy"
      ? (operation.sourcePaths[0] ?? "")
      : operation.sourcePath;
  }
  if (operation.kind === "paste") return operation.parentPath;
  if (operation.kind === "batch_move") {
    return operation.destinationParentPath ?? "";
  }
  if (
    operation.kind === "trash" ||
    operation.kind === "copy_path" ||
    operation.kind === "copy_internal_link" ||
    operation.kind === "download"
  ) {
    return operation.path;
  }
  return "";
}

function isPathAtOrBelow(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

function movePath(path: string, source: string, destination: string): string {
  return path === source
    ? destination
    : `${destination}${path.slice(source.length)}`;
}

function toOpenDocument(
  path: string,
  file: Awaited<ReturnType<BrowserApi["readFile"]>> & {
    baselineValue?: string;
  },
  editorId: string = operationId(),
): OpenDocument {
  const sessionId = operationId();
  if (file.kind === "text" && file.content !== undefined) {
    return {
      path,
      sessionId,
      editorId,
      value: file.content,
      revision: file.revision,
      readOnly: false,
      size: file.size,
      largeFileWarning: file.warning === "large_file",
      queuedOperationId: file.queuedOperationId,
      draftId: file.draftId,
      baselineValue: file.baselineValue,
      authoredAt: file.authoredAt,
      frontmatterSource: file.frontmatterSource,
    };
  }
  return {
    path,
    sessionId,
    editorId,
    value: "",
    revision: file.revision,
    readOnly: true,
    mediaType: file.mediaType ?? "application/octet-stream",
    size: file.size,
    updatedAt: file.updatedAt,
    linkTarget: file.linkTarget,
    warning:
      file.kind === "symlink"
        ? undefined
        : file.reason === "file_too_large"
          ? messages.app.readOnlyLarge
          : viewerFor(file.mediaType)
            ? undefined
            : messages.app.unsupportedEditing,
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

function subscribeViewportResize(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function isCompactViewport(): boolean {
  return window.innerWidth <= 800;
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
            | "isFileCreationConfirmed"
            | "discardStaleMutation"
            | "draftStatus"
            | "recoverStaleMutation"
            | "readStorageOverview"
            | "readRetainedUploadFiles"
            | "readConflictBytes"
            | "registerReloadCheck"
            | "reloadPage"
            | "eraseLocalData"
            | "resolveConflict"
            | "restoreDeletedConflict"
            | "discardDeletedConflict"
            | "staleRecoveries"
            | "state"
            | "synchronize"
            | "synchronizing"
            | "updating"
            | "replicaVersion"
            | "withForegroundDownload"
          >
        >)
    | null;
}) {
  const [tree, setTree] = useState<VaultTreeResponse>({ entries: [] });
  const [scan, setScan] = useState<ScanStatusResponse | null>(null);
  const saveDetailsRef = useRef<HTMLDetailsElement>(null);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [document, setDocument] = useState<OpenDocument | null>(null);
  const [workspace, setWorkspace] = useState(loadWorkspaceState);
  const [documentViewMode, setDocumentViewMode] =
    useState<DocumentViewMode>("source");
  const compactViewport = useSyncExternalStore(
    subscribeViewportResize,
    isCompactViewport,
  );
  const effectiveDocumentViewMode =
    compactViewport && documentViewMode === "split"
      ? "source"
      : documentViewMode;
  const [treeLoading, setTreeLoading] = useState(true);
  const [manualSyncBusy, setManualSyncBusy] = useState(false);
  const vaultSyncBusy =
    manualSyncBusy ||
    Boolean(sync?.synchronizing) ||
    sync?.state?.status === "syncing";
  const [manualSyncError, setManualSyncError] = useState<string | null>(null);
  const [syncDetailsOpen, setSyncDetailsOpen] = useState(false);
  const syncButtonRef = useRef<HTMLButtonElement>(null);
  const syncDetailsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!syncDetailsOpen) return;
    syncDetailsRef.current?.focus();
    const closeOnOutside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !syncDetailsRef.current?.contains(event.target) &&
        !syncButtonRef.current?.contains(event.target)
      )
        setSyncDetailsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setSyncDetailsOpen(false);
      syncButtonRef.current?.focus();
    };
    window.addEventListener("pointerdown", closeOnOutside);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.removeEventListener("pointerdown", closeOnOutside);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [syncDetailsOpen]);
  const [treeLoaded, setTreeLoaded] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanStatusAttempt, setScanStatusAttempt] = useState(0);
  const [scanStatusLoading, setScanStatusLoading] = useState(true);
  const [documentReferences, setDocumentReferences] =
    useState<DocumentReferencesResponse | null>(null);
  const [referencesLoading, setReferencesLoading] = useState(false);
  const [referencesError, setReferencesError] = useState<string | null>(null);
  type UndoHint = { operationId: string; undoHint: string };
  type NoticeState = {
    text: string | null;
    sequence: number;
    undo?: UndoHint;
  };
  const [noticeState, setNotice] = useReducer(
    (
      current: NoticeState,
      update:
        | string
        | null
        | ({ text: string } & UndoHint)
        | ((text: string | null) => string | null),
    ): NoticeState => {
      if (update && typeof update === "object") {
        const { text, ...undo } = update;
        return { text, sequence: current.sequence + 1, undo };
      }
      const text = typeof update === "function" ? update(current.text) : update;
      if (typeof update === "function" && text === current.text) return current;
      return { text, sequence: current.sequence + (text === null ? 0 : 1) };
    },
    { text: null, sequence: 0 },
  );

  type FileUndoTarget =
    | UndoableOperation
    | { kind: "pending-create"; operationId: string; path: string }
    | null;
  const [fileUndo, setFileUndo] = useState<{
    sequence: number;
    owner?: string | null;
    target: FileUndoTarget;
  }>({ sequence: 0, target: null });
  const lastFileOperation = fileUndo.target;
  const fileActionSequence = useRef(0);
  const trackFileAction = useCallback(
    async <T extends { operationId: string }>(action: Promise<T>) => {
      const sequence = ++fileActionSequence.current;
      const select = (id: string) =>
        setFileUndo((current) =>
          sequence < current.sequence
            ? current
            : {
                sequence,
                owner: id,
                target:
                  current.target?.operationId === id ? current.target : null,
              },
        );
      try {
        const result = await action;
        select(result.operationId);
        return result;
      } catch (error) {
        if (error instanceof PendingMutationError) select(error.operationId);
        throw error;
      }
    },
    [],
  );
  const ownsUndo = useCallback(
    (id: string) => fileUndo.owner === undefined || fileUndo.owner === id,
    [fileUndo.owner],
  );
  const publishUndo = useCallback((id: string, target: FileUndoTarget) => {
    setFileUndo((current) =>
      (current.owner === undefined || current.owner === id) &&
      current.target !== target
        ? { ...current, target }
        : current,
    );
  }, []);
  const clearUndo = useCallback((id: string) => {
    setFileUndo((current) =>
      current.owner === id ||
      (current.owner === undefined && current.target?.operationId === id)
        ? { ...current, owner: null, target: null }
        : current,
    );
  }, []);
  const pendingCreation =
    lastFileOperation?.kind === "pending-create" ? lastFileOperation : null;
  const syncState = sync?.state;
  const undoableOperation =
    lastFileOperation?.kind === "pending-create" ? null : lastFileOperation;
  const queuedCreationNotice =
    pendingCreation &&
    !syncState?.failedOperations?.some(
      (operation) => operation.operationId === pendingCreation.operationId,
    )
      ? messages.app.fileCreatedLocally(pendingCreation.path)
      : null;
  const notice =
    noticeState.text &&
    noticeState.undo &&
    undoableOperation?.operationId === noticeState.undo.operationId
      ? messages.common.sentences([noticeState.text, noticeState.undo.undoHint])
      : (noticeState.text ?? queuedCreationNotice);
  const isFileCreationConfirmed = sync?.isFileCreationConfirmed;
  useEffect(() => {
    if (!pendingCreation || !syncState || !isFileCreationConfirmed) return;
    if (
      syncState.conflicts.some(
        (item) => item.operationId === pendingCreation.operationId,
      )
    ) {
      publishUndo(pendingCreation.operationId, null);
      return;
    }
    let active = true;
    void isFileCreationConfirmed(pendingCreation.operationId).then(
      (confirmed) => {
        if (active && confirmed)
          publishUndo(pendingCreation.operationId, {
            ...pendingCreation,
            kind: "file",
            action: messages.app.create,
          });
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [pendingCreation, syncState, isFileCreationConfirmed, publishUndo]);
  const autoCloseOperationNotice = useCallback(
    (details: HTMLDetailsElement | null) => {
      if (
        !details ||
        notice === messages.app.copying ||
        notice === messages.app.moving
      )
        return;
      const timer = setTimeout(() => {
        details.open = false;
      }, 1_000);
      const cancelAutomaticClose = () => clearTimeout(timer);
      details.addEventListener("click", cancelAutomaticClose);
      return () => {
        clearTimeout(timer);
        details.removeEventListener("click", cancelAutomaticClose);
      };
    },
    [notice],
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<
    "language" | "persistence" | "erase" | undefined
  >();
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [textSizeLimits, setTextSizeLimits] = useState({
    textWarningMiB: 10,
    textMaxMiB: 50,
  });
  const [textSizeLimitsKnown, setTextSizeLimitsKnown] = useState(false);
  const [assetDirectories, setAssetDirectories] = useState(["_assets"]);
  useEffect(() => {
    let active = true;
    void api
      .getSettings?.()
      .then((settings) => {
        if (active) {
          setAssetDirectories(
            settings.assetDirectories ?? [settings.assetDirectory],
          );
          setTextSizeLimits({
            textWarningMiB: settings.textWarningMiB ?? 10,
            textMaxMiB: settings.textMaxMiB ?? 50,
          });
          setTextSizeLimitsKnown(true);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api]);
  const [htmlRun, setHtmlRun] = useState<{
    path: string;
    source: string;
  } | null>(null);
  const [propertyConversion, setPropertyConversion] = useState<{
    key: string;
    kind: PropertyType;
  } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [linkRepairOpen, setLinkRepairOpen] = useState(false);
  const [operation, setOperation] = useState<FileTreeOperation | null>(null);
  const [movePreview, setMovePreview] = useState<MovePreviewResponse | null>(
    null,
  );
  const [batchMovePreview, setBatchMovePreview] =
    useState<BatchMovePreviewResponse | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [operationSubmitting, setOperationSubmitting] = useState(false);
  const [switcherMode, setSwitcherMode] = useState<SwitcherMode | null>(null);
  const [quickOpenIncludeAssets, setQuickOpenIncludeAssets] = useState(false);
  const [operationPath, setOperationPath] = useState("");
  const [explorerClipboard, setExplorerClipboard] = useState<{
    kind: "copy" | "cut";
    sourcePaths: string[];
  } | null>(null);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [explorerView, setExplorerView] = useState<"files" | "trash">("files");
  const [tocOpen, setTocOpen] = useState(false);
  useEffect(() => {
    if (!compactViewport || (!explorerOpen && !tocOpen)) return;
    const closeOnOutside = (event: PointerEvent) => {
      if (
        !(event.target instanceof Element) ||
        event.target.closest(
          ".explorer-panel, .status-panel, .mobile-panel-backdrop, .app-header nav, .operation-notice-content, dialog, [role='dialog'], [role='menu']",
        )
      )
        return;
      setExplorerOpen(false);
      setTocOpen(false);
    };
    window.addEventListener("pointerdown", closeOnOutside);
    return () => window.removeEventListener("pointerdown", closeOnOutside);
  }, [compactViewport, explorerOpen, tocOpen]);
  const [rightPaneView, setRightPaneView] = useState<RightPaneView>("toc");
  const [editorCommands, setEditorCommands] = useState<WorkspaceCommand[]>([]);
  const [fileCommands, setFileCommands] = useState<WorkspaceCommand[]>([]);
  const [viewerCommands, setViewerCommands] = useState<WorkspaceCommand[]>([]);
  const [sharedCommands, setSharedCommands] = useState<WorkspaceCommand[]>([]);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const historyBusyRef = useRef(false);
  const [orphanRefreshPath, setOrphanRefreshPath] = useState<string | null>(
    null,
  );
  const [scanRefreshing, setScanRefreshing] = useState(false);
  const [layoutState, setLayoutState] = useState(loadLayoutState);
  const [pendingWorkspaceOpenPath, setPendingWorkspaceOpenPath] = useState<
    string | null
  >(null);
  const [activeHeading, setActiveHeading] = useState<{
    id: string;
    sessionId: string;
  } | null>(null);
  const [pendingTocNavigation, setPendingTocNavigation] = useState<{
    id: string;
    sessionId: string;
  } | null>(null);
  const [sourceNavigation, setSourceNavigation] = useState<
    (SourceNavigation & { sessionId: string }) | null
  >(null);
  const [conflictServer, setConflictServer] = useState<
    (OpenDocument & { file: VaultFileResponse }) | null
  >(null);
  const [conflictLoading, setConflictLoading] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [conflictResolving, setConflictResolving] = useState(false);
  const [deletedRecoveryPath, setDeletedRecoveryPath] = useState("");
  const [deletedRecoveryBusy, setDeletedRecoveryBusy] = useState(false);
  const deletedRecoveryTaskRef = useRef<Promise<void> | null>(null);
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
  const fileOpenControllerRef = useRef<AbortController | null>(null);
  const documentGenerationRef = useRef(0);
  const currentDocumentRef = useRef<OpenDocument | null>(null);
  const [confirmedLargeTextPath, setConfirmedLargeTextPath] = useState<
    string | null
  >(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: switching files requires a fresh large-text confirmation.
  useEffect(() => {
    setConfirmedLargeTextPath(null);
  }, [document?.path]);
  const ownershipRef = useRef<DocumentOwnership | null>(null);
  const documentClaimRef = useRef<{
    path: string;
    release: () => void;
  } | null>(null);
  const releaseDocumentClaim = useCallback(() => {
    documentClaimRef.current?.release();
    documentClaimRef.current = null;
  }, []);
  useEffect(
    () => () => {
      selectionRequestRef.current += 1;
      fileOpenControllerRef.current?.abort();
      releaseDocumentClaim();
    },
    [releaseDocumentClaim],
  );
  const clickedPointRef = useRef<ClickedPoint | undefined>(undefined);
  useEffect(() => {
    const remember = (event: PointerEvent) => {
      clickedPointRef.current =
        event.target instanceof Element && event.target.closest(".cm-content")
          ? { x: event.clientX, y: event.clientY }
          : undefined;
    };
    window.addEventListener("pointerdown", remember, true);
    return () => window.removeEventListener("pointerdown", remember, true);
  }, []);
  const protectionAvailable = editingProtectionAvailable();
  const [ownershipState, setOwnershipState] = useState<{
    state: OwnershipState;
    reason?: string;
  }>({ state: "following" });
  const ownsDocument = () =>
    !protectionAvailable ||
    Boolean(
      ownershipRef.current?.path === currentDocumentRef.current?.path &&
        ownershipRef.current?.canSave,
    );
  const canEditText = (current: OpenDocument | null) =>
    !current ||
    current.readOnly ||
    ((current.size ?? 0) <= textSizeLimits.textMaxMiB * 1024 * 1024 &&
      (((current.size ?? 0) <= textSizeLimits.textWarningMiB * 1024 * 1024 &&
        (textSizeLimitsKnown || !current.largeFileWarning)) ||
        current.path === confirmedLargeTextPath));
  const canEditDocument = () =>
    !sync?.updating &&
    canEditText(currentDocumentRef.current) &&
    (!protectionAvailable ||
      Boolean(
        ownershipRef.current?.path === currentDocumentRef.current?.path &&
          ownershipRef.current?.canEdit,
      ));
  const ownsDocumentRef = useRef(ownsDocument);
  const canEditDocumentRef = useRef(canEditDocument);
  ownsDocumentRef.current = ownsDocument;
  canEditDocumentRef.current = canEditDocument;
  const documentEditable =
    !sync?.updating &&
    !deletedRecoveryBusy &&
    canEditText(document) &&
    (!protectionAvailable ||
      Boolean(
        ownershipRef.current?.path === document?.path &&
          ownershipRef.current?.canEdit,
      ));
  const operationDialogRef = useRef<HTMLDialogElement>(null);
  const explorerUploadInputRef = useRef<HTMLInputElement>(null);
  const explorerUploadParentRef = useRef("");
  const markdownPreviewRef = useRef<HTMLDivElement>(null);
  const operationTriggerRef = useRef<HTMLElement | null>(null);
  const unconfirmedOperationRef = useRef<string | null>(null);
  const [unconfirmedTrash, setUnconfirmedTrash] = useState<string[]>([]);
  const switcherTriggerRef = useRef<HTMLElement | null>(null);
  const shortcutHelpTriggerRef = useRef<HTMLElement | null>(null);
  const attachmentBusyRef = useRef(0);
  const registerReloadCheck = sync?.registerReloadCheck;
  useEffect(
    () =>
      registerReloadCheck?.(() =>
        attachmentBusyRef.current > 0
          ? messages.sync.updateAttachmentBusy
          : null,
      ),
    [registerReloadCheck],
  );
  const fileMutationBusyRef = useRef(0);
  const operationSubmittingRef = useRef(false);
  const copyReservationsRef = useRef(new Set<string>());
  const draggedWorkspaceTabRef = useRef<string | null>(null);
  const [tabMenu, setTabMenu] = useState<{
    path: string;
    position: { x: number; y: number };
  } | null>(null);
  const tabMenuTriggerRef = useRef<HTMLElement | null>(null);
  const touchLongPress = useTouchLongPress();
  const tabMenuButtonRef = useRef<HTMLButtonElement>(null);
  const closingTabsRef = useRef(false);
  const [closingTabs, setClosingTabs] = useState(false);
  const panelResizeRef = useRef<{
    panel: WorkspacePanel;
    startX: number;
    startWidth: number;
  } | null>(null);
  const previewResizeRef = useRef<{
    startX: number;
    startPercent: number;
    workspaceWidth: number;
  } | null>(null);
  const workspaceRestoredRef = useRef(false);
  const workspaceRef = useRef(workspace);
  const previewRestoredSessionRef = useRef<string | null>(null);
  const sourceNavigationSequenceRef = useRef(0);
  const programmaticPreviewScrollRef = useRef<{
    sessionId: string;
    expiresAt: number;
  } | null>(null);
  const programmaticSourceOffsetRef = useRef<{
    offset: number;
    expiresAt: number;
  } | null>(null);
  const draftRevisionRef = useRef(0);
  const displayedDocumentPathRef = useRef<string | null>(null);
  const submittedEditRef = useRef<{
    sessionId: string;
    operationId: string;
  } | null>(null);
  const effectiveSavePathRef = useRef<string | null>(null);
  const initialScanRequestedRef = useRef(false);
  const scanRefreshPromiseRef = useRef<Promise<ScanStatusResponse> | null>(
    null,
  );
  const orphanTrashPathRef = useRef<string | null>(null);
  const referencesRequestRef = useRef(0);
  currentDocumentRef.current = document;
  workspaceRef.current = workspace;
  displayedDocumentPathRef.current = document?.path ?? null;

  useEffect(() => {
    saveWorkspaceState(workspace);
  }, [workspace]);

  useEffect(() => {
    saveLayoutState(layoutState);
  }, [layoutState]);

  useLayoutEffect(() => {
    const root = globalThis.document.documentElement;
    const fonts = [
      ["--ui-font-family", layoutState.uiFontFamily],
      ["--text-font-family", layoutState.textFontFamily],
      ["--code-font-family", layoutState.codeFontFamily],
    ] as const;
    for (const [property, family] of fonts) {
      if (family?.trim())
        root.style.setProperty(property, JSON.stringify(family.trim()));
      else root.style.removeProperty(property);
    }
    return () => {
      for (const [property] of fonts) root.style.removeProperty(property);
    };
  }, [
    layoutState.uiFontFamily,
    layoutState.textFontFamily,
    layoutState.codeFontFamily,
  ]);

  useEffect(() => {
    const resize = (event: PointerEvent) => {
      const active = panelResizeRef.current;
      if (active) {
        const delta =
          active.panel === "explorer"
            ? event.clientX - active.startX
            : active.startX - event.clientX;
        setLayoutState((current) =>
          setPanelWidth(current, active.panel, active.startWidth + delta),
        );
        return;
      }
      const preview = previewResizeRef.current;
      if (!preview) return;
      const delta =
        ((event.clientX - preview.startX) / preview.workspaceWidth) * 100;
      setLayoutState((current) =>
        setSplitPercent(current, preview.startPercent + delta),
      );
    };
    const finish = () => {
      panelResizeRef.current = null;
      previewResizeRef.current = null;
    };
    window.addEventListener("pointermove", resize);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointermove", resize);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, []);

  useEffect(() => {
    effectiveSavePathRef.current = document?.path ?? null;
  }, [document?.path]);

  useEffect(() => {
    const visiblePaths = new Set(
      tree.entries.map((entry) =>
        entry.path.normalize("NFC").toLocaleLowerCase("en-US"),
      ),
    );
    for (const reservedPath of copyReservationsRef.current) {
      if (
        visiblePaths.has(
          reservedPath.normalize("NFC").toLocaleLowerCase("en-US"),
        )
      ) {
        copyReservationsRef.current.delete(reservedPath);
      }
    }
  }, [tree.entries]);

  const refreshTree = useCallback(
    async (local = false) => {
      const nextTree = await (local && api.getCachedTree
        ? api.getCachedTree()
        : api.getTree());
      setTree(nextTree);
      return nextTree;
    },
    [api],
  );

  function adoptRefreshedDocument(
    selected: OpenDocument,
    refreshed: OpenDocument,
  ): boolean {
    const current = currentDocumentRef.current;
    if (
      !current ||
      current.sessionId !== selected.sessionId ||
      (current.path !== selected.path && current.path !== refreshed.path)
    )
      return false;
    let adopted = true;
    let next = {
      ...refreshed,
      sessionId: selected.sessionId,
      editorId: selected.editorId,
    };
    if (current.revision !== selected.revision) {
      adopted = false;
      next = { ...current, path: refreshed.path };
    } else if (
      current.value !== selected.value &&
      !current.readOnly &&
      !refreshed.readOnly
    ) {
      const merged = mergeText(selected.value, current.value, refreshed.value);
      adopted = merged !== null;
      next =
        merged === null
          ? { ...current, path: refreshed.path }
          : {
              ...next,
              value: merged,
              baselineValue: refreshed.baselineValue ?? refreshed.value,
              authoredAt: current.authoredAt,
              frontmatterSource:
                timestampFrontmatterSource(merged) !== undefined
                  ? undefined
                  : (current.frontmatterSource ?? refreshed.frontmatterSource),
            };
    }
    currentDocumentRef.current = next;
    setDocument(next);
    return adopted;
  }

  function clearRefreshedDocument(selected: OpenDocument | null): void {
    if (
      selected?.sessionId !== currentDocumentRef.current?.sessionId ||
      !isSameDocumentIdentity(
        currentDocumentRef.current,
        documentIdentity(selected),
      )
    )
      return;
    currentDocumentRef.current = null;
    setDocument(null);
  }

  async function refreshAuthoritativeWorkspace(
    local = false,
  ): Promise<boolean> {
    const activeDocument = currentDocumentRef.current;
    try {
      const nextTree =
        local && api.getCachedTree
          ? await api.getCachedTree()
          : await refreshTree();
      if (local) setTree(nextTree);
      const existingFiles = nextTree.entries
        .filter((entry) => entry.type !== "directory")
        .map((entry) => entry.path);
      const existingFileSet = new Set(existingFiles);
      setWorkspace((current) =>
        reconcileWorkspaceState(current, existingFiles),
      );
      if (activeDocument && existingFileSet.has(activeDocument.path)) {
        try {
          const read = () =>
            local && api.readEditingFile
              ? api.readEditingFile(activeDocument.path, false)
              : api.readFile(activeDocument.path);
          // In the editing tab, local drafts and queued saves trail the editor,
          // and the tab's own saves reach the replica before autosave sees their
          // results. Adopting that older text would drop newer typing, so only a
          // revision that autosave lacks after its saves settle came from
          // elsewhere.
          const editing = !activeDocument.readOnly && ownsDocumentRef.current();
          const ownText = (
            file: Awaited<ReturnType<typeof read>>,
            revision: string,
          ) =>
            ("localEdit" in file && file.localEdit === true) ||
            file.revision === revision;
          let revision = autosave.snapshot().revision;
          let file = await read();
          while (editing && !ownText(file, revision)) {
            const waited = await autosave.waitForSave();
            const settled = autosave.snapshot().revision;
            const changed = settled !== revision;
            revision = settled;
            // A save that failed meanwhile leaves its text as a local conflict.
            if (changed || waited) file = await read();
            if (!changed) break;
          }
          if (!editing || !ownText(file, revision))
            adoptRefreshedDocument(
              activeDocument,
              toOpenDocument(activeDocument.path, file),
            );
        } catch {
          if (!local) clearRefreshedDocument(activeDocument);
        }
      } else if (activeDocument) {
        clearRefreshedDocument(activeDocument);
      }
      return true;
    } catch {
      if (!local) clearRefreshedDocument(activeDocument);
      return false;
    }
  }

  const refreshSyncedWorkspace = useEffectEvent(() =>
    refreshAuthoritativeWorkspace(true),
  );
  const replicaVersion = sync?.replicaVersion;
  useEffect(() => {
    if (replicaVersion) void refreshSyncedWorkspace();
  }, [replicaVersion]);

  const refreshScan = useCallback(async (): Promise<ScanStatusResponse> => {
    if (scanRefreshPromiseRef.current) return scanRefreshPromiseRef.current;
    setScanRefreshing(true);
    const refresh = (async () => {
      let next = await api.getScanStatus();
      if (next.status !== "running") {
        try {
          next = await api.startScan();
        } catch (scanStartError) {
          if (scanStartError instanceof NetworkError) {
            const observed = await api.getScanStatus().catch(() => undefined);
            if (observed?.status !== "running") throw scanStartError;
            next = observed;
          } else {
            if (!isScanInProgressError(scanStartError)) throw scanStartError;
            next = await api.getScanStatus();
          }
        }
      }
      while (next.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 100));
        next = await api.getScanStatus();
      }
      setScan(next);
      setScanError(null);
      return next;
    })().finally(() => {
      scanRefreshPromiseRef.current = null;
      setScanRefreshing(false);
    });
    scanRefreshPromiseRef.current = refresh;
    return refresh;
  }, [api]);

  function rescanVault() {
    setScanError(null);
    void refreshScan().catch((error) => {
      recordScanFailure(error, "rescan");
      setScanError(
        error instanceof NetworkError
          ? messages.app.scanUnconfirmed
          : messages.app.scanFailed,
      );
    });
  }

  const loadDocumentReferences = useCallback(
    async (path: string): Promise<void> => {
      const request = referencesRequestRef.current + 1;
      referencesRequestRef.current = request;
      setReferencesLoading(true);
      setReferencesError(null);
      setDocumentReferences((current) =>
        current?.path === path ? current : null,
      );
      try {
        const next = await api.getReferences(path);
        if (request !== referencesRequestRef.current) return;
        setDocumentReferences(next);
      } catch {
        if (request !== referencesRequestRef.current) return;
        setReferencesError(messages.app.loadReferencesFailed);
      } finally {
        if (request === referencesRequestRef.current) {
          setReferencesLoading(false);
        }
      }
    },
    [api],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: each new scan snapshot invalidates the server-side reference index
  useEffect(() => {
    const path = document?.path;
    if (rightPaneView !== "links") return;
    if (!path) {
      referencesRequestRef.current += 1;
      setDocumentReferences(null);
      setReferencesLoading(false);
      setReferencesError(null);
      return;
    }
    void loadDocumentReferences(path);
  }, [document?.path, loadDocumentReferences, rightPaneView, scan]);

  const ensureAssetDirectory = useCallback(
    async (directory: string, createDirectory = api.createDirectory) => {
      let entries = tree.entries;
      const segments = directory.split("/");
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const path = segments.slice(0, depth).join("/");
        if (
          !entries.some(
            (entry) => entry.type === "directory" && entry.path === path,
          )
        ) {
          try {
            await createDirectory({
              ...audit,
              operationId: operationId(),
              path,
            });
          } catch (creationError) {
            const refreshed = await api.getTree();
            setTree(refreshed);
            entries = refreshed.entries;
            if (
              !entries.some(
                (entry) => entry.type === "directory" && entry.path === path,
              )
            ) {
              throw creationError;
            }
          }
        }
      }
    },
    [api, tree.entries],
  );

  useEffect(() => {
    let active = true;
    void (api.getCachedTree ?? api.getTree)()
      .then((nextTree) => {
        if (active) {
          setTree(nextTree);
          setTreeLoaded(true);
        }
      })
      .catch(() => {
        if (active) setError(messages.app.loadVaultFailed);
      })
      .finally(() => {
        if (active) setTreeLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: an explicit retry starts a new status request
  useEffect(() => {
    let active = true;
    let checking = false;
    const checkStatus = async () => {
      setOnline(navigator.onLine);
      if (!navigator.onLine) {
        setScanStatusLoading(false);
        return;
      }
      if (checking) return;
      checking = true;
      setScanStatusLoading(true);
      void flushScanDiagnostics();
      try {
        const nextScan = await api.getScanStatus();
        if (active) {
          setScan(nextScan);
          setScanError(null);
        }
      } catch (error) {
        if (active) {
          recordScanFailure(error, "status");
          setScanError(messages.app.scanStatusFailed);
        }
      } finally {
        checking = false;
        if (active) setScanStatusLoading(false);
      }
    };
    const wentOffline = () => {
      setOnline(false);
      setScanStatusLoading(false);
    };
    void checkStatus();
    window.addEventListener("online", checkStatus);
    window.addEventListener("offline", wentOffline);
    return () => {
      active = false;
      window.removeEventListener("online", checkStatus);
      window.removeEventListener("offline", wentOffline);
    };
  }, [api, scanStatusAttempt]);

  const scanStatus = scan?.status;

  useEffect(() => {
    if (!online || !scanStatus) return;
    if (!initialScanRequestedRef.current) {
      initialScanRequestedRef.current = true;
      if (scanStatus !== "running") {
        void refreshScan().catch((error) => {
          recordScanFailure(error, "refresh");
          setScanError(messages.app.refreshScanFailed);
        });
        return;
      }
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
          .catch((error) => {
            if (!active) return;
            recordScanFailure(error, "refresh");
            setScanError(messages.app.refreshScanFailed);
            schedule();
          });
      }, 1_000);
    };
    schedule();
    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [api, refreshScan, scanStatus, online]);

  const saveDocument = useCallback(
    async ({
      value,
      revision,
      autoMerge,
      authoredAt,
      frontmatterSource,
      precedingOperationId,
    }: {
      value: string;
      revision: string;
      autoMerge?: boolean;
      authoredAt?: string;
      frontmatterSource?: string;
      precedingOperationId?: string;
    }) => {
      if (historyBusyRef.current)
        throw new Error("history_mutation_in_progress");
      if (!ownsDocumentRef.current())
        throw new Error("document_edit_ownership_required");
      const generation = documentGenerationRef.current;
      const identity = documentIdentity(currentDocumentRef.current);
      const displayedPath = displayedDocumentPathRef.current;
      const path = effectiveSavePathRef.current ?? displayedPath;
      if (!path) throw new Error("missing_document_path");
      const opId = operationId();
      const editing = currentDocumentRef.current;
      const prior =
        precedingOperationId ??
        (submittedEditRef.current?.sessionId === editing?.sessionId
          ? submittedEditRef.current?.operationId
          : undefined);
      if (editing)
        submittedEditRef.current = {
          sessionId: editing.sessionId,
          operationId: opId,
        };
      const result = await api.saveText({
        ...audit,
        operationId: opId,
        path,
        baseRevision: revision,
        content: value,
        authoredAt,
        frontmatterSource,
        autoMerge: autoMerge !== false,
        ...(currentDocumentRef.current?.value === value &&
        currentDocumentRef.current.draftId
          ? { submittedDraftId: currentDocumentRef.current.draftId }
          : {}),
        ...(prior ? { precedingOperationId: prior } : {}),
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
        return {
          revision: savedRevision,
          content: savedContent,
          merged: result.merged,
          queuedOperationId:
            result.queued === true ? result.operationId : undefined,
        };
      }
      effectiveSavePathRef.current = result.path;
      setHistoryRefresh((value) => value + 1);
      if (result.path !== current.path) {
        currentDocumentRef.current = { ...current, path: result.path };
        displayedDocumentPathRef.current = result.path;
        setWorkspace((workspace) =>
          moveWorkspacePaths(workspace, identity.path, result.path),
        );
        setDocument((current) =>
          current?.path === identity.path &&
          current.revision === identity.revision
            ? { ...current, path: result.path }
            : current,
        );
      }
      return {
        revision: savedRevision,
        content: savedContent,
        merged: result.merged,
        queuedOperationId:
          result.queued === true ? result.operationId : undefined,
      };
    },
    [api],
  );

  const autosaveEnabled = Boolean(
    document &&
      !document.readOnly &&
      canEditText(document) &&
      ownsDocument() &&
      !fileLoading &&
      !deletedRecoveryBusy &&
      !historyBusy &&
      Object.keys(recoveryBusy).length === 0,
  );
  const autosave = useLogicalAutosave({
    value: document?.value ?? "",
    revision: document?.revision ?? "unavailable",
    enabled: autosaveEnabled,
    path: document?.sessionId,
    queuedOperationId: document?.queuedOperationId,
    baselineValue: document?.baselineValue,
    authoredAt: document?.authoredAt,
    frontmatterSource: document?.frontmatterSource,
    save: saveDocument,
    onSettledEdit: (sessionId, value) => {
      const current = currentDocumentRef.current;
      if (
        current?.sessionId === sessionId &&
        current.value === value &&
        current.draftId &&
        ownsDocumentRef.current()
      )
        return api.retireDraft?.(current.path, current.draftId, value);
    },
    onCanonicalContent: (content, savedValue) => {
      const current = currentDocumentRef.current;
      if (!current || current.value !== savedValue) return;
      const nextDocument = {
        ...current,
        value: content,
        frontmatterSource:
          timestampFrontmatterSource(content) === undefined
            ? current.frontmatterSource
            : undefined,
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

  const documentSaveState =
    autosave.documentKey === (document?.sessionId ?? null)
      ? {
          status: autosave.status,
          revision: autosave.revision,
          queuedOperationId: autosave.snapshot().queuedOperationId,
          pendingConfirmation: autosave.pendingConfirmation,
        }
      : {
          status: !autosaveEnabled
            ? ("disabled" as const)
            : document?.value === (document?.baselineValue ?? document?.value)
              ? ("synced" as const)
              : ("pending" as const),
          revision: document?.revision ?? "unavailable",
          queuedOperationId: document?.queuedOperationId,
          pendingConfirmation: Boolean(document?.queuedOperationId),
        };
  const queuedSaveFailed = sync?.state?.failedOperations?.some(
    (operation) =>
      operation.operationId === documentSaveState.queuedOperationId ||
      operation.path === document?.path,
  );
  const confirmedSave = sync?.state?.confirmedSave;
  const pendingTrash = sync?.state?.pendingTrash;
  const pendingCopy = sync?.state?.pendingCopy;
  const pendingMove = sync?.state?.pendingMove;
  const [moveRecoveryPath, setMoveRecoveryPath] = useState(
    () => `recovered-move-${operationId()}`,
  );
  const [moveRecoveryBusy, setMoveRecoveryBusy] = useState(false);
  const moveRecoveryTaskRef = useRef<Promise<void> | null>(null);
  useEffect(() => {
    if (pendingMove?.offline?.recovery)
      setMoveRecoveryPath(pendingMove.offline.recovery.destinationPath);
  }, [pendingMove?.offline?.recovery]);
  const recoverOfflineMove = async () => {
    if (!api.recoverOfflineMoves || moveRecoveryBusy) return;
    if (moveRecoveryTaskRef.current) {
      void sync
        ?.synchronize?.()
        .then(() => {
          if (!moveRecoveryTaskRef.current) void recoverOfflineMove();
        })
        .catch(() => undefined);
      return;
    }
    setMoveRecoveryBusy(true);
    setError(null);
    fileMutationBusyRef.current++;
    const running = (async () => {
      try {
        await sync?.flushDrafts?.();
        const result = await api.recoverOfflineMoves?.(moveRecoveryPath);
        if (!result) return;
        if (pendingMove) clearUndo(pendingMove.operationId);
        const refreshed = await refreshAuthoritativeWorkspace(true);
        setError((current) =>
          current === messages.app.recoveryUnconfirmed ? null : current,
        );
        setNotice(messages.app.moveRecovered(result.path));
        if (!refreshed) setError(messages.app.moveRecoveryRefreshFailed);
      } catch (error) {
        setError(
          error instanceof NetworkError
            ? messages.app.recoveryUnconfirmed
            : messages.app.moveRecoveryFailed,
        );
      }
    })();
    moveRecoveryTaskRef.current = running;
    void running.finally(() => {
      if (moveRecoveryTaskRef.current === running)
        moveRecoveryTaskRef.current = null;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const completed = await Promise.race([
        running.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 500);
        }),
      ]);
      if (!completed) setError(messages.app.recoveryUnconfirmed);
    } finally {
      clearTimeout(timer);
      fileMutationBusyRef.current--;
      setMoveRecoveryBusy(false);
    }
  };
  const retireQueuedUndo = useCallback((id: string | undefined) => {
    if (!id) return;
    setFileUndo((current) =>
      current.target?.operationId === id &&
      "queued" in current.target &&
      current.target.queued
        ? { ...current, target: null }
        : current,
    );
  }, []);
  const previouslyPendingMove = useRef<string | undefined>(undefined);
  const confirmedMove = sync?.state?.confirmedMove;
  const rejectedMove = sync?.state?.rejectedMove;
  useEffect(() => {
    const previous = previouslyPendingMove.current;
    previouslyPendingMove.current = pendingMove?.operationId;
    const intent = confirmedMove ?? pendingMove;
    if (intent && !ownsUndo(intent.operationId)) return;
    if (
      intent?.status === "conflict" &&
      intent.offline &&
      !intent.offline.rejected
    ) {
      publishUndo(intent.operationId, null);
      return;
    }
    if (!intent?.offline) {
      retireQueuedUndo(previous);
      return;
    }
    const common = {
      operationId: intent.operationId,
      queued: !confirmedMove,
      confirmationId: intent.confirmationId ?? "",
      expiresAt: new Date(intent.createdAt + 300_000).toISOString(),
      files: intent.offline.previewFiles,
      totalOccurrences: intent.offline.previewFiles.reduce(
        (total, file) =>
          total +
          file.rewrites.reduce((sum, rewrite) => sum + rewrite.occurrences, 0),
        0,
      ),
    };
    publishUndo(
      intent.operationId,
      intent.moves
        ? {
            kind: "batch",
            operationId: intent.operationId,
            moves: intent.moves,
            queued: common.queued,
            preview: { ...common, moves: intent.moves },
          }
        : {
            kind: "single",
            operationId: intent.operationId,
            sourcePath: intent.sourcePath,
            destinationPath: intent.destinationPath,
            queued: common.queued,
            preview: {
              ...common,
              sourcePath: intent.sourcePath,
              destinationPath: intent.destinationPath,
            },
          },
    );
  }, [pendingMove, confirmedMove, ownsUndo, publishUndo, retireQueuedUndo]);
  useEffect(() => {
    if (rejectedMove) setNotice(messages.app.moveRejected);
  }, [rejectedMove]);
  // Sync can settle a file operation before the request that started it returns.
  const settledFile = useRef<{
    operationId: string;
    undo?: FileUndoTarget;
  } | null>(null);
  /** Whether sync has already reported this operation, so its notice stands. */
  const keepSettledFile = useCallback(
    (operationId: string) => {
      const settled = settledFile.current;
      if (settled?.operationId !== operationId) return false;
      if (settled.undo !== undefined) publishUndo(operationId, settled.undo);
      return true;
    },
    [publishUndo],
  );
  const rejectedCopy = sync?.state?.rejectedCopy;
  useEffect(() => {
    if (!rejectedCopy) return;
    const { operationId } = rejectedCopy;
    settledFile.current = { operationId };
    setNotice({
      text: messages.app.copyRejected,
      operationId,
      undoHint: messages.app.copyRejectedUndo,
    });
  }, [rejectedCopy]);
  const confirmedTrash = sync?.state?.confirmedTrash;
  const rejectedTrash = sync?.state?.rejectedTrash;
  useEffect(() => {
    if (!rejectedTrash) return;
    const { operationId, paths, conflict } = rejectedTrash;
    settledFile.current = { operationId, undo: null };
    publishUndo(operationId, null);
    setNotice(messages.app.rejectedTrash(paths, conflict));
  }, [rejectedTrash, publishUndo]);
  const trashConflictIds = sync?.state?.conflicts
    .filter((conflict) => conflict.trash)
    .map((conflict) => conflict.operationId)
    .join(",");
  useEffect(() => {
    if (!trashConflictIds) return;
    let active = true;
    void api.getTree().then(
      (nextTree) => {
        if (active) setTree(nextTree);
      },
      () => {
        if (active) setError(messages.app.trashConflictRefreshFailed);
      },
    );
    return () => {
      active = false;
    };
  }, [api, trashConflictIds]);
  useEffect(() => {
    if (!confirmedTrash) return;
    const { operationId, paths, batch, alreadyRemoved } = confirmedTrash;
    const undo: FileUndoTarget = alreadyRemoved
      ? null
      : {
          kind: "file",
          operationId,
          action: batch ? messages.app.trashBatch : messages.app.trashAction,
          path: messages.common.list(paths),
          paths,
        };
    settledFile.current = { operationId, undo };
    publishUndo(operationId, undo);
    setNotice(
      alreadyRemoved
        ? messages.app.trashAlreadyRemoved
        : batch
          ? messages.app.trashedItems(paths.length)
          : messages.app.trashed,
    );
  }, [confirmedTrash, publishUndo]);
  const previouslyPendingFiles = useRef<(string | undefined)[]>([]);
  useEffect(() => {
    const previous = previouslyPendingFiles.current;
    previouslyPendingFiles.current = [
      pendingTrash?.operationId,
      pendingCopy?.operationId,
    ];
    if (pendingTrash && ownsUndo(pendingTrash.operationId))
      publishUndo(pendingTrash.operationId, {
        kind: "file",
        operationId: pendingTrash.operationId,
        action: pendingTrash.batch
          ? messages.app.trashBatch
          : messages.app.trashAction,
        path: messages.common.list(pendingTrash.paths),
        paths: pendingTrash.paths,
        queued: true,
      });
    else if (pendingCopy && ownsUndo(pendingCopy.operationId))
      publishUndo(pendingCopy.operationId, {
        kind: "file",
        operationId: pendingCopy.operationId,
        action:
          pendingCopy.copy === "single"
            ? messages.explorer.duplicate
            : messages.app.copyBatch,
        path: messages.common.list(pendingCopy.paths),
        paths: pendingCopy.paths,
        queued: true,
      });
    for (const id of previous)
      if (id !== pendingTrash?.operationId && id !== pendingCopy?.operationId)
        retireQueuedUndo(id);
  }, [pendingTrash, pendingCopy, ownsUndo, publishUndo, retireQueuedUndo]);
  const serverRequests = sync?.state?.serverRequests;
  const observedServerResults = useRef<Set<string> | null>(null);
  useEffect(() => {
    const completed =
      serverRequests?.filter(
        (request) => request.status === "saved" && request.result,
      ) ?? [];
    if (!observedServerResults.current) {
      observedServerResults.current = new Set(
        completed.map((request) => request.operationId),
      );
      return;
    }
    for (const request of [...completed].sort(
      (left, right) => left.createdAt - right.createdAt,
    )) {
      if (observedServerResults.current.has(request.operationId)) continue;
      if (!ownsUndo(request.operationId)) continue;
      observedServerResults.current.add(request.operationId);
      const undo = request.result ? fileUndoForResult(request.result) : null;
      if (undo) publishUndo(request.operationId, undo);
    }
  }, [serverRequests, publishUndo, ownsUndo]);
  const confirmedUploadBatch = sync?.state?.confirmedUploadBatch;
  useEffect(() => {
    if (!confirmedUploadBatch) return;
    const parentPath =
      confirmedUploadBatch.paths[0]?.split("/").slice(0, -1).join("/") ?? "";
    const { operationId } = confirmedUploadBatch;
    const undo: FileUndoTarget = confirmedUploadBatch.reused
      ? null
      : {
          kind: "file",
          operationId,
          action:
            confirmedUploadBatch.copy === "single"
              ? messages.explorer.duplicate
              : confirmedUploadBatch.copy === "batch"
                ? messages.app.copyBatch
                : messages.app.upload,
          path: confirmedUploadBatch.copy
            ? messages.common.list(confirmedUploadBatch.paths)
            : messages.app.uploadTarget(
                parentPath,
                confirmedUploadBatch.paths.length,
              ),
          paths: confirmedUploadBatch.paths,
        };
    settledFile.current = { operationId, undo };
    publishUndo(operationId, undo);
    setNotice(
      confirmedUploadBatch.copy
        ? messages.app.copiedItems(confirmedUploadBatch.paths.length)
        : messages.app.uploadedFiles(
            parentPath,
            confirmedUploadBatch.paths.length,
          ),
    );
  }, [confirmedUploadBatch, publishUndo]);
  useEffect(() => {
    if (
      !autosave.pendingConfirmation ||
      !confirmedSave ||
      confirmedSave.path !== document?.path ||
      currentDocumentRef.current?.sessionId !== document?.sessionId
    )
      return;
    autosave.confirmSave(confirmedSave);
  }, [
    confirmedSave,
    autosave.confirmSave,
    autosave.pendingConfirmation,
    document?.path,
    document?.sessionId,
  ]);

  const flushDocument = useCallback(async () => {
    if (historyBusyRef.current)
      return { status: "disabled" as const, revision: autosave.revision };
    return autosave.flush(sync?.flushDrafts);
  }, [autosave, sync]);

  const [explicitSaveSession, setExplicitSaveSession] = useState<string | null>(
    null,
  );
  const saveExplicitly = useCallback(() => {
    if (autosaveEnabled && currentDocumentRef.current) {
      setExplicitSaveSession(currentDocumentRef.current.sessionId);
    }
    void flushDocument().catch(() => setError(messages.workspace.saveError));
  }, [autosaveEnabled, flushDocument]);

  const immediateDocumentSaveRef = useRef<string | null>(null);
  useEffect(() => {
    const target = immediateDocumentSaveRef.current;
    if (target === null) return;
    immediateDocumentSaveRef.current = null;
    if (target === document?.sessionId)
      void flushDocument().catch(() => undefined);
  }, [document, flushDocument]);

  const ownershipCallbacksRef = useRef({
    acquire: async () => {},
    snapshot: (): SharedDocument | null => null,
    follow: (_snapshot: SharedDocument) => {},
    flush: async (): Promise<string | null> => null,
  });
  ownershipCallbacksRef.current = {
    acquire: async () => {
      const current = currentDocumentRef.current;
      if (!current) return;
      const owner = ownershipRef.current;
      const generation = documentGenerationRef.current;
      const file = await (api.readEditingFile ?? api.readFile)(current.path);
      if (
        ownershipRef.current !== owner ||
        currentDocumentRef.current?.path !== current.path ||
        generation !== documentGenerationRef.current
      ) {
        api.releaseEditingFile?.(current.path);
        throw new Error("document_selection_changed");
      }
      const next = {
        ...toOpenDocument(current.path, file, current.editorId),
        addExternalChangesToHistory: false,
      };
      currentDocumentRef.current = next;
      effectiveSavePathRef.current = current.path;
      setDocument(next);
    },
    snapshot: () => {
      const current = currentDocumentRef.current;
      return current ? { value: current.value, ...autosave.snapshot() } : null;
    },
    follow: (snapshot) => {
      const current = currentDocumentRef.current;
      if (
        !current ||
        ownershipRef.current?.path !== current.path ||
        ownsDocumentRef.current()
      )
        return;
      const next = {
        ...current,
        value: snapshot.value,
        revision: snapshot.revision,
        baselineValue: snapshot.baselineValue,
        queuedOperationId: snapshot.queuedOperationId,
        addExternalChangesToHistory: false,
      };
      currentDocumentRef.current = next;
      setDocument(next);
    },
    flush: async () => {
      if (
        attachmentBusyRef.current > 0 ||
        fileMutationBusyRef.current > 0 ||
        historyBusyRef.current ||
        fileLoading ||
        conflictResolving ||
        Object.keys(recoveryBusy).length > 0 ||
        operationSubmittingRef.current
      )
        return messages.app.ownershipOperationBusy;
      if (
        sync?.state?.conflicts.some(
          (conflict) => conflict.path === currentDocumentRef.current?.path,
        )
      )
        return messages.app.ownershipConflict;
      const result = await flushDocument();
      return result.status === "synced"
        ? null
        : messages.workspace.handoffFailed;
    },
  };
  useLayoutEffect(() => {
    const claim = documentClaimRef.current;
    documentClaimRef.current = null;
    const claimed = claim?.path === document?.path && !document?.readOnly;
    if (!claimed) claim?.release();
    if (!protectionAvailable || !document?.path || document.readOnly) return;
    const owner = new DocumentOwnership(
      document.path,
      {
        acquire: () => ownershipCallbacksRef.current.acquire(),
        snapshot: () => ownershipCallbacksRef.current.snapshot(),
        follow: (snapshot) => ownershipCallbacksRef.current.follow(snapshot),
        flush: () => ownershipCallbacksRef.current.flush(),
        changed: (state, reason) => {
          if (state === "following" || state === "error")
            api.releaseEditingFile?.(document.path);
          setOwnershipState({ state, reason });
        },
      },
      claimed ? claim?.release : undefined,
    );
    ownershipRef.current = owner;
    setOwnershipState({ state: owner.state });
    return () => {
      owner.close();
      api.releaseEditingFile?.(document.path);
      if (ownershipRef.current === owner) ownershipRef.current = null;
    };
  }, [api, document?.path, document?.readOnly, protectionAvailable]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: these values trigger publishing the current ref snapshot.
  useEffect(() => {
    ownershipRef.current?.publish();
  }, [document?.value, autosave.revision, autosave.status]);

  const historyBlockedReason =
    document && !document.readOnly && !documentEditable
      ? messages.app.noOwnership
      : fileLoading || historyBusy
        ? messages.app.operationBusy
        : sync?.state?.status === "offline" || !navigator.onLine
          ? messages.app.operationOffline
          : (document && !document.readOnly && autosave.status !== "synced") ||
              (sync?.state?.pendingCount ?? 0) > 0 ||
              (sync?.state?.conflicts.length ?? 0) > 0 ||
              sync?.draftStatus === "draft_saving" ||
              sync?.draftStatus === "draft_error" ||
              sync?.draftStatus === "stale_path_error" ||
              sync?.draftStatus === "quota_error"
            ? messages.app.operationPending
            : null;
  const historyStateRef = useRef({
    blockedReason: historyBlockedReason,
    revision: autosave.revision,
  });
  historyStateRef.current = {
    blockedReason: historyBlockedReason,
    revision: autosave.revision,
  };
  const mutateHistory = async (
    kind: "restore" | "undo" | "timestamp_repair" | "replace_text",
    target: string,
    expected: HistoryDocument,
  ): Promise<string | undefined> => {
    const current = currentDocumentRef.current;
    const revision = current?.readOnly
      ? current.revision
      : historyStateRef.current.revision;
    if (
      !current ||
      (!current.readOnly && !canEditDocumentRef.current()) ||
      historyStateRef.current.blockedReason ||
      historyBusyRef.current ||
      (kind === "timestamp_repair" && fileMutationBusyRef.current > 0) ||
      current.path !== expected.path ||
      revision !== expected.revision ||
      (!current.readOnly && current.value !== expected.content)
    )
      throw new Error("history_document_changed");
    const generation = documentGenerationRef.current;
    const identity = documentIdentity(current);
    historyBusyRef.current = true;
    setHistoryBusy(true);
    fileMutationBusyRef.current += 1;
    try {
      let result: OperationResult;
      try {
        if (kind === "restore") {
          if (!api.restoreRevision) throw new Error("history_unavailable");
          result = await api.restoreRevision({
            ...audit,
            operationId: operationId(),
            path: expected.path,
            revision: target,
            baseRevision: expected.revision,
          });
        } else if (kind === "replace_text") {
          if (!api.replaceText) throw new Error("replace_unavailable");
          result = await api.replaceText({
            ...audit,
            operationId: operationId(),
            path: expected.path,
            baseRevision: expected.revision,
            content: target,
            authoredAt: localTimestamp(),
            autoMerge: false,
          });
        } else if (kind === "timestamp_repair") {
          if (!api.repairTimestamps)
            throw new Error("timestamp_repair_unavailable");
          result = await api.repairTimestamps({
            ...audit,
            operationId: operationId(),
            path: expected.path,
            baseRevision: expected.revision,
            confirmationId: target,
          });
        } else
          result = await api.undoOperation(
            { ...audit, operationId: operationId(), targetOperationId: target },
            expected.path,
          );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "history_refresh_failed"
        ) {
          setHistoryRefresh((value) => value + 1);
          return messages.app.operationRefreshFailed;
        }
        throw error;
      }
      setHistoryRefresh((value) => value + 1);
      if (result.warnings.includes("replica_refresh_pending"))
        return messages.app.operationRefreshPending;
      let file: VaultFileResponse;
      try {
        file = await readServerFile(api, result.path);
        if (file.revision !== result.revision)
          throw new Error("history_current_revision_changed");
      } catch {
        return messages.app.operationRefreshFailed;
      }
      const next = toOpenDocument(result.path, file, current.editorId);
      const latest = currentDocumentRef.current;
      if (
        generation !== documentGenerationRef.current ||
        latest?.sessionId !== current.sessionId
      )
        return messages.app.operationEditsRetained;
      if (isSameDocumentIdentity(latest, documentIdentity(next))) return;
      if (!isSameDocumentIdentity(latest, identity))
        return messages.app.operationEditsRetained;
      currentDocumentRef.current = next;
      effectiveSavePathRef.current = result.path;
      setDocument(next);
    } finally {
      fileMutationBusyRef.current -= 1;
      historyBusyRef.current = false;
      setHistoryBusy(false);
    }
  };

  const applyTextBatch = async (
    action:
      | typeof messages.app.replaceBatch
      | typeof messages.app.repairBatch
      | typeof messages.app.convertBatch,
    mutate: () => Promise<OperationResult>,
  ): Promise<string | undefined> => {
    if (
      historyStateRef.current.blockedReason ||
      historyBusyRef.current ||
      fileMutationBusyRef.current > 0
    )
      throw new Error("history_pending_edits");
    const current = currentDocumentRef.current;
    const identity = current ? documentIdentity(current) : null;
    historyBusyRef.current = true;
    setHistoryBusy(true);
    fileMutationBusyRef.current += 1;
    try {
      const result = await trackFileAction(mutate());
      publishUndo(result.operationId, {
        kind: "file",
        operationId: result.operationId,
        action,
        path: result.path,
        paths: result.savedEntries?.map((entry) => entry.path),
      });
      setHistoryRefresh((value) => value + 1);
      if (result.warnings.includes("replica_refresh_pending"))
        return messages.app.operationRefreshPending;
      try {
        await refreshTree();
      } catch {
        return messages.app.batchExplorerFailed(action);
      }
      if (result.warnings.includes("invalid_frontmatter"))
        setNotice(messages.app.batchInvalidYaml(action));
      const updated = result.savedEntries?.find(
        (entry) => entry.path === current?.path,
      );
      if (current && identity && updated) {
        try {
          const file = await readServerFile(api, current.path);
          if (file.revision !== updated.revision)
            throw new Error("history_current_revision_changed");
          const next = toOpenDocument(current.path, file, current.editorId);
          const latest = currentDocumentRef.current;
          if (latest?.sessionId !== current.sessionId)
            return messages.app.batchEditsRetained(action);
          if (isSameDocumentIdentity(latest, documentIdentity(next))) return;
          if (!isSameDocumentIdentity(latest, identity))
            return messages.app.batchEditsRetained(action);
          currentDocumentRef.current = next;
          setDocument(next);
        } catch {
          return messages.app.batchRefreshFailed(action);
        }
      }
    } finally {
      fileMutationBusyRef.current -= 1;
      historyBusyRef.current = false;
      setHistoryBusy(false);
    }
  };

  const replaceVaultTexts = (items: BatchSaveTextRequest["items"]) =>
    applyTextBatch(messages.app.replaceBatch, () => {
      if (!api.replaceTexts) throw new Error("replacement_unavailable");
      return api.replaceTexts({
        ...audit,
        operationId: operationId(),
        items,
        authoredAt: localTimestamp(),
      });
    });

  const refreshDocumentReferences = useCallback(async () => {
    const activeDocument = currentDocumentRef.current;
    if (!activeDocument) return;
    setReferencesError(null);
    if (!activeDocument.readOnly) {
      if (autosave.status === "error" || autosave.status === "conflict") {
        setReferencesError(messages.app.referencesPending);
        return;
      }
      let flushed: Awaited<ReturnType<typeof flushDocument>>;
      try {
        flushed = await flushDocument();
      } catch {
        setReferencesError(messages.app.referencesSaveFailed);
        return;
      }
      if (flushed.status !== "synced") {
        setReferencesError(messages.app.referencesSaveFailed);
        return;
      }
    }
    try {
      await refreshScan();
    } catch {
      setReferencesError(messages.app.refreshReferencesFailed);
    }
  }, [autosave.status, flushDocument, refreshScan]);

  const persistDocumentDraft = useCallback(
    async (snapshot: OpenDocument) => {
      if (!sync) return;
      draftRevisionRef.current += 1;
      await sync.enqueueDraft({
        path: snapshot.path,
        revision: draftRevisionRef.current,
        draftId: snapshot.draftId,
        precedingOperationId:
          submittedEditRef.current?.sessionId === snapshot.sessionId
            ? submittedEditRef.current.operationId
            : autosave.snapshot().queuedOperationId,
        baseRevision: autosave.snapshot().revision,
        content: snapshot.value,
        authoredAt: snapshot.authoredAt,
        frontmatterSource: snapshot.frontmatterSource,
        updatedAt: Date.now(),
      });
    },
    [autosave.snapshot, sync],
  );

  const updateDocumentValue = useCallback(
    (
      value: string,
      addExternalChangesToHistory = true,
      options: {
        authoredAt?: string;
        preserveTimestamps?: boolean;
        frontmatterSource?: string;
      } = {},
    ) => {
      const current = currentDocumentRef.current;
      if (
        !current ||
        current.readOnly ||
        !canEditDocumentRef.current() ||
        current.value === value
      )
        return;
      setExplicitSaveSession(null);
      const { authoredAt: preparedAuthoredAt, preserveTimestamps = false } =
        options;
      let frontmatterSource = options.frontmatterSource;
      const authoredAt = preserveTimestamps
        ? preparedAuthoredAt
        : (preparedAuthoredAt ?? localTimestamp());
      if (
        !preserveTimestamps &&
        authoredAt !== undefined &&
        preparedAuthoredAt === undefined &&
        /\.(md|markdown)$/i.test(current.path)
      ) {
        frontmatterSource = current.frontmatterSource;
        value = applyManagedTimestamps(
          value,
          authoredAt,
          value.includes("\r\n") ? "crlf" : "lf",
          false,
          {
            createdAtSource: current.frontmatterSource ?? current.value,
            preserveIncompleteFrontmatter:
              current.frontmatterSource !== undefined,
          },
        ).content;
      }
      if (timestampFrontmatterSource(value) !== undefined)
        frontmatterSource = undefined;
      const nextDocument = {
        ...current,
        draftId: sync ? operationId() : undefined,
        value,
        authoredAt,
        frontmatterSource,
        addExternalChangesToHistory,
      };
      void persistDocumentDraft(nextDocument).catch(() => undefined);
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
    [persistDocumentDraft, sync],
  );

  useEffect(() => {
    const flush = () => void flushDocument();
    const handleVisibility = () => {
      if (globalThis.document.visibilityState === "hidden") flush();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "s"
      )
        return;
      event.preventDefault();
      if (!event.isComposing && !event.repeat) saveExplicitly();
    };
    globalThis.document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", flush);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      globalThis.document.removeEventListener(
        "visibilitychange",
        handleVisibility,
      );
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [flushDocument, saveExplicitly]);

  const openFile = useCallback(
    async (path: string) => {
      if (deletedRecoveryBusy) {
        setNotice(messages.app.switchPending);
        return false;
      }
      if (
        attachmentBusyRef.current > 0 &&
        path !== currentDocumentRef.current?.path
      ) {
        setNotice(messages.app.switchAttachmentsBusy);
        return false;
      }
      const request = selectionRequestRef.current + 1;
      selectionRequestRef.current = request;
      fileOpenControllerRef.current?.abort();
      releaseDocumentClaim();
      clickedPointRef.current = undefined;
      if (path === document?.path) {
        setWorkspace((current) => openWorkspacePath(current, path));
        setFileLoading(false);
        return true;
      }
      const controller = new AbortController();
      fileOpenControllerRef.current = controller;
      const generation = documentGenerationRef.current + 1;
      documentGenerationRef.current = generation;
      setRecoveryBusy({});
      setNotice(null);
      let claim: typeof documentClaimRef.current = null;
      let opened = false;
      const dropClaim = () => {
        if (!claim) return;
        if (documentClaimRef.current === claim) releaseDocumentClaim();
        claim = null;
        // A newer choice may have opened the same document meanwhile.
        if (
          documentClaimRef.current?.path !== path &&
          currentDocumentRef.current?.path !== path
        )
          api.releaseEditingFile?.(path);
      };
      try {
        if (document) {
          if (autosave.status === "conflict" || autosave.status === "error") {
            setNotice(messages.app.switchPending);
            return false;
          }
          await sync?.flushDrafts();
          const flushed = await autosave.flush();
          if (
            request !== selectionRequestRef.current ||
            generation !== documentGenerationRef.current
          ) {
            return false;
          }
          if (flushed.status === "error" || flushed.status === "conflict") {
            setNotice(messages.app.switchPending);
            return false;
          }
        }
        if (
          request !== selectionRequestRef.current ||
          generation !== documentGenerationRef.current
        ) {
          return false;
        }
        setFileLoading(true);
        // A document shown before its tab may edit it would ignore the first
        // keys, so take the lock first and read once under it. Reading again
        // after showing it would double the wait for a large file.
        const release = protectionAvailable ? await claimDocument(path) : null;
        const superseded = () =>
          request !== selectionRequestRef.current ||
          generation !== documentGenerationRef.current;
        if (superseded()) {
          release?.();
          return false;
        }
        claim = release && { path, release };
        documentClaimRef.current = claim;
        const readCached = () =>
          (api.readCachedFile ?? api.readFile)(path, "high", controller.signal);
        const readSelected = async () => {
          try {
            return claim && api.readEditingFile
              ? await api.readEditingFile(path, true, controller.signal)
              : await readCached();
          } catch (cause) {
            if (
              superseded() ||
              !claim ||
              !api.readCachedFile ||
              (cause instanceof Error &&
                cause.message === "offline_file_unavailable")
            )
              throw cause;
            // Show it read-only; acquiring ownership reports the failure.
            dropClaim();
            return readCached();
          }
        };
        const file = await (sync?.withForegroundDownload
          ? sync.withForegroundDownload(readSelected)
          : readSelected());
        if (superseded()) return false;
        if (
          attachmentBusyRef.current > 0 &&
          path !== currentDocumentRef.current?.path
        ) {
          setNotice(messages.app.switchAttachmentsBusy);
          return false;
        }
        const nextDocument = toOpenDocument(path, file);
        opened = true;
        if (globalThis.document.activeElement?.closest(".cm-content"))
          nextDocument.clickedPoint = clickedPointRef.current;
        currentDocumentRef.current = nextDocument;
        setDocument(nextDocument);
        setWorkspace((current) => openWorkspacePath(current, path));
        setDocumentViewMode(
          sourceLanguageForPath(nextDocument.path) === "html"
            ? layoutState.htmlViewMode
            : sourceLanguageForPath(nextDocument.path) === "markdown"
              ? layoutState.markdownViewMode
              : initialDocumentViewMode(nextDocument.path),
        );
        return true;
      } catch {
        if (
          request === selectionRequestRef.current &&
          generation === documentGenerationRef.current
        ) {
          setError(messages.app.readFileFailed);
        }
        return false;
      } finally {
        if (fileOpenControllerRef.current === controller)
          fileOpenControllerRef.current = null;
        if (!opened) dropClaim();
        if (
          request === selectionRequestRef.current &&
          generation === documentGenerationRef.current
        ) {
          setFileLoading(false);
        }
      }
    },
    [
      api,
      autosave,
      deletedRecoveryBusy,
      document,
      layoutState.htmlViewMode,
      layoutState.markdownViewMode,
      protectionAvailable,
      releaseDocumentClaim,
      sync,
    ],
  );

  useEffect(() => {
    if (treeLoading || !treeLoaded || workspaceRestoredRef.current) return;
    workspaceRestoredRef.current = true;
    const restored = reconcileWorkspaceState(
      workspace,
      tree.entries
        .filter((entry) => entry.type !== "directory")
        .map((entry) => entry.path),
    );
    setWorkspace(restored);
    if (restored.activePath) void openFile(restored.activePath);
  }, [openFile, tree.entries, treeLoaded, treeLoading, workspace]);

  useEffect(() => {
    if (!pendingWorkspaceOpenPath || document || deletedRecoveryBusy) return;
    const path = pendingWorkspaceOpenPath;
    setPendingWorkspaceOpenPath(null);
    void openFile(path);
  }, [document, openFile, pendingWorkspaceOpenPath, deletedRecoveryBusy]);

  const conflictPath = document?.path;
  const syncConflict = sync?.state?.conflicts
    .filter((conflict) => conflict.path === conflictPath)
    .sort((left, right) => right.createdAt - left.createdAt)[0];
  const syncConflictId = syncConflict?.operationId;

  // A file can receive a newer conflict while its panel is open. The typed
  // destination is kept then. It is reset when another file's conflict is
  // shown or when a conflict appears again.
  const hasSyncConflict = Boolean(syncConflictId);
  useEffect(() => {
    if (hasSyncConflict) setDeletedRecoveryPath(conflictPath ?? "");
  }, [hasSyncConflict, conflictPath]);

  useEffect(() => {
    if (syncConflictId) {
      setConflictServer(null);
      setConflictError(null);
      setConflictLoading(false);
      setConflictPanelClosed(false);
      return;
    }
  }, [syncConflictId]);

  useEffect(() => {
    if (syncConflictId) return;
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
    void readServerFile(api, path)
      .then((file) => {
        if (active && requestedReload === conflictReload) {
          setConflictServer({ ...toOpenDocument(path, file), file });
          setConflictPanelClosed(false);
        }
      })
      .catch(() => {
        if (active) {
          setConflictServer(null);
          setConflictError(messages.app.readServerFailed);
        }
      })
      .finally(() => {
        if (active) setConflictLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, autosave.status, conflictPath, conflictReload, syncConflictId]);

  const adoptServerConflict = async () => {
    const selected = currentDocumentRef.current;
    if (!canEditDocumentRef.current() || !conflictServer || !selected) return;
    const { file, ...adopted } = conflictServer;
    if (selected.draftId && api.retireDraft) {
      try {
        await api.retireDraft(selected.path, selected.draftId, file);
      } catch {
        setConflictError(messages.app.conflictAgain);
        return;
      }
      if (currentDocumentRef.current !== selected) return;
    }
    setDocument((current) =>
      current?.path === conflictServer.path
        ? {
            ...adopted,
            sessionId: current.sessionId,
            editorId: current.editorId,
          }
        : current,
    );
    setConflictServer(null);
    setConflictError(null);
  };

  const overwriteConflict = async () => {
    if (!canEditDocumentRef.current()) return;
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
        ...(document.draftId ? { submittedDraftId: document.draftId } : {}),
        content: localValue,
        authoredAt: document.authoredAt,
        frontmatterSource: document.frontmatterSource,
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
        queuedOperationId:
          result.queued === true ? result.operationId : undefined,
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
        setConflictError(messages.app.conflictAgain);
      } else {
        setConflictError(messages.app.saveLocalFailed);
      }
    } finally {
      setConflictResolving(false);
    }
  };

  const resolveSyncConflict = async (choice: "local" | "server") => {
    if (
      !canEditDocumentRef.current() &&
      !syncConflict?.upload &&
      !syncConflict?.trash
    )
      return;
    if (!document || !syncConflict || !sync?.resolveConflict) return;
    const selected = currentDocumentRef.current;
    if (!selected) return;
    setConflictResolving(true);
    setConflictError(null);
    try {
      const resolved = await sync.resolveConflict(
        syncConflict.operationId,
        choice,
        selected.value,
      );
      if (currentDocumentRef.current?.sessionId !== selected.sessionId) return;
      const nextDocument =
        choice === "server" && syncConflict.serverBytes
          ? toOpenDocument(document.path, {
              kind: "binary",
              revision: resolved.revision,
              size: syncConflict.serverBytes.byteLength,
              mediaType:
                syncConflict.serverMediaType ?? "application/octet-stream",
            })
          : {
              ...document,
              value: resolved.value,
              frontmatterSource: resolved.frontmatterSource,
              baselineValue: resolved.value,
              revision: resolved.revision,
              queuedOperationId: resolved.queuedOperationId,
            };
      if (!adoptRefreshedDocument(selected, nextDocument)) {
        setConflictError(messages.app.conflictAgain);
        return;
      }
      autosave.resolveConflict({
        ...resolved,
        value: selected.value,
        content: resolved.value,
      });
      setConflictPanelClosed(true);
    } catch (error) {
      setConflictError(
        error instanceof Error && error.message === "conflict_selection_changed"
          ? messages.app.conflictSelectionChanged
          : messages.app.resolveFailed,
      );
    } finally {
      setConflictResolving(false);
    }
  };

  const showOperation = useCallback(
    (
      nextOperation: FileTreeOperation,
      returnFocus: HTMLElement | null | undefined = undefined,
    ) => {
      operationTriggerRef.current =
        returnFocus === undefined
          ? globalThis.document.activeElement instanceof HTMLElement
            ? globalThis.document.activeElement
            : null
          : returnFocus;
      unconfirmedOperationRef.current = null;
      setOperation(nextOperation);
      setOperationPath(initialOperationPath(nextOperation));
      setMovePreview(null);
      setBatchMovePreview(null);
      setError(null);
    },
    [],
  );

  const revalidateOrphanCandidate = async (
    path: string,
  ): Promise<boolean | null> => {
    const activeDocument = currentDocumentRef.current;
    if (activeDocument && !activeDocument.readOnly) {
      if (autosave.status === "error" || autosave.status === "conflict") {
        setNotice(messages.app.orphanPending);
        return null;
      }
      const flushed = await autosave.flush();
      if (flushed.status === "error" || flushed.status === "conflict") {
        setNotice(messages.app.orphanSaveFailed);
        return null;
      }
    }
    const refreshed = await refreshScan();
    if (!refreshed.orphanAnalysisComplete) {
      setNotice(messages.app.orphanUnreadable);
      return null;
    }
    return refreshed.orphanAssets.some((asset) => asset.path === path);
  };

  const beginOrphanTrash = async (path: string, trigger: HTMLButtonElement) => {
    setOrphanRefreshPath(path);
    setScanError(null);
    try {
      const stillOrphan = await revalidateOrphanCandidate(path);
      if (stillOrphan === null) return;
      if (!stillOrphan) {
        setNotice(messages.app.orphanReferenced);
        return;
      }
      orphanTrashPathRef.current = path;
      showOperation({ kind: "trash", path }, trigger);
    } catch {
      setScanError(messages.app.orphanScanFailed);
    } finally {
      setOrphanRefreshPath(null);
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
        messages.app.clipboardReady(
          nextOperation.sourcePaths,
          nextOperation.kind === "cut"
            ? messages.app.cutDone
            : messages.app.copyDone,
        ),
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
        .then(() => setNotice(messages.app.copiedText(text)))
        .catch(() => setError(messages.app.clipboardFailed));
      return;
    }
    if (nextOperation.kind === "download") {
      setError(null);
      setNotice(null);
      void downloadFile(nextOperation.path)
        .then(() => setNotice(messages.app.downloadStarted(nextOperation.path)))
        .catch(() => setError(messages.common.downloadFailed));
      return;
    }
    if (nextOperation.kind === "batch_download") {
      setError(null);
      setNotice(null);
      void (async () => {
        const download = () =>
          downloadSelection(nextOperation.paths, tree.entries);
        if (sync?.withForegroundDownload)
          await sync.withForegroundDownload(download);
        else await download();
        setNotice(messages.app.downloadsStarted(nextOperation.paths.length));
      })().catch(() => setError(messages.common.downloadFailed));
      return;
    }
    orphanTrashPathRef.current = null;
    showOperation(nextOperation);
  };

  const finishOperationClose = useCallback(() => {
    const returnFocus = operationTriggerRef.current;
    operationTriggerRef.current = null;
    unconfirmedOperationRef.current = null;
    orphanTrashPathRef.current = null;
    setOperation(null);
    setOperationPath("");
    setMovePreview(null);
    setBatchMovePreview(null);
    queueMicrotask(() => {
      if (returnFocus?.isConnected) returnFocus.focus();
    });
  }, []);

  const closeOperation = useCallback(() => {
    const dialog = operationDialogRef.current;
    if (dialog?.open && typeof dialog.close === "function") {
      dialog.close();
      return;
    }
    finishOperationClose();
  }, [finishOperationClose]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: acts once per settled request, with the helpers of the render that saw it
  useEffect(() => {
    const singleEntryWasMissing = (
      request: NonNullable<typeof serverRequests>[number],
    ) =>
      request.kind === "trashEntry" && request.code === "vault_path_not_found";
    for (const id of unconfirmedTrash) {
      const receipt = serverRequests?.find(
        (request) => request.operationId === id && request.status !== "pending",
      );
      if (!receipt) continue;
      if (receipt.status === "saved" || singleEntryWasMissing(receipt))
        forgetTrashedPaths(receipt.paths);
      setUnconfirmedTrash((ids) => ids.filter((pending) => pending !== id));
    }
    // The dialog that reported an unconfirmed result settles with the request.
    const unconfirmed = serverRequests?.find(
      (request) =>
        request.operationId === unconfirmedOperationRef.current &&
        request.status !== "pending",
    );
    if (!unconfirmed) return;
    unconfirmedOperationRef.current = null;
    if (unconfirmed.status === "saved") {
      setError(null);
      closeOperation();
      setNotice(messages.app.unconfirmedOperationCompleted);
    } else if (singleEntryWasMissing(unconfirmed)) {
      setError(null);
      closeOperation();
      void refreshTree(true);
      setNotice(messages.app.trashAlreadyRemoved);
    } else if (unconfirmed.status === "partial") {
      const description =
        unconfirmed.kind === "trashEntries"
          ? messages.app.batchTrashPartial
          : unconfirmed.kind === "duplicateEntries"
            ? messages.app.batchCopyPartial
            : messages.app.batchMovePartial;
      void refreshAuthoritativeWorkspace().then((refreshed) => {
        closeOperation();
        setError(
          refreshed
            ? messages.app.partialRefreshed(description)
            : messages.app.partialRefreshFailed(description),
        );
      });
    } else setError(messages.app.operationFailed);
  }, [serverRequests, closeOperation, unconfirmedTrash]);

  /** Closes what showed entries that just left the Vault, such as their tabs and orphan attachment hints. */
  const forgetTrashedPaths = (paths: string[]) => {
    setScan((current) =>
      current
        ? {
            ...current,
            orphanAssets: current.orphanAssets.filter(
              (asset) =>
                !paths.some((path) => isPathAtOrBelow(asset.path, path)),
            ),
          }
        : current,
    );
    let nextWorkspace = workspaceRef.current;
    for (const path of paths)
      nextWorkspace = removeWorkspacePaths(nextWorkspace, path);
    const displayedDocument = currentDocumentRef.current;
    const displayedDocumentWasRemoved = Boolean(
      displayedDocument &&
        paths.some((path) => isPathAtOrBelow(displayedDocument.path, path)),
    );
    setWorkspace(
      displayedDocumentWasRemoved
        ? { ...nextWorkspace, activePath: null }
        : nextWorkspace,
    );
    if (displayedDocumentWasRemoved) {
      currentDocumentRef.current = null;
      setDocument(null);
      setPendingWorkspaceOpenPath(nextWorkspace.activePath);
    }
  };

  async function performMove(
    sourcePath: string,
    destinationPath: string,
    requestAudit: Pick<MoveEntryRequest, "actor" | "client" | "operationId">,
    preview: MovePreviewResponse,
  ): Promise<boolean> {
    if (attachmentBusyRef.current > 0) {
      setNotice(messages.app.moveAttachmentsBusy);
      return false;
    }
    fileMutationBusyRef.current += 1;
    try {
      const selectedPath = document?.path;
      const affectsDocument = Boolean(
        selectedPath && isPathAtOrBelow(selectedPath, sourcePath),
      );
      let savedRevision = document?.readOnly
        ? document.revision
        : autosave.revision;
      if (affectsDocument && !document?.readOnly) {
        if (autosave.status === "error" || autosave.status === "conflict") {
          setNotice(messages.app.movePending);
          return false;
        }
        const flushed = await autosave.flush();
        if (flushed.status === "error" || flushed.status === "conflict") {
          setNotice(messages.app.moveSaveFailed);
          return false;
        }
        savedRevision = flushed.revision;
      }
      if (attachmentBusyRef.current > 0) {
        setNotice(messages.app.moveAttachmentsBusy);
        return false;
      }
      const selected = currentDocumentRef.current;
      const result = await trackFileAction(
        api.moveEntry({
          ...requestAudit,
          sourcePath,
          destinationPath,
          baseRevision: selectedPath === sourcePath ? savedRevision : undefined,
          confirmationId: preview.confirmationId,
        }),
      );
      publishUndo(result.operationId, {
        kind: "single",
        operationId: result.operationId,
        sourcePath,
        destinationPath,
        preview,
        queued: result.queued,
      });
      if (result.queued) setNotice(messages.app.moveQueued);
      setWorkspace((current) =>
        moveWorkspacePaths(current, sourcePath, destinationPath),
      );
      if (affectsDocument && selectedPath) {
        setDocument((current) =>
          current?.path === selectedPath
            ? {
                ...current,
                path: movePath(selectedPath, sourcePath, destinationPath),
                ...(preview.files.some((file) => file.path === selectedPath)
                  ? {}
                  : {
                      revision: result.revision ?? savedRevision,
                      baselineValue: selected?.value,
                    }),
              }
            : current,
        );
      }
      const rewrittenActive = preview.files.find(
        (file) => file.path === selectedPath,
      );
      if (result.warnings.includes("replica_refresh_pending")) {
        setNotice(messages.app.operationRefreshPending);
        return true;
      }
      if (rewrittenActive && selectedPath) {
        try {
          const file = await api.readFile(rewrittenActive.movedPath);
          const refreshed = toOpenDocument(rewrittenActive.movedPath, file);
          if (selected) adoptRefreshedDocument(selected, refreshed);
        } catch {
          setError(messages.app.moveRefreshFailed);
        }
      }
      return true;
    } finally {
      fileMutationBusyRef.current -= 1;
    }
  }

  async function undoLastOperation(): Promise<void> {
    const undo = undoableOperation;
    if (!undo || undoBusy) return;
    const operationLabel =
      undo.kind === "file" ? messages.app.fileOperation : messages.app.move;
    if (attachmentBusyRef.current > 0 || fileMutationBusyRef.current > 0) {
      setNotice(messages.app.undoBusy(operationLabel));
      return;
    }

    setUndoBusy(true);
    fileMutationBusyRef.current += 1;
    setError(null);
    try {
      const selected = currentDocumentRef.current;
      if (selected && !selected.readOnly) {
        if (autosave.status === "error" || autosave.status === "conflict") {
          setNotice(messages.app.undoPending(operationLabel));
          return;
        }
        const flushed = await autosave.flush();
        if (flushed.status !== "synced" && !undo.queued) {
          setNotice(messages.app.undoSaveFailed(operationLabel));
          return;
        }
      }
      if (attachmentBusyRef.current > 0) {
        setNotice(messages.app.undoAttachmentsBusy(operationLabel));
        return;
      }

      const undoRequest = {
        ...audit,
        operationId: operationId(),
        targetOperationId: undo.operationId,
      };
      const undoPaths =
        undo.kind === "file"
          ? (undo.paths ?? [undo.path])
          : undo.kind === "single"
            ? [
                undo.sourcePath,
                undo.destinationPath,
                ...undo.preview.files.flatMap((file) => [
                  file.path,
                  file.movedPath,
                ]),
              ]
            : [
                ...undo.moves.flatMap((move) => [
                  move.sourcePath,
                  move.destinationPath,
                ]),
                ...undo.preview.files.flatMap((file) => [
                  file.path,
                  file.movedPath,
                ]),
              ];
      const undone = await api.undoOperation(undoRequest, undoPaths);
      if (undone.warnings.includes("replica_refresh_pending")) {
        clearUndo(undo.operationId);
        setNotice(messages.app.operationRefreshPending);
        return;
      }

      if (undo.kind === "file") {
        clearUndo(undo.operationId);
        setNotice(messages.app.undoneFile);
        try {
          const nextTree = await refreshTree(true);
          const existingFiles = nextTree.entries
            .filter((entry) => entry.type !== "directory")
            .map((entry) => entry.path);
          const existingFileSet = new Set(existingFiles);
          setWorkspace((current) =>
            reconcileWorkspaceState(current, existingFiles),
          );
          if (selected && existingFileSet.has(selected.path)) {
            try {
              const file = await (api.readCachedFile ?? api.readFile)(
                selected.path,
              );
              const refreshed = toOpenDocument(selected.path, file);
              adoptRefreshedDocument(selected, refreshed);
            } catch {
              clearRefreshedDocument(selected);
            }
          } else if (selected) {
            clearRefreshedDocument(selected);
          }
        } catch {
          setError(messages.app.undoFileRefreshFailed);
        }
        return;
      }

      if (undo.kind === "batch") {
        setWorkspace((current) =>
          undo.moves.reduceRight(
            (next, move) =>
              moveWorkspacePaths(next, move.destinationPath, move.sourcePath),
            current,
          ),
        );
        if (selected) {
          const restoredPath = undo.moves.reduceRight(
            (path, move) =>
              isPathAtOrBelow(path, move.destinationPath)
                ? movePath(path, move.destinationPath, move.sourcePath)
                : path,
            selected.path,
          );
          try {
            const file = await (api.readCachedFile ?? api.readFile)(
              restoredPath,
            );
            const refreshed = toOpenDocument(restoredPath, file);
            adoptRefreshedDocument(selected, refreshed);
          } catch {
            setError(messages.app.undoBatchMoveRefreshFailed);
          }
        }
      } else {
        setWorkspace((current) =>
          moveWorkspacePaths(current, undo.destinationPath, undo.sourcePath),
        );
        if (selected) {
          const rewrittenActive = undo.preview.files.find(
            (file) => file.movedPath === selected.path,
          );
          if (rewrittenActive) {
            setDocument((current) =>
              current?.sessionId === selected.sessionId
                ? { ...current, path: rewrittenActive.path }
                : current,
            );
            try {
              const file = await (api.readCachedFile ?? api.readFile)(
                rewrittenActive.path,
              );
              const refreshed = toOpenDocument(rewrittenActive.path, file);
              adoptRefreshedDocument(selected, refreshed);
            } catch {
              setError(messages.app.undoMoveRefreshFailed);
            }
          } else if (isPathAtOrBelow(selected.path, undo.destinationPath)) {
            setDocument((current) =>
              current?.sessionId === selected.sessionId
                ? {
                    ...current,
                    path: movePath(
                      selected.path,
                      undo.destinationPath,
                      undo.sourcePath,
                    ),
                  }
                : current,
            );
          }
        }
      }
      clearUndo(undo.operationId);
      setNotice(messages.app.undoneMove);
      try {
        await refreshTree(true);
      } catch {
        setError(messages.app.refreshExplorerFailed);
      }
    } catch (operationError) {
      const operationCode =
        operationError &&
        typeof operationError === "object" &&
        "code" in operationError
          ? String(operationError.code)
          : undefined;
      if (operationCode === "batch_undo_partial") {
        const partialOperation =
          undo.kind === "batch"
            ? messages.app.moveBatch
            : undo.kind === "single"
              ? messages.app.move
              : undo.action === messages.app.trashBatch
                ? messages.app.trashBatch
                : undo.action === messages.app.copyBatch
                  ? messages.app.copyBatch
                  : undo.action === messages.app.upload
                    ? messages.app.upload
                    : messages.app.fileOperation;
        const refreshed = await refreshAuthoritativeWorkspace();
        clearUndo(undo.operationId);
        setError(
          refreshed
            ? messages.app.undoPartialRefreshed(partialOperation)
            : messages.app.undoPartialRefreshFailed(partialOperation),
        );
        return;
      }
      setError(
        operationError instanceof PendingMutationError
          ? messages.app.operationUnconfirmed
          : messages.app.undoFailed(operationLabel),
      );
    } finally {
      fileMutationBusyRef.current -= 1;
      setUndoBusy(false);
    }
  }

  async function prepareMovePreview(
    sourcePath: string,
    destinationPath: string,
  ): Promise<MovePreviewResponse | null> {
    if (attachmentBusyRef.current > 0) {
      setNotice(messages.app.moveAttachmentsBusy);
      return null;
    }
    fileMutationBusyRef.current += 1;
    try {
      const selected = currentDocumentRef.current;
      let savedRevision = selected?.readOnly
        ? selected.revision
        : autosave.revision;
      if (selected && !selected.readOnly) {
        if (autosave.status === "error" || autosave.status === "conflict") {
          setNotice(messages.app.movePending);
          return null;
        }
        const flushed = await autosave.flush();
        if (flushed.status === "error" || flushed.status === "conflict") {
          setNotice(messages.app.moveSaveFailed);
          return null;
        }
        savedRevision = flushed.revision;
      }
      if (attachmentBusyRef.current > 0) {
        setNotice(messages.app.moveAttachmentsBusy);
        return null;
      }
      return await api.previewMove({
        ...audit,
        sourcePath,
        destinationPath,
        baseRevision: selected?.path === sourcePath ? savedRevision : undefined,
      });
    } finally {
      fileMutationBusyRef.current -= 1;
    }
  }

  async function prepareBatchMovePreview(
    moves: BatchMovePreviewRequest["moves"],
  ): Promise<BatchMovePreviewResponse | null> {
    if (attachmentBusyRef.current > 0) {
      setNotice(messages.app.batchMoveAttachmentsBusy);
      return null;
    }
    fileMutationBusyRef.current += 1;
    try {
      const selected = currentDocumentRef.current;
      let savedRevision = selected?.readOnly
        ? selected.revision
        : autosave.revision;
      if (selected && !selected.readOnly) {
        if (autosave.status === "error" || autosave.status === "conflict") {
          setNotice(messages.app.batchMovePending);
          return null;
        }
        const flushed = await autosave.flush();
        if (flushed.status === "error" || flushed.status === "conflict") {
          setNotice(messages.app.batchMoveSaveFailed);
          return null;
        }
        savedRevision = flushed.revision;
      }
      if (attachmentBusyRef.current > 0) {
        setNotice(messages.app.batchMoveAttachmentsBusy);
        return null;
      }
      return await api.previewMoveEntries({
        ...audit,
        moves: moves.map((move) => ({
          ...move,
          ...(selected?.path === move.sourcePath
            ? { baseRevision: savedRevision }
            : {}),
        })),
      });
    } finally {
      fileMutationBusyRef.current -= 1;
    }
  }

  async function performBatchMove(
    moves: BatchMovePreviewRequest["moves"],
    requestAudit: Pick<BatchMoveRequest, "actor" | "client" | "operationId">,
    preview: BatchMovePreviewResponse,
  ): Promise<boolean> {
    if (attachmentBusyRef.current > 0) {
      setNotice(messages.app.batchMoveAttachmentsBusy);
      return false;
    }
    fileMutationBusyRef.current += 1;
    try {
      const activeDocument = currentDocumentRef.current;
      const result = await trackFileAction(
        api.moveEntries({
          ...requestAudit,
          moves: preview.moves,
          confirmationId: preview.confirmationId,
        }),
      );
      publishUndo(result.operationId, {
        kind: "batch",
        operationId: result.operationId,
        moves: preview.moves,
        preview,
        queued: result.queued,
      });
      if (result.queued) setNotice(messages.app.moveQueued);
      setWorkspace((current) =>
        moves.reduce(
          (next, { sourcePath, destinationPath }) =>
            moveWorkspacePaths(next, sourcePath, destinationPath),
          current,
        ),
      );
      if (activeDocument) {
        const finalPath = moves.reduce(
          (path, { sourcePath, destinationPath }) =>
            isPathAtOrBelow(path, sourcePath)
              ? movePath(path, sourcePath, destinationPath)
              : path,
          activeDocument.path,
        );
        if (result.warnings.includes("replica_refresh_pending")) {
          setDocument((current) =>
            current?.sessionId === activeDocument.sessionId
              ? { ...current, path: finalPath }
              : current,
          );
          setNotice(messages.app.operationRefreshPending);
          return true;
        }
        try {
          const file = await api.readFile(finalPath);
          const refreshed = toOpenDocument(finalPath, file);
          adoptRefreshedDocument(activeDocument, refreshed);
        } catch {
          setError(messages.app.batchMoveRefreshFailed);
        }
      }
      return true;
    } finally {
      fileMutationBusyRef.current -= 1;
    }
  }

  function reportCopy(
    result: OperationResult & { queued?: boolean },
    undo: FileUndoTarget,
    done?: string,
  ) {
    if (result.queued) {
      if (!keepSettledFile(result.operationId))
        setNotice(messages.app.copyQueued);
      return;
    }
    publishUndo(result.operationId, undo);
    if (done) setNotice(done);
  }

  async function performDuplicate(
    sourcePath: string,
    destinationPath: string,
    requestAudit: Pick<
      DuplicateEntryRequest,
      "actor" | "client" | "operationId"
    >,
    done?: string,
  ): Promise<boolean> {
    const authoredAt = localTimestamp();
    if (attachmentBusyRef.current > 0) {
      setNotice(messages.app.copyAttachmentsBusy);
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
          setNotice(messages.app.copyPending);
          return false;
        }
        const flushed = await autosave.flush();
        if (flushed.status === "error" || flushed.status === "conflict") {
          setNotice(messages.app.copySaveFailed);
          return false;
        }
      }
      if (attachmentBusyRef.current > 0) {
        setNotice(messages.app.copyAttachmentsBusy);
        return false;
      }
      const result = await trackFileAction(
        api.duplicateEntry({
          ...requestAudit,
          sourcePath,
          destinationPath,
          authoredAt,
        }),
      );
      reportCopy(
        result,
        {
          kind: "file",
          operationId: result.operationId,
          action: messages.explorer.duplicate,
          path: result.path,
        },
        done,
      );
      return true;
    } finally {
      fileMutationBusyRef.current -= 1;
    }
  }

  async function performBatchDuplicate(
    items: BatchDuplicateRequest["items"],
    requestAudit: Pick<
      BatchDuplicateRequest,
      "actor" | "client" | "operationId"
    >,
    done?: string,
  ): Promise<boolean> {
    const authoredAt = localTimestamp();
    if (attachmentBusyRef.current > 0) {
      setNotice(messages.app.batchCopyAttachmentsBusy);
      return false;
    }
    fileMutationBusyRef.current += 1;
    try {
      const selectedPath = document?.path;
      const affectsDocument = Boolean(
        selectedPath &&
          items.some(({ sourcePath }) =>
            isPathAtOrBelow(selectedPath, sourcePath),
          ),
      );
      if (affectsDocument) {
        if (autosave.status === "error" || autosave.status === "conflict") {
          setNotice(messages.app.batchCopyPending);
          return false;
        }
        const flushed = await autosave.flush();
        if (flushed.status === "error" || flushed.status === "conflict") {
          setNotice(messages.app.batchCopySaveFailed);
          return false;
        }
      }
      if (attachmentBusyRef.current > 0) {
        setNotice(messages.app.batchCopyAttachmentsBusy);
        return false;
      }
      const result = await trackFileAction(
        api.duplicateEntries({
          ...requestAudit,
          items,
          authoredAt,
        }),
      );
      reportCopy(
        result,
        {
          kind: "file",
          operationId: result.operationId,
          action: messages.app.copyBatch,
          path: messages.explorer.selectedItems(items.length),
          paths: items.map((item) => item.destinationPath),
        },
        done,
      );
      return true;
    } finally {
      fileMutationBusyRef.current -= 1;
    }
  }

  async function pasteExplorerClipboard(parentPath: string): Promise<void> {
    const clipboard = explorerClipboard;
    if (!clipboard) return;
    const sources = clipboard.sourcePaths.map((sourcePath) => ({
      sourcePath,
      entry: tree.entries.find((entry) => entry.path === sourcePath),
    }));
    if (sources.some(({ entry }) => !entry)) {
      setError(messages.app.copySourceMissing);
      return;
    }
    if (
      sources.some(
        ({ entry }) =>
          entry?.type === "directory" &&
          (parentPath === entry.path ||
            parentPath.startsWith(`${entry.path}/`)),
      )
    ) {
      setError(messages.app.pasteIntoSelf);
      return;
    }

    const reservedPaths = new Set(copyReservationsRef.current);
    const candidateItems = clipboard.sourcePaths.map((sourcePath) => {
      const destinationPath =
        clipboard.kind === "copy"
          ? copyDestinationPath(
              sourcePath,
              parentPath,
              tree.entries,
              reservedPaths,
            )
          : inDirectory(parentPath, pathBasename(sourcePath));
      reservedPaths.add(destinationPath);
      return { sourcePath, destinationPath };
    });
    const items =
      clipboard.kind === "cut"
        ? candidateItems.filter(
            ({ sourcePath }) => pathParent(sourcePath) !== parentPath,
          )
        : candidateItems;
    if (items.length === 0) {
      setNotice(messages.app.pasteSamePath);
      return;
    }
    if (
      clipboard.kind === "cut" &&
      items.some(({ destinationPath }) =>
        tree.entries.some(
          (entry) =>
            entry.path.normalize("NFC").toLocaleLowerCase("en-US") ===
            destinationPath.normalize("NFC").toLocaleLowerCase("en-US"),
        ),
      )
    ) {
      setError(messages.app.pasteOccupied);
      return;
    }

    const requestAudit = { ...audit, operationId: operationId() };
    if (clipboard.kind === "copy") {
      for (const { destinationPath } of items) {
        copyReservationsRef.current.add(destinationPath);
      }
    }
    try {
      let completed: boolean;
      let heldOnDevice = false;
      const done = messages.app.pasted(
        clipboard.sourcePaths,
        parentPath,
        clipboard.kind === "copy" ? messages.explorer.copy : messages.app.move,
      );
      setNotice(
        clipboard.kind === "copy" ? messages.app.copying : messages.app.moving,
      );
      if (clipboard.kind === "copy") {
        completed =
          items.length === 1
            ? await performDuplicate(
                items[0]?.sourcePath ?? "",
                items[0]?.destinationPath ?? "",
                requestAudit,
                done,
              )
            : await performBatchDuplicate(items, requestAudit, done);
      } else {
        if (items.length === 1) {
          const [item] = items;
          if (!item) return;
          const preview = await prepareMovePreview(
            item.sourcePath,
            item.destinationPath,
          );
          if (!preview) return;
          if (preview.totalOccurrences > 0) {
            setNotice(null);
            showOperation({
              kind: "move",
              sourcePath: item.sourcePath,
              destinationPath: item.destinationPath,
            });
            setMovePreview(preview);
            return;
          }
          heldOnDevice = isOfflineMove(preview);
          completed = await performMove(
            item.sourcePath,
            item.destinationPath,
            requestAudit,
            preview,
          );
        } else {
          const preview = await prepareBatchMovePreview(items);
          if (!preview) return;
          if (preview.totalOccurrences > 0) {
            setNotice(null);
            showOperation({
              kind: "batch_move",
              sourcePaths: clipboard.sourcePaths,
              destinationParentPath: parentPath,
            });
            setBatchMovePreview(preview);
            return;
          }
          heldOnDevice = isOfflineMove(preview);
          completed = await performBatchMove(items, requestAudit, preview);
        }
      }
      if (!completed) {
        for (const { destinationPath } of items) {
          copyReservationsRef.current.delete(destinationPath);
        }
        return;
      }
      if (clipboard.kind === "cut") {
        setExplorerClipboard((current) =>
          current?.kind === "cut" &&
          JSON.stringify(current.sourcePaths) ===
            JSON.stringify(clipboard.sourcePaths)
            ? null
            : current,
        );
      }
      if (clipboard.kind === "cut" && !heldOnDevice) setNotice(done);
      try {
        await refreshTree(true);
      } catch {
        setError(messages.app.refreshExplorerFailed);
      }
    } catch (operationError) {
      if (clipboard.kind === "copy") {
        for (const { destinationPath } of items) {
          copyReservationsRef.current.delete(destinationPath);
        }
      }
      const operationCode =
        operationError &&
        typeof operationError === "object" &&
        "code" in operationError
          ? String(operationError.code)
          : undefined;
      if (
        operationCode === "batch_move_partial" ||
        operationCode === "batch_duplicate_partial"
      ) {
        const refreshed = await refreshAuthoritativeWorkspace();
        if (clipboard.kind === "cut") {
          setExplorerClipboard((current) =>
            current?.kind === "cut" &&
            JSON.stringify(current.sourcePaths) ===
              JSON.stringify(clipboard.sourcePaths)
              ? null
              : current,
          );
        }
        const partialDescription =
          operationCode === "batch_move_partial"
            ? messages.app.batchMovePartial
            : messages.app.batchCopyPartial;
        setError(
          refreshed
            ? messages.app.partialRefreshed(partialDescription)
            : messages.app.partialRefreshFailed(partialDescription),
        );
        return;
      }
      try {
        await refreshTree();
      } catch {
        // Keep the paste error as the actionable feedback.
      }
      setError(
        clipboard.kind === "copy" &&
          operationError instanceof Error &&
          (operationError.message === "offline_copy_unavailable" ||
            operationError.message === "offline_file_unavailable" ||
            operationError.message === "offline_parent_unavailable")
          ? messages.app.copyUnavailable
          : messages.app.pasteFailed,
      );
    } finally {
      setNotice((current) =>
        current === messages.app.copying || current === messages.app.moving
          ? null
          : current,
      );
    }
  }

  async function submitDirectMove(sourcePath: string, destinationPath: string) {
    setNotice(messages.app.moving);
    try {
      const preview = await prepareMovePreview(sourcePath, destinationPath);
      if (!preview) return;
      if (preview.totalOccurrences > 0) {
        setNotice(null);
        showOperation({ kind: "move", sourcePath, destinationPath });
        setMovePreview(preview);
        return;
      }
      const moved = await performMove(
        sourcePath,
        destinationPath,
        {
          ...audit,
          operationId: operationId(),
        },
        preview,
      );
      if (moved) {
        if (!isOfflineMove(preview))
          setNotice(messages.app.moved(sourcePath, destinationPath));
        await refreshTree();
      }
    } catch (operationError) {
      const operationCode =
        operationError &&
        typeof operationError === "object" &&
        "code" in operationError
          ? String(operationError.code)
          : undefined;
      const operationMessage =
        operationCode ??
        (operationError instanceof Error ? operationError.message : undefined);
      if (
        operationCode === "confirmation_expired" ||
        operationCode === "confirmation_invalid" ||
        operationCode === "confirmation_stale"
      ) {
        setMovePreview(null);
        setError(
          operationCode === "confirmation_expired"
            ? messages.app.moveExpired
            : messages.app.moveChanged,
        );
        return;
      }
      setError(
        operationError instanceof PendingMutationError
          ? messages.app.operationUnconfirmed
          : operationMessage === "move_blocked_by_unsynced_work"
            ? messages.app.moveLocalPending
            : operationMessage === "offline_move_unavailable"
              ? messages.app.moveUnavailable
              : operationMessage === "batch_move_partial"
                ? messages.app.batchMovePartialRefreshed
                : operationMessage === "batch_trash_partial"
                  ? messages.app.batchTrashPartialRefreshed
                  : messages.app.operationFailed,
      );
    } finally {
      setNotice((current) =>
        current === messages.app.moving ? null : current,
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
    if (!operation || operationSubmittingRef.current) return;
    operationSubmittingRef.current = true;
    setOperationSubmitting(true);
    setError(null);
    const requestAudit = { ...audit, operationId: operationId() };
    const authoredAt = localTimestamp();
    let destinationPath =
      operation.kind === "create_file" &&
      pathBasename(operationPath) &&
      !/[. ]$/.test(operationPath) &&
      !/\.(md|markdown|html|htm)$/i.test(operationPath)
        ? `${operationPath}.md`
        : operationPath;
    try {
      switch (operation.kind) {
        case "create_file":
          {
            const currentTree = await refreshTree(true).catch((error) => {
              if (
                error instanceof Error &&
                error.message === "offline_tree_unavailable"
              )
                return tree;
              throw error;
            });
            destinationPath = availableFilePath(
              destinationPath,
              new Set(
                currentTree.entries.map((entry) =>
                  entry.path.normalize("NFC").toLocaleLowerCase("en-US"),
                ),
              ),
            );
            const result = await trackFileAction(
              api.createFile({
                ...requestAudit,
                path: destinationPath,
                content: /\.(md|markdown)$/i.test(destinationPath)
                  ? applyManagedTimestamps("", authoredAt, "lf").content
                  : "",
                authoredAt,
              }),
            );
            destinationPath = result.path;
            publishUndo(
              result.operationId,
              result.queued
                ? {
                    kind: "pending-create",
                    operationId: result.operationId,
                    path: result.path,
                  }
                : {
                    kind: "file",
                    operationId: result.operationId,
                    action: messages.app.create,
                    path: result.path,
                  },
            );
          }
          break;
        case "create_directory": {
          const result = await trackFileAction(
            api.createDirectory({
              ...requestAudit,
              path: operationPath,
            }),
          );
          if (result.queued) {
            setNotice(messages.app.directoryCreatedOffline);
            publishUndo(result.operationId, null);
          } else
            publishUndo(result.operationId, {
              kind: "file",
              operationId: result.operationId,
              action: messages.app.create,
              path: result.path,
            });
          break;
        }
        case "move":
          {
            if (operation.sourcePath === operationPath) break;
            const preview =
              movePreview?.sourcePath === operation.sourcePath &&
              movePreview.destinationPath === operationPath
                ? movePreview
                : await prepareMovePreview(operation.sourcePath, operationPath);
            if (!preview) return;
            if (preview.totalOccurrences > 0 && movePreview !== preview) {
              setMovePreview(preview);
              return;
            }
            const moved = await performMove(
              operation.sourcePath,
              operationPath,
              requestAudit,
              preview,
            );
            if (!moved) return;
            if (
              explorerClipboard?.kind === "cut" &&
              explorerClipboard.sourcePaths.length === 1 &&
              explorerClipboard.sourcePaths[0] === operation.sourcePath
            ) {
              setExplorerClipboard(null);
            }
            if (!isOfflineMove(preview))
              setNotice(
                messages.app.moved(operation.sourcePath, operationPath),
              );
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
        case "batch_move":
          {
            const destinations = operation.sourcePaths
              .map((sourcePath) => ({
                sourcePath,
                destinationPath: inDirectory(
                  operationPath,
                  pathBasename(sourcePath),
                ),
              }))
              .filter(
                ({ sourcePath, destinationPath }) =>
                  sourcePath !== destinationPath,
              );
            const normalizedDestinations = new Set(
              destinations.map(({ destinationPath }) =>
                destinationPath.normalize("NFC").toLocaleLowerCase("en-US"),
              ),
            );
            if (normalizedDestinations.size !== destinations.length) {
              setError(messages.app.batchMoveNamesCollide);
              return;
            }
            const occupiedPaths = new Set(
              tree.entries.map(({ path }) =>
                path.normalize("NFC").toLocaleLowerCase("en-US"),
              ),
            );
            const occupiedDestination = destinations.find(
              ({ destinationPath }) =>
                occupiedPaths.has(
                  destinationPath.normalize("NFC").toLocaleLowerCase("en-US"),
                ),
            );
            if (occupiedDestination) {
              setError(
                messages.app.destinationOccupied(
                  occupiedDestination.destinationPath,
                ),
              );
              return;
            }
            if (destinations.length === 0) {
              setNotice(messages.app.alreadyMoved);
              break;
            }
            const previewMatches =
              batchMovePreview?.moves.length === destinations.length &&
              batchMovePreview.moves.every(
                (move, index) =>
                  move.sourcePath === destinations[index]?.sourcePath &&
                  move.destinationPath === destinations[index]?.destinationPath,
              );
            const preview = previewMatches
              ? batchMovePreview
              : await prepareBatchMovePreview(destinations);
            if (!preview) return;
            if (preview.totalOccurrences > 0 && !previewMatches) {
              setBatchMovePreview(preview);
              return;
            }
            if (attachmentBusyRef.current > 0) {
              setNotice(messages.app.batchMoveAttachmentsBusy);
              return;
            }
            if (!(await performBatchMove(destinations, requestAudit, preview)))
              return;
            if (!isOfflineMove(preview))
              setNotice(
                messages.app.movedItems(destinations.length, operationPath),
              );
            if (
              explorerClipboard?.kind === "cut" &&
              JSON.stringify(explorerClipboard.sourcePaths) ===
                JSON.stringify(operation.sourcePaths)
            ) {
              setExplorerClipboard(null);
            }
          }
          break;
        case "trash":
          {
            if (orphanTrashPathRef.current === operation.path) {
              setOrphanRefreshPath(operation.path);
              try {
                const stillOrphan = await revalidateOrphanCandidate(
                  operation.path,
                );
                if (stillOrphan === null) return;
                if (!stillOrphan) {
                  setNotice(messages.app.orphanReferenced);
                  closeOperation();
                  return;
                }
              } catch {
                setScanError(messages.app.orphanScanFailed);
                setError(messages.app.orphanScanFailed);
                return;
              } finally {
                setOrphanRefreshPath(null);
              }
            }
            if (attachmentBusyRef.current > 0) {
              setNotice(messages.app.trashAttachmentsBusy);
              return;
            }
            fileMutationBusyRef.current += 1;
            try {
              const selectedPath = document?.path;
              const affectsDocument = Boolean(
                selectedPath && isPathAtOrBelow(selectedPath, operation.path),
              );
              let savedRevision = document?.readOnly
                ? document.revision
                : autosave.revision;
              if (affectsDocument && !document?.readOnly) {
                if (
                  autosave.status === "error" ||
                  autosave.status === "conflict"
                ) {
                  setNotice(messages.app.trashPending);
                  return;
                }
                const flushed = await autosave.flush();
                if (
                  flushed.status === "error" ||
                  flushed.status === "conflict"
                ) {
                  setNotice(messages.app.trashSaveFailed);
                  return;
                }
                savedRevision = flushed.revision;
              }
              if (attachmentBusyRef.current > 0) {
                setNotice(messages.app.trashAttachmentsBusy);
                return;
              }
              const result = await trackFileAction(
                api.trashEntry({
                  ...requestAudit,
                  path: operation.path,
                  baseRevision:
                    selectedPath === operation.path ? savedRevision : undefined,
                }),
              );
              if (!keepSettledFile(result.operationId)) {
                publishUndo(result.operationId, {
                  kind: "file",
                  operationId: result.operationId,
                  action: messages.app.trashAction,
                  path: result.path,
                  queued: result.queued,
                });
                if (result.queued) setNotice(messages.app.trashQueued);
              }
              forgetTrashedPaths([operation.path]);
            } finally {
              fileMutationBusyRef.current -= 1;
            }
          }
          break;
        case "batch_trash":
          {
            if (attachmentBusyRef.current > 0) {
              setNotice(messages.app.batchTrashAttachmentsBusy);
              return;
            }
            fileMutationBusyRef.current += 1;
            try {
              const selectedPath = document?.path;
              const affectsDocument = Boolean(
                selectedPath &&
                  operation.paths.some((path) =>
                    isPathAtOrBelow(selectedPath, path),
                  ),
              );
              let savedRevision = document?.readOnly
                ? document.revision
                : autosave.revision;
              if (affectsDocument && !document?.readOnly) {
                if (
                  autosave.status === "error" ||
                  autosave.status === "conflict"
                ) {
                  setNotice(messages.app.batchTrashPending);
                  return;
                }
                const flushed = await autosave.flush();
                if (
                  flushed.status === "error" ||
                  flushed.status === "conflict"
                ) {
                  setNotice(messages.app.batchTrashSaveFailed);
                  return;
                }
                savedRevision = flushed.revision;
              }
              if (attachmentBusyRef.current > 0) {
                setNotice(messages.app.batchTrashAttachmentsBusy);
                return;
              }
              const result = await trackFileAction(
                api.trashEntries({
                  ...requestAudit,
                  items: operation.paths.map((path) => ({
                    path,
                    baseRevision:
                      selectedPath === path ? savedRevision : undefined,
                  })),
                }),
              );
              if (!keepSettledFile(result.operationId)) {
                publishUndo(result.operationId, {
                  kind: "file",
                  operationId: result.operationId,
                  action: messages.app.trashBatch,
                  path: messages.common.list(operation.paths),
                  paths: operation.paths,
                  queued: result.queued,
                });
                setNotice(
                  result.queued
                    ? messages.app.trashItemsQueued(operation.paths.length)
                    : messages.app.trashedItems(operation.paths.length),
                );
              }
              forgetTrashedPaths(operation.paths);
            } finally {
              fileMutationBusyRef.current -= 1;
            }
          }
          break;
        case "copy_path":
        case "copy_internal_link":
        case "download":
        case "batch_download":
        case "upload":
        case "cut":
        case "copy":
        case "paste":
          return;
      }
      closeOperation();
      await refreshTree(true);
      if (
        operation.kind === "create_file" &&
        (await openFile(destinationPath))
      ) {
        setDocumentViewMode("source");
      }
    } catch (operationError) {
      const operationCode =
        operationError &&
        typeof operationError === "object" &&
        "code" in operationError
          ? String(operationError.code)
          : undefined;
      const operationMessage =
        operationCode ??
        (operationError instanceof Error ? operationError.message : undefined);
      if (
        operationMessage === "invalid_vault_path" ||
        operationMessage === "destination_exists"
      ) {
        const portablePath = destinationPath
          .split("/")
          .map(safeAttachmentName)
          .join("/");
        const suggestion =
          operation.kind === "create_file"
            ? availableFilePath(
                portablePath,
                new Set(
                  tree.entries.map((entry) =>
                    entry.path.normalize("NFC").toLocaleLowerCase("en-US"),
                  ),
                ),
              )
            : copyDestinationPath(
                portablePath,
                pathParent(portablePath),
                tree.entries,
              );
        setError(
          operationMessage === "destination_exists"
            ? messages.app.occupiedPathSuggestion(suggestion)
            : messages.app.invalidPathSuggestion(suggestion),
        );
        return;
      }
      if (
        (operation.kind === "move" || operation.kind === "batch_move") &&
        (operationCode === "confirmation_expired" ||
          operationCode === "confirmation_invalid" ||
          operationCode === "confirmation_stale")
      ) {
        setMovePreview(null);
        setBatchMovePreview(null);
        setError(
          operationCode === "confirmation_expired"
            ? messages.app.moveExpired
            : messages.app.moveChanged,
        );
        return;
      }
      if (operationMessage === "trash_already_removed") {
        if (operation.kind === "batch_trash")
          forgetTrashedPaths(operation.paths);
        else if (operation.kind === "trash")
          forgetTrashedPaths([operation.path]);
        closeOperation();
        await refreshTree(true);
        setNotice(messages.app.trashAlreadyRemoved);
        return;
      }
      if (
        operationMessage === "batch_move_partial" ||
        operationMessage === "batch_trash_partial"
      ) {
        const refreshed = await refreshAuthoritativeWorkspace();
        closeOperation();
        const partialDescription =
          operationMessage === "batch_move_partial"
            ? messages.app.batchMovePartial
            : messages.app.batchTrashPartial;
        setError(
          refreshed
            ? messages.app.partialRefreshed(partialDescription)
            : messages.app.partialRefreshFailed(partialDescription),
        );
        return;
      }
      if (operationError instanceof PendingMutationError) {
        unconfirmedOperationRef.current = operationError.operationId;
        if (operation.kind === "trash" || operation.kind === "batch_trash")
          setUnconfirmedTrash((ids) => [...ids, operationError.operationId]);
      }
      setError(
        operationError instanceof PendingMutationError
          ? messages.app.operationUnconfirmed
          : operationMessage === "move_blocked_by_unsynced_work"
            ? messages.app.moveLocalPending
            : operationMessage === "offline_move_unavailable"
              ? messages.app.moveUnavailable
              : operationMessage === "trash_blocked_by_unsynced_work"
                ? messages.app.trashUnsynced
                : operationMessage === "offline_trash_unavailable"
                  ? messages.app.trashRequiresCache
                  : operation.kind === "duplicate" &&
                      (operationMessage === "offline_copy_unavailable" ||
                        operationMessage === "offline_file_unavailable" ||
                        operationMessage === "offline_parent_unavailable")
                    ? messages.app.copyUnavailable
                    : messages.app.operationFailed,
      );
    } finally {
      operationSubmittingRef.current = false;
      setOperationSubmitting(false);
    }
  };

  const adoptRecoveredDocument = (recovered: RecoveredStaleDocument) => {
    effectiveSavePathRef.current = recovered.path;
    draftRevisionRef.current = 0;
    const nextDocument = {
      path: recovered.path,
      sessionId: operationId(),
      editorId: operationId(),
      value: recovered.content,
      frontmatterSource: recovered.frontmatterSource,
      revision: recovered.revision,
      readOnly: false,
    };
    currentDocumentRef.current = nextDocument;
    setDocument(nextDocument);
    setWorkspace((current) => openWorkspacePath(current, recovered.path));
    setDocumentViewMode(
      sourceLanguageForPath(nextDocument.path) === "html"
        ? layoutState.htmlViewMode
        : sourceLanguageForPath(nextDocument.path) === "markdown"
          ? layoutState.markdownViewMode
          : initialDocumentViewMode(nextDocument.path),
    );
    setNotice(messages.app.recovered(recovered.path));
  };

  const recoverStaleMutation = async (
    claimId: string,
    kind: "draft" | "pending",
    mode: "reapply" | "copy",
    destinationPath: string,
  ) => {
    if (!sync?.recoverStaleMutation || !destinationPath.trim()) return;
    if (
      protectionAvailable &&
      mode === "reapply" &&
      destinationPath.trim() !== currentDocumentRef.current?.path
    ) {
      setRecoveryError(messages.app.recoveryOpen);
      return;
    }
    if (currentDocumentRef.current && !canEditDocumentRef.current()) {
      setRecoveryError(messages.app.recoveryOwnership);
      return;
    }
    const recoveryIdentity = staleRecoveryIdentity(claimId, kind);
    const generation = documentGenerationRef.current + 1;
    documentGenerationRef.current = generation;
    selectionRequestRef.current += 1;
    fileOpenControllerRef.current?.abort();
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
      if ("content" in recovered) adoptRecoveredDocument(recovered);
      else setNotice(messages.app.recovered(recovered.path));
      await refreshTree(true);
    } catch (error) {
      if (
        generation === documentGenerationRef.current &&
        isSameDocumentIdentity(currentDocumentRef.current, identity)
      ) {
        setRecoveryError(
          error instanceof PendingMutationError
            ? messages.app.recoveryUnconfirmed
            : messages.app.recoveryFailed,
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

  const restoreDeletedConflict = async () => {
    const current = currentDocumentRef.current;
    if (
      !current ||
      !syncConflict ||
      !sync?.restoreDeletedConflict ||
      !canEditDocumentRef.current() ||
      fileMutationBusyRef.current > 0 ||
      !deletedRecoveryPath.trim()
    )
      return;
    if (deletedRecoveryTaskRef.current) {
      void sync
        .synchronize?.()
        .then(() => {
          if (!deletedRecoveryTaskRef.current) void restoreDeletedConflict();
        })
        .catch(() => undefined);
      return;
    }
    fileMutationBusyRef.current += 1;
    setDeletedRecoveryBusy(true);
    setConflictError(null);
    const generation = ++documentGenerationRef.current;
    const identity = documentIdentity(current);
    const running = (async () => {
      try {
        const recovered = await sync.restoreDeletedConflict?.(
          syncConflict.operationId,
          deletedRecoveryPath.trim(),
          current.value,
        );
        if (!recovered) return;
        if (
          generation === documentGenerationRef.current &&
          isSameDocumentIdentity(currentDocumentRef.current, identity) &&
          canEditDocumentRef.current()
        ) {
          setConflictError(null);
          if (recovered.path !== current.path)
            setWorkspace((workspace) =>
              closeWorkspacePath(workspace, current.path),
            );
          adoptRecoveredDocument(recovered);
          setConflictPanelClosed(true);
        }
        await refreshTree(true);
      } catch (error) {
        if (
          generation === documentGenerationRef.current &&
          isSameDocumentIdentity(currentDocumentRef.current, identity)
        )
          setConflictError(
            error instanceof NetworkError
              ? messages.app.recoveryUnconfirmed
              : error instanceof Error && error.message === "destination_exists"
                ? messages.app.deletedRecoveryOccupied
                : messages.app.deletedRecoveryFailed,
          );
      }
    })();
    deletedRecoveryTaskRef.current = running;
    void running.finally(() => {
      if (deletedRecoveryTaskRef.current === running)
        deletedRecoveryTaskRef.current = null;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const completed = await Promise.race([
        running.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 500);
        }),
      ]);
      if (
        !completed &&
        generation === documentGenerationRef.current &&
        isSameDocumentIdentity(currentDocumentRef.current, identity)
      )
        setConflictError(messages.app.recoveryUnconfirmed);
    } finally {
      clearTimeout(timer);
      fileMutationBusyRef.current -= 1;
      setDeletedRecoveryBusy(false);
    }
  };

  const discardDeletedConflict = async () => {
    const current = currentDocumentRef.current;
    if (
      !current ||
      !syncConflict ||
      !sync?.discardDeletedConflict ||
      !canEditDocumentRef.current() ||
      fileMutationBusyRef.current > 0
    )
      return;
    if (!globalThis.confirm(messages.app.recoveryDiscardConfirm)) return;
    fileMutationBusyRef.current += 1;
    setDeletedRecoveryBusy(true);
    setConflictError(null);
    const generation = ++documentGenerationRef.current;
    const identity = documentIdentity(current);
    try {
      await autosave.waitForSave();
      const path = await sync.discardDeletedConflict(syncConflict.operationId);
      if (
        generation === documentGenerationRef.current &&
        isSameDocumentIdentity(currentDocumentRef.current, identity)
      ) {
        const nextWorkspace = closeWorkspacePath(workspaceRef.current, path);
        currentDocumentRef.current = null;
        setDocument(null);
        setWorkspace(nextWorkspace);
        setPendingWorkspaceOpenPath(nextWorkspace.activePath);
        setNotice(messages.app.deletedEditsDiscarded);
      }
      await refreshTree();
    } catch {
      if (
        generation === documentGenerationRef.current &&
        isSameDocumentIdentity(currentDocumentRef.current, identity)
      )
        setConflictError(messages.app.deletedDiscardFailed);
    } finally {
      fileMutationBusyRef.current -= 1;
      setDeletedRecoveryBusy(false);
    }
  };

  const discardStaleMutation = async (
    claimId: string,
    kind: "draft" | "pending",
  ) => {
    if (!sync?.discardStaleMutation) return;
    if (!globalThis.confirm(messages.app.recoveryDiscardConfirm)) {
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
      setNotice(messages.app.recoveryDiscarded);
    } catch {
      setRecoveryError(messages.app.recoveryDiscardFailed);
    } finally {
      setRecoveryBusy((current) => {
        if (!current[recoveryIdentity]) return current;
        const next = { ...current };
        delete next[recoveryIdentity];
        return next;
      });
    }
  };

  const documentLanguage = document
    ? sourceLanguageForPath(document.path)
    : "plain";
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

  useLayoutEffect(() => {
    setSourceNavigation((current) =>
      current?.sessionId === document?.sessionId ? current : null,
    );
    programmaticPreviewScrollRef.current = null;
    programmaticSourceOffsetRef.current = null;
  }, [document?.sessionId]);

  useEffect(() => {
    if (!pendingTocNavigation) return;
    if (
      pendingTocNavigation.sessionId !== document?.sessionId ||
      (documentLanguage !== "markdown" && documentLanguage !== "html")
    ) {
      setPendingTocNavigation(null);
      return;
    }
    if (documentLanguage === "html") return;
    if (effectiveDocumentViewMode === "source") return;
    const target = [
      ...(markdownPreviewRef.current?.querySelectorAll("[id]") ?? []),
    ].find(
      (element) =>
        element.id === pendingTocNavigation.id &&
        !element.closest(".obsidian-embed"),
    );
    target?.scrollIntoView({ block: "start" });
    setPendingTocNavigation(null);
  }, [
    document?.sessionId,
    documentLanguage,
    effectiveDocumentViewMode,
    pendingTocNavigation,
  ]);

  const navigateToc = (id: string) => {
    if (!document) return;
    if (safePreviewAvailable && effectiveDocumentViewMode === "source") {
      setDocumentViewMode("safe");
      if (documentLanguage === "markdown" || documentLanguage === "html") {
        setLayoutState((current) =>
          setLayoutViewMode(current, documentLanguage, "safe"),
        );
      }
    }
    if (documentLanguage === "markdown") {
      setPendingTocNavigation({ id, sessionId: document.sessionId });
    }
    setActiveHeading({ id, sessionId: document.sessionId });
    setTocOpen(false);
  };
  const chooseDocumentViewMode = useCallback(
    (mode: DocumentViewMode) => {
      setDocumentViewMode(mode);
      if (documentLanguage === "markdown" || documentLanguage === "html") {
        setLayoutState((current) =>
          setLayoutViewMode(current, documentLanguage, mode),
        );
      }
    },
    [documentLanguage],
  );
  const readPreviewText = useCallback(
    async (path: string) => {
      const file = await api.readFile(path);
      if (file.kind !== "text" || file.content === undefined)
        throw new Error("preview_dependency_unavailable");
      return file.content;
    },
    [api],
  );
  const openPreviewLink = (path: string, headingId?: string) => {
    void openFile(path).then((opened) => {
      if (!opened) return;
      const latest = currentDocumentRef.current;
      if (!latest || latest.path !== path) return;
      const language = sourceLanguageForPath(path);
      if (language === "html" || (language === "markdown" && headingId)) {
        setDocumentViewMode("safe");
        setLayoutState((current) =>
          setLayoutViewMode(current, language, "safe"),
        );
        if (headingId)
          setPendingTocNavigation({
            id: headingId,
            sessionId: latest.sessionId,
          });
      }
    });
  };
  const navigateSource = (offset: number, focus: boolean) => {
    if (!document || documentLanguage !== "markdown") return;
    const boundedOffset = Math.min(document.value.length, Math.max(0, offset));
    if (!focus) {
      programmaticSourceOffsetRef.current = {
        offset:
          document.value.lastIndexOf("\n", Math.max(0, boundedOffset - 1)) + 1,
        expiresAt: Date.now() + 500,
      };
    }
    sourceNavigationSequenceRef.current += 1;
    setSourceNavigation({
      focus,
      offset: boundedOffset,
      requestId: sourceNavigationSequenceRef.current,
      sessionId: document.sessionId,
    });
    if (focus && effectiveDocumentViewMode === "safe") {
      chooseDocumentViewMode("source");
    }
  };
  const uploadExplorerFiles = useCallback(
    async (files: File[], parentPath: string): Promise<void> => {
      setError(null);
      setNotice(null);
      const upload = api.uploadFiles;
      if (!upload) {
        setError(messages.app.uploadUnavailable);
        return;
      }
      if (fileMutationBusyRef.current > 0) {
        setNotice(messages.app.uploadBusy);
        return;
      }
      attachmentBusyRef.current += 1;
      setNotice(messages.app.uploading);
      try {
        const portableFiles = files.map((file) => {
          const name = safeAttachmentName(file.name);
          return name === file.name
            ? file
            : new File([file], name, {
                type: file.type,
                lastModified: file.lastModified,
              });
        });
        let result: OperationResult & { queued?: boolean };
        try {
          result = await trackFileAction(
            upload({
              ...audit,
              operationId: operationId(),
              parentPath,
              files: portableFiles,
            }),
          );
        } catch (operationError) {
          const operationCode =
            operationError &&
            typeof operationError === "object" &&
            "code" in operationError
              ? String(operationError.code)
              : undefined;
          if (operationCode === "batch_upload_partial") {
            try {
              await refreshTree();
              setError(messages.app.uploadPartialRefreshed);
            } catch {
              setError(messages.app.uploadPartialRefreshFailed);
            }
            return;
          }
          setError(messages.app.uploadFailed);
          return;
        }
        if (result.queued && !keepSettledFile(result.operationId))
          setNotice(messages.app.uploadsQueued(portableFiles.length));
        try {
          await refreshTree(true);
        } catch {
          setError(messages.app.refreshExplorerFailed);
        }
        if (result.queued) return;
        publishUndo(
          result.operationId,
          result.warnings.includes("asset_reused")
            ? null
            : {
                kind: "file",
                operationId: result.operationId,
                action: messages.app.upload,
                path: messages.app.uploadTarget(
                  parentPath,
                  portableFiles.length,
                ),
                paths: result.uploadedEntries?.map((entry) => entry.path),
              },
        );
        setNotice(messages.app.uploadedFiles(parentPath, portableFiles.length));
      } finally {
        attachmentBusyRef.current -= 1;
        setNotice((current) =>
          current === messages.app.uploading ? null : current,
        );
      }
    },
    [
      api.uploadFiles,
      refreshTree,
      trackFileAction,
      publishUndo,
      keepSettledFile,
    ],
  );
  const documentContentUrl = document ? contentUrl(document.path) : "";
  const workspacePaths = workspace.tabs.map((tab) => tab.path);
  const recentClosedPaths = workspace.recentPaths.filter(
    (path) => !workspacePaths.includes(path),
  );
  const activeWorkspaceTab = workspace.tabs.find(
    ({ path }) => path === document?.path,
  );
  useLayoutEffect(() => {
    const preview = markdownPreviewRef.current;
    if (!preview || !activeWorkspaceTab || !document?.sessionId) return;
    if (previewRestoredSessionRef.current === document.sessionId) return;
    previewRestoredSessionRef.current = document.sessionId;
    programmaticPreviewScrollRef.current = {
      sessionId: document.sessionId,
      expiresAt: Date.now() + 500,
    };
    if (
      Math.abs(preview.scrollTop - activeWorkspaceTab.previewScrollTop) >= 1
    ) {
      preview.scrollTop = activeWorkspaceTab.previewScrollTop;
    }
  }, [activeWorkspaceTab, document?.sessionId]);
  const uploadAttachments = useCallback(
    async (
      files: File[],
      shared?: SharedAttachmentContext,
    ): Promise<string> => {
      const current = currentDocumentRef.current;
      if (shared && current?.sessionId !== shared.target)
        throw new Error("attachment_document_changed");
      if (
        !current ||
        current.readOnly ||
        !canEditDocumentRef.current() ||
        !api.uploadFile ||
        fileMutationBusyRef.current > 0
      ) {
        throw new Error("attachment_unavailable");
      }
      attachmentBusyRef.current += 1;
      setNotice(messages.app.uploading);
      let holdsBusy = true;
      const releaseBusy = () => {
        if (holdsBusy) {
          holdsBusy = false;
          attachmentBusyRef.current -= 1;
        }
      };
      try {
        const batch = api.attachmentBatch?.();
        const directory = (async () => {
          if (shared?.request)
            return shared.request.path.split("/").slice(0, -1).join("/");
          const { assetDirectory } = api.getSettings
            ? await api.getSettings()
            : { assetDirectory: "_assets" };
          await ensureAssetDirectory(assetDirectory, batch?.createDirectory);
          return assetDirectory;
        })();
        const upload = api.uploadFile;
        const [, started] = await Promise.all([
          directory,
          Promise.all(
            files.map(async (file) => {
              try {
                const { path: savedPath, ...params } = shared?.request ?? {
                  ...audit,
                  operationId: operationId(),
                  path: undefined,
                };
                const request = {
                  ...params,
                  content: file,
                  attachment: true as const,
                };
                const destination = async () => {
                  const path =
                    savedPath ??
                    `${await directory}/${safeAttachmentName(file.name)}`;
                  await shared?.rememberRequest({ ...params, path });
                  return path;
                };
                const result = batch
                  ? await batch.upload(request, destination)
                  : await upload({ ...request, path: await destination() });
                return { file, result };
              } catch (error) {
                if (shared) throw error;
                return { file, result: null };
              }
            }),
          ),
        ]);
        if (started.some(({ result }) => result?.canonicalPending)) {
          releaseBusy();
          shared?.onPending();
          setNotice(messages.app.attachmentsPending);
        }
        const completed = await Promise.all(
          started.map(async ({ file, result }) => {
            if (!result) return null;
            try {
              if (result.canonicalPending && !result.completion)
                throw new Error("upload_confirmation_unavailable");
              const canonical = result.canonicalPending
                ? await result.completion
                : result;
              if (!canonical?.path)
                throw new Error("upload_confirmation_unavailable");
              return { name: file.name, type: file.type, path: canonical.path };
            } catch (error) {
              if (shared) throw error;
              return null;
            }
          }),
        );
        const uploaded = completed.flatMap((result) =>
          result ? [result] : [],
        );
        const failed = files.length - uploaded.length;
        if (uploaded.length === 0) throw new Error("attachment_upload_failed");
        let refreshFailed = false;
        try {
          await refreshTree(true);
        } catch {
          refreshFailed = true;
          setError(messages.app.refreshExplorerFailed);
        }
        if (failed > 0) {
          setError(messages.app.attachmentsFailed(failed));
        } else if (!refreshFailed) {
          setError(null);
        }
        const latest = currentDocumentRef.current;
        if (
          !latest ||
          latest.sessionId !== current.sessionId ||
          !canEditDocumentRef.current()
        ) {
          setNotice(messages.app.attachmentsReady);
          throw new Error("attachment_document_changed");
        }
        setNotice(messages.app.attached(uploaded.length));
        const attachmentLanguage = sourceLanguageForPath(latest.path);
        return attachmentMarkup(
          latest.path,
          attachmentLanguage === "markdown" || attachmentLanguage === "html"
            ? attachmentLanguage
            : "plain",
          uploaded,
        );
      } finally {
        releaseBusy();
        setNotice((current) =>
          current === messages.app.uploading ? null : current,
        );
      }
    },
    [api, ensureAssetDirectory, refreshTree],
  );
  const closeOpenTabs = useCallback(
    async (paths: string[]) => {
      if (
        closingTabsRef.current ||
        fileLoading ||
        deletedRecoveryBusy ||
        attachmentBusyRef.current > 0
      ) {
        setNotice(messages.app.closePending);
        return;
      }
      const removeTabs = (current: typeof workspace) =>
        paths.reduce(closeWorkspacePath, current);
      const nextWorkspace = removeTabs(workspaceRef.current);
      if (nextWorkspace.tabs.length === workspaceRef.current.tabs.length)
        return;
      const current = currentDocumentRef.current;
      if (
        !current ||
        nextWorkspace.tabs.some((tab) => tab.path === current.path)
      ) {
        setWorkspace(removeTabs);
        return;
      }
      closingTabsRef.current = true;
      setClosingTabs(true);
      try {
        if (nextWorkspace.activePath) {
          if (await openFile(nextWorkspace.activePath))
            setWorkspace(removeTabs);
          return;
        }
        if (autosave.status === "error" || autosave.status === "conflict") {
          setNotice(messages.app.closePending);
          return;
        }
        const request = selectionRequestRef.current;
        let flushed: Awaited<ReturnType<typeof autosave.flush>>;
        try {
          await sync?.flushDrafts();
          flushed = await autosave.flush();
        } catch {
          setNotice(messages.app.closeSaveFailed);
          return;
        }
        if (
          request !== selectionRequestRef.current ||
          currentDocumentRef.current?.sessionId !== current.sessionId
        )
          return;
        if (flushed.status === "error" || flushed.status === "conflict") {
          setNotice(messages.app.closeSaveFailed);
          return;
        }
        if (
          removeTabs(workspaceRef.current).tabs.some(
            (tab) => tab.path === current.path,
          )
        )
          return;
        documentGenerationRef.current += 1;
        selectionRequestRef.current += 1;
        currentDocumentRef.current = null;
        setDocument(null);
        setWorkspace(removeTabs);
      } finally {
        closingTabsRef.current = false;
        setClosingTabs(false);
      }
    },
    [autosave, deletedRecoveryBusy, fileLoading, openFile, sync],
  );
  const closeOpenTab = useCallback(
    async (path: string) => {
      if (
        workspaceRef.current.tabs.some((tab) => tab.path === path && tab.pinned)
      ) {
        setNotice(messages.app.unpinBeforeClose);
        return;
      }
      await closeOpenTabs([path]);
    },
    [closeOpenTabs],
  );
  const getTabCommands = (path: string): WorkspaceCommand[] => {
    const index = workspace.tabs.findIndex((tab) => tab.path === path);
    const tab = workspace.tabs[index];
    const groups = [
      {
        id: "close-tab",
        label: messages.common.close,
        searchText: "close tab file",
        matches: (candidate: string, _index: number) => candidate === path,
      },
      {
        id: "close-other-tabs",
        label: messages.app.closeOtherTabs,
        searchText: "close other tabs",
        matches: (candidate: string, _index: number) => candidate !== path,
      },
      {
        id: "close-right-tabs",
        label: messages.app.closeRightTabs,
        searchText: "close right tabs",
        matches: (_candidate: string, candidateIndex: number) =>
          candidateIndex > index,
      },
      {
        id: "close-left-tabs",
        label: messages.app.closeLeftTabs,
        searchText: "close left tabs",
        matches: (_candidate: string, candidateIndex: number) =>
          candidateIndex < index,
      },
      {
        id: "close-all-tabs",
        label: messages.app.closeAllTabs,
        searchText: "close all tabs",
        matches: (_candidate: string, _index: number) => true,
      },
    ];
    return [
      ...groups.map(({ matches, ...command }) => {
        const paths = workspace.tabs
          .filter(
            (candidate, index) =>
              !candidate.pinned && matches(candidate.path, index),
          )
          .map((candidate) => candidate.path);
        return {
          ...command,
          detail: path,
          disabled: !tab || closingTabs || fileLoading || paths.length === 0,
          run: () => {
            void closeOpenTabs(paths);
          },
        };
      }),
      {
        id: "toggle-pin",
        label: tab?.pinned ? messages.app.unpin : messages.app.pin,
        detail: path,
        searchText: tab?.pinned ? "unpin tab" : "pin tab",
        disabled: !tab || closingTabs || fileLoading,
        run: () => setWorkspace((current) => toggleWorkspacePin(current, path)),
      },
    ];
  };
  const tabCommands = getTabCommands(
    document?.path ?? workspace.activePath ?? "",
  ).map((command) => ({
    ...command,
    label:
      command.id === "close-tab"
        ? messages.app.closeTab
        : command.id === "toggle-pin"
          ? activeWorkspaceTab?.pinned
            ? messages.app.unpinTab
            : messages.app.pinTab
          : command.label,
    detail: command.id === "close-tab" ? "Alt+Shift+W" : command.detail,
  }));
  const openTabMenu = (
    path: string,
    trigger: HTMLElement,
    x: number,
    y: number,
  ) => {
    tabMenuTriggerRef.current = trigger;
    setTabMenu({ path, position: { x, y } });
  };
  const closeTabMenu = useCallback((restoreFocus = false) => {
    setTabMenu(null);
    if (restoreFocus)
      requestAnimationFrame(() => {
        const trigger = tabMenuTriggerRef.current;
        if (trigger?.isConnected) trigger.focus();
        else tabMenuButtonRef.current?.focus();
      });
  }, []);
  const openSwitcher = useCallback((mode: SwitcherMode) => {
    switcherTriggerRef.current =
      globalThis.document.activeElement instanceof HTMLElement
        ? globalThis.document.activeElement
        : null;
    setSwitcherMode(mode);
  }, []);
  const closeSwitcher = useCallback((restoreFocus = true) => {
    const returnFocus = switcherTriggerRef.current;
    switcherTriggerRef.current = null;
    setSwitcherMode(null);
    if (restoreFocus) {
      queueMicrotask(() => {
        if (returnFocus?.isConnected) returnFocus.focus();
      });
    }
  }, []);
  const openShortcutHelp = useCallback((returnFocus?: HTMLElement | null) => {
    shortcutHelpTriggerRef.current =
      returnFocus === undefined
        ? globalThis.document.activeElement instanceof HTMLElement
          ? globalThis.document.activeElement
          : null
        : returnFocus;
    setShortcutHelpOpen(true);
  }, []);
  const closeShortcutHelp = useCallback(() => {
    const returnFocus = shortcutHelpTriggerRef.current;
    shortcutHelpTriggerRef.current = null;
    setShortcutHelpOpen(false);
    queueMicrotask(() => {
      if (returnFocus?.isConnected) returnFocus.focus();
    });
  }, []);
  const toggleSourcePreview = useCallback(() => {
    if (!safePreviewAvailable) return;
    chooseDocumentViewMode(
      effectiveDocumentViewMode === "safe" ? "source" : "safe",
    );
  }, [chooseDocumentViewMode, effectiveDocumentViewMode, safePreviewAvailable]);
  const newNote = useCallback(
    (returnFocus?: HTMLElement | null) => {
      showOperation(
        {
          kind: "create_file",
          parentPath: document ? pathParent(document.path) : "",
        },
        returnFocus,
      );
    },
    [document, showOperation],
  );
  const quickOpenItems: SwitcherItem[] = useMemo(
    () =>
      tree.entries
        .filter(
          (entry) =>
            entry.type !== "directory" &&
            (quickOpenIncludeAssets ||
              !assetDirectories.some((directory) =>
                entry.path.startsWith(`${directory}/`),
              )),
        )
        .map((entry) => ({
          id: `open:${entry.path}`,
          label: pathBasename(entry.path),
          detail: entry.path,
          searchText: entry.path,
        })),
    [tree.entries, assetDirectories, quickOpenIncludeAssets],
  );
  const synchronizeVault = async () => {
    if (!sync) return;
    setSyncDetailsOpen(true);
    if (manualSyncBusy || !sync.synchronize) return;
    setManualSyncBusy(true);
    setManualSyncError(null);
    try {
      const saved = await flushDocument();
      const selected = currentDocumentRef.current;
      const identity = documentIdentity(selected);
      const generation = documentGenerationRef.current;
      // The explicit command rereads every file, beyond what size and
      // modification time reveal.
      await sync.synchronize?.({ full: true });
      await refreshTree();
      if (
        identity &&
        saved.status !== "error" &&
        saved.status !== "conflict" &&
        generation === documentGenerationRef.current &&
        isSameDocumentIdentity(currentDocumentRef.current, identity)
      ) {
        const file = await (api.readEditingFile ?? api.readFile)(identity.path);
        if (
          generation === documentGenerationRef.current &&
          isSameDocumentIdentity(currentDocumentRef.current, identity)
        ) {
          const next = toOpenDocument(identity.path, file, selected?.editorId);
          currentDocumentRef.current = next;
          setDocument(next);
        }
      }
    } catch {
      setManualSyncError(messages.sync.failed);
    } finally {
      setManualSyncBusy(false);
    }
  };
  const focusRegion = (selector: string) => {
    requestAnimationFrame(() => {
      const target = globalThis.document.querySelector<HTMLElement>(selector);
      if (!target) return;
      const details = target.closest("details");
      if (details) details.open = true;
      target.scrollIntoView?.({ block: "nearest" });
      if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
      target.focus();
    });
  };
  const showExplorer = (view: "files" | "trash") => {
    setExplorerView(view);
    setLayoutState((current) => ({ ...current, explorerCollapsed: false }));
    if (compactViewport) {
      setExplorerOpen(true);
      setTocOpen(false);
    }
  };
  const showRightPane = (view: RightPaneView) => {
    setRightPaneView(view);
    setLayoutState((current) => ({ ...current, tocCollapsed: false }));
    if (compactViewport) {
      setTocOpen(true);
      setExplorerOpen(false);
    }
    focusRegion(`#right-pane-tab-${view}`);
  };
  const appHeaderRef = useRef<HTMLElement>(null);
  const openMobilePanel = useEffectEvent((side: "left" | "right") => {
    if (side === "left") showExplorer(explorerView);
    else showRightPane(rightPaneView);
  });
  useEffect(() => {
    const header = appHeaderRef.current;
    if (!compactViewport || !header) return;
    let start: { x: number; y: number } | null = null;
    const touchStart = (event: TouchEvent) => {
      start = null;
      if (event.touches.length !== 1) return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          "input, textarea, select, dialog, [role='dialog'], .operation-notice-content",
        )
      )
        return;
      const touch = event.touches[0];
      const width = window.innerWidth;
      if (touch.clientX <= 32 || touch.clientX >= width - 32) return;
      start = {
        x: touch.clientX,
        y: touch.clientY,
      };
    };
    const touchMove = (event: TouchEvent) => {
      if (!start) return;
      if (event.touches.length !== 1) {
        start = null;
        return;
      }
      const touch = event.touches[0];
      const dx = touch.clientX - start.x;
      const dy = Math.abs(touch.clientY - start.y);
      if (dy > 10 && dy >= Math.abs(dx)) {
        start = null;
        return;
      }
      if (Math.abs(dx) < 10 || Math.abs(dx) < dy * 1.5) return;
      event.preventDefault();
      if (Math.abs(dx) < 48) return;
      openMobilePanel(dx > 0 ? "left" : "right");
      start = null;
    };
    const touchEnd = () => {
      start = null;
    };
    header.addEventListener("touchstart", touchStart, {
      capture: true,
      passive: true,
    });
    header.addEventListener("touchmove", touchMove, {
      capture: true,
      passive: false,
    });
    header.addEventListener("touchend", touchEnd, true);
    header.addEventListener("touchcancel", touchEnd, true);
    return () => {
      header.removeEventListener("touchstart", touchStart, true);
      header.removeEventListener("touchmove", touchMove, true);
      header.removeEventListener("touchend", touchEnd, true);
      header.removeEventListener("touchcancel", touchEnd, true);
    };
  }, [compactViewport]);
  const commandItems: SwitcherItem[] = [
    {
      id: "shortcut-help",
      label: messages.shortcuts.title,
      detail: "?",
      searchText: "keyboard shortcuts help",
    },
    {
      id: "quick-open",
      label: messages.app.quickOpen,
      detail: "Alt+Shift+O",
      searchText: "quick open file switcher",
    },
    {
      id: "vault-search",
      label: messages.search.title,
      detail: "Alt+Shift+F",
      searchText: "full text search vault",
      disabled: !api.search,
    },
    {
      id: "new-note",
      label: messages.app.newNote,
      detail: "Alt+Shift+N",
      searchText: "new note create file",
    },
    {
      id: "save",
      label: messages.app.saveFile,
      detail: "Ctrl/Cmd+S",
      searchText: "save file write",
      disabled: !document || document.readOnly,
    },
    {
      id: "delete-current",
      label: messages.app.deleteFile,
      detail: document?.path,
      searchText: "delete file trash remove",
      disabled: !document || fileLoading,
    },
    {
      id: "toggle-preview",
      label: messages.app.togglePreview,
      detail: "Alt+Shift+E",
      searchText: "toggle preview edit source safe",
      disabled: !safePreviewAvailable,
    },
    {
      id: "split-view",
      label: messages.app.splitView,
      searchText: "split view source preview",
      disabled: !safePreviewAvailable || compactViewport,
    },
    {
      id: "save-status",
      label: messages.app.saveStatus,
      searchText: "save status 保存 状態 同期 下書き",
      disabled: !document,
    },
    ...tabCommands,
    {
      id: "toggle-explorer",
      label: compactViewport
        ? explorerOpen
          ? messages.settings.collapseExplorer
          : messages.app.openExplorer
        : layoutState.explorerCollapsed
          ? messages.app.expandExplorer
          : messages.settings.collapseExplorer,
      searchText: `${layoutState.explorerCollapsed ? "expand" : "collapse"} explorer files panel sidebar`,
    },
    {
      id: "toggle-toc",
      label: compactViewport
        ? tocOpen
          ? messages.app.closeRightPane
          : messages.app.openRightPane
        : layoutState.tocCollapsed
          ? messages.app.expandRightPane
          : messages.settings.collapseRightPane,
      searchText: `${layoutState.tocCollapsed ? "expand" : "collapse"} right pane panel toc outline properties assets sidebar`,
    },
    {
      id: "open-settings",
      label: messages.commands.openSettings,
      searchText: "settings preferences fonts フォント 書体 設定",
    },
    {
      id: "open-language",
      label: messages.commands.openLanguage,
      searchText: "language locale japanese english 表示言語 日本語 英語",
    },
    {
      id: "open-activity",
      label: messages.commands.openActivity,
      searchText: "activity audit アクティビティ 監査",
    },
    {
      id: "synchronize",
      label: vaultSyncBusy
        ? messages.commands.syncStatus
        : messages.sync.synchronize,
      searchText: "sync synchronize 同期",
      disabled: !sync,
    },
    {
      id: "open-trash",
      label: messages.app.openTrash,
      searchText: "trash restore purge ごみ箱 復元 完全削除",
    },
    {
      id: "show-files",
      label: messages.app.showFiles,
      searchText: "files explorer ファイル一覧",
    },
    {
      id: "pane:diagnostics",
      label: messages.commands.diagnostics,
      searchText: "diagnostics status 診断 状態",
    },
    {
      id: "pane:toc",
      label: messages.commands.showToc,
      searchText: "outline toc 目次",
    },
    {
      id: "pane:orphan-assets",
      label: messages.commands.showOrphans,
      searchText: "orphan assets 未参照 添付 再解析",
    },
    {
      id: "pane:history",
      label: messages.commands.showHistory,
      searchText: "history revision restore undo 履歴 復元 保存取り消し",
      disabled: !document,
    },
    {
      id: "pane:properties",
      label: messages.commands.showProperties,
      searchText: "properties frontmatter timestamps 属性 日時補完 型変換",
      disabled:
        documentLanguage !== "markdown" || !document || document.readOnly,
    },
    {
      id: "pane:links",
      label: messages.commands.showLinks,
      searchText:
        "links backlinks broken 外向き バックリンク リンク切れ 再解析",
      disabled: !document,
    },
    {
      id: "run-html",
      label: messages.commands.runHtml,
      searchText: "html run execute 実行",
      disabled:
        documentLanguage !== "html" ||
        !safePreviewAvailable ||
        !api.getRunOrigin ||
        !api.readRunDependency,
    },
    {
      id: "toggle-scroll-sync",
      label: messages.commands.scrollSync,
      searchText: "scroll sync スクロール連動",
      disabled: documentLanguage !== "markdown",
    },
    {
      id: "toggle-line-wrapping",
      label: messages.commands.lineWrapping,
      searchText: "line wrap wrapping 折り返し",
    },
    {
      id: "toggle-line-numbers",
      label: messages.commands.lineNumbers,
      searchText: "line numbers 行番号",
    },
    {
      id: "undo-file-operation",
      label: messages.app.undoFile,
      searchText: "undo file operation ファイル操作 移動 取り消し",
      disabled: !undoableOperation || undoBusy,
    },
    {
      id: "repair-links",
      label: messages.commands.repairLinks,
      searchText: "repair broken links リンク修復",
      disabled:
        !api.findLinkRepairs || !api.previewLinkRepair || !api.repairLinks,
    },
    {
      id: "storage-persistence",
      label: messages.commands.persistence,
      searchText: "storage persistence 保存の保護 永続化",
    },
    {
      id: "storage-erase",
      label: messages.commands.eraseLocal,
      searchText: "clear erase local storage 端末内データ 消去",
      disabled: !sync?.eraseLocalData,
    },
    ...(documentViewer && document
      ? [
          {
            id: "download-current",
            label: messages.commands.downloadDocument,
            detail: document.path,
            searchText: "download current file 現在 ダウンロード",
          },
        ]
      : []),
    ...(syncConflict || autosave.status === "conflict"
      ? [
          {
            id: "resolve-conflict",
            label: messages.commands.conflict,
            searchText: "conflict resolve 競合 解決",
          },
        ]
      : []),
    ...(sync?.staleRecoveries?.length ||
    (pendingMove?.status === "conflict" && pendingMove.offline)
      ? [
          {
            id: "show-recoveries",
            label: messages.commands.recovery,
            searchText: "recovery drafts restore 復旧 再適用",
          },
        ]
      : []),
    ...sharedCommands,
    ...(explorerView === "files"
      ? fileCommands.map((command) => ({
          ...command,
          label: messages.commands.files(command.label),
        }))
      : []),
    ...(!documentViewer
      ? editorCommands.map((command) => ({
          ...command,
          label: messages.commands.editor(command.label),
        }))
      : []),
    ...viewerCommands.map((command) => ({
      ...command,
      label: messages.commands.viewer(command.label),
    })),
  ];
  const runCommand = (item: SwitcherItem) => {
    if (item.disabled) return;
    if (item.id.startsWith("pane:")) {
      closeSwitcher(false);
      showRightPane(item.id.slice(5) as RightPaneView);
      return;
    }
    const delegated = [
      ...tabCommands,
      ...editorCommands,
      ...fileCommands,
      ...viewerCommands,
      ...sharedCommands,
    ].find((command) => command.id === item.id);
    if (delegated) {
      // Release the modal before focus, clipboard, file-picker or fullscreen actions.
      flushSync(() => {
        closeSwitcher(false);
        if (
          item.id.startsWith("editor:") &&
          effectiveDocumentViewMode === "safe"
        )
          chooseDocumentViewMode("source");
        if (item.id.startsWith("files:")) showExplorer("files");
      });
      delegated.run();
      return;
    }
    switch (item.id) {
      case "open-settings":
      case "open-language":
      case "storage-persistence":
      case "storage-erase":
        closeSwitcher(false);
        setSettingsSection(
          item.id === "storage-persistence"
            ? "persistence"
            : item.id === "storage-erase"
              ? "erase"
              : item.id === "open-language"
                ? "language"
                : undefined,
        );
        setSettingsOpen(true);
        return;
      case "open-activity":
        closeSwitcher(false);
        setActivityOpen(true);
        return;
      case "save-status":
        closeSwitcher(false);
        if (saveDetailsRef.current) {
          saveDetailsRef.current.open = true;
          saveDetailsRef.current.querySelector("summary")?.focus();
        }
        return;
      case "synchronize":
        closeSwitcher(false);
        showExplorer(explorerView);
        void synchronizeVault();
        return;
      case "open-trash":
      case "show-files":
        closeSwitcher(false);
        showExplorer(item.id === "open-trash" ? "trash" : "files");
        return;
      case "run-html":
        closeSwitcher(false);
        if (document)
          setHtmlRun({ path: document.path, source: document.value });
        return;
      case "toggle-scroll-sync":
        closeSwitcher();
        setLayoutState((current) => ({
          ...current,
          scrollSyncEnabled: !current.scrollSyncEnabled,
        }));
        return;
      case "toggle-line-wrapping":
        closeSwitcher();
        setLayoutState((current) => ({
          ...current,
          editorLineWrapping: !current.editorLineWrapping,
        }));
        return;
      case "toggle-line-numbers":
        closeSwitcher();
        setLayoutState((current) => ({
          ...current,
          editorLineNumbers: !current.editorLineNumbers,
        }));
        return;
      case "undo-file-operation":
        closeSwitcher();
        void undoLastOperation();
        return;
      case "download-current":
        closeSwitcher();
        if (document) beginOperation({ kind: "download", path: document.path });
        return;
      case "repair-links":
        closeSwitcher(false);
        setLinkRepairOpen(true);
        return;
      case "resolve-conflict":
        closeSwitcher(false);
        setConflictPanelClosed(false);
        focusRegion(".conflict-resolution");
        return;
      case "show-recoveries":
        closeSwitcher(false);
        focusRegion(
          sync?.staleRecoveries?.length
            ? ".stale-recovery-list"
            : "#move-recovery",
        );
        return;
      case "shortcut-help": {
        const returnFocus = switcherTriggerRef.current;
        closeSwitcher(false);
        openShortcutHelp(returnFocus);
        return;
      }
      case "quick-open":
        setSwitcherMode("quick-open");
        return;
      case "vault-search":
        closeSwitcher(false);
        if (api.search) setSearchOpen(true);
        return;
      case "new-note":
        {
          const returnFocus = switcherTriggerRef.current;
          closeSwitcher(false);
          newNote(returnFocus);
        }
        return;
      case "save":
        closeSwitcher();
        saveExplicitly();
        return;
      case "delete-current":
        {
          const returnFocus = switcherTriggerRef.current;
          closeSwitcher(false);
          if (document)
            showOperation({ kind: "trash", path: document.path }, returnFocus);
        }
        return;
      case "toggle-preview":
        closeSwitcher();
        toggleSourcePreview();
        return;
      case "split-view":
        closeSwitcher();
        chooseDocumentViewMode("split");
        return;
      case "toggle-explorer":
        closeSwitcher();
        if (compactViewport) {
          if (explorerOpen) setExplorerOpen(false);
          else showExplorer(explorerView);
        } else setLayoutState((current) => togglePanel(current, "explorer"));
        return;
      case "toggle-toc":
        closeSwitcher();
        if (compactViewport) {
          if (tocOpen) setTocOpen(false);
          else showRightPane(rightPaneView);
        } else setLayoutState((current) => togglePanel(current, "toc"));
        return;
    }
  };

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (sync?.updating) return;
      if (
        event.key === "?" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        if (event.isComposing || event.repeat) return;
        const target =
          event.target instanceof HTMLElement ? event.target : null;
        if (
          target?.closest(
            'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"]',
          ) ||
          globalThis.document.querySelector('dialog[open], [role="dialog"]')
        )
          return;
        event.preventDefault();
        openShortcutHelp();
        return;
      }
      const key = (
        event.code.startsWith("Key") ? event.code.slice(3) : event.key
      ).toLocaleLowerCase("en-US");
      const appShortcut =
        event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey;
      if (!appShortcut) return;
      if (
        key !== "p" &&
        key !== "o" &&
        key !== "f" &&
        key !== "n" &&
        key !== "e" &&
        key !== "w"
      ) {
        return;
      }
      event.preventDefault();
      if (
        event.isComposing ||
        event.repeat ||
        globalThis.document.querySelector('dialog[open], [role="dialog"]')
      )
        return;
      if (key === "p") {
        openSwitcher("commands");
      } else if (key === "o") {
        openSwitcher("quick-open");
      } else if (key === "f" && api.search) {
        setSearchOpen(true);
      } else if (key === "n") {
        newNote();
      } else if (key === "e" && safePreviewAvailable) {
        toggleSourcePreview();
      } else if (key === "w" && document) {
        void closeOpenTab(document.path);
      }
    };
    window.addEventListener("keydown", handleShortcut, true);
    return () => window.removeEventListener("keydown", handleShortcut, true);
  }, [
    closeOpenTab,
    document,
    newNote,
    openSwitcher,
    safePreviewAvailable,
    api.search,
    openShortcutHelp,
    toggleSourcePreview,
    sync?.updating,
  ]);
  const listTrashItems = useCallback(() => api.listTrash(), [api]);
  const restoreTrashItem = useCallback(
    (
      trashId: string,
      baseRevision: string,
      destinationPath?: string,
      originalPath?: string,
    ) =>
      trackFileAction(
        api.restoreTrash(
          {
            ...audit,
            operationId: operationId(),
            trashId,
            baseRevision,
            destinationPath,
          },
          undefined,
          originalPath,
        ),
      ),
    [api, trackFileAction],
  );
  const purgeTrashItem = useCallback(
    (trashId: string, baseRevision: string) =>
      api.purgeTrash({
        ...audit,
        operationId: operationId(),
        trashId,
        baseRevision,
      }),
    [api],
  );
  const handleTrashRestored = useCallback(
    (result: OperationResult) => {
      const path = result.path;
      publishUndo(result.operationId, {
        kind: "file",
        operationId: result.operationId,
        action: messages.app.restore,
        path,
      });
      if (result.warnings.includes("replica_refresh_pending")) {
        setNotice(messages.app.operationRefreshPending);
        return;
      }
      void refreshTree(true)
        .then((nextTree) => {
          setExplorerView("files");
          setNotice(messages.app.restored(path));
          if (
            nextTree.entries.some(
              (entry) => entry.path === path && entry.type !== "directory",
            )
          ) {
            void openFile(path);
          }
        })
        .catch(() => setError(messages.app.restoreRefreshFailed));
    },
    [openFile, refreshTree, publishUndo],
  );
  const documentProperties =
    documentLanguage === "markdown" && document && !document.readOnly ? (
      <fieldset
        disabled={!documentEditable}
        style={{ border: 0, margin: 0, padding: 0 }}
      >
        <MarkdownProperties
          api={api}
          onConvertProperty={
            api.readReplacementDocuments && api.replaceTexts
              ? (key, kind) => setPropertyConversion({ key, kind })
              : undefined
          }
          key={`properties:${document.editorId}`}
          onChange={(value) => updateDocumentValue(value, true)}
          repairBlockedReason={
            historyBlockedReason ??
            (operationSubmitting ||
            undoBusy ||
            Object.keys(recoveryBusy).length > 0
              ? messages.app.operationBusy
              : null)
          }
          onPreviewTimestampRepair={
            api.previewTimestampRepair && api.repairTimestamps
              ? async () => {
                  const current = currentDocumentRef.current;
                  if (
                    !current ||
                    current.readOnly ||
                    historyStateRef.current.blockedReason ||
                    fileMutationBusyRef.current > 0
                  )
                    throw new Error("timestamp_repair_pending_edits");
                  return api.previewTimestampRepair?.({
                    ...audit,
                    path: current.path,
                    baseRevision: historyStateRef.current.revision,
                  });
                }
              : undefined
          }
          onRepairTimestamps={async (preview) => {
            const warning = await mutateHistory(
              "timestamp_repair",
              preview.confirmationId,
              {
                path: preview.path,
                revision: preview.baseRevision,
                content: document.value,
              },
            );
            setNotice(warning ?? messages.properties.repaired);
            return warning;
          }}
          source={document.value}
        />
      </fieldset>
    ) : null;

  const filePaths = useMemo(
    () =>
      tree.entries
        .filter((entry) => entry.type === "file")
        .map((entry) => entry.path),
    [tree.entries],
  );
  const sourceEditor = document ? (
    <SourceEditor
      addExternalChangesToHistory={document.addExternalChangesToHistory ?? true}
      clickedPoint={document.clickedPoint}
      documentKey={document.editorId}
      documentPath={document.path}
      initialScrollTop={activeWorkspaceTab?.sourceScrollTop ?? 0}
      key={document.editorId}
      language={documentLanguage}
      manageTimestamps={documentLanguage === "markdown"}
      frontmatterSource={document.frontmatterSource}
      showLineNumbers={layoutState.editorLineNumbers}
      lineWrapping={layoutState.editorLineWrapping}
      linkTargets={filePaths}
      onReadTagCandidates={api.listTags}
      onReadLinkMetadata={api.readLinkMetadata}
      onCommandsChange={setEditorCommands}
      onReadLinkSource={async (path) =>
        (await api.readFile(path)).content ?? ""
      }
      onBlur={() => void flushDocument()}
      onAttachFiles={api.uploadFile ? uploadAttachments : undefined}
      onAttachmentError={() => setError(messages.app.attachmentFailed)}
      onChange={(value, saveImmediately, authoredAt, frontmatterSource) => {
        if (saveImmediately)
          immediateDocumentSaveRef.current =
            currentDocumentRef.current?.sessionId ?? null;
        updateDocumentValue(value, false, { authoredAt, frontmatterSource });
      }}
      onScroll={(scrollTop, sourceOffset, origin) => {
        setWorkspace((current) =>
          setWorkspaceScroll(current, document.path, "source", scrollTop),
        );
        if (origin === "restore") return;
        const expectedSource = programmaticSourceOffsetRef.current;
        if (expectedSource && expectedSource.expiresAt >= Date.now()) {
          if (expectedSource.offset === sourceOffset) {
            programmaticSourceOffsetRef.current = null;
          }
          return;
        }
        programmaticSourceOffsetRef.current = null;
        if (documentLanguage === "markdown") {
          let id: string | null = null;
          for (const [offset, headingId] of markdownHeadingIdsByOffset(
            document.value,
          )) {
            if (offset > sourceOffset) break;
            id = headingId;
          }
          setActiveHeading(id ? { id, sessionId: document.sessionId } : null);
        }
        if (
          documentLanguage !== "markdown" ||
          effectiveDocumentViewMode !== "split" ||
          !layoutState.scrollSyncEnabled
        ) {
          return;
        }
        const preview = markdownPreviewRef.current;
        if (!preview) return;
        const target = previewOffsetForSource(preview, sourceOffset);
        if (target === null || Math.abs(preview.scrollTop - target) < 1) return;
        programmaticPreviewScrollRef.current = {
          sessionId: document.sessionId,
          expiresAt: Date.now() + 500,
        };
        preview.scrollTop = target;
      }}
      onSourceNavigationHandled={(requestId) => {
        setSourceNavigation((current) =>
          current?.requestId === requestId ? null : current,
        );
      }}
      onUserScrollIntent={() => {
        programmaticSourceOffsetRef.current = null;
      }}
      readOnly={document.readOnly || !documentEditable}
      sourceNavigation={
        sourceNavigation?.sessionId === document.sessionId
          ? sourceNavigation
          : null
      }
      value={document.value}
    />
  ) : null;

  const linkImpact =
    operation?.kind === "move"
      ? movePreview
      : operation?.kind === "batch_move"
        ? batchMovePreview
        : null;
  const vaultSyncStatus = vaultSyncBusy
    ? messages.sync.syncing
    : sync?.state?.status === "partial"
      ? messages.sync.partial
      : sync?.state?.status === "quota_error"
        ? messages.app.capacityError
        : sync?.state?.status === "save_error"
          ? messages.workspace.saveError
          : sync?.state?.status === "conflict"
            ? messages.workspace.conflict
            : manualSyncError || sync?.state?.status === "error"
              ? messages.sync.failed
              : sync?.state && sync.state.pendingCount > 0
                ? messages.app.localPending
                : sync?.state?.status === "offline"
                  ? messages.app.offline
                  : null;

  return (
    <div className="app-shell">
      <header className="app-header" ref={appHeaderRef}>
        <h1 title="Slate">
          <img src="/icon.svg" width={32} height={32} alt="" />
          <span className="sr-only">Slate</span>
        </h1>
        <div className="app-header-actions">
          <nav aria-label={messages.app.mobilePanels}>
            <button
              className="icon-button"
              aria-label={messages.app.openExplorer}
              title={messages.app.openExplorer}
              aria-expanded={explorerOpen}
              onClick={() => {
                if (explorerOpen) setExplorerOpen(false);
                else showExplorer(explorerView);
              }}
              type="button"
            >
              <Icon name="leftPanel" />
            </button>
            <button
              className="icon-button"
              aria-controls="right-pane-panel"
              aria-expanded={tocOpen}
              aria-label={
                tocOpen
                  ? messages.app.closeRightPane
                  : messages.app.openRightPane
              }
              title={messages.app.openRightPane}
              onClick={() => {
                if (tocOpen) setTocOpen(false);
                else showRightPane(rightPaneView);
              }}
              type="button"
            >
              <Icon name="rightPanel" />
            </button>
          </nav>
          <button
            className="icon-button"
            aria-label={messages.app.newNote}
            title={`${messages.app.newNote} (Alt+Shift+N)`}
            type="button"
            onClick={(event) => newNote(event.currentTarget)}
          >
            <Icon name="newFile" />
          </button>
          <button
            className="icon-button"
            aria-label={messages.app.quickOpen}
            title={`${messages.app.quickOpen} (Alt+Shift+O)`}
            onClick={() => openSwitcher("quick-open")}
            type="button"
          >
            <Icon name="fileSearch" />
          </button>
          {api.search ? (
            <button
              className="icon-button"
              aria-label={messages.search.title}
              title={`${messages.search.title} (Alt+Shift+F)`}
              onClick={() => setSearchOpen(true)}
              type="button"
            >
              <Icon name="search" />
            </button>
          ) : null}
          <button
            className="icon-button"
            aria-label={messages.app.commandPalette}
            title={`${messages.app.commandPalette} (Alt+Shift+P)`}
            onClick={() => openSwitcher("commands")}
            type="button"
          >
            <Icon name="command" />
          </button>
          <div className="ribbon-spacer" />

          {notice || undoableOperation ? (
            <details
              className="operation-notice"
              key={`${noticeState.sequence}:${undoableOperation?.operationId ?? ""}`}
              ref={autoCloseOperationNotice}
              open
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.open = false;
                event.currentTarget.querySelector("summary")?.focus();
              }}
            >
              <summary
                className="icon-button"
                aria-label={messages.app.operationNotice}
                title={messages.app.operationNotice}
              >
                <Icon name="notification" />
              </summary>
              <div className="operation-notice-content">
                <button
                  className="icon-button operation-notice-close"
                  aria-label={messages.app.closeOperationNotice}
                  title={messages.app.closeOperationNotice}
                  type="button"
                  onClick={(event) => {
                    const details = event.currentTarget.closest("details");
                    if (!details) return;
                    details.open = false;
                    details.querySelector("summary")?.focus();
                  }}
                >
                  <Icon name="close" />
                </button>
                {notice ? <p role="status">{notice}</p> : null}
                {undoableOperation ? (
                  <>
                    {undoableOperation.kind === "file" ? (
                      <p>
                        {messages.app.undoTarget(undoableOperation.action)}
                        {undoableOperation.path}
                      </p>
                    ) : null}
                    <p id="operation-undo-help">
                      <small>{messages.app.undoHelp}</small>
                    </p>
                    <button
                      aria-describedby="operation-undo-help"
                      disabled={undoBusy}
                      onClick={() => void undoLastOperation()}
                      type="button"
                    >
                      {undoBusy
                        ? messages.app.undoing
                        : undoableOperation.kind === "file"
                          ? messages.app.undoFile
                          : messages.app.undoMove}
                    </button>
                  </>
                ) : null}
              </div>
            </details>
          ) : null}

          <button
            className="icon-button"
            type="button"
            onClick={() => setActivityOpen(true)}
            aria-label={messages.app.activity}
            title={messages.app.activity}
          >
            <Icon name="activity" />
          </button>
          <button
            className="icon-button"
            aria-label={messages.settings.title}
            title={messages.settings.title}
            onClick={() => {
              setSettingsSection(undefined);
              setSettingsOpen(true);
            }}
            type="button"
          >
            <Icon name="settings" />
          </button>
        </div>
      </header>
      <SharedAttachments
        onCommandsChange={setSharedCommands}
        canAttach={Boolean(
          document && !document.readOnly && documentEditable && api.uploadFile,
        )}
        getTarget={() => currentDocumentRef.current?.sessionId ?? null}
        onRetry={() => sync?.synchronize?.() ?? Promise.resolve()}
        onAttach={async (file, shared) => {
          const markup = await uploadAttachments([file], shared);
          const current = currentDocumentRef.current;
          if (!current || current.readOnly || !canEditDocumentRef.current())
            throw new Error("attachment_document_changed");
          const inserted = `${current.value}${current.value.endsWith("\n") ? "" : "\n"}${markup}\n`;
          updateDocumentValue(inserted);
          const insertedDocument = currentDocumentRef.current;
          try {
            await sync?.flushDrafts();
          } catch (error) {
            const latest = currentDocumentRef.current;
            if (
              latest?.sessionId === current.sessionId &&
              latest.path === current.path &&
              latest.revision === current.revision &&
              latest.value === insertedDocument?.value &&
              canEditDocumentRef.current()
            )
              updateDocumentValue(current.value, false, {
                authoredAt: current.authoredAt,
                frontmatterSource: current.frontmatterSource,
                preserveTimestamps: true,
              });
            throw error;
          }
        }}
      />
      {linkRepairOpen &&
      api.findLinkRepairs &&
      api.previewLinkRepair &&
      api.repairLinks ? (
        <LinkRepairDialog
          findCandidates={api.findLinkRepairs}
          previewRepair={(moves) => {
            if (!api.previewLinkRepair)
              throw new Error("link_repair_unavailable");
            return api.previewLinkRepair({ ...audit, moves });
          }}
          applyRepair={(preview) =>
            applyTextBatch(messages.app.repairBatch, async () => {
              if (!api.repairLinks) throw new Error("link_repair_unavailable");
              const result = await api.repairLinks(
                {
                  ...audit,
                  operationId: operationId(),
                  confirmationId: preview.confirmationId,
                },
                preview.files.map((file) => file.path),
              );
              return result;
            })
          }
          blockedReason={historyStateRef.current.blockedReason}
          onClose={() => setLinkRepairOpen(false)}
        />
      ) : null}
      {searchOpen && api.search ? (
        <VaultSearch
          regex={layoutState.searchRegex}
          onRegexChange={(value) =>
            setLayoutState((current) => ({ ...current, searchRegex: value }))
          }
          currentFileOnly={layoutState.searchCurrentFileOnly}
          onCurrentFileOnlyChange={(value) =>
            setLayoutState((current) => ({
              ...current,
              searchCurrentFileOnly: value,
            }))
          }
          currentPath={document?.path}
          currentDocument={
            document && !document.readOnly && documentEditable
              ? {
                  path: document.path,
                  revision: autosave.revision,
                  content: document.value,
                }
              : undefined
          }
          replacementBlockedReason={historyBlockedReason}
          readDocuments={api.readReplacementDocuments}
          onReplaceFiles={api.replaceTexts ? replaceVaultTexts : undefined}
          onReplace={
            api.replaceText
              ? (content, expected) =>
                  mutateHistory("replace_text", content, expected)
              : undefined
          }
          search={api.search}
          flushDrafts={sync?.flushDrafts}
          onClose={() => setSearchOpen(false)}
          onOpen={(path) => {
            setSearchOpen(false);
            void openFile(path);
          }}
        />
      ) : null}
      {shortcutHelpOpen ? <ShortcutHelp onClose={closeShortcutHelp} /> : null}
      {activityOpen ? (
        <ActivityPanel onClose={() => setActivityOpen(false)} />
      ) : null}
      {settingsOpen ? (
        <AssetSettings
          initialSection={settingsSection}
          api={api}
          onSettingsChange={(settings) => {
            setAssetDirectories(
              settings.assetDirectories ?? [settings.assetDirectory],
            );
            setTextSizeLimits({
              textWarningMiB: settings.textWarningMiB ?? 10,
              textMaxMiB: settings.textMaxMiB ?? 50,
            });
            setTextSizeLimitsKnown(true);
          }}
          layout={layoutState}
          onLayoutChange={(next) => {
            setLayoutState(next);
            if (
              documentLanguage === "markdown" &&
              next.markdownViewMode !== layoutState.markdownViewMode
            )
              setDocumentViewMode(next.markdownViewMode);
            if (
              documentLanguage === "html" &&
              next.htmlViewMode !== layoutState.htmlViewMode
            )
              setDocumentViewMode(next.htmlViewMode);
          }}
          readStorageOverview={sync?.readStorageOverview}
          eraseLocalData={sync?.eraseLocalData}
          reloadPage={sync?.reloadPage}
          reloading={sync?.updating}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}
      {htmlRun && api.getRunOrigin && api.readRunDependency ? (
        <HtmlRunDialog
          path={htmlRun.path}
          source={htmlRun.source}
          getOrigin={api.getRunOrigin}
          read={api.readRunDependency}
          onClose={() => setHtmlRun(null)}
        />
      ) : null}
      {propertyConversion &&
      api.readReplacementDocuments &&
      api.replaceTexts ? (
        <PropertyConversionDialog
          propertyKey={propertyConversion.key}
          kind={propertyConversion.kind}
          readDocuments={api.readReplacementDocuments}
          blockedReason={historyBlockedReason}
          apply={(items) =>
            applyTextBatch(messages.app.convertBatch, () => {
              if (!api.replaceTexts) throw new Error("replacement_unavailable");
              return api.replaceTexts({
                ...audit,
                operationId: operationId(),
                items,
                authoredAt: localTimestamp(),
              });
            })
          }
          onClose={() => setPropertyConversion(null)}
        />
      ) : null}
      {switcherMode === "commands" ? (
        <CommandSwitcher
          items={commandItems}
          key="commands"
          label={messages.app.commandPalette}
          onClose={closeSwitcher}
          onSelect={runCommand}
          placeholder={messages.app.searchCommands}
        />
      ) : switcherMode === "quick-open" ? (
        <CommandSwitcher
          emptyMessage={messages.search.noMatches}
          items={quickOpenItems}
          key="quick-open"
          label={messages.app.quickOpen}
          onClose={closeSwitcher}
          onSelect={(item) => {
            closeSwitcher();
            void openFile(item.id.slice("open:".length));
          }}
          placeholder={messages.app.searchFiles}
        >
          <label className="quick-open-options">
            <input
              type="checkbox"
              checked={quickOpenIncludeAssets}
              onChange={(event) =>
                setQuickOpenIncludeAssets(event.currentTarget.checked)
              }
            />
            {messages.app.includeAssets}
          </label>
        </CommandSwitcher>
      ) : null}
      {error && !operation ? <p role="alert">{error}</p> : null}
      {pendingMove?.status === "conflict" &&
      pendingMove.offline &&
      api.recoverOfflineMoves ? (
        <section id="move-recovery" aria-label={messages.app.moveRecoveryTitle}>
          <h2>{messages.app.moveRecoveryTitle}</h2>
          <p>{messages.app.moveRecoveryDescription}</p>
          <label>
            {messages.app.moveRecoveryPath}
            <input
              value={moveRecoveryPath}
              disabled={
                moveRecoveryBusy || Boolean(pendingMove.offline.recovery)
              }
              onChange={(event) =>
                setMoveRecoveryPath(event.currentTarget.value)
              }
            />
          </label>
          <button
            type="button"
            disabled={moveRecoveryBusy}
            onClick={() => void recoverOfflineMove()}
          >
            {moveRecoveryBusy
              ? messages.app.recoveringMove
              : messages.app.recoverMove}
          </button>
        </section>
      ) : null}
      {sync?.staleRecoveries?.length ? (
        <section
          aria-labelledby="stale-recovery-heading"
          className="stale-recovery-list"
        >
          <h2 id="stale-recovery-heading">{messages.app.recoveryTitle}</h2>
          {recoveryError ? <p role="alert">{recoveryError}</p> : null}
          {sync.staleRecoveries.map((recovery) => {
            const recoveryIdentity = staleRecoveryIdentity(
              recovery.claimId,
              recovery.kind,
            );
            const destination = recoveryDestinations[recoveryIdentity] ?? "";
            const busy = recoveryBusy[recoveryIdentity] === true;
            const canReapply = recovery.actions.includes("reapply");
            const canCopy = recovery.actions.includes("copy");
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
                aria-label={messages.app.recoveryLabel(recovery.requestedPath)}
                className="stale-recovery-item"
                key={recoveryIdentity}
              >
                <p>
                  {messages.app.originalPath}
                  <code>{recovery.requestedPath}</code>
                </p>
                <p>
                  {canReapply
                    ? messages.app.recoveryHelp
                    : canCopy
                      ? messages.app.recoveryUploadHelp
                      : messages.app.recoveryRetainedHelp}
                </p>
                {canReapply && (
                  <>
                    <p
                      aria-label={messages.app.recoveryPreview}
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
                      {expanded
                        ? messages.app.closeRecovery
                        : messages.app.showRecovery}
                    </button>
                    {expanded ? (
                      <label>
                        {messages.app.recoveryContent}
                        <textarea readOnly value={recovery.content} />
                      </label>
                    ) : null}
                  </>
                )}
                <fieldset disabled={busy || undefined}>
                  {canReapply && (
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
                      {messages.app.recoveryApply}
                    </button>
                  )}
                  {canCopy && (
                    <>
                      <label>
                        {messages.app.recoveryCopyPath}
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
                        {messages.app.recoveryCopy}
                      </button>
                    </>
                  )}
                  <p>{messages.app.recoveryDiscardHelp}</p>
                  <button
                    onClick={() =>
                      void discardStaleMutation(recovery.claimId, recovery.kind)
                    }
                    type="button"
                  >
                    {messages.app.discard}
                  </button>
                </fieldset>
              </section>
            );
          })}
        </section>
      ) : null}
      {compactViewport && (explorerOpen || tocOpen) ? (
        <button
          className="mobile-panel-backdrop"
          aria-label={messages.common.close}
          type="button"
          onClick={() => {
            setExplorerOpen(false);
            setTocOpen(false);
          }}
        />
      ) : null}
      <div
        className={`workspace-layout ${layoutState.explorerCollapsed ? "explorer-collapsed" : ""} ${layoutState.tocCollapsed ? "status-collapsed" : ""}`}
        style={
          {
            "--explorer-width": `${layoutState.explorerWidth}px`,
            "--toc-width": `${layoutState.tocWidth}px`,
          } as CSSProperties
        }
      >
        <aside
          className={`explorer-panel ${explorerOpen ? "drawer-open" : ""} ${layoutState.explorerCollapsed ? "panel-collapsed" : ""}`}
        >
          <div className="panel-heading">
            {!layoutState.explorerCollapsed ? (
              <h2>
                {explorerView === "files"
                  ? messages.explorer.files
                  : messages.trash.title}
              </h2>
            ) : null}
            <div className="panel-heading-actions">
              {sync && !layoutState.explorerCollapsed ? (
                <button
                  className="icon-button sync-button"
                  aria-busy={vaultSyncBusy}
                  aria-label={
                    vaultSyncBusy
                      ? messages.sync.syncing
                      : messages.sync.synchronize
                  }
                  ref={syncButtonRef}
                  aria-haspopup="dialog"
                  aria-expanded={syncDetailsOpen}
                  aria-controls="vault-sync-details"
                  onClick={() => void synchronizeVault()}
                  title={
                    vaultSyncBusy
                      ? messages.sync.syncing
                      : messages.sync.synchronize
                  }
                  type="button"
                >
                  <Icon name="sync" />
                </button>
              ) : null}

              {!layoutState.explorerCollapsed ? (
                <button
                  className="icon-button"
                  aria-label={
                    explorerView === "files"
                      ? messages.app.openTrash
                      : messages.app.showFiles
                  }
                  onClick={() =>
                    setExplorerView((current) =>
                      current === "files" ? "trash" : "files",
                    )
                  }
                  title={
                    explorerView === "files"
                      ? messages.app.openTrash
                      : messages.app.showFiles
                  }
                  type="button"
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                  >
                    {explorerView === "files" ? (
                      <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7" />
                    ) : (
                      <path d="M3 7V4h7l2 3h9v13H3V7Z" />
                    )}
                  </svg>
                </button>
              ) : null}
              <button
                className="icon-button"
                aria-expanded={!layoutState.explorerCollapsed}
                aria-label={
                  layoutState.explorerCollapsed
                    ? messages.app.expandExplorer
                    : messages.settings.collapseExplorer
                }
                onClick={() =>
                  setLayoutState((current) => togglePanel(current, "explorer"))
                }
                title={
                  layoutState.explorerCollapsed
                    ? messages.app.expandExplorer
                    : messages.settings.collapseExplorer
                }
                type="button"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                >
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <path d="M9 4v16" />
                  <path
                    d={
                      layoutState.explorerCollapsed
                        ? "m13 9 3 3-3 3"
                        : "m16 9-3 3 3 3"
                    }
                  />
                </svg>
              </button>
            </div>
            {syncDetailsOpen ? (
              <div
                className="vault-sync-status"
                id="vault-sync-details"
                role="dialog"
                aria-label={messages.sync.vaultStatus}
                ref={syncDetailsRef}
                tabIndex={-1}
              >
                <button
                  className="icon-button sync-details-close"
                  aria-label={messages.common.close}
                  title={messages.common.close}
                  type="button"
                  onClick={() => {
                    setSyncDetailsOpen(false);
                    syncButtonRef.current?.focus();
                  }}
                >
                  <Icon name="close" />
                </button>
                <output
                  aria-live="polite"
                  aria-label={messages.sync.vaultStatus}
                >
                  <strong>{messages.sync.vaultStatus}</strong>
                  <span>{vaultSyncStatus ?? messages.workspace.synced}</span>
                </output>
                {vaultSyncBusy ||
                sync?.state?.serverRequests?.some(
                  (request) => request.status === "pending",
                ) ||
                sync?.state?.uploadRequests?.some(
                  (request) => request.pending,
                ) ? (
                  <button
                    type="button"
                    onClick={() => {
                      setManualSyncError(null);
                      void sync
                        ?.synchronize?.()
                        .catch(() => setManualSyncError(messages.sync.failed));
                    }}
                  >
                    {messages.sync.retrySending}
                  </button>
                ) : null}
                {sync?.state?.serverRequests?.length ? (
                  <ul>
                    {sync.state.serverRequests.map((request) => (
                      <li key={request.operationId}>
                        <span>
                          {request.status === "pending"
                            ? messages.sync.pendingOperation
                            : request.status === "saved"
                              ? messages.sync.confirmedOperation
                              : request.status === "partial"
                                ? messages.app.operationPartiallyCompleted
                                : messages.sync.rejectedOperation}
                        </span>
                        <ul>
                          {request.paths.map((path) => (
                            <li key={path}>{path}</li>
                          ))}
                        </ul>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {sync?.state?.uploadRequests?.length ? (
                  <ul>
                    {sync.state.uploadRequests.map((request) => (
                      <li key={request.operationId}>
                        <span>
                          {request.rejection
                            ? request.rejection.partial
                              ? messages.app.operationPartiallyCompleted
                              : messages.sync.rejectedOperation
                            : request.pending
                              ? messages.sync.pendingUpload
                              : messages.sync.confirmedUpload}
                        </span>
                        <ul>
                          {request.paths.map((path) => (
                            <li key={path}>{path}</li>
                          ))}
                        </ul>
                        {request.rejection && sync.readRetainedUploadFiles ? (
                          <button
                            type="button"
                            onClick={() => {
                              void sync
                                .readRetainedUploadFiles?.(request.operationId)
                                .then(async (files) => {
                                  for (const file of files)
                                    await downloadFile(file.path, file.content);
                                })
                                .catch(() =>
                                  setError(messages.common.downloadFailed),
                                );
                            }}
                          >
                            {messages.sync.downloadRetainedUpload}
                          </button>
                        ) : null}
                        {!request.pending &&
                        !request.rejection &&
                        request.attachment &&
                        (request.kind === "upload" ||
                          request.kind === "batch_upload") ? (
                          <button
                            type="button"
                            disabled={!documentEditable}
                            onClick={() => {
                              const current = currentDocumentRef.current;
                              if (!current || !canEditDocumentRef.current())
                                return;
                              const language = sourceLanguageForPath(
                                current.path,
                              );
                              const markup = attachmentMarkup(
                                current.path,
                                language === "markdown" || language === "html"
                                  ? language
                                  : "plain",
                                request.paths.map((path) => ({
                                  name: pathBasename(path),
                                  path,
                                  type: mediaTypeForPath(path),
                                })),
                              );
                              updateDocumentValue(
                                `${current.value}${current.value.endsWith("\n") ? "" : "\n"}${markup}`,
                              );
                              setNotice(
                                messages.app.attached(request.paths.length),
                              );
                            }}
                          >
                            {messages.sync.insertUpload}
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {sync?.state?.unavailablePaths?.length ? (
                  <details>
                    <summary>{messages.sync.unavailableFiles}</summary>
                    <ul>
                      {sync.state.unavailablePaths.map((path) => (
                        <li key={path}>{path}</li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </div>
            ) : null}
          </div>
          <input
            aria-label={messages.app.explorerUpload}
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
          {explorerView === "files" ? (
            <div
              className="explorer-files"
              hidden={layoutState.explorerCollapsed}
            >
              {treeLoading ? (
                <p>{messages.app.loadingTree}</p>
              ) : (
                <FileTree
                  onCommandsChange={setFileCommands}
                  clipboard={explorerClipboard}
                  entries={tree.entries}
                  onOpen={(path) => {
                    setExplorerOpen(false);
                    return openFile(path);
                  }}
                  onOperation={beginOperation}
                  onUpload={(files, parentPath) => {
                    void uploadExplorerFiles(files, parentPath);
                  }}
                  selectedPath={document?.path ?? null}
                  showHidden
                />
              )}
            </div>
          ) : null}
          {!layoutState.explorerCollapsed && explorerView === "trash" ? (
            <TrashPane
              listTrash={listTrashItems}
              readFile={api.readTrashFile}
              listTree={api.listTrashTree}
              onRestored={handleTrashRestored}
              purgeTrash={purgeTrashItem}
              restoreTrash={restoreTrashItem}
            />
          ) : null}
          {!layoutState.explorerCollapsed ? (
            <hr
              aria-label={messages.app.resizeExplorer}
              aria-orientation="vertical"
              aria-valuemax={480}
              aria-valuemin={180}
              aria-valuenow={layoutState.explorerWidth}
              className="panel-resizer panel-resizer-explorer"
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
                  return;
                }
                event.preventDefault();
                setLayoutState((current) =>
                  adjustPanelWidth(
                    current,
                    "explorer",
                    event.key === "ArrowRight" ? 16 : -16,
                  ),
                );
              }}
              onPointerDown={(event) => {
                event.preventDefault();
                event.currentTarget.setPointerCapture?.(event.pointerId);
                panelResizeRef.current = {
                  panel: "explorer",
                  startX: event.clientX,
                  startWidth: layoutState.explorerWidth,
                };
              }}
              tabIndex={0}
            />
          ) : null}
        </aside>
        <main className="editor-panel">
          {workspace.tabs.length > 0 ||
          (compactViewport && recentClosedPaths.length > 0) ? (
            <section className="workspace-tabs">
              <div aria-label={messages.app.openFiles} role="tablist">
                {workspace.tabs.map((tab) => {
                  const label = workspacePathLabel(tab.path, workspacePaths);
                  return (
                    <div
                      className={`workspace-tab ${tab.pinned ? "workspace-tab-pinned" : ""}`}
                      key={tab.path}
                    >
                      <button
                        aria-selected={workspace.activePath === tab.path}
                        draggable
                        {...touchLongPress((origin, x, y) =>
                          openTabMenu(tab.path, origin, x, y),
                        )}
                        onClick={() => void openFile(tab.path)}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          openTabMenu(
                            tab.path,
                            event.currentTarget,
                            event.clientX,
                            event.clientY,
                          );
                        }}
                        onKeyDown={(event) => {
                          if (
                            event.key !== "ContextMenu" &&
                            !(event.shiftKey && event.key === "F10")
                          )
                            return;
                          event.preventDefault();
                          event.stopPropagation();
                          const bounds =
                            event.currentTarget.getBoundingClientRect();
                          openTabMenu(
                            tab.path,
                            event.currentTarget,
                            bounds.left,
                            bounds.bottom,
                          );
                        }}
                        onMouseDown={(event) => {
                          if (event.button === 1) event.preventDefault();
                        }}
                        onAuxClick={(event) => {
                          if (event.button !== 1) return;
                          event.preventDefault();
                          void closeOpenTab(tab.path);
                        }}
                        onDragEnd={() => {
                          draggedWorkspaceTabRef.current = null;
                        }}
                        onDragOver={(event) => {
                          if (
                            draggedWorkspaceTabRef.current &&
                            draggedWorkspaceTabRef.current !== tab.path
                          ) {
                            event.preventDefault();
                          }
                        }}
                        onDragStart={() => {
                          setTabMenu(null);
                          draggedWorkspaceTabRef.current = tab.path;
                        }}
                        onDrop={(event) => {
                          const sourcePath = draggedWorkspaceTabRef.current;
                          draggedWorkspaceTabRef.current = null;
                          if (!sourcePath || sourcePath === tab.path) return;
                          event.preventDefault();
                          setWorkspace((current) =>
                            reorderWorkspaceTab(current, sourcePath, tab.path),
                          );
                        }}
                        role="tab"
                        tabIndex={workspace.activePath === tab.path ? 0 : -1}
                        title={
                          tab.pinned
                            ? `${tab.path} — ${messages.app.pinned}`
                            : tab.path
                        }
                        type="button"
                      >
                        {label}
                      </button>
                      {tab.pinned ? (
                        <span
                          className="workspace-tab-pin"
                          role="img"
                          aria-label={messages.app.pinned}
                          title={messages.app.pinned}
                        >
                          <Icon name="pin" />
                        </span>
                      ) : null}
                      <button
                        aria-label={messages.app.closeFile(label)}
                        disabled={tab.pinned}
                        onClick={() => void closeOpenTab(tab.path)}
                        title={
                          tab.pinned
                            ? messages.app.unpinBeforeClose
                            : messages.common.close
                        }
                        type="button"
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  );
                })}
              </div>
              <label className="mobile-open-files">
                {messages.app.openFiles}
                <select
                  aria-label={messages.app.openFiles}
                  onChange={(event) => void openFile(event.currentTarget.value)}
                  value={workspace.activePath ?? ""}
                >
                  {!workspace.activePath ? (
                    <option value="" disabled>
                      {messages.app.selectFile}
                    </option>
                  ) : null}
                  {workspace.tabs.length > 0 ? (
                    <optgroup label={messages.app.openFiles}>
                      {workspace.tabs.map(({ path, pinned }) => (
                        <option key={path} value={path}>
                          {workspacePathLabel(path, workspacePaths)}
                          {pinned ? " — 📌" : ""}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                  {recentClosedPaths.length > 0 ? (
                    <optgroup label={messages.app.recentClosedFiles}>
                      {recentClosedPaths.map((path) => (
                        <option key={path} value={path}>
                          {workspacePathLabel(path, workspace.recentPaths)}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                </select>
              </label>
              <button
                ref={tabMenuButtonRef}
                aria-label={messages.app.tabMenu}
                title={messages.app.tabMenu}
                aria-haspopup="menu"
                aria-expanded={tabMenu !== null}
                className="icon-button tab-menu-trigger"
                type="button"
                disabled={!workspace.activePath}
                onClick={(event) => {
                  if (!workspace.activePath) return;
                  const bounds = event.currentTarget.getBoundingClientRect();
                  openTabMenu(
                    workspace.activePath,
                    event.currentTarget,
                    bounds.left,
                    bounds.bottom,
                  );
                }}
              >
                <Icon name="more" />
              </button>
              {tabMenu ? (
                <TabMenu
                  path={tabMenu.path}
                  position={tabMenu.position}
                  commands={getTabCommands(tabMenu.path)}
                  onClose={closeTabMenu}
                />
              ) : null}
            </section>
          ) : null}
          <div className="editor-toolbar">
            <strong className="document-path" title={document?.path}>
              {document?.path ?? messages.app.selectFile}
            </strong>
            {document &&
            safePreviewAvailable &&
            documentLanguage === "html" &&
            api.getRunOrigin &&
            api.readRunDependency ? (
              <button
                type="button"
                onClick={() =>
                  setHtmlRun({ path: document.path, source: document.value })
                }
              >
                {messages.run.title}
              </button>
            ) : null}
            {safePreviewAvailable ? (
              <fieldset
                aria-label={messages.app.displayMode}
                className="view-mode-switch"
              >
                <button
                  aria-pressed={effectiveDocumentViewMode === "source"}
                  onClick={() => chooseDocumentViewMode("source")}
                  type="button"
                >
                  {messages.common.source}
                </button>
                <button
                  aria-pressed={effectiveDocumentViewMode === "safe"}
                  onClick={() => chooseDocumentViewMode("safe")}
                  type="button"
                >
                  {messages.common.safePreview}
                </button>
                {!compactViewport ? (
                  <button
                    aria-pressed={effectiveDocumentViewMode === "split"}
                    onClick={() => chooseDocumentViewMode("split")}
                    type="button"
                  >
                    {messages.common.splitPreview}
                  </button>
                ) : null}
                {documentLanguage === "markdown" ? (
                  <button
                    aria-label={messages.app.scrollSync}
                    aria-pressed={layoutState.scrollSyncEnabled}
                    onClick={() =>
                      setLayoutState((current) => ({
                        ...current,
                        scrollSyncEnabled: !current.scrollSyncEnabled,
                      }))
                    }
                    title={messages.app.scrollSyncHelp}
                    type="button"
                  >
                    {messages.app.scrollSync}
                  </button>
                ) : null}
              </fieldset>
            ) : null}
            <SaveState
              key={document?.sessionId ?? "empty"}
              status={syncConflict ? "conflict" : documentSaveState.status}
              explicit={explicitSaveSession === document?.sessionId}
              draftStatus={sync?.draftStatus}
              pendingConfirmation={documentSaveState.pendingConfirmation}
              confirmedRevision={documentSaveState.revision}
              online={online}
              queuedSaveFailed={queuedSaveFailed}
              detailsRef={saveDetailsRef}
              onRetry={() => {
                setError(null);
                void (async () => {
                  try {
                    const current = currentDocumentRef.current;
                    if (
                      !current ||
                      current.readOnly ||
                      !canEditDocumentRef.current()
                    )
                      return;
                    if (
                      sync?.draftStatus === "draft_error" ||
                      sync?.draftStatus === "quota_error"
                    )
                      await persistDocumentDraft(current);
                    await flushDocument();
                    if (navigator.onLine) await sync?.synchronize?.();
                  } catch {
                    setError(messages.workspace.saveError);
                  }
                })();
              }}
              onResolveConflict={() => {
                setConflictPanelClosed(false);
                focusRegion(".conflict-resolution");
              }}
            />
            {documentEditable ? (
              <button
                className="mobile-save-button"
                disabled={!document || document.readOnly || !documentEditable}
                onClick={saveExplicitly}
                type="button"
              >
                {messages.common.save}
              </button>
            ) : null}
          </div>
          {documentLanguage === "markdown" && document && !document.readOnly ? (
            <ManagedTimestamps source={document.value} />
          ) : null}
          {fileLoading ? <p>{messages.app.loadingFile}</p> : null}
          {document && !document.readOnly ? (
            protectionAvailable ? (
              <div role="status">
                {ownershipState.state !== "editing" ? (
                  <p>
                    {ownershipState.state === "transferring"
                      ? messages.app.ownershipHandingOver
                      : ownershipState.state === "acquiring"
                        ? messages.app.ownershipRefreshing
                        : messages.app.ownershipOtherTab}
                  </p>
                ) : null}
                {ownershipState.reason ? <p>{ownershipState.reason}</p> : null}
                {ownershipState.state === "following" ? (
                  <button
                    type="button"
                    onClick={() => ownershipRef.current?.request()}
                  >
                    {messages.app.editHere}
                  </button>
                ) : null}
              </div>
            ) : (
              <p role="status">{messages.app.ownershipUnsupported}</p>
            )
          ) : null}
          {document?.warning ? <p role="status">{document.warning}</p> : null}
          {document &&
          !document.readOnly &&
          (document.size ?? 0) > textSizeLimits.textMaxMiB * 1024 * 1024 ? (
            <p role="status">{messages.app.readOnlyLarge}</p>
          ) : document &&
            !document.readOnly &&
            ((document.size ?? 0) >
              textSizeLimits.textWarningMiB * 1024 * 1024 ||
              (!textSizeLimitsKnown && document.largeFileWarning)) ? (
            <>
              <p role="status">{messages.app.largeFile}</p>
              {document.path !== confirmedLargeTextPath ? (
                <button
                  type="button"
                  onClick={() => setConfirmedLargeTextPath(document.path)}
                >
                  {messages.app.editLargeText}
                </button>
              ) : null}
            </>
          ) : null}
          {(autosave.status === "conflict" || syncConflict) && document ? (
            <section
              aria-labelledby="conflict-resolution-title"
              className="conflict-resolution"
            >
              <h2 id="conflict-resolution-title">
                {messages.app.resolveTitle}
              </h2>
              <p>
                {syncConflict?.trash
                  ? messages.app.trashConflictHelp
                  : syncConflict?.upload?.copy
                    ? messages.app.copyConflictHelp
                    : syncConflict?.upload && syncConflict.serverDeleted
                      ? messages.app.uploadConflictHelp
                      : syncConflict?.serverDeleted
                        ? messages.app.deletedConflictHelp
                        : syncConflict?.createFile
                          ? messages.app.createConflictHelp
                          : syncConflict?.upload
                            ? messages.app.attachmentConflictHelp
                            : syncConflict?.serverBytes
                              ? messages.app.binaryReplacementConflictHelp
                              : messages.app.textConflictHelp}
              </p>
              {conflictLoading ? <p>{messages.app.loadingServer}</p> : null}
              {conflictError ? <p role="alert">{conflictError}</p> : null}
              {conflictError && !conflictLoading && !conflictServer ? (
                <button
                  onClick={() => setConflictReload((reload) => reload + 1)}
                  type="button"
                >
                  {messages.app.refreshServer}
                </button>
              ) : null}
              {(syncConflict || conflictServer) && !conflictPanelClosed ? (
                <fieldset
                  disabled={
                    conflictResolving || deletedRecoveryBusy || undefined
                  }
                >
                  <ConflictPanel
                    conflict={
                      (syncConflict &&
                      (syncConflict.serverDeleted ||
                        syncConflict.createFile ||
                        (!syncConflict.upload &&
                          !syncConflict.trash &&
                          !syncConflict.localBytes &&
                          !document.readOnly))
                        ? { ...syncConflict, localValue: document.value }
                        : syncConflict) ?? {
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
                    onDownloadServer={(conflict) => {
                      if (!conflict.serverBytes) return;
                      void sync
                        ?.readConflictBytes?.(conflict.operationId)
                        .then((stored) =>
                          stored.serverBytes
                            ? downloadFile(conflict.path, stored.serverBytes)
                            : undefined,
                        )
                        .catch(() => setError(messages.common.downloadFailed));
                    }}
                    onKeepLocal={() => {
                      // Stored conflict bytes are read when the download is requested.
                      if (syncConflict?.localBytes || syncConflict?.upload) {
                        void sync
                          ?.readConflictBytes?.(syncConflict.operationId)
                          .then((stored) =>
                            downloadFile(
                              document.path,
                              stored.localBytes ??
                                stored.upload?.content ??
                                stored.localValue,
                            ),
                          )
                          .catch(() =>
                            setError(messages.common.downloadFailed),
                          );
                        return;
                      }
                      if (syncConflict?.trash) {
                        downloadFile(document.path, syncConflict.localValue);
                        return;
                      }
                      if (
                        syncConflict?.serverDeleted ||
                        syncConflict?.createFile
                      )
                        downloadFile(document.path, document.value);
                      else if (syncConflict) void resolveSyncConflict("local");
                      else if (!conflictServer?.readOnly)
                        void overwriteConflict();
                    }}
                    onUseServer={() => {
                      if (syncConflict) void resolveSyncConflict("server");
                      else adoptServerConflict();
                    }}
                  />
                  {syncConflict?.serverDeleted &&
                  !syncConflict.upload &&
                  !syncConflict.trash &&
                  !syncConflict.localBytes &&
                  sync?.restoreDeletedConflict ? (
                    <div className="conflict-actions">
                      <label>
                        {messages.app.deletedRecoveryPath}
                        <input
                          value={deletedRecoveryPath}
                          disabled={Boolean(deletedRecoveryTaskRef.current)}
                          onChange={(event) =>
                            setDeletedRecoveryPath(event.target.value)
                          }
                        />
                      </label>
                      <button
                        type="button"
                        disabled={
                          !documentEditable || !deletedRecoveryPath.trim()
                        }
                        onClick={() => void restoreDeletedConflict()}
                      >
                        {messages.app.restoreDeletedEdits}
                      </button>
                      {sync.discardDeletedConflict ? (
                        <button
                          type="button"
                          disabled={!documentEditable}
                          onClick={() => void discardDeletedConflict()}
                        >
                          {messages.app.discardDeletedEdits}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </fieldset>
              ) : null}
            </section>
          ) : null}
          {documentViewer === "image" && document ? (
            <ImageViewer
              onCommandsChange={setViewerCommands}
              contentUrl={documentContentUrl}
              key={document.path}
              path={document.path}
            />
          ) : documentViewer === "pdf" && document ? (
            <PdfViewer
              contentUrl={documentContentUrl}
              path={document.path}
              onCommandsChange={setViewerCommands}
            />
          ) : (documentViewer === "audio" || documentViewer === "video") &&
            document ? (
            <MediaViewer
              contentUrl={documentContentUrl}
              kind={documentViewer}
              path={document.path}
            />
          ) : documentViewer === "file" && document ? (
            <FileInfoViewer
              linkTarget={document.linkTarget}
              contentUrl={documentContentUrl}
              mediaType={document.mediaType ?? "application/octet-stream"}
              path={document.path}
              size={document.size ?? 0}
              updatedAt={document.updatedAt}
            />
          ) : document ? (
            <section
              className={`document-workspace ${
                safePreviewAvailable
                  ? "document-workspace-split"
                  : "document-workspace-single"
              }`}
              data-view-mode={effectiveDocumentViewMode}
              style={
                {
                  "--source-pane-width": `${layoutState.splitPercent}%`,
                } as CSSProperties
              }
            >
              <div className="document-source-pane">{sourceEditor}</div>
              {safePreviewAvailable && effectiveDocumentViewMode === "split" ? (
                <hr
                  aria-label={messages.app.resizePreview}
                  aria-orientation="vertical"
                  aria-valuemax={75}
                  aria-valuemin={25}
                  aria-valuenow={layoutState.splitPercent}
                  className="preview-resizer"
                  onKeyDown={(event) => {
                    if (
                      event.key !== "ArrowLeft" &&
                      event.key !== "ArrowRight"
                    ) {
                      return;
                    }
                    event.preventDefault();
                    setLayoutState((current) =>
                      adjustSplitPercent(
                        current,
                        event.key === "ArrowRight" ? 5 : -5,
                      ),
                    );
                  }}
                  onPointerDown={(event) => {
                    const workspace = event.currentTarget.parentElement;
                    const workspaceWidth =
                      workspace?.getBoundingClientRect().width ?? 0;
                    if (workspaceWidth <= 0) return;
                    event.preventDefault();
                    event.currentTarget.setPointerCapture?.(event.pointerId);
                    previewResizeRef.current = {
                      startX: event.clientX,
                      startPercent: layoutState.splitPercent,
                      workspaceWidth,
                    };
                  }}
                  tabIndex={0}
                />
              ) : null}
              {safePreviewAvailable ? (
                <div
                  className="document-preview-pane"
                  onScroll={(event) => {
                    if (documentLanguage !== "markdown") return;
                    const id = currentPreviewHeading(
                      event.currentTarget,
                      event.currentTarget.getBoundingClientRect().top,
                      event.currentTarget.scrollTop > 0 &&
                        event.currentTarget.scrollTop +
                          event.currentTarget.clientHeight >=
                          event.currentTarget.scrollHeight - 1,
                    );
                    setActiveHeading(
                      id ? { id, sessionId: document.sessionId } : null,
                    );
                    const scrollTop = event.currentTarget.scrollTop;
                    setWorkspace((current) =>
                      setWorkspaceScroll(
                        current,
                        document.path,
                        "preview",
                        scrollTop,
                      ),
                    );
                    const expectedPreview =
                      programmaticPreviewScrollRef.current;
                    if (
                      expectedPreview?.sessionId === document.sessionId &&
                      expectedPreview.expiresAt >= Date.now()
                    ) {
                      return;
                    }
                    programmaticPreviewScrollRef.current = null;
                    if (
                      effectiveDocumentViewMode !== "split" ||
                      !layoutState.scrollSyncEnabled
                    ) {
                      return;
                    }
                    const sourceOffset = sourceOffsetAtPreviewTop(
                      event.currentTarget,
                    );
                    if (sourceOffset !== null) {
                      navigateSource(sourceOffset, false);
                    }
                  }}
                  onPointerDown={() => {
                    programmaticPreviewScrollRef.current = null;
                  }}
                  onTouchStart={() => {
                    programmaticPreviewScrollRef.current = null;
                  }}
                  onWheel={() => {
                    programmaticPreviewScrollRef.current = null;
                  }}
                  ref={markdownPreviewRef}
                >
                  {documentLanguage === "markdown" ? (
                    <MarkdownPreview
                      readText={readPreviewText}
                      availablePaths={filePaths}
                      onChangeSource={
                        documentEditable
                          ? (value) => updateDocumentValue(value, true)
                          : undefined
                      }
                      onEditSource={(offset) => navigateSource(offset, true)}
                      onOpenVaultFile={openPreviewLink}
                      path={document.path}
                      source={document.value}
                    />
                  ) : (
                    <HtmlSafePreview
                      onHeadingChange={(id) =>
                        setActiveHeading(
                          id ? { id, sessionId: document.sessionId } : null,
                        )
                      }
                      initialHeadingId={
                        pendingTocNavigation?.sessionId === document.sessionId
                          ? pendingTocNavigation.id
                          : undefined
                      }
                      onOpenVaultFile={openPreviewLink}
                      readText={readPreviewText}
                      initialScrollTop={
                        activeWorkspaceTab?.previewScrollTop ?? 0
                      }
                      onScroll={(scrollTop) =>
                        setWorkspace((current) =>
                          setWorkspaceScroll(
                            current,
                            document.path,
                            "preview",
                            scrollTop,
                          ),
                        )
                      }
                      path={document.path}
                      source={document.value}
                    />
                  )}
                </div>
              ) : null}
            </section>
          ) : (
            <section
              className="empty-workspace"
              aria-label={messages.app.selectFile}
            >
              <div className="empty-workspace-mark" aria-hidden="true">
                S
              </div>
              <h2>{messages.app.workspaceWelcome}</h2>
              <p>{messages.app.selectExplorerFile}</p>
              <div className="empty-workspace-actions">
                <button
                  type="button"
                  onClick={(event) => newNote(event.currentTarget)}
                >
                  <Icon name="newFile" />
                  <span>{messages.app.newNote}</span>
                  <kbd>Alt+Shift+N</kbd>
                </button>
                <button
                  type="button"
                  onClick={() => openSwitcher("quick-open")}
                >
                  <Icon name="fileSearch" />
                  <span>{messages.app.quickOpen}</span>
                  <kbd>Alt+Shift+O</kbd>
                </button>
                <button type="button" onClick={() => openSwitcher("commands")}>
                  <Icon name="command" />
                  <span>{messages.app.commandPalette}</span>
                  <kbd>Alt+Shift+P</kbd>
                </button>
              </div>
            </section>
          )}
        </main>
        <aside
          className={`status-panel ${tocOpen ? "drawer-open" : ""} ${
            layoutState.tocCollapsed ? "panel-collapsed" : ""
          }`}
          id="right-pane-panel"
        >
          <div className="panel-heading">
            {!layoutState.tocCollapsed ? (
              <h2>{messages.app.documentInfo}</h2>
            ) : null}
            <button
              className="icon-button"
              aria-label={
                layoutState.tocCollapsed
                  ? messages.app.expandRightPane
                  : messages.settings.collapseRightPane
              }
              title={
                layoutState.tocCollapsed
                  ? messages.app.expandRightPane
                  : messages.settings.collapseRightPane
              }
              aria-expanded={!layoutState.tocCollapsed}
              onClick={() =>
                setLayoutState((current) => togglePanel(current, "toc"))
              }
              type="button"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
              >
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M15 4v16" />
                <path
                  d={
                    layoutState.tocCollapsed ? "m11 9-3 3 3 3" : "m8 9 3 3-3 3"
                  }
                />
              </svg>
            </button>
          </div>
          <div hidden={layoutState.tocCollapsed}>
            <hr
              aria-label={messages.app.resizeRightPane}
              aria-orientation="vertical"
              aria-valuemax={420}
              aria-valuemin={180}
              aria-valuenow={layoutState.tocWidth}
              className="panel-resizer panel-resizer-toc"
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
                  return;
                }
                event.preventDefault();
                setLayoutState((current) =>
                  adjustPanelWidth(
                    current,
                    "toc",
                    event.key === "ArrowRight" ? 16 : -16,
                  ),
                );
              }}
              onPointerDown={(event) => {
                event.preventDefault();
                event.currentTarget.setPointerCapture?.(event.pointerId);
                panelResizeRef.current = {
                  panel: "toc",
                  startX: event.clientX,
                  startWidth: layoutState.tocWidth,
                };
              }}
              tabIndex={0}
            />
            <div
              aria-label={messages.app.rightPane}
              className="right-pane-tabs"
              role="tablist"
            >
              <button
                aria-controls="right-pane-toc"
                aria-selected={rightPaneView === "toc"}
                id="right-pane-tab-toc"
                title={messages.workspace.toc}
                onKeyDown={(event) =>
                  handleRightPaneTabKeyDown(event, "toc", setRightPaneView)
                }
                onClick={() => setRightPaneView("toc")}
                role="tab"
                tabIndex={rightPaneView === "toc" ? 0 : -1}
                type="button"
              >
                <Icon name="outline" />
                <span className="sr-only">{messages.workspace.toc}</span>
              </button>
              <button
                aria-controls="right-pane-orphan-assets"
                aria-label={messages.app.orphanLabel(
                  scan?.orphanAssets.length ?? 0,
                )}
                aria-selected={rightPaneView === "orphan-assets"}
                id="right-pane-tab-orphan-assets"
                onKeyDown={(event) =>
                  handleRightPaneTabKeyDown(
                    event,
                    "orphan-assets",
                    setRightPaneView,
                  )
                }
                onClick={() => setRightPaneView("orphan-assets")}
                role="tab"
                tabIndex={rightPaneView === "orphan-assets" ? 0 : -1}
                title={messages.orphans.title}
                type="button"
              >
                <Icon name="attachment" />
                <span className="sr-only">
                  {messages.app.orphanCount(scan?.orphanAssets.length ?? 0)}
                </span>
              </button>
              <button
                aria-controls="right-pane-history"
                aria-selected={rightPaneView === "history"}
                id="right-pane-tab-history"
                title={messages.history.heading}
                onKeyDown={(event) =>
                  handleRightPaneTabKeyDown(event, "history", setRightPaneView)
                }
                onClick={() => setRightPaneView("history")}
                role="tab"
                tabIndex={rightPaneView === "history" ? 0 : -1}
                type="button"
              >
                <Icon name="history" />
                <span className="sr-only">{messages.history.heading}</span>
              </button>
              <button
                aria-controls="right-pane-properties"
                aria-selected={rightPaneView === "properties"}
                id="right-pane-tab-properties"
                title={messages.properties.title}
                onKeyDown={(event) =>
                  handleRightPaneTabKeyDown(
                    event,
                    "properties",
                    setRightPaneView,
                  )
                }
                onClick={() => setRightPaneView("properties")}
                role="tab"
                tabIndex={rightPaneView === "properties" ? 0 : -1}
                type="button"
              >
                <Icon name="properties" />
                <span className="sr-only">{messages.properties.title}</span>
              </button>
              <button
                aria-controls="right-pane-links"
                aria-selected={rightPaneView === "links"}
                id="right-pane-tab-links"
                title={messages.references.title}
                onKeyDown={(event) =>
                  handleRightPaneTabKeyDown(event, "links", setRightPaneView)
                }
                onClick={() => setRightPaneView("links")}
                role="tab"
                tabIndex={rightPaneView === "links" ? 0 : -1}
                type="button"
              >
                <Icon name="link" />
                <span className="sr-only">{messages.references.title}</span>
              </button>
              <button
                aria-controls="right-pane-diagnostics"
                aria-selected={rightPaneView === "diagnostics"}
                id="right-pane-tab-diagnostics"
                title={messages.app.diagnostics}
                onKeyDown={(event) =>
                  handleRightPaneTabKeyDown(
                    event,
                    "diagnostics",
                    setRightPaneView,
                  )
                }
                onClick={() => setRightPaneView("diagnostics")}
                role="tab"
                tabIndex={rightPaneView === "diagnostics" ? 0 : -1}
                type="button"
              >
                <Icon name="activity" />
                <span className="sr-only">{messages.app.diagnostics}</span>
              </button>
            </div>
            <div
              aria-labelledby="right-pane-tab-toc"
              hidden={rightPaneView !== "toc"}
              id="right-pane-toc"
              role="tabpanel"
            >
              <DocumentToc
                activeId={activeHeadingId}
                headings={documentOutline}
                kind={documentLanguage === "html" ? "html" : "markdown"}
                onNavigate={navigateToc}
              />
            </div>
            <div
              aria-labelledby="right-pane-tab-orphan-assets"
              hidden={rightPaneView !== "orphan-assets"}
              id="right-pane-orphan-assets"
              role="tabpanel"
            >
              <OrphanAssetsPane
                analysisComplete={
                  scan?.status === "complete"
                    ? scan.orphanAnalysisComplete
                    : null
                }
                assets={scan?.orphanAssets ?? []}
                error={scanError}
                refreshing={scanRefreshing}
                refreshingPath={orphanRefreshPath}
                onRefresh={rescanVault}
                onOpen={(path) => {
                  setTocOpen(false);
                  void openFile(path);
                }}
                onTrash={(path, trigger) => {
                  void beginOrphanTrash(path, trigger);
                }}
              />
            </div>
            <div
              aria-labelledby="right-pane-tab-properties"
              hidden={rightPaneView !== "properties"}
              id="right-pane-properties"
              role="tabpanel"
            >
              {documentProperties ?? (
                <section
                  aria-label={messages.properties.title}
                  className="markdown-properties-pane"
                >
                  <h2>{messages.properties.title}</h2>
                  <p>{messages.app.propertiesHelp}</p>
                </section>
              )}
            </div>
            <div
              aria-labelledby="right-pane-tab-links"
              hidden={rightPaneView !== "links"}
              id="right-pane-links"
              role="tabpanel"
            >
              <DocumentReferencesPane
                onRepair={
                  api.findLinkRepairs &&
                  api.previewLinkRepair &&
                  api.repairLinks
                    ? () => setLinkRepairOpen(true)
                    : undefined
                }
                error={referencesError}
                key={`references:${document?.sessionId ?? "none"}`}
                loading={referencesLoading || scanRefreshing}
                onOpen={(path) => {
                  setTocOpen(false);
                  void openFile(path);
                }}
                onRefresh={() => {
                  void refreshDocumentReferences();
                }}
                references={
                  documentReferences?.path === document?.path
                    ? documentReferences
                    : null
                }
              />
            </div>
            <div
              aria-labelledby="right-pane-tab-history"
              hidden={rightPaneView !== "history"}
              id="right-pane-history"
              role="tabpanel"
            >
              {rightPaneView === "history" ? (
                <RevisionHistoryPane
                  api={api}
                  current={
                    document
                      ? {
                          path: document.path,
                          revision: document.readOnly
                            ? document.revision
                            : autosave.revision,
                          content: document.readOnly
                            ? undefined
                            : document.value,
                        }
                      : null
                  }
                  visible={
                    rightPaneView === "history" &&
                    (!layoutState.tocCollapsed || tocOpen)
                  }
                  blockedReason={historyBlockedReason}
                  onRestore={(revision, expected) =>
                    mutateHistory("restore", revision, expected)
                  }
                  onUndo={(operationId, expected) =>
                    mutateHistory("undo", operationId, expected)
                  }
                  refreshToken={historyRefresh}
                />
              ) : null}
            </div>
            <div
              aria-labelledby="right-pane-tab-diagnostics"
              hidden={rightPaneView !== "diagnostics"}
              id="right-pane-diagnostics"
              role="tabpanel"
            >
              <StatusPage
                scan={scan}
                offline={!online}
                errorDetails={
                  scanError ? (
                    <>
                      <p>{scanError}</p>
                      <p>{messages.app.scanRecoveryHelp}</p>
                      <button
                        type="button"
                        disabled={scanStatusLoading || scanRefreshing}
                        onClick={() =>
                          setScanStatusAttempt((attempt) => attempt + 1)
                        }
                      >
                        {scanStatusLoading || scanRefreshing
                          ? messages.app.checkingScanStatus
                          : messages.app.retryScanStatus}
                      </button>
                    </>
                  ) : undefined
                }
                refreshing={scanRefreshing}
                onRefresh={rescanVault}
                onOpenIssue={async (issue) => {
                  if (!(await openFile(issue.path))) return;
                  if (issue.code === "missing_timestamp")
                    showRightPane("properties");
                  else if (
                    issue.code === "broken_wikilink" ||
                    issue.code === "broken_markdown_link"
                  )
                    showRightPane("links");
                  else {
                    if (
                      issue.code === "invalid_frontmatter" ||
                      issue.code === "reference_source_too_complex"
                    )
                      setDocumentViewMode("source");
                    setTocOpen(false);
                  }
                }}
              />
            </div>
          </div>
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
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submitOperation();
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                (event.nativeEvent.isComposing || event.keyCode === 229)
              )
                event.preventDefault();
            }}
          >
            <h2 id="operation-title">{operationTitle(operation)}</h2>
            {error ? <p role="alert">{error}</p> : null}
            {operation.kind === "trash" || operation.kind === "batch_trash" ? (
              <p>
                {operation.kind === "trash"
                  ? operation.path
                  : messages.explorer.selectedItems(operation.paths.length)}
              </p>
            ) : (
              <label>
                {operation.kind === "create_file"
                  ? messages.app.newFilePath
                  : operation.kind === "create_directory"
                    ? messages.app.newDirectoryPath
                    : operation.kind === "move"
                      ? messages.app.movePath
                      : operation.kind === "batch_move"
                        ? messages.app.moveDirectory
                        : messages.app.duplicatePath}
                <input
                  data-initial-focus="true"
                  disabled={operationSubmitting}
                  onChange={(event) => {
                    setOperationPath(event.currentTarget.value);
                    setError(null);
                    setMovePreview(null);
                    setBatchMovePreview(null);
                  }}
                  value={operationPath}
                />
              </label>
            )}
            {linkImpact ? (
              <section
                aria-label={messages.app.linkImpact}
                className="move-impact"
              >
                <p>{messages.app.updateLinks(linkImpact.totalOccurrences)}</p>
                <ul>
                  {linkImpact.files.map((file) => (
                    <li key={file.path}>
                      <strong>{file.path}</strong>
                      <ul>
                        {file.rewrites.map((rewrite) => (
                          <li
                            key={`${rewrite.kind}:${rewrite.oldTarget}:${rewrite.newTarget}`}
                          >
                            {rewrite.oldTarget} → {rewrite.newTarget}
                            {rewrite.occurrences > 1
                              ? messages.app.linkOccurrences(
                                  rewrite.occurrences,
                                )
                              : null}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <div className="dialog-actions">
              <button onClick={closeOperation} type="button">
                {messages.common.cancel}
              </button>
              <button
                aria-live="polite"
                disabled={operationSubmitting}
                data-initial-focus={
                  operation.kind === "trash" || operation.kind === "batch_trash"
                    ? "true"
                    : undefined
                }
                type="submit"
              >
                {operationSubmitting
                  ? messages.app.operationProcessing
                  : operation.kind === "trash"
                    ? messages.app.executeTrash
                    : operation.kind === "batch_trash"
                      ? messages.app.executeTrashItems(operation.paths.length)
                      : operation.kind === "move"
                        ? movePreview
                          ? messages.app.moveWithLinks
                          : messages.app.move
                        : operation.kind === "batch_move"
                          ? messages.app.moveItems(operation.sourcePaths.length)
                          : operation.kind === "duplicate"
                            ? messages.explorer.duplicate
                            : messages.app.create}
              </button>
            </div>
          </form>
        </dialog>
      ) : null}
    </div>
  );
}
