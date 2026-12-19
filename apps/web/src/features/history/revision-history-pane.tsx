import { MergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { useEffect, useRef, useState } from "react";
import { ApiError, PendingMutationError } from "../../api/client";
import type {
  RevisionListResponse,
  RevisionReadResponse,
} from "../../api/generated";
import { locale } from "../../ui/language";
import { messages } from "../../ui/messages";
import { PreviewDialog } from "../../ui/preview-dialog";

export type HistoryDocument = {
  path: string;
  revision: string;
  content?: string;
};

export function TextComparison({
  before,
  current,
  label = messages.history.comparison,
  caption = messages.history.comparisonCaption,
}: {
  before: string;
  current: string;
  label?: string;
  caption?: string;
}) {
  const parent = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!parent.current) return;
    const extensions = [
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      lineNumbers(),
      EditorView.lineWrapping,
    ];
    const view = new MergeView({
      parent: parent.current,
      a: { doc: before, extensions },
      b: { doc: current, extensions },
    });
    return () => view.destroy();
  }, [before, current]);
  return (
    <section aria-label={label} className="revision-comparison">
      <p>{caption}</p>
      <div ref={parent} />
    </section>
  );
}

export function RevisionHistoryPane({
  api,
  current,
  visible,
  blockedReason,
  onRestore,
  onUndo,
  refreshToken,
}: {
  api: {
    listRevisions?: (path: string) => Promise<RevisionListResponse>;
    readRevision?: (
      path: string,
      revision: string,
    ) => Promise<RevisionReadResponse>;
  };
  current: HistoryDocument | null;
  visible: boolean;
  blockedReason: string | null;
  onRestore: (
    revision: string,
    expected: HistoryDocument,
  ) => Promise<string | undefined>;
  onUndo: (
    operationId: string,
    expected: HistoryDocument,
  ) => Promise<string | undefined>;
  refreshToken: number;
}) {
  const [rows, setRows] = useState<RevisionListResponse["revisions"]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [historical, setHistorical] = useState<RevisionReadResponse | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<{
    kind: "restore" | "undo";
    target: string;
    expected: HistoryDocument;
  } | null>(null);
  const latest = useRef({ current, blockedReason });
  latest.current = { current, blockedReason };
  const path = current?.path;
  const revision = current?.revision;
  const content = current?.content;
  // biome-ignore lint/correctness/useExhaustiveDependencies: edits, file changes, and blocking states invalidate a confirmation
  useEffect(() => {
    setConfirmation(null);
  }, [path, revision, content, blockedReason]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset file-specific history when the active path changes
  useEffect(() => {
    setSelected(null);
    setPreviewOpen(false);
    setHistorical(null);
    setRows([]);
    setError(null);
    setNotice(null);
  }, [path]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: completed saves and explicit refreshes invalidate the list
  useEffect(() => {
    if (!visible || !path || !api.listRevisions) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    void api
      .listRevisions(path)
      .then(
        (result) => {
          if (active) setRows(result.revisions);
        },
        () => {
          if (active) setError(messages.history.loadFailed);
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api.listRevisions, path, revision, visible, refresh, refreshToken]);
  useEffect(() => {
    setHistorical(null);
    if (!visible || !path || !selected || !api.readRevision) {
      setReading(false);
      return;
    }
    let active = true;
    setReading(true);
    setError(null);
    void api
      .readRevision(path, selected)
      .then(
        (result) => {
          if (active) setHistorical(result);
        },
        () => {
          if (active) setError(messages.history.versionFailed);
        },
      )
      .finally(() => {
        if (active) setReading(false);
      });
    return () => {
      active = false;
    };
  }, [api.readRevision, path, selected, visible]);
  const execute = async () => {
    const pending = confirmation;
    const live = latest.current;
    if (
      !pending ||
      busy ||
      live.blockedReason ||
      !live.current ||
      live.current.path !== pending.expected.path ||
      live.current.revision !== pending.expected.revision ||
      live.current.content !== pending.expected.content
    )
      return;
    setConfirmation(null);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const warning =
        pending.kind === "restore"
          ? await onRestore(pending.target, pending.expected)
          : await onUndo(pending.target, pending.expected);
      if (latest.current.current?.path === pending.expected.path) {
        setNotice(
          warning ??
            (pending.kind === "restore"
              ? messages.history.restored
              : messages.history.undone),
        );
        setRefresh((value) => value + 1);
      }
    } catch (error) {
      if (latest.current.current?.path === pending.expected.path)
        setError(
          error instanceof PendingMutationError
            ? messages.app.operationUnconfirmed
            : error instanceof ApiError && error.code.endsWith("_partial")
              ? messages.app.operationPartiallyCompleted
              : messages.history.operationFailed,
        );
    } finally {
      setBusy(false);
    }
  };
  const latestRow = rows[0];
  const undoable =
    latestRow &&
    latestRow.revision === revision &&
    (latestRow.kind === "save" || latestRow.kind === "restore_revision")
      ? latestRow
      : null;
  return (
    <section
      aria-label={messages.history.title}
      className="revision-history-pane"
    >
      <h2>{messages.history.heading}</h2>
      {!current ? (
        <p>{messages.history.openFile}</p>
      ) : !api.listRevisions || !api.readRevision ? (
        <p>{messages.history.unavailable}</p>
      ) : (
        <>
          <button
            type="button"
            disabled={loading || busy}
            onClick={() => setRefresh((value) => value + 1)}
          >
            {messages.history.refresh}
          </button>
          {loading || reading ? (
            <p role="status">{messages.history.loading}</p>
          ) : null}
          {error &&
          (!previewOpen || error !== messages.history.versionFailed) ? (
            <p role="alert">{error}</p>
          ) : null}
          {notice ? <p role="status">{notice}</p> : null}
          {blockedReason ? <p>{blockedReason}</p> : null}
          {undoable ? (
            <button
              type="button"
              disabled={!!blockedReason || busy || loading}
              onClick={() =>
                setConfirmation({
                  kind: "undo",
                  target: undoable.operationId,
                  expected: current,
                })
              }
            >
              {messages.history.undo}
            </button>
          ) : null}
          {!loading && rows.length === 0 && !error ? (
            <p>{messages.history.empty}</p>
          ) : null}
          <ol className="revision-list">
            {rows.map((row) => (
              <li key={`${row.operationId}:${row.revision}`}>
                <button
                  type="button"
                  aria-pressed={selected === row.revision}
                  disabled={!row.available || busy}
                  onClick={() => {
                    setSelected(row.revision);
                    setPreviewOpen(true);
                    setNotice(null);
                  }}
                >
                  <time dateTime={row.observedAt}>
                    {new Date(row.observedAt).toLocaleString(locale)}
                  </time>
                  {" · "}
                  {row.actor} / {row.client}
                  {" · "}
                  {Object.hasOwn(messages.history.kinds, row.kind)
                    ? messages.history.kinds[
                        row.kind as keyof typeof messages.history.kinds
                      ]
                    : row.kind}
                  {" · "}
                  {row.revision.slice(0, 8)}
                </button>
                {!row.available ? (
                  <span>{messages.history.contentUnavailable}</span>
                ) : null}
              </li>
            ))}
          </ol>
          {previewOpen && visible && selected ? (
            <PreviewDialog
              title={messages.history.comparison}
              side="right"
              onClose={() => setPreviewOpen(false)}
            >
              <strong>
                {current.path} · {selected.slice(0, 12)}
              </strong>
              {reading ? <p role="status">{messages.history.loading}</p> : null}
              {error === messages.history.versionFailed ? (
                <p role="alert">{error}</p>
              ) : null}
              {historical ? (
                historical.kind === "text" &&
                historical.content !== undefined &&
                current.content !== undefined ? (
                  <TextComparison
                    before={historical.content}
                    current={current.content}
                  />
                ) : (
                  <p>
                    {messages.history.binaryInfo(
                      historical.mediaType ?? messages.history.binary,
                      historical.size.toLocaleString(locale),
                    )}
                  </p>
                )
              ) : null}
            </PreviewDialog>
          ) : null}
          {historical && selected ? (
            <>
              <a
                download
                href={`/api/v1/revisions/content?${new URLSearchParams({ path: current.path, revision: selected })}`}
              >
                {messages.history.download}
              </a>
              <button
                type="button"
                disabled={
                  !!blockedReason ||
                  busy ||
                  loading ||
                  selected === current.revision
                }
                onClick={() =>
                  setConfirmation({
                    kind: "restore",
                    target: selected,
                    expected: current,
                  })
                }
              >
                {messages.history.restore}
              </button>
            </>
          ) : null}
          {confirmation ? (
            <div
              role="dialog"
              aria-label={
                confirmation.kind === "restore"
                  ? messages.history.confirmRestore
                  : messages.history.confirmUndo
              }
            >
              <p>
                {messages.history.confirmPath(confirmation.expected.path)}
                {confirmation.kind === "restore"
                  ? messages.history.replaceVersion(
                      confirmation.target.slice(0, 12),
                    )
                  : messages.history.returnBefore}
              </p>
              <button
                type="button"
                disabled={busy || !!blockedReason}
                onClick={() => void execute()}
              >
                {confirmation.kind === "restore"
                  ? messages.history.executeRestore
                  : messages.history.executeUndo}
              </button>
              <button type="button" onClick={() => setConfirmation(null)}>
                {messages.common.cancel}
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
