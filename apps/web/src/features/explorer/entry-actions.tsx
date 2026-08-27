import type { FileTreeEntry, FileTreeOperation } from "./file-tree";

type EntryActionsProps = {
  entry: FileTreeEntry;
  accessibleLabel?: string;
  onOperation: (operation: FileTreeOperation) => void;
};

function parentPath(path: string): string {
  const separator = path.lastIndexOf("/");
  return separator === -1 ? "" : path.slice(0, separator);
}

export function EntryActions({
  entry,
  accessibleLabel,
  onOperation,
}: EntryActionsProps) {
  const label = entry.path.split("/").at(-1) ?? entry.path;
  const operationParent =
    entry.type === "directory" ? entry.path : parentPath(entry.path);

  return (
    <div
      aria-label={`${accessibleLabel ?? label} の操作`}
      className="entry-actions"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      role="menu"
    >
      <button
        onClick={() =>
          onOperation({ kind: "create_file", parentPath: operationParent })
        }
        role="menuitem"
        type="button"
      >
        ファイルを作成
      </button>
      <button
        onClick={() =>
          onOperation({ kind: "create_directory", parentPath: operationParent })
        }
        role="menuitem"
        type="button"
      >
        ディレクトリを作成
      </button>
      <button
        onClick={() => onOperation({ kind: "move", sourcePath: entry.path })}
        role="menuitem"
        type="button"
      >
        名前変更・移動
      </button>
      <button
        onClick={() =>
          onOperation({ kind: "duplicate", sourcePath: entry.path })
        }
        role="menuitem"
        type="button"
      >
        複製
      </button>
      <button
        onClick={() => onOperation({ kind: "trash", path: entry.path })}
        role="menuitem"
        type="button"
      >
        Trashへ移動
      </button>
    </div>
  );
}
