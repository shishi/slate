import { useEffect, useRef } from "react";
import type { FileTreeEntry, FileTreeOperation } from "./file-tree";

type EntryActionsProps = {
  entry: FileTreeEntry;
  accessibleLabel?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOperation: (operation: FileTreeOperation) => void;
};

function parentPath(path: string): string {
  const separator = path.lastIndexOf("/");
  return separator === -1 ? "" : path.slice(0, separator);
}

function menuItemsFor(menu: HTMLDivElement | null): HTMLButtonElement[] {
  return Array.from(
    menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
  );
}

export function EntryActions({
  entry,
  accessibleLabel,
  open,
  onOpenChange,
  onOperation,
}: EntryActionsProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const initialFocusRef = useRef<"first" | "last">("first");
  const label = entry.path.split("/").at(-1) ?? entry.path;
  const operationParent =
    entry.type === "directory" ? entry.path : parentPath(entry.path);
  const closeAndFocusTrigger = () => {
    onOpenChange(false);
    triggerRef.current?.focus();
  };
  const choose = (operation: FileTreeOperation) => {
    triggerRef.current?.focus();
    onOpenChange(false);
    onOperation(operation);
  };

  useEffect(() => {
    if (!open) return;
    const items = menuItemsFor(menuRef.current);
    const item = initialFocusRef.current === "last" ? items.at(-1) : items[0];
    item?.focus();
  }, [open]);

  return (
    <div className={`entry-actions ${open ? "entry-actions-open" : ""}`}>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`${accessibleLabel ?? label} の操作を開く`}
        className="entry-actions-trigger"
        onClick={(event) => {
          event.stopPropagation();
          initialFocusRef.current = "first";
          onOpenChange(!open);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") {
            closeAndFocusTrigger();
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            initialFocusRef.current =
              event.key === "ArrowUp" ? "last" : "first";
            onOpenChange(true);
          }
        }}
        ref={triggerRef}
        type="button"
      >
        <span aria-hidden="true">…</span>
      </button>
      {open ? (
        <div
          aria-label={`${accessibleLabel ?? label} の操作`}
          className="entry-actions-menu"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) {
              onOpenChange(false);
            }
          }}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            event.stopPropagation();
            const items = menuItemsFor(menuRef.current);
            const currentIndex = items.indexOf(
              document.activeElement as HTMLButtonElement,
            );
            if (event.key === "Escape") {
              closeAndFocusTrigger();
            } else if (event.key === "ArrowDown") {
              event.preventDefault();
              items[(currentIndex + 1) % items.length]?.focus();
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              items[(currentIndex - 1 + items.length) % items.length]?.focus();
            } else if (event.key === "Home") {
              event.preventDefault();
              items[0]?.focus();
            } else if (event.key === "End") {
              event.preventDefault();
              items.at(-1)?.focus();
            }
          }}
          ref={menuRef}
          role="menu"
        >
          <button
            onClick={() =>
              choose({ kind: "create_file", parentPath: operationParent })
            }
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            ファイルを作成
          </button>
          <button
            onClick={() =>
              choose({
                kind: "create_directory",
                parentPath: operationParent,
              })
            }
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            ディレクトリを作成
          </button>
          <button
            onClick={() => choose({ kind: "move", sourcePath: entry.path })}
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            名前変更・移動
          </button>
          <button
            onClick={() =>
              choose({ kind: "duplicate", sourcePath: entry.path })
            }
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            複製
          </button>
          <button
            onClick={() => choose({ kind: "trash", path: entry.path })}
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            Trashへ移動
          </button>
        </div>
      ) : null}
    </div>
  );
}
