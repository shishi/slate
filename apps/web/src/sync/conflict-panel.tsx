import type { ConflictRecord } from "../storage/database";
import { ja } from "../ui/ja";

export type ConflictPanelProps = {
  conflict: ConflictRecord;
  onKeepLocal: (conflict: ConflictRecord) => void;
  onUseServer: (conflict: ConflictRecord) => void;
  onClose: () => void;
  onDownloadServer?: (conflict: ConflictRecord) => void;
};

export function ConflictPanel({
  conflict,
  onKeepLocal,
  onUseServer,
  onClose,
  onDownloadServer,
}: ConflictPanelProps) {
  return (
    <section aria-labelledby="sync-conflict-title" className="conflict-panel">
      <header>
        <h2 id="sync-conflict-title">{ja.sync.conflict(conflict.path)}</h2>
        <button onClick={onClose} type="button">
          {ja.common.close}
        </button>
      </header>
      <div>
        <section aria-labelledby="local-conflict-title">
          <h3 id="local-conflict-title">{ja.sync.local}</h3>
          {conflict.upload || conflict.localBytes ? (
            <p>
              {ja.sync.bytes(
                (
                  conflict.localBytes ?? conflict.upload?.content
                )?.byteLength.toLocaleString("ja-JP"),
              )}
            </p>
          ) : (
            <pre>{conflict.localValue}</pre>
          )}
        </section>
        <section aria-labelledby="server-conflict-title">
          <h3 id="server-conflict-title">{ja.sync.server}</h3>
          {conflict.serverDeleted ? (
            <p>{ja.sync.serverDeleted}</p>
          ) : conflict.serverBytes ? (
            <p>
              {ja.sync.bytes(
                conflict.serverBytes.byteLength.toLocaleString("ja-JP"),
              )}
            </p>
          ) : (
            <pre>{conflict.serverValue}</pre>
          )}
        </section>
      </div>
      <div className="conflict-actions">
        <button onClick={() => onKeepLocal(conflict)} type="button">
          {conflict.upload || conflict.trash || conflict.localBytes
            ? ja.sync.downloadLocal
            : conflict.serverDeleted ||
                conflict.createFile ||
                conflict.serverBytes
              ? ja.sync.downloadEdits
              : ja.sync.keepLocal}
        </button>
        {conflict.serverBytes && onDownloadServer ? (
          <button type="button" onClick={() => onDownloadServer(conflict)}>
            {ja.sync.downloadServer}
          </button>
        ) : null}
        {!conflict.serverDeleted && (
          <button onClick={() => onUseServer(conflict)} type="button">
            {ja.sync.useServer}
          </button>
        )}
      </div>
    </section>
  );
}
