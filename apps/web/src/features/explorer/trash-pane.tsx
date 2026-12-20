import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, PendingMutationError } from "../../api/client";
import type {
  OperationResult,
  TrashListResponse,
  TrashListResponseItemsItem,
  VaultFileResponse,
  VaultTreeResponse,
} from "../../api/generated";
import { locale } from "../../ui/language";
import { messages } from "../../ui/messages";
import { compareExtensions, pathBasename } from "./file-name";
import { TrashPreview } from "./trash-preview";

type TrashPaneProps = {
  readFile?: (path: string) => Promise<VaultFileResponse>;
  listTree?: () => Promise<VaultTreeResponse>;
  listTrash: () => Promise<TrashListResponse>;
  restoreTrash: (
    trashId: string,
    baseRevision: string,
    destinationPath?: string,
    originalPath?: string,
  ) => Promise<OperationResult>;
  purgeTrash: (
    trashId: string,
    baseRevision: string,
  ) => Promise<OperationResult>;
  onRestored: (result: OperationResult) => void;
};

type PendingAction = "restore_as" | "purge" | null;
type TrashSortOrder = "name" | "deleted" | "type";

const TRASH_PREFERENCES_KEY = "slate.trash.preferences.v1";

function loadSortOrder(): TrashSortOrder {
  try {
    const stored = JSON.parse(
      localStorage.getItem(TRASH_PREFERENCES_KEY) ?? "null",
    ) as { sortOrder?: unknown } | null;
    return stored?.sortOrder === "name" || stored?.sortOrder === "type"
      ? stored.sortOrder
      : "deleted";
  } catch {
    return "deleted";
  }
}

function saveSortOrder(sortOrder: TrashSortOrder): void {
  try {
    localStorage.setItem(TRASH_PREFERENCES_KEY, JSON.stringify({ sortOrder }));
  } catch {
    // Browser storage may be unavailable; the in-memory preference remains usable.
  }
}

function compareNames(
  left: TrashListResponseItemsItem,
  right: TrashListResponseItemsItem,
): number {
  return pathBasename(left.originalPath ?? left.trashId).localeCompare(
    pathBasename(right.originalPath ?? right.trashId),
    locale,
    { numeric: true, sensitivity: "base" },
  );
}

function sortTrashItems(
  items: TrashListResponseItemsItem[],
  sortOrder: TrashSortOrder,
): TrashListResponseItemsItem[] {
  return [...items].sort((left, right) => {
    if (sortOrder === "deleted") {
      const leftTime = left.trashedAt ? Date.parse(left.trashedAt) : NaN;
      const rightTime = right.trashedAt ? Date.parse(right.trashedAt) : NaN;
      const leftHasTime = Number.isFinite(leftTime);
      const rightHasTime = Number.isFinite(rightTime);
      if (leftHasTime !== rightHasTime) return leftHasTime ? -1 : 1;
      if (leftHasTime && rightTime !== leftTime) return rightTime - leftTime;
      return compareNames(left, right);
    }

    const leftIsDirectory = left.type === "directory";
    const rightIsDirectory = right.type === "directory";
    if (leftIsDirectory !== rightIsDirectory) {
      return leftIsDirectory ? -1 : 1;
    }
    if (leftIsDirectory) return compareNames(left, right);

    if (sortOrder === "type") {
      const leftName = pathBasename(left.originalPath ?? left.trashId);
      const rightName = pathBasename(right.originalPath ?? right.trashId);
      const difference = compareExtensions(leftName, rightName);
      if (difference !== 0) return difference;
    }
    return compareNames(left, right);
  });
}

function formatTrashedAt(value: string): string {
  return new Date(value).toLocaleString(locale);
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    return String(error.code);
  }
  return error instanceof Error ? error.message : "trash_operation_failed";
}

function displayError(code: string): string {
  switch (code) {
    case "destination_exists":
      return messages.trash.occupied;
    case "vault_path_not_found":
      return messages.trash.missing;
    case "revision_conflict":
      return messages.trash.changed;
    default:
      return messages.trash.failed(code);
  }
}

