import { MergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { useEffect, useRef, useState } from "react";
import type {
  RevisionListResponse,
  RevisionReadResponse,
} from "../../api/generated";

export type HistoryDocument = {
  path: string;
  revision: string;
  content?: string;
};

export function TextComparison({
  before,
  current,
  label = "履歴と現在の比較",
  caption = "選択した版 / 現在の内容",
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
          if (active)
            setError(
              "履歴を取得できませんでした。接続を確認して更新してください。",
            );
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
          if (active) setError("この版の内容を取得できませんでした。");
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
              ? "復元しました。"
              : "取り消しました。"),
        );
        setRefresh((value) => value + 1);
      }
    } catch {
      if (latest.current.current?.path === pending.expected.path)
        setError(
          "履歴の操作に失敗しました。現在の内容を確認して再試行してください。",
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
    <section aria-label="変更履歴" className="revision-history-pane">
      <h2>履歴</h2>
      {!current ? (
        <p>履歴を確認するファイルを開いてください。</p>
      ) : !api.listRevisions || !api.readRevision ? (
        <p>履歴を利用できません。</p>
      ) : (
        <>
          <button
            type="button"
            disabled={loading || busy}
            onClick={() => setRefresh((value) => value + 1)}
          >
            履歴を更新
          </button>
          {loading || reading ? <p role="status">履歴を読み込み中</p> : null}
          {error ? <p role="alert">{error}</p> : null}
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
              直前の保存・復元を取り消す
            </button>
          ) : null}
          {!loading && rows.length === 0 && !error ? (
            <p>保持された履歴はありません。</p>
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
                    setNotice(null);
                  }}
                >
                  <time dateTime={row.observedAt}>
                    {new Date(row.observedAt).toLocaleString()}
                  </time>
                  {" · "}
                  {row.actor} / {row.client}
                  {" · "}
                  {row.kind}
                  {" · "}
                  {row.revision.slice(0, 8)}
                </button>
                {!row.available ? <span>内容未保持（復元不可）</span> : null}
              </li>
            ))}
          </ol>
          {historical && selected ? (
            <>
              {historical.kind === "text" &&
              historical.content !== undefined &&
              current.content !== undefined ? (
                <TextComparison
                  before={historical.content}
                  current={current.content}
                />
              ) : (
                <p>
                  この版: {historical.mediaType ?? "バイナリ"} /{" "}
                  {historical.size.toLocaleString()} bytes（テキスト比較不可）
                </p>
              )}
              <a
                download
                href={`/api/v1/revisions/content?${new URLSearchParams({ path: current.path, revision: selected })}`}
              >
                この版をダウンロード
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
                この版を復元
              </button>
            </>
          ) : null}
          {confirmation ? (
            <div
              role="dialog"
              aria-label={
                confirmation.kind === "restore"
                  ? "履歴の復元を確認"
                  : "履歴操作の取り消しを確認"
              }
            >
              <p>
                {confirmation.expected.path} の現在の内容を
                {confirmation.kind === "restore"
                  ? `選択した版 ${confirmation.target.slice(0, 12)} で置き換えます。`
                  : "直前の保存・復元前の内容へ戻します。"}
              </p>
              <button
                type="button"
                disabled={busy || !!blockedReason}
                onClick={() => void execute()}
              >
                {confirmation.kind === "restore"
                  ? "復元を実行"
                  : "取り消しを実行"}
              </button>
              <button type="button" onClick={() => setConfirmation(null)}>
                キャンセル
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
