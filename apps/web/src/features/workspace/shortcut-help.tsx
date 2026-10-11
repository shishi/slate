import { useId, useLayoutEffect, useRef } from "react";
import { ja } from "../../ui/ja";

const groups = [
  {
    title: ja.shortcuts.basic,
    entries: [
      ["Ctrl/Cmd+S", ja.common.save],
      ["Ctrl/Cmd+Z", ja.shortcuts.undo],
      ["Ctrl/Cmd+X", ja.explorer.cut],
      ["Ctrl/Cmd+C", ja.explorer.copy],
      ["Ctrl/Cmd+V", ja.explorer.paste],
      ["Ctrl/Cmd+Shift+V", ja.editor.pasteTitleLink],
      ["Ctrl/Cmd+Alt+V", ja.editor.pasteLinkCard],
      ["Ctrl/Cmd+B", ja.editor.bold],
      ["Ctrl/Cmd+I", ja.editor.italic],
      ["Tab / Shift+Tab", ja.shortcuts.indent],
      ["Esc → Tab", ja.shortcuts.leaveEditor],
    ],
  },
  {
    title: ja.shortcuts.app,
    entries: [
      ["Alt+Shift+O", ja.app.quickOpen],
      ["Alt+Shift+F", ja.search.title],
      ["Alt+Shift+P", ja.app.commandPalette],
      ["Alt+Shift+N", ja.app.newNote],
      ["Alt+Shift+E", ja.app.togglePreview],
      ["Alt+Shift+W", ja.app.closeTab],
      ["Alt+Shift+M", ja.editor.insertTable],
      ["Alt+Shift+K", ja.editor.insertLink],
      ["Alt+Shift+H", ja.editor.highlight],
      ["Alt+Shift+X", ja.editor.strikethrough],
    ],
  },
  {
    title: ja.shortcuts.table,
    entries: [
      ["Tab", ja.shortcuts.nextCell],
      ["Shift+Tab", ja.shortcuts.previousCell],
      ["Enter", ja.editor.rowAfter],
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
        <h2 id={titleId}>{ja.shortcuts.title}</h2>
        <button aria-label={ja.common.close} onClick={onClose} type="button">
          ×
        </button>
      </div>
      <div className="shortcut-help-content">
        <p>{ja.shortcuts.modifiers}</p>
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
        <p>{ja.shortcuts.help}</p>
      </div>
    </dialog>
  );
}
