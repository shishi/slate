import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CreateDirectoryRequest,
  CreateFileRequest,
  DuplicateEntryRequest,
  MoveEntryRequest,
  OperationResult,
  SaveTextRequest,
  ScanStatusResponse,
  TrashEntryRequest,
  VaultFileResponse,
  VaultTreeResponse,
} from "./api/generated";
import {
  FileTree,
  type FileTreeOperation,
} from "./features/explorer/file-tree";
import { StatusPage } from "./features/status/status-page";
import { SaveState } from "./features/workspace/save-state";
import {
  SourceEditor,
  type SourceLanguage,
} from "./features/workspace/source-editor";
import { useLogicalAutosave } from "./features/workspace/use-logical-autosave";

export type BrowserApi = {
  getTree: () => Promise<VaultTreeResponse>;
  readFile: (path: string) => Promise<VaultFileResponse>;
  getScanStatus: () => Promise<ScanStatusResponse>;
  startScan: () => Promise<ScanStatusResponse>;
  saveText: (request: SaveTextRequest) => Promise<OperationResult>;
  createFile: (request: CreateFileRequest) => Promise<OperationResult>;
  createDirectory: (
    request: CreateDirectoryRequest,
  ) => Promise<OperationResult>;
  moveEntry: (request: MoveEntryRequest) => Promise<OperationResult>;
  duplicateEntry: (request: DuplicateEntryRequest) => Promise<OperationResult>;
  trashEntry: (request: TrashEntryRequest) => Promise<OperationResult>;
};

type OpenDocument = {
  path: string;
  value: string;
  revision: string;
  readOnly: boolean;
  warning?: string;
};

const audit = { actor: "user", client: "slate-web" } as const;

function operationId(): string {
  return globalThis.crypto.randomUUID();
}

function languageFor(path: string): SourceLanguage {
  const extension = path.split(".").at(-1)?.toLowerCase();
  if (extension === "md" || extension === "markdown") return "markdown";
  if (extension === "html" || extension === "htm") return "html";
  return "plain";
}

function operationTitle(operation: FileTreeOperation): string {
  switch (operation.kind) {
    case "create_file":
      return "ファイルを作成";
    case "create_directory":
      return "ディレクトリを作成";
    case "move":
      return "名前変更・移動";
    case "duplicate":
      return "複製";
    case "trash":
      return "Trashへの移動を確認";
  }
}

