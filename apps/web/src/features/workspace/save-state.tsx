import { type RefObject, useEffect, useRef, useState } from "react";
import type { DraftStatus } from "../../storage/draft-queue";
import { Icon } from "../../ui/icon";
import { ja } from "../../ui/ja";
import type { AutosaveStatus } from "./use-logical-autosave";

const labels: Record<AutosaveStatus, string> = {
  disabled: ja.workspace.readOnly,
  pending: ja.workspace.savePending,
  saving: ja.workspace.saving,
  synced: ja.workspace.synced,
  conflict: ja.workspace.conflict,
  error: ja.workspace.saveError,
};

export function SaveState({
  status,
  draftStatus,
  explicit = false,
  pendingConfirmation = false,
  confirmedRevision,
  online = true,
  queuedSaveFailed = false,
  detailsRef,
  onRetry,
  onResolveConflict,
}: {
  status: AutosaveStatus;
  draftStatus?: DraftStatus | null;
  explicit?: boolean;
  pendingConfirmation?: boolean;
  confirmedRevision?: string;
  online?: boolean;
  queuedSaveFailed?: boolean;
  detailsRef?: RefObject<HTMLDetailsElement | null>;
  onRetry?: () => void;
  onResolveConflict?: () => void;
}) {
  const ownRef = useRef<HTMLDetailsElement>(null);
  const ref = detailsRef ?? ownRef;
  const pending =
    status === "pending" || status === "saving" || pendingConfirmation;
  const syncFailedNow = pending && queuedSaveFailed;
  const [retainedSyncFailure, setRetainedSyncFailure] = useState(false);
  useEffect(() => {
    if (!pending) setRetainedSyncFailure(false);
    else if (syncFailedNow) setRetainedSyncFailure(true);
  }, [pending, syncFailedNow]);
  const syncFailed = pending && (syncFailedNow || retainedSyncFailure);
  const [delayed, setDelayed] = useState<{ revision?: string } | null>(null);
  useEffect(() => {
    if (!pending) {
      setDelayed(null);
      return;
    }
    const timer = setTimeout(
      () => setDelayed({ revision: confirmedRevision }),
      5_000,
    );
    return () => clearTimeout(timer);
  }, [pending, confirmedRevision]);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !ref.current?.contains(event.target)
      ) {
        if (ref.current) ref.current.open = false;
      }
    };
    window.addEventListener("pointerdown", closeOutside);
    return () => window.removeEventListener("pointerdown", closeOutside);
  }, [ref]);

  const failure =
    draftStatus === "quota_error"
      ? ja.app.capacityError
      : draftStatus === "stale_path_error"
        ? ja.app.staleRecovery
        : draftStatus === "draft_error"
          ? ja.app.draftError
          : status === "conflict" || status === "error"
            ? labels[status]
            : null;
  const warning =
    failure ??
    (syncFailed ? ja.workspace.saveError : null) ??
    (pending &&
    (!online || (delayed !== null && delayed.revision === confirmedRevision))
      ? ja.app.unsynced
      : null);
  let summary = warning;
  if (explicit && !failure && !syncFailed) {
    if (status === "pending" || status === "saving") {
      summary = warning ? ja.app.savingUnsynced : ja.workspace.saving;
    } else if (status === "synced") {
      summary = pendingConfirmation
        ? ja.app.savedUnsynced
        : ja.workspace.synced;
    }
  }
  const label =
    failure ??
    (draftStatus === "draft_saving" && status !== "saving"
      ? ja.app.draftSaving
      : pendingConfirmation && status === "synced"
        ? ja.app.savedOnDevice
        : labels[status]);
  const help = failure
    ? status === "conflict"
      ? ja.app.saveConflictHelp
      : draftStatus === "stale_path_error"
        ? ja.app.staleRecoveryHelp
        : ja.app.saveFailureHelp
    : syncFailed
      ? ja.app.serverSaveErrorHelp
      : pending
        ? ja.app.unsyncedHelp
        : status === "disabled"
          ? ja.workspace.readOnly
          : ja.app.serverSavedHelp;

  return (
    <details
      className={`save-state${failure || syncFailed ? " save-state-error" : ""}`}
      ref={ref}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (ref.current) {
          ref.current.open = false;
          ref.current.querySelector("summary")?.focus();
        }
      }}
    >
      <summary
        aria-label={
          summary ? `${ja.app.saveStatus}: ${summary}` : ja.app.saveStatus
        }
        title={ja.app.saveStatus}
      >
        <span className="save-state-notice">
          <output aria-live="polite">{summary ?? ""}</output>
        </span>
        <Icon name="more" />
      </summary>
      <div className="save-state-details">
        <strong>{ja.app.saveStatus}</strong>
        <p className="save-state-current">
          {warning === label ? `${ja.app.saveStatus}: ${label}` : label}
        </p>
        <p>{help}</p>
        {status === "conflict" && onResolveConflict ? (
          <button type="button" onClick={onResolveConflict}>
            {ja.commands.conflict}
          </button>
        ) : pending || failure ? (
          onRetry ? (
            <button type="button" onClick={onRetry}>
              {ja.app.retrySave}
            </button>
          ) : null
        ) : null}
      </div>
    </details>
  );
}
