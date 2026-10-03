import type { OrphanAsset } from "../../api/generated";
import { ja } from "../../ui/ja";

function formatSize(size: number): string {
  if (size < 1_024) return `${size} B`;
  if (size < 1_048_576) return `${(size / 1_024).toFixed(1)} KiB`;
  return `${(size / 1_048_576).toFixed(1)} MiB`;
}

function formatLastSeen(value: string): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

const kindLabel = {
  markdown: ja.editor.markdownStyle,
  html: "HTML",
  css: "CSS",
} as const;

export function OrphanAssetsPane({
  analysisComplete,
  assets,
  refreshing,
  refreshingPath,
  onRefresh,
  onOpen,
  onTrash,
}: {
  analysisComplete: boolean | null;
  assets: readonly OrphanAsset[];
  refreshing: boolean;
  refreshingPath: string | null;
  onRefresh: () => void;
  onOpen: (path: string) => void;
  onTrash: (path: string, trigger: HTMLButtonElement) => void;
}) {
  return (
    <section aria-label={ja.orphans.title} className="orphan-assets-pane">
      <div className="orphan-assets-heading">
        <h2>{ja.orphans.title}</h2>
        <button disabled={refreshing} onClick={onRefresh} type="button">
          {refreshing ? ja.orphans.scanning : ja.references.rescan}
        </button>
      </div>
      <p className="pane-description">{ja.orphans.help}</p>
      {analysisComplete === null ? (
        <p>{ja.orphans.analyzing}</p>
      ) : !analysisComplete ? (
        <p role="status">{ja.orphans.incomplete}</p>
      ) : assets.length === 0 ? (
        <p>{ja.orphans.empty}</p>
      ) : (
        <ul className="orphan-asset-list">
          {assets.map((asset) => (
            <li key={asset.path}>
              <button
                aria-label={ja.orphans.open(asset.path)}
                className="orphan-asset-path"
                onClick={() => onOpen(asset.path)}
                type="button"
              >
                {asset.path}
              </button>
              <p>{ja.orphans.currentInfo(formatSize(asset.size))}</p>
              {asset.knownReferences.length > 0 ? (
                <details open>
                  <summary>
                    {ja.orphans.pastReferences(asset.knownReferences.length)}
                  </summary>
                  <ul>
                    {asset.knownReferences.map((reference) => (
                      <li key={`${reference.sourcePath}:${reference.kind}`}>
                        <code>{reference.sourcePath}</code>
                        <span>
                          {kindLabel[reference.kind]}・
                          {formatLastSeen(reference.lastSeenAt)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : (
                <p>{ja.orphans.unknownHistory}</p>
              )}
              <button
                aria-label={ja.orphans.trash(asset.path)}
                disabled={refreshingPath !== null}
                onClick={(event) => onTrash(asset.path, event.currentTarget)}
                type="button"
              >
                {refreshingPath === asset.path
                  ? ja.orphans.rechecking
                  : ja.explorer.trash}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
