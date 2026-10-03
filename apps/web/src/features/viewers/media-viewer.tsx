function filename(path: string): string {
  return path.split("/").at(-1) ?? "download";
}

function DownloadLink({
  contentUrl,
  path,
}: {
  contentUrl: string;
  path: string;
}) {
  return (
    <a download={filename(path)} href={contentUrl}>
      ダウンロード
    </a>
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
  const label = kind === "audio" ? "音声ビューアー" : "動画ビューアー";
  return (
    <section aria-label={label} className="media-viewer">
      <div className="viewer-toolbar">
        <DownloadLink contentUrl={contentUrl} path={path} />
      </div>
      <div className="native-media-stage">
        {kind === "audio" ? (
          // biome-ignore lint/a11y/useMediaCaption: Arbitrary Vault media has no guaranteed caption resource.
          <audio controls preload="metadata" src={contentUrl}>
            音声を再生できません。
          </audio>
        ) : (
          // biome-ignore lint/a11y/useMediaCaption: Arbitrary Vault media has no guaranteed caption resource.
          <video controls preload="metadata" src={contentUrl}>
            動画を再生できません。
          </video>
        )}
      </div>
    </section>
  );
}

function formatSize(size: number): string {
  const bytes = `${new Intl.NumberFormat("ja-JP").format(size)} バイト`;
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
  if (!updatedAt) return "不明";
  const date = new Date(updatedAt);
  if (Number.isNaN(date.valueOf())) return "不明";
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
      aria-label="ファイル情報"
      className="file-info-viewer media-viewer"
    >
      {linkTarget === undefined ? (
        <div className="viewer-toolbar">
          <DownloadLink contentUrl={contentUrl} path={path} />
        </div>
      ) : (
        <p>
          シンボリックリンクです。リンク先を開かず、リンク自体の情報だけを表示します。
        </p>
      )}
      <dl>
        <dt>パス</dt>
        <dd>{path}</dd>
        <dt>種類</dt>
        <dd>{linkTarget === undefined ? mediaType : "シンボリックリンク"}</dd>
        {linkTarget !== undefined ? (
          <>
            <dt>リンク先</dt>
            <dd>{linkTarget}</dd>
          </>
        ) : null}
        <dt>サイズ</dt>
        <dd>{formatSize(size)}</dd>
        <dt>更新日時</dt>
        <dd>{formatUpdatedAt(updatedAt)}</dd>
      </dl>
    </section>
  );
}
