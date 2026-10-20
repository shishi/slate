export const WORKSPACE_STATE_KEY = "slate.workspace.v1";
export const WORKSPACE_GENERATION_KEY = "slate.workspace-generation.v1";

const MAX_RECENT_PATHS = 20;
const MAX_SCROLL_TOP = 100_000_000;

type WorkspaceStorage = Pick<Storage, "getItem" | "setItem">;

export type WorkspaceScrollKind = "source" | "preview";

export type WorkspaceTab = {
  path: string;
  pinned: boolean;
  sourceScrollTop: number;
  previewScrollTop: number;
};

export type WorkspaceState = {
  tabs: WorkspaceTab[];
  activePath: string | null;
  recentPaths: string[];
};

export function emptyWorkspaceState(): WorkspaceState {
  return { tabs: [], activePath: null, recentPaths: [] };
}

function isVaultPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\\")) {
    return false;
  }
  const segments = value.split("/");
  return segments.every(
    (segment) => segment.length > 0 && segment !== "." && segment !== "..",
  );
}

function boundedScrollTop(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_SCROLL_TOP
    ? value
    : null;
}

function uniquePaths(paths: Iterable<string>, limit: number): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) continue;
    seen.add(path);
    unique.push(path);
    if (unique.length === limit) break;
  }
  return unique;
}

function parseWorkspaceState(value: unknown): WorkspaceState | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<WorkspaceState>;
  if (
    !Array.isArray(candidate.tabs) ||
    !Array.isArray(candidate.recentPaths) ||
    (candidate.activePath !== null && !isVaultPath(candidate.activePath)) ||
    candidate.recentPaths.length > MAX_RECENT_PATHS
  ) {
    return null;
  }
  const tabs: WorkspaceTab[] = [];
  const seenTabs = new Set<string>();
  for (const value of candidate.tabs) {
    if (!value || typeof value !== "object") return null;
    const tab = value as Partial<WorkspaceTab>;
    const sourceScrollTop = boundedScrollTop(tab.sourceScrollTop);
    const previewScrollTop = boundedScrollTop(tab.previewScrollTop);
    if (
      !isVaultPath(tab.path) ||
      typeof tab.pinned !== "boolean" ||
      sourceScrollTop === null ||
      previewScrollTop === null ||
      seenTabs.has(tab.path)
    ) {
      return null;
    }
    seenTabs.add(tab.path);
    tabs.push({
      path: tab.path,
      pinned: tab.pinned,
      sourceScrollTop,
      previewScrollTop,
    });
  }
  const recentPaths: string[] = [];
  for (const path of candidate.recentPaths) {
    if (!isVaultPath(path)) return null;
    recentPaths.push(path);
  }
  if (
    candidate.activePath !== null &&
    !tabs.some(({ path }) => path === candidate.activePath)
  ) {
    return null;
  }
  return {
    tabs,
    activePath: candidate.activePath ?? null,
    recentPaths: uniquePaths(recentPaths, MAX_RECENT_PATHS),
  };
}

function workspaceStorages(
  storage?: WorkspaceStorage,
): Array<() => WorkspaceStorage> {
  return storage
    ? [() => storage]
    : [() => globalThis.sessionStorage, () => globalThis.localStorage];
}

export function loadWorkspaceState(storage?: WorkspaceStorage): WorkspaceState {
  for (const [index, getStorage] of workspaceStorages(storage).entries()) {
    try {
      const target = getStorage();
      if (
        !storage &&
        index === 0 &&
        (target.getItem(WORKSPACE_GENERATION_KEY) ?? "") !==
          (globalThis.localStorage.getItem(WORKSPACE_GENERATION_KEY) ?? "")
      )
        continue;
      const serialized = target.getItem(WORKSPACE_STATE_KEY);
      if (!serialized) continue;
      const state = parseWorkspaceState(JSON.parse(serialized));
      if (state) return state;
    } catch {}
  }
  return emptyWorkspaceState();
}

export function saveWorkspaceState(
  state: WorkspaceState,
  storage?: WorkspaceStorage,
): void {
  for (const [index, getStorage] of workspaceStorages(storage).entries()) {
    try {
      const target = getStorage();
      const generation =
        !storage && index === 0
          ? (globalThis.localStorage.getItem(WORKSPACE_GENERATION_KEY) ?? "")
          : undefined;
      target.setItem(WORKSPACE_STATE_KEY, JSON.stringify(state));
      if (generation !== undefined)
        target.setItem(WORKSPACE_GENERATION_KEY, generation);
    } catch {
      // Workspace preferences are best-effort and never block editing.
    }
  }
}

