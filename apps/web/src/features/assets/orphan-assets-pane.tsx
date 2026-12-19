import type { OrphanAsset } from "../../api/generated";
import { locale } from "../../ui/language";
import { messages } from "../../ui/messages";

function formatSize(size: number): string {
  if (size < 1_024) return `${size} B`;
  if (size < 1_048_576) return `${(size / 1_024).toFixed(1)} KiB`;
  return `${(size / 1_048_576).toFixed(1)} MiB`;
}

function formatLastSeen(value: string): string {
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

const kindLabel = {
  markdown: messages.editor.markdownStyle,
  html: "HTML",
  css: "CSS",
} as const;

export function OrphanAssetsPane({
  analysisComplete,
  assets,
  error,
  refreshing,
  refreshingPath,
  onRefresh,
  onOpen,
  onTrash,
}: {
  analysisComplete: boolean | null;
  assets: readonly OrphanAsset[];
  error: string | null;
  refreshing: boolean;
  refreshingPath: string | null;
  onRefresh: () => void;
  onOpen: (path: string) => void;
  onTrash: (path: string, trigger: HTMLButtonElement) => void;
}) {
  return (
    <section aria-label={messages.orphans.title} className="orphan-assets-pane">
      <div className="orphan-assets-heading">
        <h2>{messages.orphans.title}</h2>
        <button disabled={refreshing} onClick={onRefresh} type="button">
          {refreshing ? messages.orphans.scanning : messages.references.rescan}
        </button>
      </div>
      <p className="pane-description">{messages.orphans.help}</p>
      {error ? <p role="alert">{error}</p> : null}
      {analysisComplete === null ? (
        <p>{messages.orphans.analyzing}</p>
      ) : !analysisComplete ? (
        <p role="status">{messages.orphans.incomplete}</p>
      ) : assets.length === 0 ? (
        <p>{messages.orphans.empty}</p>
      ) : (
        <ul className="orphan-asset-list">
          {assets.map((asset) => (
            <li key={asset.path}>
              <button
                aria-label={messages.orphans.open(asset.path)}
                className="orphan-asset-path"
                onClick={() => onOpen(asset.path)}
                type="button"
              >
                {asset.path}
              </button>
              <p>{messages.orphans.currentInfo(formatSize(asset.size))}</p>
              {asset.knownReferences.length > 0 ? (
                <details open>
                  <summary>
                    {messages.orphans.pastReferences(
                      asset.knownReferences.length,
                    )}
                  </summary>
                  <ul>
                    {asset.knownReferences.map((reference) => (
                      <li key={`${reference.sourcePath}:${reference.kind}`}>
                        <code>{reference.sourcePath}</code>
                        <span>
                          {messages.orphans.pastReference(
                            kindLabel[reference.kind],
                            formatLastSeen(reference.lastSeenAt),
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : (
                <p>{messages.orphans.unknownHistory}</p>
              )}
              <button
                aria-label={messages.orphans.trash(asset.path)}
                disabled={refreshingPath !== null}
                onClick={(event) => onTrash(asset.path, event.currentTarget)}
                type="button"
              >
                {refreshingPath === asset.path
                  ? messages.orphans.rechecking
                  : messages.explorer.trash}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
