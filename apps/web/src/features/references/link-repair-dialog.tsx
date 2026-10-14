import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, PendingMutationError } from "../../api/client";
import type {
  LinkRepairCandidatesResponse,
  LinkRepairPreviewResponse,
} from "../../api/generated";
import { ja } from "../../ui/ja";
import { TextComparison } from "../history/revision-history-pane";

export function LinkRepairDialog({
  findCandidates,
  previewRepair,
  applyRepair,
  blockedReason,
  onClose,
}: {
  findCandidates: () => Promise<LinkRepairCandidatesResponse>;
  previewRepair: (
    moves: Array<{ sourcePath: string; destinationPath: string }>,
  ) => Promise<LinkRepairPreviewResponse>;
  applyRepair: (
    preview: LinkRepairPreviewResponse,
  ) => Promise<string | undefined>;
  blockedReason: string | null;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const findRef = useRef(findCandidates);
  const activeRef = useRef(true);
  const [candidates, setCandidates] =
    useState<LinkRepairCandidatesResponse | null>(null);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<LinkRepairPreviewResponse | null>(
    null,
  );
  const [previewPath, setPreviewPath] = useState("");
  const [busy, setBusy] = useState(true);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);
  useEffect(() => {
    activeRef.current = true;
    void findRef.current().then(
      (result) => {
        if (activeRef.current) {
          setCandidates(result);
          setBusy(false);
        }
      },
      () => {
        if (activeRef.current) {
          setError(ja.repair.loadFailed);
          setBusy(false);
        }
      },
    );
    return () => {
      activeRef.current = false;
    };
  }, []);
  const prepare = async () => {
    setBusy(true);
    setError(null);
    setPreview(null);
    try {
      const result = await previewRepair(
        Object.entries(selected)
          .filter(([, path]) => path)
          .map(([sourcePath, destinationPath]) => ({
            sourcePath,
            destinationPath,
          })),
      );
      if (!activeRef.current) return;
      setPreview(result);
      setPreviewPath(result.files[0]?.path ?? "");
    } catch {
      if (activeRef.current) setError(ja.repair.previewFailed);
    } finally {
      if (activeRef.current) setBusy(false);
    }
  };
  const apply = async () => {
    if (!preview || busy || blockedReason) return;
    setBusy(true);
    setApplying(true);
    setError(null);
    try {
      const message = await applyRepair(preview);
      if (message) {
        setNotice(message);
        setPreview(null);
      } else onClose();
    } catch (error) {
      setPreview(null);
      setError(
        error instanceof PendingMutationError
          ? ja.app.operationUnconfirmed
          : error instanceof ApiError && error.code.endsWith("_partial")
            ? ja.app.operationPartiallyCompleted
            : error instanceof Error &&
                error.message === "history_refresh_failed"
              ? ja.repair.refreshFailed
              : ja.repair.failed,
      );
    } finally {
      setBusy(false);
      setApplying(false);
    }
  };
  const file = preview?.files.find((entry) => entry.path === previewPath);
  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="link-repair-title"
      className="vault-search-dialog"
      onCancel={(event) => {
        if (applying) event.preventDefault();
        else onClose();
      }}
    >
      <h2 id="link-repair-title">{ja.repair.title}</h2>
      <p>{ja.repair.help}</p>
      {busy ? <p role="status">{ja.repair.busy}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {blockedReason ? <p role="status">{blockedReason}</p> : null}
      {candidates?.targets.length === 0 ? <p>{ja.repair.empty}</p> : null}
      {candidates?.targets.map((target) => (
        <label key={target.oldPath}>
          {ja.repair.destination(target.oldPath)}
          <select
            aria-label={ja.repair.destination(target.oldPath)}
            disabled={busy || !!notice}
            value={selected[target.oldPath] ?? ""}
            onChange={(event) => {
              setSelected({
                ...selected,
                [target.oldPath]: event.currentTarget.value,
              });
              setPreview(null);
            }}
          >
            <option value="">{ja.repair.skip}</option>
            {target.candidates.map((candidate) => (
              <option key={candidate.path} value={candidate.path}>
                {candidate.path}（
                {candidate.evidence === "latest_retained_revision"
                  ? ja.repair.latestMatch
                  : candidate.evidence === "older_retained_revision"
                    ? ja.repair.historicalMatch
                    : ja.repair.changedMatch}
                ）
              </option>
            ))}
          </select>
          <small>
            {target.references
              .map((reference) =>
                ja.repair.reference(
                  reference.sourcePath,
                  reference.occurrences,
                ),
              )
              .join("、")}
          </small>
        </label>
      ))}
      <button
        type="button"
        disabled={
          busy ||
          !!blockedReason ||
          !!notice ||
          !Object.values(selected).some(Boolean)
        }
        onClick={() => void prepare()}
      >
        {ja.repair.preview}
      </button>
      {preview ? (
        <>
          <p>
            {ja.repair.summary(
              preview.files.length,
              preview.totalOccurrences,
              new Date(preview.expiresAt).toLocaleString("ja-JP"),
            )}
          </p>
          <label>
            {ja.search.comparisonFile}
            <select
              value={previewPath}
              disabled={busy}
              onChange={(event) => setPreviewPath(event.currentTarget.value)}
            >
              {preview.files.map((entry) => (
                <option key={entry.path} value={entry.path}>
                  {entry.path}
                </option>
              ))}
            </select>
          </label>
          {file ? (
            <TextComparison
              before={file.before}
              current={file.after}
              label={ja.repair.comparison}
              caption={ja.repair.comparisonCaption}
            />
          ) : null}
          <button
            type="button"
            disabled={busy || !!blockedReason}
            onClick={() => void apply()}
          >
            {ja.repair.apply}
          </button>
        </>
      ) : null}
      <button type="button" disabled={applying} onClick={onClose}>
        {ja.common.close}
      </button>
    </dialog>
  );
}
