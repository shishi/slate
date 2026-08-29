import { useEffect, useMemo, useRef, useState } from "react";
import { EntryActions } from "./entry-actions";

export type FileTreeEntry = {
  path: string;
  type: "directory" | "file";
  hidden: boolean;
  size?: number;
};

export type FileTreeOperation =
  | { kind: "create_file"; parentPath: string }
  | { kind: "create_directory"; parentPath: string }
  | { kind: "move"; sourcePath: string }
  | { kind: "duplicate"; sourcePath: string }
  | { kind: "trash"; path: string };

export type FileTreeProps = {
  entries: FileTreeEntry[];
  selectedPath: string | null;
  showHidden: boolean;
  onOpen: (path: string) => void;
  onOperation: (operation: FileTreeOperation) => void;
};

type TreeNode = {
  entry: FileTreeEntry;
  children: TreeNode[];
};

type VisibleNode = {
  node: TreeNode;
  parentPath?: string;
};

type ContextMenuState = {
  entry: FileTreeEntry | null;
  accessibleLabel: string;
  position: { x: number; y: number };
  origin: HTMLElement;
};

function parentPath(path: string): string | undefined {
  const separator = path.lastIndexOf("/");
  return separator === -1 ? undefined : path.slice(0, separator);
}

function toTree(entries: FileTreeEntry[]): TreeNode[] {
  const nodes = new Map(
    entries.map((entry) => [entry.path, { entry, children: [] as TreeNode[] }]),
  );
  const roots: TreeNode[] = [];
  for (const entry of entries) {
    const node = nodes.get(entry.path);
    if (!node) continue;
    const parent = parentPath(entry.path);
    const parentNode = parent ? nodes.get(parent) : undefined;
    if (parentNode) parentNode.children.push(node);
    else roots.push(node);
  }
  return roots;
}

function flattenVisible(
  nodes: TreeNode[],
  expanded: Set<string>,
  hiddenVisible: boolean,
  parent?: string,
): VisibleNode[] {
  const visible: VisibleNode[] = [];
  for (const node of nodes) {
    if (node.entry.hidden && !hiddenVisible) continue;
    visible.push({ node, parentPath: parent });
    if (node.entry.type === "directory" && expanded.has(node.entry.path)) {
      visible.push(
        ...flattenVisible(
          node.children,
          expanded,
          hiddenVisible,
          node.entry.path,
        ),
      );
    }
  }
  return visible;
}

