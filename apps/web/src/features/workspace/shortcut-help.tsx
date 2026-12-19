import { useId, useLayoutEffect, useRef } from "react";
import { messages } from "../../ui/messages";

const groups = [
  {
    title: messages.shortcuts.basic,
    entries: [
      ["Ctrl/Cmd+S", messages.common.save],
      ["Ctrl/Cmd+Z", messages.shortcuts.undo],
      ["Ctrl/Cmd+X", messages.explorer.cut],
      ["Ctrl/Cmd+C", messages.explorer.copy],
      ["Ctrl/Cmd+V", messages.explorer.paste],
      ["Ctrl/Cmd+Shift+V", messages.editor.pasteTitleLink],
      ["Ctrl/Cmd+Alt+V", messages.editor.pasteLinkCard],
      ["Ctrl/Cmd+B", messages.editor.bold],
      ["Ctrl/Cmd+I", messages.editor.italic],
      ["Tab / Shift+Tab", messages.shortcuts.indent],
      ["Esc → Tab", messages.shortcuts.leaveEditor],
    ],
  },
  {
    title: messages.shortcuts.app,
    entries: [
      ["Alt+Shift+O", messages.app.quickOpen],
      ["Alt+Shift+F", messages.search.title],
      ["Alt+Shift+P", messages.app.commandPalette],
      ["Alt+Shift+N", messages.app.newNote],
      ["Alt+Shift+E", messages.app.togglePreview],
      ["Alt+Shift+W", messages.app.closeTab],
      ["Alt+Shift+M", messages.editor.insertTable],
      ["Alt+Shift+K", messages.editor.insertLink],
      ["Alt+Shift+H", messages.editor.highlight],
      ["Alt+Shift+X", messages.editor.strikethrough],
    ],
  },
  {
    title: messages.shortcuts.table,
    entries: [
      ["Tab", messages.shortcuts.nextCell],
      ["Shift+Tab", messages.shortcuts.previousCell],
      ["Enter", messages.editor.rowAfter],
    ],
  },
] as const;

export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    dialog.querySelector("button")?.focus();
    return () => {
      if (dialog.open && typeof dialog.close === "function") dialog.close();
    };
  }, []);

  return (
    <dialog
      aria-labelledby={titleId}
      className="operation-dialog shortcut-help-dialog"
      ref={dialogRef}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="command-switcher-heading">
        <h2 id={titleId}>{messages.shortcuts.title}</h2>
        <button
          aria-label={messages.common.close}
          onClick={onClose}
          type="button"
        >
          ×
        </button>
      </div>
      <div className="shortcut-help-content">
        <p>{messages.shortcuts.modifiers}</p>
        {groups.map(({ title, entries }) => (
          <section key={title}>
            <h3>{title}</h3>
            <dl>
              {entries.map(([key, label]) => (
                <div className="shortcut-help-entry" key={key}>
                  <dt>
                    <kbd>{key}</kbd>
                  </dt>
                  <dd>{label}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
        <p>{messages.shortcuts.help}</p>
      </div>
    </dialog>
  );
}
