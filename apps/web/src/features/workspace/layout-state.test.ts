import { describe, expect, test } from "vitest";
import {
  adjustPanelWidth,
  adjustSplitPercent,
  DEFAULT_LAYOUT_STATE,
  LAYOUT_STATE_KEY,
  loadLayoutState,
  saveLayoutState,
  setLayoutViewMode,
  togglePanel,
} from "./layout-state";

describe("workspace layout state", () => {
  test("bounds panel widths and toggles each desktop panel", () => {
    let state = DEFAULT_LAYOUT_STATE;
    state = adjustPanelWidth(state, "explorer", 1_000);
    state = adjustPanelWidth(state, "toc", -1_000);
    state = togglePanel(state, "explorer");
    state = togglePanel(state, "toc");
    state = adjustSplitPercent(state, 100);
    state = setLayoutViewMode(state, "markdown", "split");
    state = setLayoutViewMode(state, "html", "source");

    expect(state).toEqual({
      explorerWidth: 480,
      tocWidth: 180,
      explorerCollapsed: true,
      tocCollapsed: true,
      splitPercent: 75,
      markdownViewMode: "split",
      htmlViewMode: "source",
      scrollSyncEnabled: true,
      editorLineWrapping: false,
      editorLineNumbers: true,
      searchRegex: false,
      searchCurrentFileOnly: false,
    });
  });

  test("loads only a complete valid device layout", () => {
    const storage = new Map<string, string>();
    const adapter = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    };
    expect(loadLayoutState(adapter)).toMatchObject({
      markdownViewMode: "source",
      htmlViewMode: "safe",
    });
    const state = {
      explorerWidth: 312,
      tocWidth: 244,
      explorerCollapsed: true,
      tocCollapsed: false,
      splitPercent: 44,
      markdownViewMode: "safe" as const,
      htmlViewMode: "split" as const,
      scrollSyncEnabled: false,
      editorLineWrapping: true,
      editorLineNumbers: false,
      searchRegex: true,
      searchCurrentFileOnly: false,
    };
    saveLayoutState(state, adapter);
    expect(storage.has(LAYOUT_STATE_KEY)).toBe(true);
    expect(loadLayoutState(adapter)).toEqual(state);

    const {
      scrollSyncEnabled: _scrollSyncEnabled,
      editorLineWrapping: _editorLineWrapping,
      editorLineNumbers: _editorLineNumbers,
      searchRegex: _searchRegex,
      searchCurrentFileOnly: _searchCurrentFileOnly,
      ...legacyState
    } = state;
    storage.set(LAYOUT_STATE_KEY, JSON.stringify(legacyState));
    expect(loadLayoutState(adapter)).toEqual({
      ...legacyState,
      scrollSyncEnabled: true,
      editorLineWrapping: false,
      editorLineNumbers: true,
      searchRegex: false,
      searchCurrentFileOnly: false,
    });

    storage.set(
      LAYOUT_STATE_KEY,
      JSON.stringify({ ...state, explorerWidth: 900 }),
    );
    expect(loadLayoutState(adapter)).toEqual(DEFAULT_LAYOUT_STATE);
  });
});
