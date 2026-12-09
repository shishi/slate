import { useCallback, useEffect, useRef, useState } from "react";
import { editAfterSave } from "../../../../../shared/text-merge";

export type AutosaveStatus =
  | "disabled"
  | "pending"
  | "saving"
  | "synced"
  | "conflict"
  | "error";

export type AutosaveRequest = {
  authoredAt?: string;
  frontmatterSource?: string;
  value: string;
  revision: string;
  autoMerge?: boolean;
  precedingOperationId?: string;
};

export type AutosaveResult = {
  revision: string;
  content?: string;
  merged?: boolean;
  queuedOperationId?: string;
};

export type StoredEdit = {
  content: string;
  revision: string;
  queuedOperationId?: string;
};

export type LogicalAutosaveOptions = {
  authoredAt?: string;
  frontmatterSource?: string;
  value: string;
  revision: string;
  enabled: boolean;
  path?: string | null;
  queuedOperationId?: string;
  save: (request: AutosaveRequest) => Promise<AutosaveResult>;
  baselineValue?: string;
  onCanonicalContent?: (content: string, previous: string) => void;
  onSettledEdit?: (
    documentKey: string | null,
    content: string,
  ) => Promise<StoredEdit | undefined> | undefined;
};

export type LogicalAutosave = {
  documentKey: string | null;
  snapshot: () => {
    revision: string;
    baselineValue: string;
    queuedOperationId?: string;
  };
  status: AutosaveStatus;
  revision: string;
  flush: (
    flushDrafts?: () => Promise<void>,
  ) => Promise<{ status: AutosaveStatus; revision: string }>;
  /** Resolves true when it waited for a save that was in flight. */
  waitForSave: () => Promise<boolean>;
  resolveConflict: (
    result: AutosaveRequest & { content?: string; queuedOperationId?: string },
  ) => void;
  pendingConfirmation: boolean;
  confirmSave: (confirmation: {
    operationId: string;
    baseRevision: string;
    savedValue: string;
    revision: string;
    content: string;
    merged?: boolean;
  }) => void;
};

const IDLE_DELAY_MS = 500;
const MAX_DELAY_MS = 2_000;

function isConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("status" in error && error.status === 409) return true;
  if (
    !("response" in error) ||
    !error.response ||
    typeof error.response !== "object"
  ) {
    return false;
  }
  return "status" in error.response && error.response.status === 409;
}