export function TrashPane({
  readFile,
  listTree,
  listTrash,
  onRestored,
  purgeTrash,
  restoreTrash,
}: TrashPaneProps) {
  const [sortOrder, setSortOrder] = useState(loadSortOrder);
  const sortOrderRef = useRef(sortOrder);
  const [preview, setPreview] = useState<TrashListResponseItemsItem | null>(
    null,
  );
  const [items, setItems] = useState<TrashListResponseItemsItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unread = loading || error === messages.trash.loadFailed;
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [pendingTarget, setPendingTarget] =
    useState<TrashListResponseItemsItem | null>(null);
  const [destinationPath, setDestinationPath] = useState("");
  const selected = useMemo(
    () => items.find(({ trashId }) => trashId === selectedId) ?? null,
    [items, selectedId],
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const next = await listTrash();
      const sortedItems = sortTrashItems(next.items, sortOrderRef.current);
      setItems(sortedItems);
      setPreview(
        (current) =>
          sortedItems.find((item) => item.trashId === current?.trashId) ?? null,
      );
      setSelectedId((current) =>
        sortedItems.some(({ trashId }) => trashId === current)
          ? current
          : (sortedItems[0]?.trashId ?? null),
      );
      setError(null);
    } catch {
      setError(messages.trash.loadFailed);
    } finally {
      setLoading(false);
    }
  }, [listTrash]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const runRestore = async (destination?: string, target = selected) => {
    if (!target?.revision || target.type === "unsupported") return;
    setBusy(true);
    setError(null);
    try {
      const result = await restoreTrash(
        target.trashId,
        target.revision,
        destination,
        target.originalPath,
      );
      setPendingAction(null);
      setPendingTarget(null);
      if (result.warnings.includes("replica_refresh_pending")) {
        void refresh();
        onRestored(result);
        return;
      }
      await refresh();
      onRestored(result);
    } catch (nextError) {
      const code = errorCode(nextError);
      setError(
        nextError instanceof PendingMutationError
          ? messages.app.operationUnconfirmed
          : nextError instanceof ApiError && nextError.code.endsWith("_partial")
            ? messages.app.operationPartiallyCompleted
            : displayError(code),
      );
      if (code === "destination_exists") {
        setDestinationPath(target.originalPath ?? "");
        setPendingAction("restore_as");
        setPendingTarget(target);
      }
    } finally {
      setBusy(false);
    }
  };

  const runPurge = async (target = pendingTarget) => {
    if (!target?.revision) return;
    setBusy(true);
    setError(null);
    try {
      const result = await purgeTrash(target.trashId, target.revision);
      setPendingAction(null);
      setPendingTarget(null);
      if (result.warnings.includes("replica_refresh_pending")) {
        void refresh();
        setError(messages.app.operationRefreshPending);
        return;
      }
      await refresh();
    } catch (nextError) {
      setError(
        nextError instanceof PendingMutationError
          ? messages.app.operationUnconfirmed
          : displayError(errorCode(nextError)),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label={messages.trash.title} className="trash-pane">
      <div className="trash-toolbar">
        <span>
          {unread && items.length === 0
            ? null
            : messages.trash.count(items.length)}
        </span>
        <label className="sort-control">
          <select
            aria-label={messages.explorer.sort}
            onChange={(event) => {
              const next = event.currentTarget.value as TrashSortOrder;
              sortOrderRef.current = next;
              setSortOrder(next);
              saveSortOrder(next);
              setItems((current) => sortTrashItems(current, next));
            }}
            value={sortOrder}
          >
            <option value="name">{messages.explorer.name}</option>
            <option value="deleted">{messages.trash.deletedAt}</option>
            <option value="type">{messages.media.type}</option>
          </select>
        </label>
        <button
          disabled={loading || busy}
          onClick={() => void refresh()}
          type="button"
        >
          {messages.trash.refresh}
        </button>
      </div>
      {loading && items.length === 0 ? <p>{messages.trash.loading}</p> : null}
      {!unread && items.length === 0 ? <p>{messages.trash.empty}</p> : null}
      {items.length > 0 ? (
        <div
          aria-label={messages.trash.items}
          className="trash-list"
          role="listbox"
        >
          {items.map((item) => (
            <button
              aria-selected={item.trashId === selectedId}
              className="trash-item"
              key={item.trashId}
              onClick={() => {
                setSelectedId(item.trashId);
                if (!busy)
                  setPreview(
                    readFile && listTree && item.type !== "unsupported"
                      ? item
                      : null,
                  );
              }}
              role="option"
              type="button"
            >
              <span aria-hidden="true" className="trash-item-icon">
                {item.type === "directory"
                  ? "▾"
                  : item.type === "symlink"
                    ? "↗"
                    : item.type === "file"
                      ? "◇"
                      : "?"}
              </span>
              <span>
                <strong>
                  {pathBasename(item.originalPath ?? item.trashId)}
                </strong>
                <small>{item.originalPath ?? messages.trash.unknownPath}</small>
                {item.trashedAt &&
                Number.isFinite(Date.parse(item.trashedAt)) ? (
                  <small>
                    <time dateTime={item.trashedAt}>
                      {formatTrashedAt(item.trashedAt)}
                    </time>
                  </small>
                ) : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {preview && readFile && listTree ? (
        <TrashPreview
          key={preview.trashId}
          item={preview}
          readFile={readFile}
          listTree={listTree}
          onClose={() => setPreview(null)}
        />
      ) : null}
      <div className="trash-actions">
        <button
          disabled={
            !selected?.originalPath ||
            !selected.revision ||
            selected.type === "unsupported" ||
            busy
          }
          onClick={() => void runRestore()}
          type="button"
        >
          {messages.trash.restoreOriginal}
        </button>
        <button
          disabled={
            !selected?.revision || selected.type === "unsupported" || busy
          }
          onClick={() => {
            setDestinationPath(selected?.originalPath ?? "");
            setPendingAction("restore_as");
            setPendingTarget(selected);
          }}
          type="button"
        >
          {messages.trash.restoreElsewhere}
        </button>
        <button
          className="danger-button"
          disabled={!selected?.revision || busy}
          onClick={() => {
            setPendingAction("purge");
            setPendingTarget(selected);
          }}
          type="button"
        >
          {messages.trash.purge}
        </button>
      </div>
      {pendingAction === "restore_as" && pendingTarget ? (
        <div
          aria-label={messages.trash.restoreElsewhere}
          className="trash-dialog"
          role="dialog"
        >
          <label>
            {messages.trash.destination}
            <input
              onChange={(event) =>
                setDestinationPath(event.currentTarget.value)
              }
              value={destinationPath}
            />
          </label>
          <div className="dialog-actions">
            <button
              onClick={() => {
                setPendingAction(null);
                setPendingTarget(null);
              }}
              type="button"
            >
              {messages.common.cancel}
            </button>
            <button
              disabled={!destinationPath.trim() || busy}
              onClick={() =>
                void runRestore(destinationPath.trim(), pendingTarget)
              }
              type="button"
            >
              {messages.trash.restoreHere}
            </button>
          </div>
        </div>
      ) : null}
      {pendingAction === "purge" && pendingTarget ? (
        <div
          aria-label={messages.trash.confirmPurge}
          className="trash-dialog"
          role="dialog"
        >
          <p>
            {messages.trash.purgeWarning(
              pendingTarget.originalPath ?? pendingTarget.trashId,
            )}
          </p>
          <div className="dialog-actions">
            <button
              onClick={() => {
                setPendingAction(null);
                setPendingTarget(null);
              }}
              type="button"
            >
              {messages.common.cancel}
            </button>
            <button
              className="danger-button"
              disabled={busy}
              onClick={() => void runPurge()}
              type="button"
            >
              {messages.trash.executePurge}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
