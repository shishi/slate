import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { messages } from "../../ui/messages";
import type { WorkspaceCommand } from "./command-switcher";

export function TabMenu({
  path,
  position,
  commands,
  onClose,
}: {
  path: string;
  position: { x: number; y: number };
  commands: WorkspaceCommand[];
  onClose: (restoreFocus?: boolean) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [visiblePosition, setVisiblePosition] = useState(position);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const bounds = menu.getBoundingClientRect();
    setVisiblePosition({
      x: Math.max(
        8,
        Math.min(position.x, window.innerWidth - bounds.width - 8),
      ),
      y: Math.max(
        8,
        Math.min(position.y, window.innerHeight - bounds.height - 8),
      ),
    });
    (
      menu.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? menu
    ).focus();
  }, [position]);
  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [onClose]);
  return createPortal(
    <div
      aria-label={messages.app.tabActions(path)}
      className="entry-actions-menu tab-actions-menu"
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      style={{ left: visiblePosition.x, top: visiblePosition.y }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onClose(false);
      }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        const items = Array.from(
          menuRef.current?.querySelectorAll<HTMLButtonElement>(
            "button:not(:disabled)",
          ) ?? [],
        );
        const index = items.indexOf(
          document.activeElement as HTMLButtonElement,
        );
        if (event.key === "Escape") {
          event.preventDefault();
          onClose(true);
        } else if (
          ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)
        ) {
          event.preventDefault();
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : event.key === "ArrowDown"
                  ? (index + 1) % items.length
                  : (index - 1 + items.length) % items.length;
          items[next]?.focus();
        }
      }}
    >
      <span className="tab-actions-path">{path}</span>
      {commands.map((command) => (
        <button
          key={command.id}
          type="button"
          role="menuitem"
          tabIndex={-1}
          disabled={command.disabled}
          onClick={() => {
            onClose(true);
            command.run();
          }}
        >
          {command.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}
