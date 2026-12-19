import { useLayoutEffect, useRef } from "react";
import { language } from "../../ui/language";
import { messages } from "../../ui/messages";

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
        <h2 id="activity-title">{messages.app.activity}</h2>
        <button type="button" onClick={onClose}>
          {messages.common.close}
        </button>
      </header>
      <iframe
        title={messages.app.activityRecords}
        src={`/activity?embedded=1&lang=${language}`}
        sandbox="allow-same-origin allow-forms"
      />
    </dialog>
  );
}
