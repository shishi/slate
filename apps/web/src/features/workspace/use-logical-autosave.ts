import { useCallback, useEffect, useRef, useState } from "react";

export type AutosaveStatus =
  | "disabled"
  | "pending"
  | "saving"
  | "synced"
  | "conflict"
  | "error";

export type AutosaveRequest = {
  value: string;
  revision: string;
};

export type AutosaveResult = {
  revision: string;
  content?: string;
};

export type LogicalAutosaveOptions = {
  value: string;
  revision: string;
  enabled: boolean;
  path?: string | null;
  save: (request: AutosaveRequest) => Promise<AutosaveResult>;
  onCanonicalContent?: (content: string, savedValue: string) => void;
};

export type LogicalAutosave = {
  status: AutosaveStatus;
  revision: string;
  flush: () => Promise<{ status: AutosaveStatus; revision: string }>;
  resolveConflict: (result: AutosaveRequest & { content?: string }) => void;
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
  enabled,
  path = null,
  save,
  onCanonicalContent,
}: LogicalAutosaveOptions): LogicalAutosave {
  const [status, setStatus] = useState<AutosaveStatus>(
    enabled ? "synced" : "disabled",
  );
  const [currentRevision, setCurrentRevision] = useState(revision);
  const statusRef = useRef<AutosaveStatus>(enabled ? "synced" : "disabled");
  const mountedRef = useRef(true);
  const enabledRef = useRef(enabled);
  const valueRef = useRef(value);
  const saveRef = useRef(save);
  const onCanonicalContentRef = useRef(onCanonicalContent);
  const revisionRef = useRef(revision);
  const baselineValueRef = useRef(value);
  const pendingValueRef = useRef<string | null>(null);
  const firstDirtyAtRef = useRef<number | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const maximumTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<Promise<AutosaveStatus> | null>(null);
  const generationRef = useRef(0);
  const conflictRef = useRef(false);
  const errorRef = useRef(false);
  const externalDocumentRef = useRef({ path, revision });

  enabledRef.current = enabled;
  valueRef.current = value;
  saveRef.current = save;
  onCanonicalContentRef.current = onCanonicalContent;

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
            revision: revisionRef.current,
          });
          if (generation !== generationRef.current) return statusRef.current;
          revisionRef.current = result.revision;
          if (mountedRef.current) setCurrentRevision(result.revision);
          const canonicalValue = result.content ?? savingValue;
          baselineValueRef.current = canonicalValue;
          if (valueRef.current === savingValue) {
            pendingValueRef.current = null;
            if (result.content !== undefined) {
              valueRef.current = result.content;
              onCanonicalContentRef.current?.(result.content, savingValue);
            }
          } else {
            pendingValueRef.current = valueRef.current;
          }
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
  }, [clearTimers, updateStatus]);

  const schedule = useCallback(
    (nextValue: string) => {
      errorRef.current = false;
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
      if (!inFlightRef.current) updateStatus("pending");
    },
    [drain, updateStatus],
  );

  const resolveConflict = useCallback(
    ({
      value: savedValue,
      revision: nextRevision,
      content,
    }: AutosaveRequest & { content?: string }) => {
      if (!mountedRef.current || !enabledRef.current) return;
      clearTimers();
      conflictRef.current = false;
      errorRef.current = false;
      revisionRef.current = nextRevision;
      setCurrentRevision(nextRevision);
      const canonicalValue = content ?? savedValue;
      baselineValueRef.current = canonicalValue;
      pendingValueRef.current = null;
      firstDirtyAtRef.current = null;
      if (valueRef.current === savedValue) {
        if (content !== undefined) {
          valueRef.current = content;
          onCanonicalContentRef.current?.(content, savedValue);
        }
        updateStatus("synced");
      } else {
        schedule(valueRef.current);
      }
    },
    [clearTimers, schedule, updateStatus],
  );

  useEffect(() => {
    const externalDocument = externalDocumentRef.current;
    if (
      externalDocument.path === path &&
      externalDocument.revision === revision
    ) {
      return;
    }
    externalDocumentRef.current = { path, revision };
    generationRef.current += 1;
    clearTimers();
    pendingValueRef.current = null;
    firstDirtyAtRef.current = null;
    revisionRef.current = revision;
    setCurrentRevision(revision);
    baselineValueRef.current = valueRef.current;
    conflictRef.current = false;
    errorRef.current = false;
    updateStatus(enabledRef.current ? "synced" : "disabled");
  }, [path, revision, clearTimers, updateStatus]);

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
      pendingValueRef.current = null;
      firstDirtyAtRef.current = null;
      clearTimers();
      if (!inFlightRef.current) updateStatus("synced");
      return;
    }
    schedule(value);
  }, [value, enabled, clearTimers, schedule, updateStatus]);

  useEffect(
    () => () => {
      mountedRef.current = false;
      generationRef.current += 1;
      clearTimers();
    },
    [clearTimers],
  );

  const flush = useCallback(async () => {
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
  }, [clearTimers, drain, updateStatus]);

  return { status, revision: currentRevision, flush, resolveConflict };
}
