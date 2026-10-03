import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  OperationResult,
  TrashListResponse,
  TrashListResponseItemsItem,
} from "../../api/generated";

type TrashPaneProps = {
  listTrash: () => Promise<TrashListResponse>;
  restoreTrash: (
    trashId: string,
    baseRevision: string,
    destinationPath?: string,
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

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    return String(error.code);
  }
  return error instanceof Error ? error.message : "trash_operation_failed";
}

function displayError(code: string): string {
  switch (code) {
    case "destination_exists":
      return "元の場所は使用中です。別の復元先を指定してください。";
    case "vault_path_not_found":
      return "Trashの対象が見つかりません。一覧を更新してください。";
    case "revision_conflict":
      return "Trashの内容が一覧表示後に変わりました。一覧を更新してください。";
    default:
      return `操作に失敗しました: ${code}`;
  }
}

export function TrashPane({
  listTrash,
  onRestored,
  purgeTrash,
  restoreTrash,
}: TrashPaneProps) {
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
      setItems(next.items);
      setSelectedId((current) =>
        next.items.some(({ trashId }) => trashId === current)
          ? current
          : (next.items[0]?.trashId ?? null),
      );
      setError(null);
    } catch (nextError) {
      setError(displayError(errorCode(nextError)));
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
      );
      setPendingAction(null);
      setPendingTarget(null);
      await refresh();
      onRestored(result);
    } catch (nextError) {
      const code = errorCode(nextError);
      setError(displayError(code));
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
      await purgeTrash(target.trashId, target.revision);
      setPendingAction(null);
      setPendingTarget(null);
      await refresh();
    } catch (nextError) {
      setError(displayError(errorCode(nextError)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Trash" className="trash-pane">
      <div className="trash-toolbar">
        <span>{items.length}件</span>
        <button
          disabled={loading || busy}
          onClick={() => void refresh()}
          type="button"
        >
          更新
        </button>
      </div>
      {loading && items.length === 0 ? <p>Trashを読み込み中</p> : null}
      {!loading && items.length === 0 ? <p>Trashは空です</p> : null}
      {items.length > 0 ? (
        <div aria-label="Trashの項目" className="trash-list" role="listbox">
          {items.map((item) => (
            <button
              aria-selected={item.trashId === selectedId}
              className="trash-item"
              key={item.trashId}
              onClick={() => setSelectedId(item.trashId)}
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
                <small>{item.originalPath ?? "元のパスは不明"}</small>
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
          元の場所へ復元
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
          別の場所へ復元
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
          完全に削除
        </button>
      </div>
      {pendingAction === "restore_as" && pendingTarget ? (
        <div aria-label="別の場所へ復元" className="trash-dialog" role="dialog">
          <label>
            復元先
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
              キャンセル
            </button>
            <button
              disabled={!destinationPath.trim() || busy}
              onClick={() =>
                void runRestore(destinationPath.trim(), pendingTarget)
              }
              type="button"
            >
              この場所へ復元
            </button>
          </div>
        </div>
      ) : null}
      {pendingAction === "purge" && pendingTarget ? (
        <div aria-label="完全削除の確認" className="trash-dialog" role="dialog">
          <p>
            {pendingTarget.originalPath ?? pendingTarget.trashId}{" "}
            を完全に削除します。元に戻せません。
          </p>
          <div className="dialog-actions">
            <button
              onClick={() => {
                setPendingAction(null);
                setPendingTarget(null);
              }}
              type="button"
            >
              キャンセル
            </button>
            <button
              className="danger-button"
              disabled={busy}
              onClick={() => void runPurge()}
              type="button"
            >
              完全削除を実行
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
