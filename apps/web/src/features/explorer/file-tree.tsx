import { useEffect, useMemo, useRef, useState } from "react";
import { ja } from "../../ui/ja";
import { EntryActions } from "./entry-actions";

export type FileTreeEntry = {
  path: string;
  type: "directory" | "file" | "symlink";
  hidden: boolean;
  updatedAt?: string;
  size?: number;
};

export type FileTreeOperation =
  | { kind: "create_file"; parentPath: string }
  | { kind: "create_directory"; parentPath: string }
  | { kind: "upload"; parentPath: string }
  | { kind: "move"; sourcePath: string; destinationPath?: string }
  | { kind: "duplicate"; sourcePath: string }
  | { kind: "cut"; sourcePaths: string[] }
  | { kind: "copy"; sourcePaths: string[] }
  | { kind: "paste"; parentPath: string }
  | { kind: "trash"; path: string }
  | { kind: "copy_path"; path: string }
  | { kind: "copy_internal_link"; path: string }
  | { kind: "download"; path: string }
  | {
      kind: "batch_move";
      sourcePaths: string[];
      destinationParentPath?: string;
    }
  | { kind: "batch_trash"; paths: string[] }
  | { kind: "batch_download"; paths: string[] };

export type FileTreeProps = {
  clipboard?: {
    kind: "copy" | "cut";
    sourcePaths: string[];
  } | null;
  entries: FileTreeEntry[];
  selectedPath: string | null;
  showHidden: boolean;
  onOpen: (path: string) => boolean | undefined | Promise<boolean | undefined>;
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
  selectedEntries: FileTreeEntry[];
  operationPaths: string[];
  accessibleLabel: string;
  position: { x: number; y: number };
  origin: HTMLElement;
};

type SortOrder = "name" | "updated" | "type";

type ExplorerPreferences = {
  showHidden: boolean;
  sortOrder: SortOrder;
  collapsedPaths?: string[];
};

const EXPLORER_PREFERENCES_KEY = "slate.explorer.preferences.v1";
const LONG_PRESS_DELAY_MS = 550;
const LONG_PRESS_MOVE_LIMIT_PX = 10;

function loadPreferences(defaultShowHidden: boolean): ExplorerPreferences {
  try {
    const value = localStorage.getItem(EXPLORER_PREFERENCES_KEY);
    if (!value) return { showHidden: defaultShowHidden, sortOrder: "name" };
    const stored = JSON.parse(value) as Partial<ExplorerPreferences>;
    const sortOrder = ["name", "updated", "type"].includes(
      stored.sortOrder ?? "",
    )
      ? stored.sortOrder
      : "name";
    return {
      showHidden:
        typeof stored.showHidden === "boolean"
          ? stored.showHidden
          : defaultShowHidden,
      sortOrder: sortOrder as SortOrder,
      collapsedPaths: Array.isArray(stored.collapsedPaths)
        ? stored.collapsedPaths.filter(
            (path): path is string => typeof path === "string",
          )
        : undefined,
    };
  } catch {
    return { showHidden: defaultShowHidden, sortOrder: "name" };
  }
}

function savePreferences(preferences: ExplorerPreferences): void {
  try {
    localStorage.setItem(EXPLORER_PREFERENCES_KEY, JSON.stringify(preferences));
  } catch {
    // Browser storage may be unavailable; the in-memory preference remains usable.
  }
}

function parentPath(path: string): string | undefined {
  const separator = path.lastIndexOf("/");
  return separator === -1 ? undefined : path.slice(0, separator);
}

function basename(path: string): string {
  return path.split("/").at(-1) ?? path;
}

function destinationPath(sourcePath: string, directoryPath: string): string {
  const name = basename(sourcePath);
  return directoryPath ? `${directoryPath}/${name}` : name;
}

function canDrop(sourcePath: string | null, directoryPath: string): boolean {
  if (!sourcePath) return false;
  if (sourcePath === directoryPath) return false;
  if (directoryPath.startsWith(`${sourcePath}/`)) return false;
  return (parentPath(sourcePath) ?? "") !== directoryPath;
}

