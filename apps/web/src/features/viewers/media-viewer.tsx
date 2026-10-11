import { type ReactNode, useState } from "react";
import { ja } from "../../ui/ja";

function filename(path: string): string {
  return path.split("/").at(-1) ?? "download";
}

export async function downloadFile(
  path: string,
  content?: string | Uint8Array | Blob,
  url = `/api/v1/content?path=${encodeURIComponent(path)}`,
): Promise<void> {
  let blob: Blob;
  if (content === undefined) {
    const response = await fetch(url);
    if (!response.ok) throw new Error("download_failed");
    blob = await response.blob();
  } else if (content instanceof Blob) {
    blob = content;
  } else {
    blob = new Blob(
      [typeof content === "string" ? content : Uint8Array.from(content).buffer],
      {
        type:
          typeof content === "string"
            ? "text/plain;charset=utf-8"
            : "application/octet-stream",
      },
    );
  }
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename(path);
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(objectUrl);
}

export function DownloadLink({
  contentUrl,
  path,
  children,
  className,
}: {
  contentUrl: string;
  path: string;
  children?: ReactNode;
  className?: string;
}) {
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <a
        download={filename(path)}
        href={contentUrl}
        className={className}
        title={ja.common.download}
        aria-label={ja.common.download}
        aria-disabled={busy}
        onClick={(event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          setError(false);
          void downloadFile(path, undefined, contentUrl)
            .catch(() => setError(true))
            .finally(() => setBusy(false));
        }}
      >
        {children ?? ja.common.download}
      </a>
      {error ? <span role="alert">{ja.common.downloadFailed}</span> : null}
    </>
  );
}

export function MediaViewer({
  contentUrl,
  kind,
  path,
}: {
  contentUrl: string;
  kind: "audio" | "video";
  path: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const label = kind === "audio" ? ja.media.audioTitle : ja.media.videoTitle;
  return (
    <section aria-label={label} className="media-viewer">
      <div className="viewer-toolbar">
        <DownloadLink contentUrl={contentUrl} path={path} />
      </div>
      {failedUrl === contentUrl ? (
        <p role="alert">
          {kind === "audio" ? ja.media.audioFailed : ja.media.videoFailed}
        </p>
      ) : null}
      <div className="native-media-stage">
        {kind === "audio" ? (
          // biome-ignore lint/a11y/useMediaCaption: Arbitrary Vault media has no guaranteed caption resource.
          <audio
            controls
            preload="metadata"
            src={contentUrl}
            onError={() => setFailedUrl(contentUrl)}
            onLoadedData={() => setFailedUrl(null)}
          >
            {ja.media.audioFailed}
          </audio>
        ) : (
          // biome-ignore lint/a11y/useMediaCaption: Arbitrary Vault media has no guaranteed caption resource.
          <video
            controls
            preload="metadata"
            src={contentUrl}
            onError={() => setFailedUrl(contentUrl)}
            onLoadedData={() => setFailedUrl(null)}
          >
            {ja.media.videoFailed}
          </video>
        )}
      </div>
    </section>
  );
}

function formatSize(size: number): string {
  const bytes = `${new Intl.NumberFormat("ja-JP").format(size)} ${ja.common.bytes}`;
  if (size < 1024) return bytes;
  const units = ["KiB", "MiB", "GiB"] as const;
  let scaled = size / 1024;
  let unit: (typeof units)[number] = units[0];
  for (let index = 1; index < units.length && scaled >= 1024; index += 1) {
    scaled /= 1024;
    unit = units[index] ?? unit;
  }
  const value = Number.isInteger(scaled) ? String(scaled) : scaled.toFixed(1);
  return `${bytes} (${value} ${unit})`;
}

function formatUpdatedAt(updatedAt: string | undefined): string {
  if (!updatedAt) return ja.common.unknown;
  const date = new Date(updatedAt);
  if (Number.isNaN(date.valueOf())) return ja.common.unknown;
  return new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: "Asia/Tokyo",
  }).format(date);
}

export function FileInfoViewer({
  contentUrl,
  mediaType,
  path,
  size,
  updatedAt,
  linkTarget,
}: {
  contentUrl: string;
  mediaType: string;
  path: string;
  size: number;
  updatedAt?: string;
  linkTarget?: string;
}) {
  return (
    <section
      aria-label={ja.media.infoTitle}
      className="file-info-viewer media-viewer"
    >
      {linkTarget === undefined ? (
        <div className="viewer-toolbar">
          <DownloadLink contentUrl={contentUrl} path={path} />
        </div>
      ) : (
        <p>{ja.media.symlinkInfo}</p>
      )}
      <dl>
        <dt>{ja.media.path}</dt>
        <dd>{path}</dd>
        <dt>{ja.media.type}</dt>
        <dd>{linkTarget === undefined ? mediaType : ja.media.symlink}</dd>
        {linkTarget !== undefined ? (
          <>
            <dt>{ja.media.linkTarget}</dt>
            <dd>{linkTarget}</dd>
          </>
        ) : null}
        <dt>{ja.media.size}</dt>
        <dd>{formatSize(size)}</dd>
        <dt>{ja.media.updatedAt}</dt>
        <dd>{formatUpdatedAt(updatedAt)}</dd>
      </dl>
    </section>
  );
}
