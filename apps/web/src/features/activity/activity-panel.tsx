import { useLayoutEffect, useRef } from "react";
import { ja } from "../../ui/ja";

export function ActivityPanel({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="operation-dialog activity-dialog"
      aria-labelledby="activity-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <h2 id="activity-title">{ja.app.activity}</h2>
        <button type="button" onClick={onClose}>
          {ja.common.close}
        </button>
      </header>
      <iframe
        title={ja.app.activityRecords}
        src="/activity?embedded=1"
        sandbox="allow-same-origin allow-forms"
      />
    </dialog>
  );
}
