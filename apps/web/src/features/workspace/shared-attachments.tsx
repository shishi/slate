import { useCallback, useEffect, useState } from "react";

const cacheName = "slate-shared-attachments";
type SharedFile = { url: string; name: string };

export function SharedAttachments({
  canAttach,
  onAttach,
}: {
  canAttach: boolean;
  onAttach: (file: File) => Promise<void>;
}) {
  const [files, setFiles] = useState<SharedFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [error, setError] = useState<string | null>(() =>
    new URL(location.href).searchParams.get("share") === "receive-failed"
      ? "共有ファイルをすべて保持できませんでした。元のアプリから再共有してください。"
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
      void refresh().catch(() =>
        setError("共有ファイルを読み込めませんでした。"),
      );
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
      if (failed)
        setError(
          "添付できなかったファイルは保持しています。再試行してください。",
        );
      await refresh();
    };
    try {
      // OS sharing can open another window; only one window consumes each file.
      if (navigator.locks)
        await navigator.locks.request("slate-shared-attachments", consume);
      else await consume();
    } catch {
      setError(
        "共有ファイルを添付できませんでした。ファイルは保持しています。",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label="共有されたファイル" className="shared-attachments">
      <strong>共有されたファイル</strong>
      <ul>
        {files.map((file) => (
          <li key={file.url}>{file.name}</li>
        ))}
      </ul>
      <p>
        添付先の文書を開いてください。
        {!online ? "オンラインに戻るまでファイルを保持します。" : ""}
      </p>
      <button
        type="button"
        disabled={!canAttach || !online || busy || !files.length}
        onClick={() => void attach()}
      >
        この文書の末尾に添付
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
