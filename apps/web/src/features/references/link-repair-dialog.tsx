import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  LinkRepairCandidatesResponse,
  LinkRepairPreviewResponse,
} from "../../api/generated";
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
  const [candidates, setCandidates] =
    useState<LinkRepairCandidatesResponse | null>(null);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<LinkRepairPreviewResponse | null>(
    null,
  );
  const [previewPath, setPreviewPath] = useState("");
  const [busy, setBusy] = useState(true);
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
    let active = true;
    void findRef.current().then(
      (result) => {
        if (active) {
          setCandidates(result);
          setBusy(false);
        }
      },
      () => {
        if (active) {
          setError(
            "修復候補を取得できませんでした。接続を確認して開き直してください。",
          );
          setBusy(false);
        }
      },
    );
    return () => {
      active = false;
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
      setPreview(result);
      setPreviewPath(result.files[0]?.path ?? "");
    } catch {
      setError(
        "修復差分を作成できませんでした。候補の内容が変わった可能性があります。開き直して再確認してください。",
      );
    } finally {
      setBusy(false);
    }
  };
  const apply = async () => {
    if (!preview || busy || blockedReason) return;
    setBusy(true);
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
        error instanceof Error && error.message === "history_refresh_failed"
          ? "サーバーの修復は完了しましたが、端末の内容を更新できませんでした。再読込して内容を確認してください。"
          : "修復を完了できませんでした。対象の変更、未同期の編集、確認期限、接続を確認し、候補から再確認してください。",
      );
    } finally {
      setBusy(false);
    }
  };
  const file = preview?.files.find((entry) => entry.path === previewPath);
  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="link-repair-title"
      className="vault-search-dialog"
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onClose();
      }}
    >
      <h2 id="link-repair-title">壊れたリンクを修復</h2>
      <p>
        Vault全体のMarkdown・Wiki・HTML・CSSの参照を修復します。候補は履歴に保持した内容との一致から推定した移動先です。同じ内容のコピーも含まれるため、移動先と差分を確認してください。
      </p>
      {busy ? <p role="status">処理中です。</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {blockedReason ? <p role="status">{blockedReason}</p> : null}
      {candidates?.targets.length === 0 ? (
        <p>保持された履歴と一致する修復候補はありません。</p>
      ) : null}
      {candidates?.targets.map((target) => (
        <label key={target.oldPath}>
          {target.oldPath} の移動先
          <select
            aria-label={`${target.oldPath} の移動先`}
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
            <option value="">修復しない</option>
            {target.candidates.map((candidate) => (
              <option key={candidate.path} value={candidate.path}>
                {candidate.path}（
                {candidate.evidence === "latest_retained_revision"
                  ? "最後に保持した内容と一致"
                  : candidate.evidence === "older_retained_revision"
                    ? "過去に保持した内容と一致"
                    : "両パスの履歴が一致・現在は変更あり"}
                ）
              </option>
            ))}
          </select>
          <small>
            {target.references
              .map(
                (reference) =>
                  `${reference.sourcePath} (${reference.occurrences} 箇所)`,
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
        修復をプレビュー
      </button>
      {preview ? (
        <>
          <p>
            {preview.files.length} ファイル・{preview.totalOccurrences}{" "}
            箇所。確認の有効期限:{" "}
            {new Date(preview.expiresAt).toLocaleString("ja-JP")}（最大5分）
          </p>
          <label>
            差分を表示するファイル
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
              label="修復前と修復後の比較"
              caption="修復前 / 確認後に保存する内容"
            />
          ) : null}
          <button
            type="button"
            disabled={busy || !!blockedReason}
            onClick={() => void apply()}
          >
            確認したリンクを一括修復
          </button>
        </>
      ) : null}
      <button type="button" disabled={busy} onClick={onClose}>
        閉じる
      </button>
    </dialog>
  );
}
