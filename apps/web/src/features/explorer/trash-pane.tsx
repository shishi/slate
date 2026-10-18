import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, PendingMutationError } from "../../api/client";
import type {
  OperationResult,
  TrashListResponse,
  TrashListResponseItemsItem,
  VaultFileResponse,
  VaultTreeResponse,
} from "../../api/generated";
import { ja } from "../../ui/ja";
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

function basename(path: string): string {
  return path.split("/").at(-1) ?? path;
}

function sortTrashItems(
  items: TrashListResponseItemsItem[],
): TrashListResponseItemsItem[] {
  return [...items].sort((left, right) => {
    const leftTime = left.trashedAt ? Date.parse(left.trashedAt) : NaN;
    const rightTime = right.trashedAt ? Date.parse(right.trashedAt) : NaN;
    const leftHasTime = Number.isFinite(leftTime);
    const rightHasTime = Number.isFinite(rightTime);
    if (leftHasTime !== rightHasTime) return leftHasTime ? -1 : 1;
    if (!leftHasTime || leftTime === rightTime) return 0;
    return rightTime - leftTime;
  });
}

function formatTrashedAt(value: string): string {
  return new Date(value).toLocaleString("ja-JP");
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
      return ja.trash.occupied;
    case "vault_path_not_found":
      return ja.trash.missing;
    case "revision_conflict":
      return ja.trash.changed;
    default:
      return ja.trash.failed(code);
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
  const [preview, setPreview] = useState<TrashListResponseItemsItem | null>(
    null,
  );
  const [items, setItems] = useState<TrashListResponseItemsItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
      const sortedItems = sortTrashItems(next.items);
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
      setError(ja.trash.loadFailed);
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
          ? ja.app.operationUnconfirmed
          : nextError instanceof ApiError && nextError.code.endsWith("_partial")
            ? ja.app.operationPartiallyCompleted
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
        setError(ja.app.operationRefreshPending);
        return;
      }
      await refresh();
    } catch (nextError) {
      setError(
        nextError instanceof PendingMutationError
          ? ja.app.operationUnconfirmed
          : displayError(errorCode(nextError)),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label={ja.trash.title} className="trash-pane">
      <div className="trash-toolbar">
        <span>{ja.trash.count(items.length)}</span>
        <button
          disabled={loading || busy}
          onClick={() => void refresh()}
          type="button"
        >
          {ja.trash.refresh}
        </button>
      </div>
      {loading && items.length === 0 ? <p>{ja.trash.loading}</p> : null}
      {!loading && items.length === 0 ? <p>{ja.trash.empty}</p> : null}
      {items.length > 0 ? (
        <div aria-label={ja.trash.items} className="trash-list" role="listbox">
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
                <strong>{basename(item.originalPath ?? item.trashId)}</strong>
                <small>{item.originalPath ?? ja.trash.unknownPath}</small>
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
          {ja.trash.restoreOriginal}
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
          {ja.trash.restoreElsewhere}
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
          {ja.trash.purge}
        </button>
      </div>
      {pendingAction === "restore_as" && pendingTarget ? (
        <div
          aria-label={ja.trash.restoreElsewhere}
          className="trash-dialog"
          role="dialog"
        >
          <label>
            {ja.trash.destination}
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
              {ja.common.cancel}
            </button>
            <button
              disabled={!destinationPath.trim() || busy}
              onClick={() =>
                void runRestore(destinationPath.trim(), pendingTarget)
              }
              type="button"
            >
              {ja.trash.restoreHere}
            </button>
          </div>
        </div>
      ) : null}
      {pendingAction === "purge" && pendingTarget ? (
        <div
          aria-label={ja.trash.confirmPurge}
          className="trash-dialog"
          role="dialog"
        >
          <p>
            {ja.trash.purgeWarning(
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
              {ja.common.cancel}
            </button>
            <button
              className="danger-button"
              disabled={busy}
              onClick={() => void runPurge()}
              type="button"
            >
              {ja.trash.executePurge}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
