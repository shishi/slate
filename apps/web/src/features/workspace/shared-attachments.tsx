import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ja } from "../../ui/ja";
import type { WorkspaceCommand } from "./command-switcher";

const cacheName = "slate-shared-attachments";
type SharedFile = { url: string; name: string };

export function SharedAttachments({
  canAttach,
  onAttach,
  onCommandsChange,
}: {
  canAttach: boolean;
  onAttach: (file: File) => Promise<void>;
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
              label: ja.workspace.sharesTitle,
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
  const [online, setOnline] = useState(navigator.onLine);
  const [error, setError] = useState<string | null>(() =>
    new URL(location.href).searchParams.get("share") === "receive-failed"
      ? ja.workspace.sharesRetentionFailed
      : null,
  );
  const refresh = useCallback(async () => {
    if (typeof caches === "undefined" || !(await caches.has(cacheName))) return;
    const cache = await caches.open(cacheName);
    const entries: SharedFile[] = [];
    for (const request of await cache.keys()) {
      const response = await cache.match(request);
      const name = response?.headers.get("X-Slate-File-Name");
      if (name)
        entries.push({ url: request.url, name: decodeURIComponent(name) });
    }
    setFiles(entries);
  }, []);
  useEffect(() => {
    const update = () => {
      setOnline(navigator.onLine);
      void refresh().catch(() => setError(ja.workspace.sharesLoadFailed));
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
  const attach = async () => {
    setBusy(true);
    setError(null);
    const consume = async () => {
      const cache = await caches.open(cacheName);
      let failed = false;
      for (const entry of files) {
        const response = await cache.match(entry.url);
        if (!response) continue;
        try {
          const blob = await response.blob();
          await onAttach(new File([blob], entry.name, { type: blob.type }));
          await cache.delete(entry.url);
        } catch {
          failed = true;
        }
      }
      if (failed) setError(ja.workspace.sharesPartialFailure);
      await refresh();
    };
    try {
      // OS sharing can open another window; only one window consumes each file.
      if (navigator.locks)
        await navigator.locks.request("slate-shared-attachments", consume);
      else await consume();
    } catch {
      setError(ja.workspace.sharesAttachFailed);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      aria-label={ja.workspace.sharesTitle}
      className="shared-attachments"
      ref={inboxRef}
      tabIndex={-1}
    >
      <strong>{ja.workspace.sharesTitle}</strong>
      <ul>
        {files.map((file) => (
          <li key={file.url}>{file.name}</li>
        ))}
      </ul>
      <p>
        {ja.workspace.sharesOpenDocument}
        {!online ? ja.workspace.sharesOffline : ""}
      </p>
      <button
        type="button"
        disabled={!canAttach || busy || !files.length}
        onClick={() => void attach()}
      >
        {ja.workspace.sharesAppend}
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
