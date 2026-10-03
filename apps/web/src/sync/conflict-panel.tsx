import type { ConflictRecord } from "../storage/database";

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
        <h2 id="sync-conflict-title">同期競合: {conflict.path}</h2>
        <button onClick={onClose} type="button">
          閉じる
        </button>
      </header>
      <div>
        <section aria-labelledby="local-conflict-title">
          <h3 id="local-conflict-title">ローカル版</h3>
          {conflict.upload || conflict.localBytes ? (
            <p>
              {(
                conflict.localBytes ?? conflict.upload?.content
              )?.byteLength.toLocaleString("ja-JP")}{" "}
              バイト
            </p>
          ) : (
            <pre>{conflict.localValue}</pre>
          )}
        </section>
        <section aria-labelledby="server-conflict-title">
          <h3 id="server-conflict-title">サーバー版</h3>
          {conflict.serverDeleted ? (
            <p>サーバーでは削除されています</p>
          ) : conflict.serverBytes ? (
            <p>
              {conflict.serverBytes.byteLength.toLocaleString("ja-JP")} バイト
            </p>
          ) : (
            <pre>{conflict.serverValue}</pre>
          )}
        </section>
      </div>
      <div className="conflict-actions">
        <button onClick={() => onKeepLocal(conflict)} type="button">
          {conflict.upload || conflict.trash
            ? "ローカル版をダウンロード"
            : conflict.serverDeleted || conflict.createFile
              ? "編集内容をダウンロード"
              : "ローカル版を保持"}
        </button>
        {conflict.serverBytes && onDownloadServer ? (
          <button type="button" onClick={() => onDownloadServer(conflict)}>
            サーバー版をダウンロード
          </button>
        ) : null}
        {!conflict.serverDeleted && (
          <button onClick={() => onUseServer(conflict)} type="button">
            サーバー版を使用
          </button>
        )}
      </div>
    </section>
  );
}