function topLevelPaths(paths: Iterable<string>): string[] {
  const sorted = [...new Set(paths)].sort((left, right) =>
    left.localeCompare(right, "ja", { numeric: true }),
  );
  return sorted.filter(
    (path) =>
      !sorted.some(
        (candidate) => candidate !== path && path.startsWith(`${candidate}/`),
      ),
  );
}

type FileKind =
  | "directory"
  | "markdown"
  | "html"
  | "image"
  | "pdf"
  | "file"
  | "symlink";

function fileKind(entry: FileTreeEntry): FileKind {
  if (entry.type === "directory") return "directory";
  if (entry.type === "symlink") return "symlink";
  const extension = entry.path.split(".").at(-1)?.toLowerCase();
  if (extension === "md" || extension === "markdown") return "markdown";
  if (extension === "html" || extension === "htm") return "html";
  if (
    ["avif", "gif", "jpeg", "jpg", "png", "svg", "webp"].includes(
      extension ?? "",
    )
  ) {
    return "image";
  }
  if (extension === "pdf") return "pdf";
  return "file";
}

function FileKindIcon({ entry }: { entry: FileTreeEntry }) {
  const kind = fileKind(entry);
  if (kind === "directory") {
    return (
      <svg
        aria-hidden="true"
        className="tree-entry-icon"
        data-file-kind={kind}
        viewBox="0 0 20 20"
      >
        <path d="M2.5 5.25h5l1.5 2h8.5v8.5H2.5z" />
      </svg>
    );
  }
  return (
    <svg
      aria-hidden="true"
      className="tree-entry-icon"
      data-file-kind={kind}
      viewBox="0 0 20 20"
    >
      <path d="M4 2.5h7l4.5 4.5v10.5H4z" />
      <path className="tree-entry-icon-fold" d="M11 2.5V7h4.5" />
      {kind === "image" ? <circle cx="8" cy="9" r="1.25" /> : null}
      {kind === "image" ? <path d="m6 15 3-3 1.75 1.75L12.5 12l2 3" /> : null}
      {kind === "markdown" ? (
        <path d="M6 14V9l2 2 2-2v5m1.5-2.5 1.25 1.5L14 11.5" />
      ) : null}
      {kind === "html" ? <path d="m8 9-2 2 2 2m4-4 2 2-2 2" /> : null}
      {kind === "pdf" ? <path d="M6 13.5h8M6 10.5h5" /> : null}
      {kind === "symlink" ? <path d="M6 13h5m-2-2 2 2-2 2" /> : null}
    </svg>
  );
}

function entryName(entry: FileTreeEntry): string {
  return basename(entry.path);
}

function compareNames(left: FileTreeEntry, right: FileTreeEntry): number {
  return entryName(left).localeCompare(entryName(right), "ja", {
    numeric: true,
    sensitivity: "base",
  });
}

function compareTreeEntries(sortOrder: SortOrder) {
  return (left: TreeNode, right: TreeNode): number => {
    if (left.entry.type !== right.entry.type) {
      return left.entry.type === "directory" ? -1 : 1;
    }
    if (left.entry.type === "directory") {
      return compareNames(left.entry, right.entry);
    }
    if (sortOrder === "updated") {
      const difference =
        Date.parse(right.entry.updatedAt ?? "") -
        Date.parse(left.entry.updatedAt ?? "");
      if (Number.isFinite(difference) && difference !== 0) return difference;
    } else if (sortOrder === "type") {
      const leftExtension = entryName(left.entry).split(".").at(-1) ?? "";
      const rightExtension = entryName(right.entry).split(".").at(-1) ?? "";
      const difference = leftExtension.localeCompare(rightExtension, "en", {
        sensitivity: "base",
      });
      if (difference !== 0) return difference;
    }
    return compareNames(left.entry, right.entry);
  };
}

