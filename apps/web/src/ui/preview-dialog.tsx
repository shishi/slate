import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { messages } from "./messages";

export function PreviewDialog({
  title,
  side,
  onClose,
  children,
}: {
  title: string;
  side: "left" | "right";
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    dialog.current?.showPopover();
  }, []);
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [onClose]);
  return (
    <div
      ref={dialog}
      popover="manual"
      role="dialog"
      aria-label={title}
      className={`operation-dialog preview-dialog preview-dialog-${side}`}
    >
      <header>
        <h2>{title}</h2>
        <button type="button" onClick={onClose}>
          {messages.common.close}
        </button>
      </header>
      {children}
    </div>
  );
}
