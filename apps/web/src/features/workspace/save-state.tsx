import { type RefObject, useEffect, useRef, useState } from "react";
import type { DraftStatus } from "../../storage/draft-queue";
import { Icon } from "../../ui/icon";
import { messages } from "../../ui/messages";
import type { AutosaveStatus } from "./use-logical-autosave";

const labels: Record<AutosaveStatus, string> = {
  disabled: messages.workspace.readOnly,
  pending: messages.workspace.savePending,
  saving: messages.workspace.saving,
  synced: messages.workspace.synced,
  conflict: messages.workspace.conflict,
  error: messages.workspace.saveError,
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
      ? messages.app.capacityError
      : draftStatus === "stale_path_error"
        ? messages.app.staleRecovery
        : draftStatus === "draft_error"
          ? messages.app.draftError
          : status === "conflict" || status === "error"
            ? labels[status]
            : null;
  const warning =
    failure ??
    (syncFailed ? messages.workspace.saveError : null) ??
    (pending &&
    (!online || (delayed !== null && delayed.revision === confirmedRevision))
      ? messages.app.unsynced
      : null);
  let summary = warning;
  if (explicit && !failure && !syncFailed) {
    if (status === "pending" || status === "saving") {
      summary = warning
        ? messages.app.savingUnsynced
        : messages.workspace.saving;
    } else if (status === "synced") {
      summary = pendingConfirmation
        ? messages.app.savedUnsynced
        : messages.workspace.synced;
    }
  }
  const label =
    failure ??
    (draftStatus === "draft_saving" && status !== "saving"
      ? messages.app.draftSaving
      : pendingConfirmation && status === "synced"
        ? messages.app.savedOnDevice
        : labels[status]);
  const help = failure
    ? status === "conflict"
      ? messages.app.saveConflictHelp
      : draftStatus === "stale_path_error"
        ? messages.app.staleRecoveryHelp
        : messages.app.saveFailureHelp
    : syncFailed
      ? messages.app.serverSaveErrorHelp
      : pending
        ? messages.app.unsyncedHelp
        : status === "disabled"
          ? messages.workspace.readOnly
          : messages.app.serverSavedHelp;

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
          summary
            ? `${messages.app.saveStatus}: ${summary}`
            : messages.app.saveStatus
        }
        title={messages.app.saveStatus}
      >
        <span className="save-state-notice">
          <output aria-live="polite">{summary ?? ""}</output>
        </span>
        <Icon name="more" />
      </summary>
      <div className="save-state-details">
        <strong>{messages.app.saveStatus}</strong>
        <p className="save-state-current">
          {warning === label ? `${messages.app.saveStatus}: ${label}` : label}
        </p>
        <p>{help}</p>
        {status === "conflict" && onResolveConflict ? (
          <button type="button" onClick={onResolveConflict}>
            {messages.commands.conflict}
          </button>
        ) : pending || failure ? (
          onRetry ? (
            <button type="button" onClick={onRetry}>
              {messages.app.retrySave}
            </button>
          ) : null
        ) : null}
      </div>
    </details>
  );
}