function toTree(entries: FileTreeEntry[], sortOrder: SortOrder): TreeNode[] {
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
  const compare = compareTreeEntries(sortOrder);
  const sortNodes = (treeNodes: TreeNode[]) => {
    treeNodes.sort(compare);
    for (const node of treeNodes) sortNodes(node.children);
  };
  sortNodes(roots);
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
  clipboard = null,
  entries,
  selectedPath,
  showHidden,
  onOpen,
  onOperation,
}: FileTreeProps) {
  const [initialPreferences] = useState(() => loadPreferences(showHidden));
  const [hiddenVisible, setHiddenVisible] = useState(
    initialPreferences.showHidden,
  );
  const [sortOrder, setSortOrder] = useState<SortOrder>(
    initialPreferences.sortOrder,
  );
  const collapsedPathsRef = useRef(
    new Set(initialPreferences.collapsedPaths ?? []),
  );
  const [expanded, setExpanded] = useState(() => {
    const directories = new Set(
      entries
        .filter((entry) => entry.type === "directory")
        .map((entry) => entry.path),
    );
    return new Set(
      [...directories].filter((path) => !collapsedPathsRef.current.has(path)),
    );
  });
  const [activePath, setActivePath] = useState<string | null>(() => {
    if (selectedPath && entries.some((entry) => entry.path === selectedPath)) {
      return selectedPath;
    }
    return entries.find((entry) => showHidden || !entry.hidden)?.path ?? null;
  });
  const [selectedPaths, setSelectedPaths] = useState(
    () => new Set(selectedPath ? [selectedPath] : []),
  );
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const selectionAnchorRef = useRef<string | null>(selectedPath);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [draggedPaths, setDraggedPaths] = useState<Set<string>>(new Set());
  const draggedPathsRef = useRef<string[]>([]);
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);
  const itemRefs = useRef(new Map<string, HTMLDivElement>());
  const explorerRef = useRef<HTMLElement>(null);
  const knownDirectoryPathsRef = useRef(
    new Set(
      entries
        .filter((entry) => entry.type === "directory")
        .map((entry) => entry.path),
    ),
  );
  const longPressRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    x: number;
    y: number;
  } | null>(null);
  const suppressClickPathRef = useRef<string | null>(null);
  const pendingOpenSelectionRef = useRef<{
    path: string;
    selectedPaths: Set<string>;
    anchorPath: string | null;
    activePath: string | null;
  } | null>(null);
  const pointerSelectionSnapshotRef = useRef<{
    path: string;
    selectedPaths: Set<string>;
    anchorPath: string | null;
    activePath: string | null;
  } | null>(null);
  const previousSelectedPathRef = useRef(selectedPath);
  const nodes = useMemo(() => toTree(entries, sortOrder), [entries, sortOrder]);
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
  const visiblePaths = useMemo(
    () => new Set(visibleNodes.map(({ node }) => node.entry.path)),
    [visibleNodes],
  );

  const persistPreferences = (
    nextHiddenVisible = hiddenVisible,
    nextSortOrder = sortOrder,
  ) => {
    savePreferences({
      showHidden: nextHiddenVisible,
      sortOrder: nextSortOrder,
      collapsedPaths: [...collapsedPathsRef.current],
    });
  };
  useEffect(() => {
    pendingOpenSelectionRef.current = null;
    const previousDirectories = knownDirectoryPathsRef.current;
    const currentDirectories = new Set(
      entries
        .filter((entry) => entry.type === "directory")
        .map((entry) => entry.path),
    );
    let preferencesChanged = false;
    for (const path of previousDirectories) {
      if (!currentDirectories.has(path)) {
        preferencesChanged =
          collapsedPathsRef.current.delete(path) || preferencesChanged;
      }
    }
    if (preferencesChanged) {
      savePreferences({
        showHidden: hiddenVisible,
        sortOrder,
        collapsedPaths: [...collapsedPathsRef.current],
      });
    }
    setExpanded((current) => {
      const next = new Set(
        [...current].filter((path) => currentDirectories.has(path)),
      );
      for (const path of currentDirectories) {
        if (
          !previousDirectories.has(path) &&
          !collapsedPathsRef.current.has(path)
        ) {
          next.add(path);
        }
      }
      return next;
    });
    knownDirectoryPathsRef.current = currentDirectories;
    const currentPaths = new Set(entries.map(({ path }) => path));
    setSelectedPaths((current) => {
      const next = new Set(
        [...current].filter((path) => currentPaths.has(path)),
      );
      return next.size === current.size ? current : next;
    });
  }, [entries, hiddenVisible, sortOrder]);
  useEffect(() => {
    pendingOpenSelectionRef.current = null;
    setSelectedPaths((current) => {
      const next = new Set(
        [...current].filter((path) => visiblePaths.has(path)),
      );
      return next.size === current.size ? current : next;
    });
    if (
      selectionAnchorRef.current &&
      !visiblePaths.has(selectionAnchorRef.current)
    ) {
      selectionAnchorRef.current = null;
    }
  }, [visiblePaths]);
  useEffect(
    () => () => {
      if (longPressRef.current) clearTimeout(longPressRef.current.timer);
    },
    [],
  );
  useEffect(() => {
    const selectionChanged = previousSelectedPathRef.current !== selectedPath;
    previousSelectedPathRef.current = selectedPath;
    if (selectionChanged) {
      pendingOpenSelectionRef.current = null;
      setSelectedPaths(
        new Set(
          selectedPath && entries.some(({ path }) => path === selectedPath)
            ? [selectedPath]
            : [],
        ),
      );
      selectionAnchorRef.current = selectedPath;
    }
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
  }, [entries, selectedPath, visibleNodes]);

  const setDirectoryExpanded = (path: string, value: boolean) => {
    if (value) collapsedPathsRef.current.delete(path);
    else collapsedPathsRef.current.add(path);
    persistPreferences();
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

  const dismissContextMenu = () => {
    suppressClickPathRef.current = null;
    setContextMenu(null);
  };

  const closeContextMenu = () => {
    const origin = contextMenu?.origin;
    dismissContextMenu();
    origin?.focus();
  };

  const openContextMenu = (
    entry: FileTreeEntry | null,
    accessibleLabel: string,
    origin: HTMLElement,
    x: number,
    y: number,
    menuEntries: FileTreeEntry[] = entry ? [entry] : [],
  ) => {
    origin.focus();
    setContextMenu({
      entry,
      selectedEntries: menuEntries,
      operationPaths: topLevelPaths(menuEntries.map(({ path }) => path)),
      accessibleLabel,
      position: { x, y },
      origin,
    });
  };

  const contextSelection = (entry: FileTreeEntry): FileTreeEntry[] => {
    pendingOpenSelectionRef.current = null;
    const paths = selectedPaths.has(entry.path)
      ? selectedPaths
      : new Set([entry.path]);
    if (!selectedPaths.has(entry.path)) {
      setSelectedPaths(paths);
      selectionAnchorRef.current = entry.path;
    }
    return visibleNodes
      .map(({ node }) => node.entry)
      .filter((candidate) => paths.has(candidate.path))
      .sort((left, right) =>
        left.path.localeCompare(right.path, "ja", { numeric: true }),
      );
  };

  const cancelLongPress = () => {
    if (longPressRef.current) clearTimeout(longPressRef.current.timer);
    longPressRef.current = null;
  };

  const clearDragState = () => {
    draggedPathsRef.current = [];
    setDraggedPaths(new Set());
    setDropTargetPath(null);
  };

  const dragOverDirectory = (
    event: React.DragEvent<HTMLElement>,
    directoryPath: string,
  ) => {
    event.stopPropagation();
    const sourcePaths = draggedPathsRef.current.filter(
      (sourcePath) => destinationPath(sourcePath, directoryPath) !== sourcePath,
    );
    if (
      sourcePaths.length === 0 ||
      !sourcePaths.every((sourcePath) => canDrop(sourcePath, directoryPath))
    ) {
      setDropTargetPath(null);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropTargetPath(directoryPath);
  };

  const dropInDirectory = (
    event: React.DragEvent<HTMLElement>,
    directoryPath: string,
  ) => {
    event.stopPropagation();
    const sourcePaths = draggedPathsRef.current.filter(
      (sourcePath) => destinationPath(sourcePath, directoryPath) !== sourcePath,
    );
    if (
      sourcePaths.length === 0 ||
      !sourcePaths.every((sourcePath) => canDrop(sourcePath, directoryPath))
    ) {
      clearDragState();
      return;
    }
    event.preventDefault();
    if (sourcePaths.length === 1) {
      const [sourcePath] = sourcePaths;
      onOperation({
        kind: "move",
        sourcePath,
        destinationPath: destinationPath(sourcePath, directoryPath),
      });
    } else {
      onOperation({
        kind: "batch_move",
        sourcePaths,
        destinationParentPath: directoryPath,
      });
    }
    clearDragState();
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
      dismissContextMenu();
      if (isDirectory) {
        setDirectoryExpanded(entry.path, !isExpanded);
        return undefined;
      }
      return onOpen(entry.path);
    };
    const visibleIndex = visibleNodes.findIndex(
      ({ node: visible }) => visible.entry.path === entry.path,
    );
    const visibleNode = visibleNodes[visibleIndex];
    const selectFromClick = (event: React.MouseEvent<HTMLElement>) => {
      const pointerSnapshot = pointerSelectionSnapshotRef.current;
      pointerSelectionSnapshotRef.current = null;
      pendingOpenSelectionRef.current = null;
      const commandKey = event.metaKey || event.ctrlKey;
      if (event.shiftKey) {
        const anchorPath = selectionAnchorRef.current ?? activePath;
        const anchorIndex = visibleNodes.findIndex(
          ({ node: visible }) => visible.entry.path === anchorPath,
        );
        if (anchorIndex !== -1) {
          const start = Math.min(anchorIndex, visibleIndex);
          const end = Math.max(anchorIndex, visibleIndex);
          setSelectedPaths(
            new Set(
              visibleNodes
                .slice(start, end + 1)
                .map(({ node: visible }) => visible.entry.path),
            ),
          );
          setActivePath(entry.path);
          dismissContextMenu();
          return;
        }
      }
      if (commandKey || multiSelectMode) {
        setSelectedPaths((current) => {
          const next = new Set(current);
          if (next.has(entry.path)) next.delete(entry.path);
          else next.add(entry.path);
          return next;
        });
        selectionAnchorRef.current = entry.path;
        setActivePath(entry.path);
        dismissContextMenu();
        return;
      }
      const previousSelection =
        pointerSnapshot?.path === entry.path
          ? pointerSnapshot
          : {
              path: entry.path,
              selectedPaths: new Set(selectedPaths),
              anchorPath: selectionAnchorRef.current,
              activePath,
            };
      const pendingOpen = {
        path: entry.path,
        selectedPaths: previousSelection.selectedPaths,
        anchorPath: previousSelection.anchorPath,
        activePath: previousSelection.activePath,
      };
      pendingOpenSelectionRef.current = pendingOpen;
      setSelectedPaths(new Set([entry.path]));
      selectionAnchorRef.current = entry.path;
      setActivePath(entry.path);
      const opened = activate();
      void Promise.resolve(opened).then((accepted) => {
        if (pendingOpenSelectionRef.current !== pendingOpen) return;
        pendingOpenSelectionRef.current = null;
        if (accepted !== false) return;
        setSelectedPaths((current) => {
          if (current.size !== 1 || !current.has(entry.path)) return current;
          return new Set(
            [...pendingOpen.selectedPaths].filter((path) =>
              visiblePaths.has(path),
            ),
          );
        });
        selectionAnchorRef.current = pendingOpen.anchorPath;
        setActivePath(pendingOpen.activePath);
      });
    };

    return (
      <div
        aria-expanded={isDirectory ? isExpanded : undefined}
        aria-label={accessibleLabel}
        aria-selected={selectedPaths.has(entry.path)}
        data-clipboard={
          clipboard?.kind === "cut" &&
          clipboard.sourcePaths.includes(entry.path)
            ? "cut"
            : undefined
        }
        data-dragging={draggedPaths.has(entry.path) ? "true" : undefined}
        data-drop-target={dropTargetPath === entry.path ? "true" : undefined}
        draggable
        key={entry.path}
        onClick={(event) => {
          event.stopPropagation();
          if (suppressClickPathRef.current === entry.path) {
            event.preventDefault();
            suppressClickPathRef.current = null;
            return;
          }
          selectFromClick(event);
        }}
        onFocus={(event) => {
          event.stopPropagation();
          setActivePath(entry.path);
        }}
        onMouseDown={(event) => {
          if (event.button !== 0) return;
          pointerSelectionSnapshotRef.current = {
            path: entry.path,
            selectedPaths: new Set(selectedPaths),
            anchorPath: selectionAnchorRef.current,
            activePath,
          };
        }}
        onDragEnd={clearDragState}
        onDragOver={(event) => {
          if (isDirectory) dragOverDirectory(event, entry.path);
          else {
            event.stopPropagation();
            setDropTargetPath(null);
          }
        }}
        onDragStart={(event) => {
          event.stopPropagation();
          const sourcePaths =
            selectedPaths.has(entry.path) && selectedPaths.size > 1
              ? topLevelPaths(
                  [...selectedPaths].filter((path) => visiblePaths.has(path)),
                )
              : [entry.path];
          if (!selectedPaths.has(entry.path)) {
            pendingOpenSelectionRef.current = null;
            setSelectedPaths(new Set([entry.path]));
            selectionAnchorRef.current = entry.path;
            setActivePath(entry.path);
          }
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", sourcePaths.join("\n"));
          draggedPathsRef.current = sourcePaths;
          setDraggedPaths(new Set(sourcePaths));
          setDropTargetPath(null);
          dismissContextMenu();
        }}
        onDrop={(event) => {
          if (isDirectory) dropInDirectory(event, entry.path);
          else {
            event.stopPropagation();
            clearDragState();
          }
        }}
        onPointerCancel={cancelLongPress}
        onPointerDown={(event) => {
          if (event.pointerType !== "touch") return;
          event.stopPropagation();
          cancelLongPress();
          const origin = event.currentTarget;
          const startX = event.clientX;
          const startY = event.clientY;
          longPressRef.current = {
            x: startX,
            y: startY,
            timer: setTimeout(() => {
              longPressRef.current = null;
              suppressClickPathRef.current = entry.path;
              setActivePath(entry.path);
              const menuEntries = contextSelection(entry);
              openContextMenu(
                entry,
                menuEntries.length > 1
                  ? ja.explorer.selectedItems(menuEntries.length)
                  : accessibleLabel,
                origin,
                startX,
                startY,
                menuEntries,
              );
            }, LONG_PRESS_DELAY_MS),
          };
        }}
        onPointerMove={(event) => {
          const pending = longPressRef.current;
          if (!pending || event.pointerType !== "touch") return;
          if (
            Math.hypot(event.clientX - pending.x, event.clientY - pending.y) >
            LONG_PRESS_MOVE_LIMIT_PX
          ) {
            cancelLongPress();
          }
        }}
        onPointerUp={cancelLongPress}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setActivePath(entry.path);
          const menuEntries = contextSelection(entry);
          openContextMenu(
            entry,
            menuEntries.length > 1
              ? ja.explorer.selectedItems(menuEntries.length)
              : accessibleLabel,
            event.currentTarget,
            event.clientX,
            event.clientY,
            menuEntries,
          );
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          const commandKey = event.metaKey || event.ctrlKey;
          const key = event.key.toLowerCase();
          if (
            commandKey &&
            !event.altKey &&
            !event.shiftKey &&
            event.key === " "
          ) {
            event.preventDefault();
            pendingOpenSelectionRef.current = null;
            setSelectedPaths((current) => {
              const next = new Set(current);
              if (next.has(entry.path)) next.delete(entry.path);
              else next.add(entry.path);
              return next;
            });
            selectionAnchorRef.current = entry.path;
            setActivePath(entry.path);
            dismissContextMenu();
          } else if (
            commandKey &&
            !event.altKey &&
            !event.shiftKey &&
            key === "x"
          ) {
            event.preventDefault();
            onOperation({
              kind: "cut",
              sourcePaths: topLevelPaths(
                selectedPaths.has(entry.path)
                  ? [...selectedPaths]
                  : [entry.path],
              ),
            });
          } else if (
            commandKey &&
            !event.altKey &&
            !event.shiftKey &&
            key === "c"
          ) {
            event.preventDefault();
            onOperation({
              kind: "copy",
              sourcePaths: topLevelPaths(
                selectedPaths.has(entry.path)
                  ? [...selectedPaths]
                  : [entry.path],
              ),
            });
          } else if (
            commandKey &&
            !event.altKey &&
            !event.shiftKey &&
            key === "v" &&
            clipboard
          ) {
            event.preventDefault();
            onOperation({
              kind: "paste",
              parentPath: isDirectory ? entry.path : (parent ?? ""),
            });
          } else if (
            event.key === "ContextMenu" ||
            (event.shiftKey && event.key === "F10")
          ) {
            event.preventDefault();
            const bounds = event.currentTarget.getBoundingClientRect();
            const menuEntries = contextSelection(entry);
            openContextMenu(
              entry,
              menuEntries.length > 1
                ? ja.explorer.selectedItems(menuEntries.length)
                : accessibleLabel,
              event.currentTarget,
              bounds.left + 16,
              bounds.top + 16,
              menuEntries,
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
          <span aria-hidden="true" className="tree-entry-chevron">
            {isDirectory ? (isExpanded ? "▾" : "▸") : ""}
          </span>
          <FileKindIcon entry={entry} />
          {label}
          {duplicateBasename ? (
            <span className="tree-entry-context">
              （{parent ?? ja.explorer.root}）
            </span>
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
      data-drop-target={dropTargetPath === "" ? "true" : undefined}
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
      onDragOver={(event) => {
        if (event.target !== event.currentTarget) return;
        dragOverDirectory(event, "");
      }}
      onDrop={(event) => {
        if (event.target !== event.currentTarget) return;
        dropInDirectory(event, "");
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === "v" &&
          clipboard
        ) {
          event.preventDefault();
          onOperation({ kind: "paste", parentPath: "" });
        } else if (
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
      <div className="explorer-controls">
        <button
          aria-pressed={multiSelectMode}
          className="multi-select-toggle"
          onClick={() => setMultiSelectMode((current) => !current)}
          type="button"
        >
          {multiSelectMode
            ? ja.explorer.endSelection
            : ja.explorer.startSelection}
        </button>
        <label className="hidden-toggle">
          <input
            checked={hiddenVisible}
            onChange={(event) => {
              const next = event.currentTarget.checked;
              setHiddenVisible(next);
              persistPreferences(next);
            }}
            type="checkbox"
          />
          {ja.explorer.showHidden}
        </label>
        <label className="sort-control">
          {ja.explorer.sort}
          <select
            aria-label={ja.explorer.sort}
            onChange={(event) => {
              const next = event.currentTarget.value as SortOrder;
              setSortOrder(next);
              persistPreferences(hiddenVisible, next);
            }}
            value={sortOrder}
          >
            <option value="name">{ja.explorer.name}</option>
            <option value="updated">{ja.media.updatedAt}</option>
            <option value="type">{ja.media.type}</option>
          </select>
        </label>
      </div>
      <div
        aria-label={ja.explorer.files}
        aria-multiselectable="true"
        data-drop-target={dropTargetPath === "" ? "true" : undefined}
        onDragOver={(event) => {
          if (event.target !== event.currentTarget) return;
          dragOverDirectory(event, "");
        }}
        onDrop={(event) => {
          if (event.target !== event.currentTarget) return;
          dropInDirectory(event, "");
        }}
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
          canPaste={clipboard !== null}
          entry={contextMenu.entry}
          operationPaths={contextMenu.operationPaths}
          selectedEntries={contextMenu.selectedEntries}
          key={contextMenu.entry?.path ?? "root"}
          onClose={closeContextMenu}
          onOperation={onOperation}
          position={contextMenu.position}
        />
      ) : null}
    </section>
  );
}