function initialOperationPath(operation: FileTreeOperation): string {
  if (
    operation.kind === "create_file" ||
    operation.kind === "create_directory"
  ) {
    return operation.parentPath ? `${operation.parentPath}/` : "";
  }
  if (operation.kind === "move" || operation.kind === "duplicate") {
    return operation.sourcePath;
  }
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
  if (file.kind === "text" && file.content !== undefined) {
    return {
      path,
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
    value: "",
    revision: file.revision,
    readOnly: true,
    warning:
      file.reason === "file_too_large"
        ? "ファイルが大きすぎるため読み取り専用です。"
        : "このファイル形式はソース編集できません。",
  };
}

export function App({ api }: { api: BrowserApi }) {
  const [tree, setTree] = useState<VaultTreeResponse>({ entries: [] });
  const [scan, setScan] = useState<ScanStatusResponse | null>(null);
  const [document, setDocument] = useState<OpenDocument | null>(null);
  const [treeLoading, setTreeLoading] = useState(true);
  const [fileLoading, setFileLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [operation, setOperation] = useState<FileTreeOperation | null>(null);
  const [operationPath, setOperationPath] = useState("");
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [statusCollapsed, setStatusCollapsed] = useState(false);
  const [conflictServer, setConflictServer] = useState<OpenDocument | null>(
    null,
  );
  const [conflictLoading, setConflictLoading] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [conflictResolving, setConflictResolving] = useState(false);
  const [conflictReload, setConflictReload] = useState(0);
  const selectionRequestRef = useRef(0);
  const operationDialogRef = useRef<HTMLDialogElement>(null);
  const operationTriggerRef = useRef<HTMLElement | null>(null);

  const refreshTree = useCallback(async () => {
    const nextTree = await api.getTree();
    setTree(nextTree);
  }, [api]);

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
      const path = document?.path;
      if (!path) throw new Error("missing_document_path");
      const result = await api.saveText({
        ...audit,
        operationId: operationId(),
        path,
        baseRevision: revision,
        content: value,
      });
      if (!result.revision) throw new Error("missing_saved_revision");
      return { revision: result.revision };
    },
    [api, document?.path],
  );

  const autosave = useLogicalAutosave({
    value: document?.value ?? "",
    revision: document?.revision ?? "unavailable",
    enabled: Boolean(document && !document.readOnly && !fileLoading),
    path: document?.path,
    save: saveDocument,
  });

  const openFile = useCallback(
    async (path: string) => {
      const request = selectionRequestRef.current + 1;
      selectionRequestRef.current = request;
      if (path === document?.path) {
        setFileLoading(false);
        return;
      }
      setNotice(null);
      try {
        if (document) {
          if (autosave.status === "conflict" || autosave.status === "error") {
            setNotice(
              "未解決の編集があるため、ファイルを切り替えませんでした。",
            );
            return;
          }
          const flushed = await autosave.flush();
          if (request !== selectionRequestRef.current) return;
          if (flushed.status === "error" || flushed.status === "conflict") {
            setNotice(
              "未解決の編集があるため、ファイルを切り替えませんでした。",
            );
            return;
          }
        }
        if (request !== selectionRequestRef.current) return;
        setFileLoading(true);
        const file = await api.readFile(path);
        if (request !== selectionRequestRef.current) return;
        setDocument(toOpenDocument(path, file));
      } catch {
        if (request === selectionRequestRef.current) {
          setError("ファイルを読み込めませんでした。");
        }
      } finally {
        if (request === selectionRequestRef.current) setFileLoading(false);
      }
    },
    [api, autosave, document],
  );

  const conflictPath = document?.path;

  useEffect(() => {
    if (autosave.status !== "conflict" || !conflictPath) {
      setConflictServer(null);
      setConflictError(null);
      setConflictLoading(false);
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
  }, [api, autosave.status, conflictPath, conflictReload]);

  const adoptServerConflict = () => {
    if (!conflictServer) return;
    setDocument((current) =>
      current?.path === conflictServer.path ? conflictServer : current,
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
      if (!result.revision) throw new Error("missing_saved_revision");
      autosave.resolveConflict({
        value: localValue,
        revision: result.revision,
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

  const beginOperation = (nextOperation: FileTreeOperation) => {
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
            const selectedPath = document?.path;
            const affectsDocument = Boolean(
              selectedPath &&
                isPathAtOrBelow(selectedPath, operation.sourcePath),
            );
            let savedRevision = autosave.revision;
            if (affectsDocument) {
              if (
                autosave.status === "error" ||
                autosave.status === "conflict"
              ) {
                setNotice("未解決の編集があるため、移動を中止しました。");
                return;
              }
              const flushed = await autosave.flush();
              if (flushed.status === "error" || flushed.status === "conflict") {
                setNotice("保存できなかったため、移動を中止しました。");
                return;
              }
              savedRevision = flushed.revision;
            }
            await api.moveEntry({
              ...requestAudit,
              sourcePath: operation.sourcePath,
              destinationPath: operationPath,
              baseRevision:
                selectedPath === operation.sourcePath
                  ? savedRevision
                  : undefined,
            });
            if (affectsDocument && selectedPath) {
              setDocument((current) =>
                current?.path === selectedPath
                  ? {
                      ...current,
                      path: movePath(
                        selectedPath,
                        operation.sourcePath,
                        operationPath,
                      ),
                      revision: savedRevision,
                    }
                  : current,
              );
            }
          }
          break;
        case "duplicate":
          await api.duplicateEntry({
            ...requestAudit,
            sourcePath: operation.sourcePath,
            destinationPath: operationPath,
          });
          break;
        case "trash":
          {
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
              if (flushed.status === "error" || flushed.status === "conflict") {
                setNotice(
                  "保存できなかったため、Trashへの移動を中止しました。",
                );
                return;
              }
              savedRevision = flushed.revision;
            }
            await api.trashEntry({
              ...requestAudit,
              path: operation.path,
              baseRevision:
                selectedPath === operation.path ? savedRevision : undefined,
            });
            if (affectsDocument) setDocument(null);
          }
          break;
      }
      closeOperation();
      await refreshTree();
    } catch {
      setError("操作を完了できませんでした。");
    }
  };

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
          <button onClick={() => setStatusOpen((open) => !open)} type="button">
            状態を開く
          </button>
        </nav>
      </header>
      {error ? <p role="alert">{error}</p> : null}
      {scanError ? <p role="alert">{scanError}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      <div
        className={`workspace-layout ${
          statusCollapsed ? "status-collapsed" : ""
        }`}
      >
        <aside
          className={`explorer-panel ${explorerOpen ? "drawer-open" : ""}`}
        >
          <h2>Explorer</h2>
          {treeLoading ? (
            <p>ファイル一覧を読み込み中</p>
          ) : (
            <FileTree
              entries={tree.entries}
              onOpen={(path) => void openFile(path)}
              onOperation={beginOperation}
              selectedPath={document?.path ?? null}
              showHidden={false}
            />
          )}
        </aside>
        <main className="editor-panel">
          <div className="editor-toolbar">
            <strong>{document?.path ?? "ファイルを選択してください"}</strong>
            <SaveState status={autosave.status} />
          </div>
          {fileLoading ? <p>ファイルを読み込み中</p> : null}
          {document?.warning ? <p role="status">{document.warning}</p> : null}
          {autosave.status === "conflict" && document ? (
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
              {conflictServer ? (
                <div className="conflict-actions">
                  <button
                    disabled={conflictResolving}
                    onClick={adoptServerConflict}
                    type="button"
                  >
                    サーバー版を採用
                  </button>
                  <button
                    disabled={conflictResolving || conflictServer.readOnly}
                    onClick={() => void overwriteConflict()}
                    type="button"
                  >
                    ローカル版で上書き
                  </button>
                </div>
              ) : null}
            </section>
          ) : null}
          {document ? (
            <SourceEditor
              documentKey={document.path}
              key={document.path}
              language={languageFor(document.path)}
              onBlur={() => void autosave.flush()}
              onChange={(value) =>
                setDocument((current) =>
                  current ? { ...current, value } : current,
                )
              }
              readOnly={document.readOnly}
              value={document.value}
            />
          ) : (
            <p className="empty-workspace">
              Explorerからファイルを選択してください。
            </p>
          )}
        </main>
        <aside
          className={`status-panel ${statusOpen ? "drawer-open" : ""} ${
            statusCollapsed ? "panel-collapsed" : ""
          }`}
        >
          <button
            aria-expanded={!statusCollapsed}
            onClick={() => setStatusCollapsed((collapsed) => !collapsed)}
            type="button"
          >
            {statusCollapsed ? "状態パネルを展開" : "状態パネルを折りたたむ"}
          </button>
          {!statusCollapsed ? <StatusPage scan={scan} /> : null}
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
