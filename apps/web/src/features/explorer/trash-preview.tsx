import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  TrashListResponseItemsItem,
  VaultEntry,
  VaultFileResponse,
  VaultTreeResponse,
} from "../../api/generated";
import { ja } from "../../ui/ja";
import { ImageViewer } from "../viewers/image-viewer";
import { FileInfoViewer, MediaViewer } from "../viewers/media-viewer";
import { PdfViewer } from "../viewers/pdf-viewer";

export function TrashPreview({
  item,
  readFile,
  listTree,
  onClose,
}: {
  item: TrashListResponseItemsItem;
  readFile: (path: string) => Promise<VaultFileResponse>;
  listTree: () => Promise<VaultTreeResponse>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [entries, setEntries] = useState<VaultEntry[] | null>(null);
  const [path, setPath] = useState<string | null>(
    item.type === "directory" ? null : item.trashId,
  );
  const [file, setFile] = useState<VaultFileResponse | null>(null);
  const [error, setError] = useState(false);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    if (item.type !== "directory") return;
    let active = true;
    void listTree()
      .then((tree) => {
        if (active)
          setEntries(
            tree.entries.filter((entry) =>
              entry.path.startsWith(`${item.trashId}/`),
            ),
          );
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [item.trashId, item.type, listTree]);
  useEffect(() => {
    if (!path) return;
    let active = true;
    setFile(null);
    setError(false);
    void readFile(path)
      .then((value) => {
        if (active) setFile(value);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [path, readFile]);
  const original = item.originalPath ?? item.trashId;
  const displayPath = path
    ? `${original}${path.slice(item.trashId.length)}`
    : original;
  const url = `/api/v1/trash/content?path=${encodeURIComponent(path ?? item.trashId)}`;
  const mediaType = file?.mediaType ?? "application/octet-stream";
  return (
    <dialog
      ref={dialog}
      className="operation-dialog trash-preview-dialog"
      aria-labelledby="trash-preview-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <h2 id="trash-preview-title">{ja.trash.previewTitle}</h2>
        <button type="button" onClick={onClose}>
          {ja.common.close}
        </button>
      </header>
      <p>{ja.trash.previewHelp}</p>
      {item.type === "directory" ? (
        entries === null && !error ? (
          <p role="status">{ja.trash.loading}</p>
        ) : entries?.length === 0 ? (
          <p>{ja.trash.emptyDirectory}</p>
        ) : (
          <ul className="trash-preview-files">
            {entries?.map((entry) => (
              <li key={entry.path}>
                {entry.type === "directory" ? (
                  <span>{entry.path.slice(item.trashId.length + 1)}/</span>
                ) : (
                  <button
                    type="button"
                    aria-pressed={entry.path === path}
                    onClick={() => setPath(entry.path)}
                  >
                    {entry.path.slice(item.trashId.length + 1)}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )
      ) : null}
      {error ? <p role="alert">{ja.trash.previewFailed}</p> : null}
      {path ? <strong>{displayPath}</strong> : null}
      {path && !file && !error ? <p role="status">{ja.trash.loading}</p> : null}
      {file?.kind === "text" ? (
        <pre className="trash-preview-text">{file.content}</pre>
      ) : file ? (
        <div key={path} className="trash-preview-content">
          {file.kind === "symlink" ? (
            <FileInfoViewer
              contentUrl={url}
              path={displayPath}
              mediaType={mediaType}
              size={file.size}
              updatedAt={file.updatedAt}
              linkTarget={file.linkTarget}
            />
          ) : mediaType.startsWith("image/") ? (
            <ImageViewer contentUrl={url} path={displayPath} />
          ) : mediaType === "application/pdf" ? (
            <PdfViewer contentUrl={url} path={displayPath} />
          ) : mediaType.startsWith("audio/") ||
            mediaType.startsWith("video/") ? (
            <MediaViewer
              contentUrl={url}
              path={displayPath}
              kind={mediaType.startsWith("audio/") ? "audio" : "video"}
            />
          ) : (
            <FileInfoViewer
              contentUrl={url}
              path={displayPath}
              mediaType={mediaType}
              size={file.size}
              updatedAt={file.updatedAt}
            />
          )}
        </div>
      ) : null}
    </dialog>
  );
}
