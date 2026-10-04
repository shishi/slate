import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { McpActivityResponse } from "../../api/generated";
import { ja } from "../../ui/ja";

export function ActivityPanel({
  getActivity,
  onClose,
}: {
  getActivity: (beforeId?: number) => Promise<McpActivityResponse>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [cursors, setCursors] = useState<Array<number | undefined>>([
    undefined,
  ]);
  const beforeId = cursors.at(-1);
  const [refresh, setRefresh] = useState(0);
  const [page, setPage] = useState<McpActivityResponse>({ entries: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    return () => {
      if (dialog.open && typeof dialog.close === "function") dialog.close();
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: explicit refresh rereads the current cursor.
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(false);
    void getActivity(beforeId)
      .then((value) => {
        if (active) setPage(value);
      })
      .catch(() => {
        if (active) setError(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [getActivity, beforeId, refresh]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="activity-title"
      className="operation-dialog activity-dialog"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <h2 id="activity-title">{ja.activity.title}</h2>
        <button type="button" onClick={onClose}>
          {ja.common.close}
        </button>
      </header>
      <p>{ja.activity.scope}</p>
      <button
        type="button"
        disabled={loading}
        onClick={() => {
          setCursors([undefined]);
          setRefresh((value) => value + 1);
        }}
      >
        {ja.activity.refresh}
      </button>
      {loading ? <p role="status">{ja.activity.loading}</p> : null}
      {error ? <p role="alert">{ja.activity.failed}</p> : null}
      {!loading && !error && page.entries.length === 0 ? (
        <p>{ja.activity.empty}</p>
      ) : null}
      {page.entries.length ? (
        <div className="activity-table">
          <table>
            <thead>
              <tr>
                <th>{ja.activity.date}</th>
                <th>{ja.activity.client}</th>
                <th>{ja.activity.tool}</th>
                <th>{ja.activity.target}</th>
                <th>{ja.activity.result}</th>
                <th>{ja.activity.operation}</th>
                <th>{ja.activity.revision}</th>
              </tr>
            </thead>
            <tbody>
              {page.entries.map((entry) => (
                <tr key={entry.id}>
                  <td>
                    <time dateTime={entry.occurredAt}>
                      {new Date(entry.occurredAt).toLocaleString("ja-JP")}
                    </time>
                  </td>
                  <td>{entry.client}</td>
                  <td>{entry.tool}</td>
                  <td>{entry.target}</td>
                  <td>
                    {entry.success ? ja.activity.success : ja.activity.failure}
                  </td>
                  <td>{entry.operationId ?? "—"}</td>
                  <td>{entry.revision ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="dialog-actions">
        <button
          type="button"
          disabled={loading || cursors.length === 1}
          onClick={() => setCursors((current) => current.slice(0, -1))}
        >
          {ja.activity.newer}
        </button>
        <button
          type="button"
          disabled={loading || error || page.nextCursor === undefined}
          onClick={() => setCursors((current) => [...current, page.nextCursor])}
        >
          {ja.activity.older}
        </button>
      </div>
    </dialog>
  );
}
