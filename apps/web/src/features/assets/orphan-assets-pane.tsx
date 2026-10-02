import type { OrphanAsset } from "../../api/generated";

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
  markdown: "Markdown",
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
    <section aria-label="未参照アセット" className="orphan-assets-pane">
      <div className="orphan-assets-heading">
        <h2>未参照アセット</h2>
        <button disabled={refreshing} onClick={onRefresh} type="button">
          {refreshing ? "スキャン中" : "再スキャン"}
        </button>
      </div>
      <p className="pane-description">
        既定の _assets と、設定した添付先（変更前のものも含む）の候補です。
        最後のスキャン時点で Markdown・HTML・CSS
        から参照がないファイルを表示します。Trash の直前にも再確認します。
      </p>
      {analysisComplete === null ? (
        <p>未参照アセットを判定中です。</p>
      ) : !analysisComplete ? (
        <p role="status">
          読み取れない参照元があるため、未参照かどうかの判定を保留しています。
        </p>
      ) : assets.length === 0 ? (
        <p>候補はありません</p>
      ) : (
        <ul className="orphan-asset-list">
          {assets.map((asset) => (
            <li key={asset.path}>
              <button
                aria-label={`${asset.path} を開く`}
                className="orphan-asset-path"
                onClick={() => onOpen(asset.path)}
                type="button"
              >
                {asset.path}
              </button>
              <p>現在の参照なし・{formatSize(asset.size)}</p>
              {asset.knownReferences.length > 0 ? (
                <details open>
                  <summary>過去の参照 {asset.knownReferences.length}</summary>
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
                <p>既知の参照履歴なし</p>
              )}
              <button
                aria-label={`${asset.path} をTrashへ移動`}
                disabled={refreshingPath !== null}
                onClick={(event) => onTrash(asset.path, event.currentTarget)}
                type="button"
              >
                {refreshingPath === asset.path ? "再確認中" : "Trashへ移動"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