export function useLogicalAutosave({
  value,
  revision,
  authoredAt,
  frontmatterSource,
  enabled,
  path = null,
  queuedOperationId,
  baselineValue,
  save,
  onCanonicalContent,
  onSettledEdit,
}: LogicalAutosaveOptions): LogicalAutosave {
  const [status, setStatus] = useState<AutosaveStatus>(
    enabled ? "synced" : "disabled",
  );
  const [currentRevision, setCurrentRevision] = useState(revision);
  const statusRef = useRef<AutosaveStatus>(enabled ? "synced" : "disabled");
  const mountedRef = useRef(true);
  const enabledRef = useRef(enabled);
  const valueRef = useRef(value);
  const authoredAtRef = useRef(authoredAt);
  const frontmatterSourceRef = useRef(frontmatterSource);
  const saveRef = useRef(save);
  const onCanonicalContentRef = useRef(onCanonicalContent);
  const onSettledEditRef = useRef(onSettledEdit);
  const revisionRef = useRef(revision);
  const baselineValueRef = useRef(baselineValue ?? value);
  const pendingValueRef = useRef<string | null>(null);
  const firstDirtyAtRef = useRef<number | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const maximumTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<Promise<AutosaveStatus> | null>(null);
  const generationRef = useRef(0);
  const conflictRef = useRef(false);
  const errorRef = useRef(false);
  const queuedOperationRef = useRef<string | null>(queuedOperationId ?? null);
  const externalDocumentRef = useRef({ path, revision });

  enabledRef.current = enabled;
  valueRef.current = value;
  authoredAtRef.current = authoredAt;
  frontmatterSourceRef.current = frontmatterSource;
  saveRef.current = save;
  onCanonicalContentRef.current = onCanonicalContent;
  onSettledEditRef.current = onSettledEdit;

  const updateStatus = useCallback((next: AutosaveStatus) => {
    statusRef.current = next;
    if (mountedRef.current) setStatus(next);
  }, []);

  const clearTimers = useCallback(() => {
    if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
    if (maximumTimerRef.current !== null) {
      clearTimeout(maximumTimerRef.current);
    }
    idleTimerRef.current = null;
    maximumTimerRef.current = null;
  }, []);

  const reconcileCurrentEdit = useCallback(async () => {
    const current = valueRef.current;
    if (current === baselineValueRef.current) {
      pendingValueRef.current = null;
      const generation = generationRef.current;
      const revision = revisionRef.current;
      const queued = queuedOperationRef.current;
      const stored = await onSettledEditRef.current?.(
        externalDocumentRef.current.path,
        current,
      );
      if (
        generation !== generationRef.current ||
        revision !== revisionRef.current ||
        current !== baselineValueRef.current ||
        queued !== queuedOperationRef.current
      )
        return;
      if (stored) {
        baselineValueRef.current = stored.content;
        revisionRef.current = stored.revision;
        queuedOperationRef.current = stored.queuedOperationId ?? null;
        if (mountedRef.current) setCurrentRevision(stored.revision);
      }
    }
    pendingValueRef.current =
      valueRef.current === baselineValueRef.current ? null : valueRef.current;
    if (pendingValueRef.current !== null) return;
    firstDirtyAtRef.current = null;
    clearTimers();
  }, [clearTimers]);

  const adoptSave = useCallback(
    async (savingValue: string, result: AutosaveResult): Promise<boolean> => {
      revisionRef.current = result.revision;
      queuedOperationRef.current = result.queuedOperationId ?? null;
      if (mountedRef.current) setCurrentRevision(result.revision);
      const canonical = result.content ?? savingValue;
      baselineValueRef.current = canonical;
      const current = valueRef.current;
      const next = editAfterSave(
        savingValue,
        current,
        canonical,
        result.merged === true,
      );
      if (next === null) {
        conflictRef.current = true;
        clearTimers();
        updateStatus("conflict");
        return false;
      }
      if (next !== current) {
        valueRef.current = next;
        onCanonicalContentRef.current?.(next, current);
      }
      await reconcileCurrentEdit();
      return true;
    },
    [clearTimers, reconcileCurrentEdit, updateStatus],
  );

  const drain = useCallback((): Promise<AutosaveStatus> => {
    if (!enabledRef.current) return Promise.resolve("disabled");
    if (conflictRef.current) return Promise.resolve("conflict");
    if (errorRef.current) return Promise.resolve("error");
    if (inFlightRef.current) return inFlightRef.current;
    if (pendingValueRef.current === null) return Promise.resolve("synced");

    const generation = generationRef.current;
    const run = async () => {
      while (
        generation === generationRef.current &&
        enabledRef.current &&
        !conflictRef.current &&
        pendingValueRef.current !== null
      ) {
        const savingValue = pendingValueRef.current;
        pendingValueRef.current = null;
        firstDirtyAtRef.current = null;
        clearTimers();
        updateStatus("saving");

        try {
          const result = await saveRef.current({
            value: savingValue,
            ...(authoredAtRef.current !== undefined
              ? { authoredAt: authoredAtRef.current }
              : {}),
            ...(frontmatterSourceRef.current !== undefined
              ? { frontmatterSource: frontmatterSourceRef.current }
              : {}),
            revision: revisionRef.current,
            ...(queuedOperationRef.current
              ? {
                  autoMerge: false,
                  precedingOperationId: queuedOperationRef.current,
                }
              : {}),
          });
          if (generation !== generationRef.current) return statusRef.current;
          if (!(await adoptSave(savingValue, result))) return "conflict";
        } catch (error) {
          if (generation !== generationRef.current) return statusRef.current;
          pendingValueRef.current =
            valueRef.current === baselineValueRef.current
              ? null
              : valueRef.current;
          if (isConflict(error)) {
            conflictRef.current = true;
            updateStatus("conflict");
            return "conflict";
          } else {
            errorRef.current = true;
            updateStatus("error");
            return "error";
          }
        }
      }
      if (generation === generationRef.current && !conflictRef.current) {
        const next =
          valueRef.current === baselineValueRef.current ? "synced" : "pending";
        updateStatus(next);
        return next;
      }
      return statusRef.current;
    };

    const running = run();
    inFlightRef.current = running;
    void running.finally(() => {
      if (inFlightRef.current === running) inFlightRef.current = null;
      if (
        pendingValueRef.current !== null &&
        enabledRef.current &&
        !conflictRef.current &&
        !errorRef.current
      ) {
        void drain();
      }
    });
    return running;
  }, [adoptSave, clearTimers, updateStatus]);

  const schedule = useCallback(
    (nextValue: string) => {
      errorRef.current = false;
      if (
        pendingValueRef.current !== nextValue ||
        idleTimerRef.current === null
      ) {
        pendingValueRef.current = nextValue;
        if (firstDirtyAtRef.current === null) {
          firstDirtyAtRef.current = Date.now();
          maximumTimerRef.current = setTimeout(() => {
            maximumTimerRef.current = null;
            void drain();
          }, MAX_DELAY_MS);
        }
        if (idleTimerRef.current !== null) clearTimeout(idleTimerRef.current);
        idleTimerRef.current = setTimeout(() => {
          idleTimerRef.current = null;
          void drain();
        }, IDLE_DELAY_MS);
      }
      if (!inFlightRef.current) updateStatus("pending");
    },
    [drain, updateStatus],
  );

  const applyExternalSave = useCallback(
    (savedValue: string, result: AutosaveResult) => {
      const generation = generationRef.current;
      void adoptSave(savedValue, result)
        .then((accepted) => {
          if (!accepted || generation !== generationRef.current) return;
          if (pendingValueRef.current !== null)
            schedule(pendingValueRef.current);
          else updateStatus("synced");
        })
        .catch(() => {
          if (generation !== generationRef.current) return;
          errorRef.current = true;
          updateStatus("error");
        });
    },
    [adoptSave, schedule, updateStatus],
  );

  const resolveConflict = useCallback<LogicalAutosave["resolveConflict"]>(
    ({ value, ...result }) => {
      if (!mountedRef.current || !enabledRef.current) return;
      clearTimers();
      conflictRef.current = false;
      errorRef.current = false;
      applyExternalSave(value, result);
    },
    [applyExternalSave, clearTimers],
  );

  const confirmSave = useCallback<LogicalAutosave["confirmSave"]>(
    (confirmation) => {
      if (
        !mountedRef.current ||
        !enabledRef.current ||
        inFlightRef.current ||
        conflictRef.current ||
        errorRef.current ||
        queuedOperationRef.current !== confirmation.operationId ||
        revisionRef.current !== confirmation.baseRevision ||
        baselineValueRef.current !== confirmation.savedValue
      )
        return;
      applyExternalSave(confirmation.savedValue, confirmation);
    },
    [applyExternalSave],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      clearTimers();
    };
  }, [clearTimers]);

  useEffect(() => {
    const externalDocument = externalDocumentRef.current;
    if (
      externalDocument.path === path &&
      externalDocument.revision === revision
    ) {
      return;
    }
    const retainPendingSchedule =
      externalDocument.path === path &&
      pendingValueRef.current === valueRef.current &&
      idleTimerRef.current !== null;
    externalDocumentRef.current = { path, revision };
    generationRef.current += 1;
    if (!retainPendingSchedule) {
      clearTimers();
      pendingValueRef.current = null;
      firstDirtyAtRef.current = null;
    }
    revisionRef.current = revision;
    setCurrentRevision(revision);
    baselineValueRef.current = baselineValue ?? valueRef.current;
    conflictRef.current = false;
    errorRef.current = false;
    queuedOperationRef.current = queuedOperationId ?? null;
    updateStatus(enabledRef.current ? "synced" : "disabled");
  }, [
    path,
    revision,
    queuedOperationId,
    baselineValue,
    clearTimers,
    updateStatus,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: external revisions reset the baseline above, so unchanged unsaved text must be scheduled again.
  useEffect(() => {
    enabledRef.current = enabled;
    if (!enabled) {
      generationRef.current += 1;
      clearTimers();
      updateStatus("disabled");
      return;
    }
    if (conflictRef.current) return;
    if (value === baselineValueRef.current) {
      if (pendingValueRef.current !== null && !inFlightRef.current) {
        const generation = generationRef.current;
        clearTimers();
        void reconcileCurrentEdit()
          .then(() => {
            if (generation !== generationRef.current) return;
            if (pendingValueRef.current !== null)
              schedule(pendingValueRef.current);
            else updateStatus("synced");
          })
          .catch(() => {
            if (generation !== generationRef.current) return;
            errorRef.current = true;
            updateStatus("error");
          });
      } else {
        pendingValueRef.current = null;
        firstDirtyAtRef.current = null;
        clearTimers();
        if (!inFlightRef.current) updateStatus("synced");
      }
      return;
    }
    schedule(value);
  }, [
    value,
    revision,
    baselineValue,
    enabled,
    clearTimers,
    reconcileCurrentEdit,
    schedule,
    updateStatus,
  ]);

  const flush = useCallback(
    async (flushDrafts?: () => Promise<void>) => {
      if (flushDrafts) {
        if (statusRef.current === "pending") updateStatus("saving");
        try {
          await flushDrafts();
        } catch (error) {
          if (statusRef.current === "saving" && !inFlightRef.current)
            updateStatus("pending");
          throw error;
        }
      }
      if (!enabledRef.current) {
        return { status: "disabled" as const, revision: revisionRef.current };
      }
      if (conflictRef.current) {
        return { status: "conflict" as const, revision: revisionRef.current };
      }
      errorRef.current = false;
      clearTimers();
      if (valueRef.current !== baselineValueRef.current) {
        pendingValueRef.current = valueRef.current;
        if (!inFlightRef.current) updateStatus("pending");
      }
      const nextStatus = await drain();
      return { status: nextStatus, revision: revisionRef.current };
    },
    [clearTimers, drain, updateStatus],
  );

  return {
    // State switches in an effect, so its owner can lag the input path.
    documentKey: externalDocumentRef.current.path,
    snapshot: () => ({
      revision: revisionRef.current,
      baselineValue: baselineValueRef.current,
      queuedOperationId: queuedOperationRef.current ?? undefined,
    }),
    status,
    revision: currentRevision,
    flush,
    waitForSave: async () => {
      const running = inFlightRef.current;
      if (!running) return false;
      await running;
      return true;
    },
    resolveConflict,
    confirmSave,
    pendingConfirmation: queuedOperationRef.current !== null,
  };
}
