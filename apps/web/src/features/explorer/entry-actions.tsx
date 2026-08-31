import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { FileTreeEntry, FileTreeOperation } from "./file-tree";

type EntryActionsProps = {
  entry: FileTreeEntry | null;
  selectedEntries: FileTreeEntry[];
  operationPaths: string[];
  accessibleLabel: string;
  canPaste: boolean;
  position: { x: number; y: number };
  onClose: () => void;
  onOperation: (operation: FileTreeOperation) => void;
};

function menuItemsFor(menu: HTMLDivElement | null): HTMLButtonElement[] {
  return Array.from(
    menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
  );
}

export function EntryActions({
  entry,
  selectedEntries,
  operationPaths,
  accessibleLabel,
  canPaste,
  position,
  onClose,
  onOperation,
}: EntryActionsProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [visiblePosition, setVisiblePosition] = useState(position);
  const canCreate = entry === null || entry.type === "directory";
  const multiple = selectedEntries.length > 1;
  const creationParent = entry?.path ?? "";
  const choose = (operation: FileTreeOperation) => {
    onClose();
    onOperation(operation);
  };

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const viewportPadding = 8;
    const bounds = menu.getBoundingClientRect();
    setVisiblePosition({
      x: Math.max(
        viewportPadding,
        Math.min(
          position.x,
          window.innerWidth - bounds.width - viewportPadding,
        ),
      ),
      y: Math.max(
        viewportPadding,
        Math.min(
          position.y,
          window.innerHeight - bounds.height - viewportPadding,
        ),
      ),
    });
    menuItemsFor(menu)[0]?.focus();
  }, [position]);

  useEffect(() => {
    const closeFromOutside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", closeFromOutside);
    return () => document.removeEventListener("pointerdown", closeFromOutside);
  }, [onClose]);

  return createPortal(
    <div
      aria-label={`${accessibleLabel} の操作`}
      className="entry-actions-menu"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onClose();
      }}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        const items = menuItemsFor(menuRef.current);
        const currentIndex = items.indexOf(
          document.activeElement as HTMLButtonElement,
        );
        if (event.key === "Escape") {
          onClose();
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
      style={{ left: visiblePosition.x, top: visiblePosition.y }}
    >
      {multiple ? (
        <>
          <button
            onClick={() => choose({ kind: "cut", sourcePaths: operationPaths })}
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            選択項目を切り取り
          </button>
          <button
            onClick={() =>
              choose({ kind: "copy", sourcePaths: operationPaths })
            }
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            選択項目をコピー
          </button>
          <button
            onClick={() =>
              choose({ kind: "batch_move", sourcePaths: operationPaths })
            }
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            選択項目を移動
          </button>
          {selectedEntries.every(({ type }) => type === "file") ? (
            <button
              onClick={() =>
                choose({ kind: "batch_download", paths: operationPaths })
              }
              role="menuitem"
              tabIndex={-1}
              type="button"
            >
              選択項目をダウンロード
            </button>
          ) : null}
          <button
            onClick={() =>
              choose({ kind: "batch_trash", paths: operationPaths })
            }
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            選択項目をTrashへ移動
          </button>
        </>
      ) : canCreate ? (
        <>
          <button
            onClick={() =>
              choose({ kind: "create_file", parentPath: creationParent })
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
                parentPath: creationParent,
              })
            }
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            ディレクトリを作成
          </button>
          <button
            onClick={() =>
              choose({ kind: "upload", parentPath: creationParent })
            }
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            ファイルをアップロード
          </button>
          {canPaste ? (
            <button
              onClick={() =>
                choose({ kind: "paste", parentPath: creationParent })
              }
              role="menuitem"
              tabIndex={-1}
              type="button"
            >
              貼り付け
            </button>
          ) : null}
        </>
      ) : null}
      {entry && !multiple ? (
        <>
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
            onClick={() => choose({ kind: "cut", sourcePaths: [entry.path] })}
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            切り取り
          </button>
          <button
            onClick={() => choose({ kind: "copy", sourcePaths: [entry.path] })}
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            コピー
          </button>
          <button
            onClick={() => choose({ kind: "copy_path", path: entry.path })}
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            パスをコピー
          </button>
          {entry.type === "file" ? (
            <>
              <button
                onClick={() =>
                  choose({ kind: "copy_internal_link", path: entry.path })
                }
                role="menuitem"
                tabIndex={-1}
                type="button"
              >
                内部リンクをコピー
              </button>
              <button
                onClick={() => choose({ kind: "download", path: entry.path })}
                role="menuitem"
                tabIndex={-1}
                type="button"
              >
                ダウンロード
              </button>
            </>
          ) : null}
          <button
            onClick={() => choose({ kind: "trash", path: entry.path })}
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            Trashへ移動
          </button>
        </>
      ) : null}
    </div>,
    document.body,
  );
}