export function openWorkspacePath(
  state: WorkspaceState,
  path: string,
): WorkspaceState {
  const existing = state.tabs.some((tab) => tab.path === path);
  const tabs = existing
    ? state.tabs
    : [
        ...state.tabs,
        {
          path,
          pinned: false,
          sourceScrollTop: 0,
          previewScrollTop: 0,
        },
      ];
  return {
    tabs,
    activePath: path,
    recentPaths: uniquePaths([path, ...state.recentPaths], MAX_RECENT_PATHS),
  };
}

export function toggleWorkspacePin(
  state: WorkspaceState,
  path: string,
): WorkspaceState {
  return {
    ...state,
    tabs: state.tabs.map((tab) =>
      tab.path === path ? { ...tab, pinned: !tab.pinned } : tab,
    ),
  };
}

export function reorderWorkspaceTab(
  state: WorkspaceState,
  sourcePath: string,
  targetPath: string,
): WorkspaceState {
  if (sourcePath === targetPath) return state;
  const sourceIndex = state.tabs.findIndex((tab) => tab.path === sourcePath);
  const targetIndex = state.tabs.findIndex((tab) => tab.path === targetPath);
  const source = state.tabs[sourceIndex];
  if (!source || targetIndex === -1) {
    return state;
  }
  const remaining = state.tabs.filter((tab) => tab.path !== sourcePath);
  return {
    ...state,
    tabs: [
      ...remaining.slice(0, targetIndex),
      source,
      ...remaining.slice(targetIndex),
    ],
  };
}

export function setWorkspaceScroll(
  state: WorkspaceState,
  path: string,
  kind: WorkspaceScrollKind,
  scrollTop: number,
): WorkspaceState {
  const bounded = Math.min(MAX_SCROLL_TOP, Math.max(0, scrollTop));
  const key = kind === "source" ? "sourceScrollTop" : "previewScrollTop";
  return {
    ...state,
    tabs: state.tabs.map((tab) =>
      tab.path === path && tab[key] !== bounded
        ? { ...tab, [key]: bounded }
        : tab,
    ),
  };
}

export function closeWorkspacePath(
  state: WorkspaceState,
  path: string,
): WorkspaceState {
  const index = state.tabs.findIndex((tab) => tab.path === path);
  if (index === -1 || state.tabs[index]?.pinned) return state;
  const tabs = state.tabs.filter((tab) => tab.path !== path);
  const activePath =
    state.activePath === path
      ? (tabs[Math.min(index, tabs.length - 1)]?.path ?? null)
      : state.activePath;
  return { ...state, tabs, activePath };
}

function pathAtOrBelow(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

function movedPath(path: string, source: string, destination: string): string {
  return path === source
    ? destination
    : `${destination}${path.slice(source.length)}`;
}

export function moveWorkspacePaths(
  state: WorkspaceState,
  source: string,
  destination: string,
): WorkspaceState {
  const move = (path: string) =>
    pathAtOrBelow(path, source) ? movedPath(path, source, destination) : path;
  return {
    tabs: state.tabs.map((tab) => ({ ...tab, path: move(tab.path) })),
    activePath: state.activePath ? move(state.activePath) : null,
    recentPaths: uniquePaths(state.recentPaths.map(move), MAX_RECENT_PATHS),
  };
}

export function removeWorkspacePaths(
  state: WorkspaceState,
  ancestor: string,
): WorkspaceState {
  const activeIndex = state.tabs.findIndex(
    ({ path }) => path === state.activePath,
  );
  const tabs = state.tabs.filter(({ path }) => !pathAtOrBelow(path, ancestor));
  const activeRemoved = Boolean(
    state.activePath && pathAtOrBelow(state.activePath, ancestor),
  );
  return {
    tabs,
    activePath: activeRemoved
      ? (tabs[Math.min(Math.max(activeIndex, 0), tabs.length - 1)]?.path ??
        null)
      : state.activePath,
    recentPaths: state.recentPaths.filter(
      (path) => !pathAtOrBelow(path, ancestor),
    ),
  };
}

export function reconcileWorkspaceState(
  state: WorkspaceState,
  availablePaths: Iterable<string>,
): WorkspaceState {
  const available = new Set(availablePaths);
  const tabs = state.tabs.filter(({ path }) => available.has(path));
  const activePath = tabs.some(({ path }) => path === state.activePath)
    ? state.activePath
    : (tabs.at(-1)?.path ?? null);
  return {
    tabs,
    activePath,
    recentPaths: state.recentPaths.filter((path) => available.has(path)),
  };
}
