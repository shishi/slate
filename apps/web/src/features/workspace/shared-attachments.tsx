import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../../api/client";
import type { PostApiV1OperationsUploadParams } from "../../api/generated";
import { messages } from "../../ui/messages";
import type { WorkspaceCommand } from "./command-switcher";

const cacheName = "slate-shared-attachments";
const requestHeader = "X-Slate-Upload-Request";
export type SharedAttachmentContext = {
  request?: PostApiV1OperationsUploadParams;
  target: string | null;
  rememberRequest: (request: PostApiV1OperationsUploadParams) => Promise<void>;
  onPending: () => void;
};
type SharedFile = { url: string; name: string };

export function SharedAttachments({
  canAttach,
  onAttach,
  onCommandsChange,
  getTarget,
  onRetry,
}: {
  canAttach: boolean;
  onAttach: (file: File, context: SharedAttachmentContext) => Promise<void>;
  getTarget?: () => string | null;
  onRetry?: () => Promise<void>;
  onCommandsChange?: (commands: WorkspaceCommand[]) => void;
}) {
  const [files, setFiles] = useState<SharedFile[]>([]);
  const inboxRef = useRef<HTMLElement>(null);
  const hasFiles = files.length > 0;
  const commands = useMemo<WorkspaceCommand[]>(
    () =>
      hasFiles
        ? [
            {
              id: "shared:show-inbox",
              label: messages.workspace.sharesTitle,
              run: () => {
                requestAnimationFrame(() => {
                  inboxRef.current?.scrollIntoView({ block: "nearest" });
                  inboxRef.current?.focus();
                });
              },
            },
          ]
        : [],
    [hasFiles],
  );
  useEffect(() => {
    onCommandsChange?.(commands);
  }, [commands, onCommandsChange]);
  useEffect(() => () => onCommandsChange?.([]), [onCommandsChange]);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const consumingRef = useRef<Promise<void> | null>(null);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const [error, setError] = useState<string | null>(() => {
    const share = new URL(location.href).searchParams.get("share");
    if (share === "empty") return messages.workspace.sharesMissing;
    return share === "receive-failed"
      ? messages.workspace.sharesRetentionFailed
      : null;
  });
  useEffect(() => {
    const url = new URL(location.href);
    if (
      !["empty", "receive-failed"].includes(url.searchParams.get("share") ?? "")
    )
      return;
    url.searchParams.delete("share");
    history.replaceState(history.state, "", url);
  }, []);
  const refresh = useCallback(async () => {
    if (typeof caches === "undefined" || !(await caches.has(cacheName))) return;
    const cache = await caches.open(cacheName);
    const entries = await Promise.all(
      (await cache.keys()).map(async (request) => {
        const response = await cache.match(request);
        const name = response?.headers.get("X-Slate-File-Name");
        return name
          ? { url: request.url, name: decodeURIComponent(name) }
          : null;
      }),
    );
    setFiles(entries.filter((entry): entry is SharedFile => entry !== null));
  }, []);
  useEffect(() => {
    const channel =
      typeof BroadcastChannel === "undefined"
        ? null
        : new BroadcastChannel(cacheName);
    channelRef.current = channel;
    if (channel)
      channel.onmessage = () => {
        void refresh().catch(() =>
          setError(messages.workspace.sharesLoadFailed),
        );
      };
    return () => {
      channel?.close();
      channelRef.current = null;
    };
  }, [refresh]);
  useEffect(() => {
    const update = () => {
      setOnline(navigator.onLine);
      void refresh().catch(() => setError(messages.workspace.sharesLoadFailed));
    };
    update();
    window.addEventListener("focus", update);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, [refresh]);
  if (!files.length && !error) return null;
  const retry = () => {
    void onRetry?.().catch(() => setPending(true));
  };
  const attach = () => {
    if (consumingRef.current) {
      retry();
      return;
    }
    const target = getTarget?.() ?? null;
    setBusy(true);
    setPending(false);
    setError(null);
    const waitForConfirmation = () => {
      setPending(true);
      setBusy(false);
    };
    let ownsConsumption = false;
    const consume = async () => {
      ownsConsumption = true;
      const cache = await caches.open(cacheName);
      let failed = false;
      for (const entry of files) {
        const response = await cache.match(entry.url);
        if (!response) continue;
        const blob = await response.blob();
        const headers = new Headers(response.headers);
        let request: PostApiV1OperationsUploadParams | undefined;
        const remembered = headers.get(requestHeader);
        if (remembered) request = JSON.parse(decodeURIComponent(remembered));
        const rememberRequest = async (
          value: PostApiV1OperationsUploadParams,
        ) => {
          headers.set(requestHeader, encodeURIComponent(JSON.stringify(value)));
          await cache.put(entry.url, new Response(blob, { headers }));
        };
        try {
          await onAttach(new File([blob], entry.name, { type: blob.type }), {
            request,
            target,
            rememberRequest,
            onPending: waitForConfirmation,
          });
          await cache.delete(entry.url);
          await refresh();
          channelRef.current?.postMessage({ type: "consumed" });
        } catch (error) {
          if (
            error instanceof ApiError &&
            error.status >= 400 &&
            error.status < 500
          ) {
            headers.delete(requestHeader);
            await cache.put(entry.url, new Response(blob, { headers }));
          }
          failed = true;
          if (
            error instanceof Error &&
            error.message === "attachment_document_changed"
          )
            break;
        }
      }
      if (failed) setError(messages.workspace.sharesPartialFailure);
      await refresh();
    };
    const running = (async () => {
      // OS sharing can open another window; only one window consumes each file.
      if (navigator.locks)
        await navigator.locks.request(
          cacheName,
          { ifAvailable: true },
          async (lock) => {
            if (lock) await consume();
            else {
              waitForConfirmation();
              retry();
              await refresh();
            }
          },
        );
      else await consume();
    })();
    consumingRef.current = running;
    void running
      .catch(() => setError(messages.workspace.sharesAttachFailed))
      .finally(() => {
        if (consumingRef.current === running) consumingRef.current = null;
        if (ownsConsumption) setPending(false);
        setBusy(false);
      });
  };
  return (
    <section
      aria-label={messages.workspace.sharesTitle}
      className="shared-attachments"
      ref={inboxRef}
      tabIndex={-1}
    >
      <strong>{messages.workspace.sharesTitle}</strong>
      <ul>
        {files.map((file) => (
          <li key={file.url}>{file.name}</li>
        ))}
      </ul>
      <p>
        {online
          ? messages.workspace.sharesOpenDocument
          : messages.common.sentences([
              messages.workspace.sharesOpenDocument,
              messages.workspace.sharesOffline,
            ])}
      </p>
      <button
        type="button"
        disabled={!canAttach || busy || !files.length}
        onClick={() => void attach()}
      >
        {messages.workspace.sharesAppend}
      </button>
      {pending ? <p role="status">{messages.workspace.sharesPending}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
