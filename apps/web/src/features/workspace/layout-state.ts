export const LAYOUT_STATE_KEY = "slate.workspace-layout.v1";

const PANEL_WIDTHS = {
  explorer: { min: 180, max: 480 },
  toc: { min: 180, max: 420 },
} as const;

type LayoutStorage = Pick<Storage, "getItem" | "setItem">;
export type WorkspacePanel = keyof typeof PANEL_WIDTHS;
export type LayoutLanguage = "markdown" | "html";
export type PersistedDocumentViewMode = "source" | "safe" | "split";

export type LayoutState = {
  explorerWidth: number;
  tocWidth: number;
  explorerCollapsed: boolean;
  tocCollapsed: boolean;
  splitPercent: number;
  markdownViewMode: PersistedDocumentViewMode;
  htmlViewMode: PersistedDocumentViewMode;
  scrollSyncEnabled: boolean;
  editorLineWrapping: boolean;
  editorLineNumbers: boolean;
  searchRegex: boolean;
  searchCurrentFileOnly: boolean;
  uiFontFamily?: string;
  textFontFamily?: string;
  codeFontFamily?: string;
};

export const DEFAULT_LAYOUT_STATE: LayoutState = {
  explorerWidth: 280,
  tocWidth: 256,
  explorerCollapsed: false,
  tocCollapsed: false,
  splitPercent: 50,
  markdownViewMode: "source",
  htmlViewMode: "safe",
  scrollSyncEnabled: true,
  editorLineWrapping: false,
  editorLineNumbers: true,
  searchRegex: false,
  searchCurrentFileOnly: false,
};

function widthKey(panel: WorkspacePanel): "explorerWidth" | "tocWidth" {
  return panel === "explorer" ? "explorerWidth" : "tocWidth";
}

function collapsedKey(
  panel: WorkspacePanel,
): "explorerCollapsed" | "tocCollapsed" {
  return panel === "explorer" ? "explorerCollapsed" : "tocCollapsed";
}

export function setPanelWidth(
  state: LayoutState,
  panel: WorkspacePanel,
  width: number,
): LayoutState {
  const bounds = PANEL_WIDTHS[panel];
  return {
    ...state,
    [widthKey(panel)]: Math.min(bounds.max, Math.max(bounds.min, width)),
  };
}

export function adjustPanelWidth(
  state: LayoutState,
  panel: WorkspacePanel,
  delta: number,
): LayoutState {
  return setPanelWidth(state, panel, state[widthKey(panel)] + delta);
}

export function togglePanel(
  state: LayoutState,
  panel: WorkspacePanel,
): LayoutState {
  const key = collapsedKey(panel);
  return { ...state, [key]: !state[key] };
}

export function setSplitPercent(
  state: LayoutState,
  percent: number,
): LayoutState {
  return {
    ...state,
    splitPercent: Math.min(75, Math.max(25, percent)),
  };
}

export function adjustSplitPercent(
  state: LayoutState,
  delta: number,
): LayoutState {
  return setSplitPercent(state, state.splitPercent + delta);
}

export function setLayoutViewMode(
  state: LayoutState,
  language: LayoutLanguage,
  mode: PersistedDocumentViewMode,
): LayoutState {
  return {
    ...state,
    [language === "markdown" ? "markdownViewMode" : "htmlViewMode"]: mode,
  };
}

function isViewMode(value: unknown): value is PersistedDocumentViewMode {
  return value === "source" || value === "safe" || value === "split";
}

function parseLayoutState(value: unknown): LayoutState | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<LayoutState>;
  if (
    typeof candidate.explorerCollapsed !== "boolean" ||
    typeof candidate.tocCollapsed !== "boolean" ||
    typeof candidate.explorerWidth !== "number" ||
    typeof candidate.tocWidth !== "number" ||
    typeof candidate.splitPercent !== "number" ||
    !Number.isFinite(candidate.explorerWidth) ||
    !Number.isFinite(candidate.tocWidth) ||
    !Number.isFinite(candidate.splitPercent) ||
    candidate.explorerWidth < PANEL_WIDTHS.explorer.min ||
    candidate.explorerWidth > PANEL_WIDTHS.explorer.max ||
    candidate.tocWidth < PANEL_WIDTHS.toc.min ||
    candidate.tocWidth > PANEL_WIDTHS.toc.max ||
    candidate.splitPercent < 25 ||
    candidate.splitPercent > 75 ||
    !isViewMode(candidate.markdownViewMode) ||
    !isViewMode(candidate.htmlViewMode) ||
    (candidate.scrollSyncEnabled !== undefined &&
      typeof candidate.scrollSyncEnabled !== "boolean") ||
    (candidate.editorLineWrapping !== undefined &&
      typeof candidate.editorLineWrapping !== "boolean") ||
    (candidate.editorLineNumbers !== undefined &&
      typeof candidate.editorLineNumbers !== "boolean") ||
    (candidate.searchRegex !== undefined &&
      typeof candidate.searchRegex !== "boolean") ||
    (candidate.searchCurrentFileOnly !== undefined &&
      typeof candidate.searchCurrentFileOnly !== "boolean")
  ) {
    return null;
  }
  return {
    explorerWidth: candidate.explorerWidth,
    tocWidth: candidate.tocWidth,
    explorerCollapsed: candidate.explorerCollapsed,
    tocCollapsed: candidate.tocCollapsed,
    splitPercent: candidate.splitPercent,
    markdownViewMode: candidate.markdownViewMode,
    htmlViewMode: candidate.htmlViewMode,
    scrollSyncEnabled: candidate.scrollSyncEnabled ?? true,
    editorLineWrapping: candidate.editorLineWrapping ?? false,
    editorLineNumbers: candidate.editorLineNumbers ?? true,
    searchRegex: candidate.searchRegex ?? false,
    searchCurrentFileOnly: candidate.searchCurrentFileOnly ?? false,
    uiFontFamily:
      typeof candidate.uiFontFamily === "string"
        ? candidate.uiFontFamily
        : undefined,
    textFontFamily:
      typeof candidate.textFontFamily === "string"
        ? candidate.textFontFamily
        : undefined,
    codeFontFamily:
      typeof candidate.codeFontFamily === "string"
        ? candidate.codeFontFamily
        : undefined,
  };
}

export function loadLayoutState(
  storage: LayoutStorage = globalThis.localStorage,
): LayoutState {
  try {
    const serialized = storage.getItem(LAYOUT_STATE_KEY);
    if (!serialized) return DEFAULT_LAYOUT_STATE;
    return parseLayoutState(JSON.parse(serialized)) ?? DEFAULT_LAYOUT_STATE;
  } catch {
    return DEFAULT_LAYOUT_STATE;
  }
}

export function saveLayoutState(
  state: LayoutState,
  storage: LayoutStorage = globalThis.localStorage,
): void {
  try {
    storage.setItem(LAYOUT_STATE_KEY, JSON.stringify(state));
  } catch {
    // Layout preferences are best-effort and never block editing.
  }
}
