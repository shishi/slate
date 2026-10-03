import type { ConflictRecord } from "../storage/database";

export type ConflictPanelProps = {
  conflict: ConflictRecord;
  onKeepLocal: (conflict: ConflictRecord) => void;
  onUseServer: (conflict: ConflictRecord) => void;
  onClose: () => void;
};

export function ConflictPanel({
  conflict,
  onKeepLocal,
  onUseServer,
  onClose,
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
          <pre>{conflict.localValue}</pre>
        </section>
        <section aria-labelledby="server-conflict-title">
          <h3 id="server-conflict-title">サーバー版</h3>
          {conflict.serverDeleted ? (
            <p>サーバーでは削除されています</p>
          ) : (
            <pre>{conflict.serverValue}</pre>
          )}
        </section>
      </div>
      <div className="conflict-actions">
        <button onClick={() => onKeepLocal(conflict)} type="button">
          {conflict.serverDeleted || conflict.createFile
            ? "編集内容をダウンロード"
            : "ローカル版を保持"}
        </button>
        {!conflict.serverDeleted && (
          <button onClick={() => onUseServer(conflict)} type="button">
            サーバー版を使用
          </button>
        )}
      </div>
    </section>
  );
}
