import { useEffect, useMemo, useRef, useState } from "react";
import { ja } from "../../ui/ja";
import type { WorkspaceCommand } from "../workspace/command-switcher";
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
  onUpload?: (files: File[], parentPath: string) => void;
  onCommandsChange?: (commands: WorkspaceCommand[]) => void;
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
    if (
      (left.entry.type === "directory") !==
      (right.entry.type === "directory")
    ) {
      return left.entry.type === "directory" ? -1 : 1;
    }
    if (left.entry.type === "directory") {
      return compareNames(left.entry, right.entry);
    }
    if (sortOrder === "updated") {
      const leftDate = Date.parse(left.entry.updatedAt ?? "");
      const rightDate = Date.parse(right.entry.updatedAt ?? "");
      const leftTime = Number.isFinite(leftDate) ? leftDate : -Infinity;
      const rightTime = Number.isFinite(rightDate) ? rightDate : -Infinity;
      if (leftTime !== rightTime) return rightTime - leftTime;
    } else if (sortOrder === "type") {
      const leftName = entryName(left.entry);
      const rightName = entryName(right.entry);
      const leftExtension = leftName.includes(".")
        ? (leftName.split(".").at(-1) ?? "")
        : "";
      const rightExtension = rightName.includes(".")
        ? (rightName.split(".").at(-1) ?? "")
        : "";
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
  onUpload,
  onCommandsChange,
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
  const sortRef = useRef<HTMLSelectElement>(null);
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
  const hasExpandedFolder = visibleNodes.some(
    ({ node }) =>
      node.entry.type === "directory" && expanded.has(node.entry.path),
  );
  const folderToggleLabel = hasExpandedFolder
    ? ja.explorer.collapseAll
    : ja.explorer.expandAll;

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
  const toggleFolders = () => {
    const directories = entries
      .filter((entry) => entry.type === "directory")
      .map((entry) => entry.path);
    collapsedPathsRef.current = new Set(hasExpandedFolder ? directories : []);
    setExpanded(new Set(hasExpandedFolder ? [] : directories));
    persistPreferences();
  };
  const toggleHidden = () => {
    const next = !hiddenVisible;
    setHiddenVisible(next);
    persistPreferences(next);
  };
  const commandActionsRef = useRef({
    onOperation,
    toggleFolders,
    toggleHidden,
  });
  commandActionsRef.current = { onOperation, toggleFolders, toggleHidden };
  const commandEntries = useMemo(
    () =>
      visibleNodes
        .map(({ node }) => node.entry)
        .filter(({ path }) => selectedPaths.has(path))
        .sort((left, right) =>
          left.path.localeCompare(right.path, "ja", { numeric: true }),
        ),
    [selectedPaths, visibleNodes],
  );
  const hasFolders = entries.some((entry) => entry.type === "directory");
  const canPaste = Boolean(clipboard?.sourcePaths.length);
  const commands = useMemo<WorkspaceCommand[]>(() => {
    const multiple = commandEntries.length > 1;
    const single = commandEntries.length === 1 ? commandEntries[0] : undefined;
    const paths = topLevelPaths(commandEntries.map(({ path }) => path));
    const detail = commandEntries.length
      ? `${ja.explorer.selectedItems(commandEntries.length)}: ${commandEntries.map(({ path }) => path).join("、")}`
      : ja.explorer.noSelection;
    const destination =
      single?.type === "directory"
        ? single.path
        : single
          ? (parentPath(single.path) ?? "")
          : "";
    const destinationDetail = multiple
      ? detail
      : ja.explorer.destination(destination || ja.explorer.vaultRoot);
    const operation = (
      id: string,
      label: string,
      value: FileTreeOperation | undefined,
      operationDetail = detail,
    ): WorkspaceCommand => ({
      id: `files:${id}`,
      label,
      detail: operationDetail,
      disabled: !value,
      run: () => {
        if (value) commandActionsRef.current.onOperation(value);
      },
    });
    return [
      operation(
        "create-directory",
        ja.explorer.createDirectory,
        !multiple
          ? { kind: "create_directory", parentPath: destination }
          : undefined,
        destinationDetail,
      ),
      operation(
        "upload",
        ja.explorer.upload,
        !multiple ? { kind: "upload", parentPath: destination } : undefined,
        destinationDetail,
      ),
      operation(
        "move",
        multiple ? ja.explorer.moveSelection : ja.explorer.renameMove,
        multiple
          ? { kind: "batch_move", sourcePaths: paths }
          : single
            ? { kind: "move", sourcePath: single.path }
            : undefined,
      ),
      operation(
        "duplicate",
        ja.explorer.duplicate,
        single ? { kind: "duplicate", sourcePath: single.path } : undefined,
      ),
      operation(
        "cut",
        ja.explorer.cut,
        paths.length ? { kind: "cut", sourcePaths: paths } : undefined,
      ),
      operation(
        "copy",
        ja.explorer.copy,
        paths.length ? { kind: "copy", sourcePaths: paths } : undefined,
      ),
      operation(
        "paste",
        ja.explorer.paste,
        canPaste && !multiple
          ? { kind: "paste", parentPath: destination }
          : undefined,
        destinationDetail,
      ),
      operation(
        "copy-path",
        ja.explorer.copyPath,
        single ? { kind: "copy_path", path: single.path } : undefined,
      ),
      operation(
        "copy-link",
        ja.explorer.copyLink,
        single?.type === "file"
          ? { kind: "copy_internal_link", path: single.path }
          : undefined,
      ),
      operation(
        "download",
        ja.common.download,
        single?.type === "file"
          ? { kind: "download", path: single.path }
          : paths.length
            ? { kind: "batch_download", paths }
            : undefined,
      ),
      operation(
        "trash",
        ja.explorer.trash,
        multiple
          ? { kind: "batch_trash", paths }
          : single
            ? { kind: "trash", path: single.path }
            : undefined,
      ),
      {
        id: "files:toggle-folders",
        label: folderToggleLabel,
        detail: ja.explorer.files,
        searchText: `${ja.explorer.collapseAll} ${ja.explorer.expandAll}`,
        disabled: !hasFolders,
        run: () => {
          if (hasFolders) commandActionsRef.current.toggleFolders();
        },
      },
      {
        id: "files:toggle-selection",
        label: multiSelectMode
          ? ja.explorer.endSelection
          : ja.explorer.startSelection,
        detail: ja.explorer.files,
        searchText: `${ja.explorer.startSelection} ${ja.explorer.endSelection}`,
        run: () => setMultiSelectMode((current) => !current),
      },
      {
        id: "files:toggle-hidden",
        label: hiddenVisible ? ja.explorer.hideHidden : ja.explorer.showHidden,
        detail: ja.explorer.files,
        searchText: `${ja.explorer.showHidden} ${ja.explorer.hideHidden}`,
        run: () => commandActionsRef.current.toggleHidden(),
      },
      {
        id: "files:sort",
        label: ja.explorer.sort,
        detail: ja.explorer.files,
        run: () => {
          requestAnimationFrame(() => sortRef.current?.focus());
        },
      },
    ];
  }, [
    canPaste,
    commandEntries,
    folderToggleLabel,
    hasFolders,
    hiddenVisible,
    multiSelectMode,
  ]);
  useEffect(() => {
    onCommandsChange?.(commands);
  }, [commands, onCommandsChange]);
  useEffect(() => () => onCommandsChange?.([]), [onCommandsChange]);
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
    if (onUpload && event.dataTransfer.types?.includes("Files")) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setDropTargetPath(directoryPath);
      return;
    }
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
    if (onUpload && event.dataTransfer.types?.includes("Files")) {
      event.preventDefault();
      const files = Array.from(event.dataTransfer.files);
      if (files.length > 0) onUpload(files, directoryPath);
      clearDragState();
      return;
    }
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
          dragOverDirectory(event, isDirectory ? entry.path : (parent ?? ""));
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
          dropInDirectory(event, isDirectory ? entry.path : (parent ?? ""));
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
        onTouchEnd={(event) => {
          if (suppressClickPathRef.current !== entry.path) return;
          event.preventDefault();
          suppressClickPathRef.current = null;
        }}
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
      aria-label={ja.explorer.files}
      className="file-tree"
      data-drop-target={dropTargetPath === "" ? "true" : undefined}
      onContextMenu={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        openContextMenu(
          null,
          ja.explorer.files,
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
          return;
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
          ja.explorer.files,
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
          aria-label={folderToggleLabel}
          className="icon-button"
          disabled={!hasFolders}
          onClick={toggleFolders}
          title={folderToggleLabel}
          type="button"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
          >
            <path
              d={
                hasExpandedFolder
                  ? "m7 3 5 5 5-5M7 21l5-5 5 5M4 12h16"
                  : "m7 8 5-5 5 5M7 16l5 5 5-5M4 12h16"
              }
            />
          </svg>
        </button>
        <button
          aria-pressed={multiSelectMode}
          className="icon-button multi-select-toggle"
          aria-label={
            multiSelectMode
              ? ja.explorer.endSelection
              : ja.explorer.startSelection
          }
          title={
            multiSelectMode
              ? ja.explorer.endSelection
              : ja.explorer.startSelection
          }
          onClick={() => setMultiSelectMode((current) => !current)}
          type="button"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
          >
            <path d="m3 6 2 2 4-4M12 6h9M3 13h5v5H3zM12 15h9" />
          </svg>
        </button>
        <button
          className="icon-button hidden-toggle"
          aria-label={ja.explorer.showHidden}
          aria-pressed={hiddenVisible}
          title={ja.explorer.showHidden}
          type="button"
          onClick={toggleHidden}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
          >
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
            <circle cx="12" cy="12" r="3" />
            {!hiddenVisible ? <path d="m3 3 18 18" /> : null}
          </svg>
        </button>
        <label className="sort-control">
          <select
            ref={sortRef}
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
            ja.explorer.files,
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