export function FileTree({
  entries,
  selectedPath,
  showHidden,
  onOpen,
  onOperation,
}: FileTreeProps) {
  const [hiddenVisible, setHiddenVisible] = useState(showHidden);
  const [expanded, setExpanded] = useState(
    () =>
      new Set(
        entries
          .filter((entry) => entry.type === "directory")
          .map((entry) => entry.path),
      ),
  );
  const [activePath, setActivePath] = useState<string | null>(() => {
    if (selectedPath && entries.some((entry) => entry.path === selectedPath)) {
      return selectedPath;
    }
    return entries.find((entry) => showHidden || !entry.hidden)?.path ?? null;
  });
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const itemRefs = useRef(new Map<string, HTMLDivElement>());
  const explorerRef = useRef<HTMLElement>(null);
  const previousSelectedPathRef = useRef(selectedPath);
  const nodes = useMemo(() => toTree(entries), [entries]);
  const basenameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const basename = entry.path.split("/").at(-1) ?? entry.path;
      counts.set(basename, (counts.get(basename) ?? 0) + 1);
    }
    return counts;
  }, [entries]);
  const visibleNodes = useMemo(
    () => flattenVisible(nodes, expanded, hiddenVisible),
    [expanded, hiddenVisible, nodes],
  );

  useEffect(() => setHiddenVisible(showHidden), [showHidden]);
  useEffect(() => {
    setExpanded((current) => {
      const next = new Set(current);
      for (const entry of entries) {
        if (entry.type === "directory" && !current.has(entry.path)) {
          next.add(entry.path);
        }
      }
      return next;
    });
  }, [entries]);
  useEffect(() => {
    const selectionChanged = previousSelectedPathRef.current !== selectedPath;
    previousSelectedPathRef.current = selectedPath;
    setActivePath((current) => {
      if (
        selectionChanged &&
        selectedPath &&
        visibleNodes.some(({ node }) => node.entry.path === selectedPath)
      ) {
        return selectedPath;
      }
      if (
        current &&
        visibleNodes.some(({ node }) => node.entry.path === current)
      ) {
        return current;
      }
      if (
        selectedPath &&
        visibleNodes.some(({ node }) => node.entry.path === selectedPath)
      ) {
        return selectedPath;
      }
      return visibleNodes[0]?.node.entry.path ?? null;
    });
  }, [selectedPath, visibleNodes]);

  const setDirectoryExpanded = (path: string, value: boolean) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (value) next.add(path);
      else next.delete(path);
      return next;
    });
  };

  const focusPath = (path: string | undefined) => {
    if (!path) return;
    setActivePath(path);
    itemRefs.current.get(path)?.focus();
  };

  const closeContextMenu = () => {
    const origin = contextMenu?.origin;
    setContextMenu(null);
    origin?.focus();
  };

  const openContextMenu = (
    entry: FileTreeEntry | null,
    accessibleLabel: string,
    origin: HTMLElement,
    x: number,
    y: number,
  ) => {
    origin.focus();
    setContextMenu({
      entry,
      accessibleLabel,
      position: { x, y },
      origin,
    });
  };

  const renderNode = (node: TreeNode) => {
    const { entry } = node;
    if (entry.hidden && !hiddenVisible) return null;
    const label = entry.path.split("/").at(-1) ?? entry.path;
    const duplicateBasename = (basenameCounts.get(label) ?? 0) > 1;
    const accessibleLabel = duplicateBasename
      ? `${label}（${entry.path}）`
      : label;
    const parent = parentPath(entry.path);
    const isDirectory = entry.type === "directory";
    const isExpanded = isDirectory && expanded.has(entry.path);
    const activate = () => {
      setContextMenu(null);
      if (isDirectory) setDirectoryExpanded(entry.path, !isExpanded);
      else onOpen(entry.path);
    };
    const visibleIndex = visibleNodes.findIndex(
      ({ node: visible }) => visible.entry.path === entry.path,
    );
    const visibleNode = visibleNodes[visibleIndex];

    return (
      <div
        aria-expanded={isDirectory ? isExpanded : undefined}
        aria-label={accessibleLabel}
        aria-selected={entry.path === selectedPath}
        key={entry.path}
        onClick={(event) => {
          event.stopPropagation();
          activate();
        }}
        onFocus={(event) => {
          event.stopPropagation();
          setActivePath(entry.path);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setActivePath(entry.path);
          openContextMenu(
            entry,
            accessibleLabel,
            event.currentTarget,
            event.clientX,
            event.clientY,
          );
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (
            event.key === "ContextMenu" ||
            (event.shiftKey && event.key === "F10")
          ) {
            event.preventDefault();
            const bounds = event.currentTarget.getBoundingClientRect();
            openContextMenu(
              entry,
              accessibleLabel,
              event.currentTarget,
              bounds.left + 16,
              bounds.top + 16,
            );
          } else if (event.key === "Enter") {
            event.preventDefault();
            activate();
          } else if (event.key === "ArrowDown") {
            event.preventDefault();
            focusPath(visibleNodes[visibleIndex + 1]?.node.entry.path);
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            focusPath(visibleNodes[visibleIndex - 1]?.node.entry.path);
          } else if (event.key === "Home") {
            event.preventDefault();
            focusPath(visibleNodes[0]?.node.entry.path);
          } else if (event.key === "End") {
            event.preventDefault();
            focusPath(visibleNodes.at(-1)?.node.entry.path);
          } else if (isDirectory && event.key === "ArrowRight") {
            event.preventDefault();
            if (!isExpanded) setDirectoryExpanded(entry.path, true);
            else {
              const firstChild = visibleNodes
                .slice(visibleIndex + 1)
                .find(
                  ({ parentPath: visibleParent }) =>
                    visibleParent === entry.path,
                );
              focusPath(firstChild?.node.entry.path);
            }
          } else if (event.key === "ArrowLeft") {
            event.preventDefault();
            if (isDirectory && isExpanded) {
              setDirectoryExpanded(entry.path, false);
            } else {
              focusPath(visibleNode?.parentPath);
            }
          }
        }}
        ref={(element) => {
          if (element) itemRefs.current.set(entry.path, element);
          else itemRefs.current.delete(entry.path);
        }}
        role="treeitem"
        tabIndex={entry.path === activePath ? 0 : -1}
      >
        <span className="tree-entry-label">
          <span aria-hidden="true">
            {isDirectory ? (isExpanded ? "▾" : "▸") : "·"}
          </span>
          {label}
          {duplicateBasename ? (
            <span className="tree-entry-context">（{parent ?? "ルート"}）</span>
          ) : null}
        </span>
        {isExpanded && node.children.length > 0 ? (
          // biome-ignore lint/a11y/useSemanticElements: ARIA tree children require role="group".
          <div role="group">{node.children.map(renderNode)}</div>
        ) : null}
      </div>
    );
  };

  return (
    <section
      aria-label="Explorer"
      className="file-tree"
      onContextMenu={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        openContextMenu(
          null,
          "Explorer",
          event.currentTarget,
          event.clientX,
          event.clientY,
        );
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (
          event.key !== "ContextMenu" &&
          !(event.shiftKey && event.key === "F10")
        ) {
          return;
        }
        event.preventDefault();
        const bounds = event.currentTarget.getBoundingClientRect();
        openContextMenu(
          null,
          "Explorer",
          event.currentTarget,
          bounds.left + 16,
          bounds.top + 16,
        );
      }}
      ref={explorerRef}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the Explorer root owns a context menu that must be keyboard reachable.
      tabIndex={0}
    >
      <label className="hidden-toggle">
        <input
          checked={hiddenVisible}
          onChange={(event) => setHiddenVisible(event.currentTarget.checked)}
          type="checkbox"
        />
        隠しファイルを表示
      </label>
      <div
        aria-label="ファイル"
        onContextMenu={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          event.stopPropagation();
          const origin = explorerRef.current;
          if (!origin) return;
          openContextMenu(
            null,
            "Explorer",
            origin,
            event.clientX,
            event.clientY,
          );
        }}
        role="tree"
      >
        {nodes.map(renderNode)}
      </div>
      {contextMenu ? (
        <EntryActions
          accessibleLabel={contextMenu.accessibleLabel}
          entry={contextMenu.entry}
          key={contextMenu.entry?.path ?? "root"}
          onClose={closeContextMenu}
          onOperation={onOperation}
          position={contextMenu.position}
        />
      ) : null}
    </section>
  );
}
