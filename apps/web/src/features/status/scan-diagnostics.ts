import { ApiError, NetworkError } from "../../api/client";
import {
  postApiV1DiagnosticsScan,
  type ScanDiagnosticEntry,
} from "../../api/generated";

const storageKey = "slate.scan-errors.v1";
const retainedLimit = 20;
let pending: ScanDiagnosticEntry[] = [];
let storageWriteFailed = false;
let sending: Promise<void> | null = null;

function readPending(): ScanDiagnosticEntry[] {
  if (storageWriteFailed) return pending;
  try {
    const stored: unknown = JSON.parse(
      localStorage.getItem(storageKey) ?? "[]",
    );
    return Array.isArray(stored) ? stored.slice(-retainedLimit) : pending;
  } catch {
    return pending;
  }
}

function storePending(entries: ScanDiagnosticEntry[]): void {
  pending = entries.slice(-retainedLimit);
  try {
    localStorage.setItem(storageKey, JSON.stringify(pending));
    storageWriteFailed = false;
  } catch {
    storageWriteFailed = true;
    // A storage failure must not replace the original error or block delivery.
  }
}

export function flushScanDiagnostics(): Promise<void> {
  if (sending) return sending;
  const entries = readPending();
  if (entries.length === 0) return Promise.resolve();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  sending = (async () => {
    try {
      const response = await postApiV1DiagnosticsScan(
        { entries },
        {
          credentials: "same-origin",
          signal: controller.signal,
        },
      );
      if (response.status === 204) {
        const delivered = new Set(entries.map((entry) => entry.id));
        storePending(readPending().filter((entry) => !delivered.has(entry.id)));
      }
    } catch {
      // Keep the bounded queue for the next request or reconnection.
    } finally {
      clearTimeout(timer);
      sending = null;
    }
  })();
  return sending;
}

export function recordScanFailure(
  error: unknown,
  phase: ScanDiagnosticEntry["phase"],
): void {
  const rawCode =
    error instanceof ApiError
      ? error.code
      : error instanceof Error
        ? error.message
        : "unknown_error";
  // JSON parser messages can contain response bodies. Keep only error categories
  // and machine codes, never raw messages, stacks, document text or request headers.
  const code =
    error instanceof SyntaxError
      ? "invalid_json"
      : error instanceof NetworkError
        ? "network_request_failed"
        : /^[a-z][a-z0-9_]{0,79}$/.test(rawCode)
          ? rawCode
          : "unexpected_error";
  const name =
    error instanceof Error && /^[a-zA-Z][a-zA-Z0-9]{0,79}$/.test(error.name)
      ? error.name
      : "Error";
  const entry: ScanDiagnosticEntry = {
    id:
      globalThis.crypto.randomUUID?.() ??
      `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    occurredAt: new Date().toISOString(),
    phase,
    name,
    code,
    ...(error instanceof ApiError ? { status: error.status } : {}),
    online: navigator.onLine,
    userAgent: navigator.userAgent.slice(0, 256),
  };
  storePending([...readPending(), entry]);
  console.error({ event: "browser_scan_failure", ...entry });
  void flushScanDiagnostics();
}
