import type { ConflictRecord } from "../storage/database";
import { locale } from "../ui/language";
import { messages } from "../ui/messages";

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
        <h2 id="sync-conflict-title">
          {messages.sync.conflict(conflict.path)}
        </h2>
        <button onClick={onClose} type="button">
          {messages.common.close}
        </button>
      </header>
      <div>
        <section aria-labelledby="local-conflict-title">
          <h3 id="local-conflict-title">{messages.sync.local}</h3>
          {conflict.upload || conflict.localBytes ? (
            <p>
              {messages.sync.bytes(
                (
                  conflict.localBytes ?? conflict.upload?.content
                )?.byteLength.toLocaleString(locale),
              )}
            </p>
          ) : (
            <pre>{conflict.localValue}</pre>
          )}
        </section>
        <section aria-labelledby="server-conflict-title">
          <h3 id="server-conflict-title">{messages.sync.server}</h3>
          {conflict.serverDeleted ? (
            <p>{messages.sync.serverDeleted}</p>
          ) : conflict.serverBytes ? (
            <p>
              {messages.sync.bytes(
                conflict.serverBytes.byteLength.toLocaleString(locale),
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
            ? messages.sync.downloadLocal
            : conflict.serverDeleted ||
                conflict.createFile ||
                conflict.serverBytes
              ? messages.sync.downloadEdits
              : messages.sync.keepLocal}
        </button>
        {conflict.serverBytes && onDownloadServer ? (
          <button type="button" onClick={() => onDownloadServer(conflict)}>
            {messages.sync.downloadServer}
          </button>
        ) : null}
        {!conflict.serverDeleted && (
          <button onClick={() => onUseServer(conflict)} type="button">
            {messages.sync.useServer}
          </button>
        )}
      </div>
    </section>
  );
}
