import { describe, expect, test } from "vitest";
import {
  closeWorkspacePath,
  emptyWorkspaceState,
  loadWorkspaceState,
  moveWorkspacePaths,
  openWorkspacePath,
  reconcileWorkspaceState,
  removeWorkspacePaths,
  reorderWorkspaceTab,
  saveWorkspaceState,
  setWorkspaceScroll,
  toggleWorkspacePin,
  WORKSPACE_STATE_KEY,
} from "./workspace-state";

describe("workspace state", () => {
  test("keeps pinned tabs open until unpinned", () => {
    let state = openWorkspacePath(emptyWorkspaceState(), "keep.md");
    state = toggleWorkspacePin(state, "keep.md");
    expect(closeWorkspacePath(state, "keep.md")).toBe(state);
    state = toggleWorkspacePin(state, "keep.md");
    expect(closeWorkspacePath(state, "keep.md").tabs).toEqual([]);
  });

  test("tracks tab order, selection, pinned state, scroll positions, and recency", () => {
    let state = emptyWorkspaceState();
    state = openWorkspacePath(state, "first.md");
    state = openWorkspacePath(state, "notes/second.md");
    state = openWorkspacePath(state, "third.html");
    state = toggleWorkspacePin(state, "notes/second.md");
    state = reorderWorkspaceTab(state, "third.html", "first.md");
    state = setWorkspaceScroll(state, "notes/second.md", "source", 81);
    state = setWorkspaceScroll(state, "notes/second.md", "preview", 144);

    expect(state).toEqual({
      activePath: "third.html",
      recentPaths: ["third.html", "notes/second.md", "first.md"],
      tabs: [
        {
          path: "third.html",
          pinned: false,
          sourceScrollTop: 0,
          previewScrollTop: 0,
        },
        {
          path: "first.md",
          pinned: false,
          sourceScrollTop: 0,
          previewScrollTop: 0,
        },
        {
          path: "notes/second.md",
          pinned: true,
          sourceScrollTop: 81,
          previewScrollTop: 144,
        },
      ],
    });
  });

  test("moves tabs to the requested target position in both directions", () => {
    let state = emptyWorkspaceState();
    state = openWorkspacePath(state, "a.md");
    state = openWorkspacePath(state, "b.md");
    state = openWorkspacePath(state, "c.md");

    state = reorderWorkspaceTab(state, "a.md", "c.md");
    expect(state.tabs.map(({ path }) => path)).toEqual([
      "b.md",
      "c.md",
      "a.md",
    ]);

    state = reorderWorkspaceTab(state, "a.md", "b.md");
    expect(state.tabs.map(({ path }) => path)).toEqual([
      "a.md",
      "b.md",
      "c.md",
    ]);
  });

  test("retargets directory descendants and removes trashed paths without losing the adjacent selection", () => {
    let state = emptyWorkspaceState();
    state = openWorkspacePath(state, "before.md");
    state = openWorkspacePath(state, "notes/a.md");
    state = openWorkspacePath(state, "notes/deep/b.md");
    state = openWorkspacePath(state, "after.md");
    state = moveWorkspacePaths(state, "notes", "archive");

    expect(state.tabs.map(({ path }) => path)).toEqual([
      "before.md",
      "archive/a.md",
      "archive/deep/b.md",
      "after.md",
    ]);
    expect(state.recentPaths).toEqual([
      "after.md",
      "archive/deep/b.md",
      "archive/a.md",
      "before.md",
    ]);

    state = removeWorkspacePaths(state, "archive");
    expect(state.tabs.map(({ path }) => path)).toEqual([
      "before.md",
      "after.md",
    ]);
    expect(state.activePath).toBe("after.md");

    state = closeWorkspacePath(state, "after.md");
    expect(state.activePath).toBe("before.md");
    expect(state.recentPaths).toContain("after.md");
  });

  test("persists only bounded valid entries and reconciles missing Vault files", () => {
    const storage = new Map<string, string>();
    const adapter = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    };
    let state = openWorkspacePath(emptyWorkspaceState(), "one.md");
    state = openWorkspacePath(state, "missing.md");
    state = openWorkspacePath(state, "two.md");
    state = setWorkspaceScroll(state, "two.md", "source", 42);
    saveWorkspaceState(state, adapter);

    expect(storage.has(WORKSPACE_STATE_KEY)).toBe(true);
    expect(
      reconcileWorkspaceState(loadWorkspaceState(adapter), [
        "one.md",
        "two.md",
      ]),
    ).toEqual({
      activePath: "two.md",
      recentPaths: ["two.md", "one.md"],
      tabs: [
        {
          path: "one.md",
          pinned: false,
          sourceScrollTop: 0,
          previewScrollTop: 0,
        },
        {
          path: "two.md",
          pinned: false,
          sourceScrollTop: 42,
          previewScrollTop: 0,
        },
      ],
    });

    storage.set(
      WORKSPACE_STATE_KEY,
      JSON.stringify({ tabs: [{ path: 3 }], activePath: 9 }),
    );
    expect(loadWorkspaceState(adapter)).toEqual(emptyWorkspaceState());
  });
});
