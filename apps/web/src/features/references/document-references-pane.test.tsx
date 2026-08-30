// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import type { DocumentReferencesResponse } from "../../api/generated";
import "../../test/setup";
import { DocumentReferencesPane } from "./document-references-pane";

const references: DocumentReferencesResponse = {
  path: "notes/current.md",
  status: "complete",
  analysisComplete: true,
  outgoing: [
    {
      kind: "wiki",
      sourcePath: "notes/current.md",
      rawTarget: "Target",
      targetPath: "projects/Target.md",
      occurrences: 2,
    },
  ],
  backlinks: [
    {
      kind: "markdown",
      sourcePath: "inbox.md",
      rawTarget: "notes/current.md",
      targetPath: "notes/current.md",
      occurrences: 1,
    },
  ],
  broken: [
    {
      kind: "wiki",
      sourcePath: "notes/current.md",
      rawTarget: "Missing",
      occurrences: 3,
    },
  ],
};

describe("DocumentReferencesPane", () => {
  test("asks for a document before offering reference actions", () => {
    render(
      <DocumentReferencesPane
        error={null}
        loading={false}
        onOpen={vi.fn()}
        onRefresh={vi.fn()}
        references={null}
      />,
    );

    expect(
      screen.getByText("リンク関係を確認するファイルを開いてください。"),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "再スキャン" })).toBeNull();
  });

  test("switches reference kinds and opens resolved target or source files", () => {
    const onOpen = vi.fn();
    const onRefresh = vi.fn();
    render(
      <DocumentReferencesPane
        error={null}
        loading={false}
        onOpen={onOpen}
        onRefresh={onRefresh}
        references={references}
      />,
    );

    const pane = screen.getByRole("region", { name: "リンク関係" });
    expect(
      within(pane).getByRole("button", { name: "projects/Target.md" }),
    ).toHaveTextContent("2 箇所");
    fireEvent.click(
      within(pane).getByRole("button", { name: "projects/Target.md" }),
    );
    expect(onOpen).toHaveBeenLastCalledWith("projects/Target.md");

    fireEvent.click(
      within(pane).getByRole("button", { name: "バックリンク 1" }),
    );
    fireEvent.click(within(pane).getByRole("button", { name: "inbox.md" }));
    expect(onOpen).toHaveBeenLastCalledWith("inbox.md");

    fireEvent.click(
      within(pane).getByRole("button", { name: "壊れたリンク 1" }),
    );
    expect(within(pane).getByText("Missing")).toBeVisible();
    expect(within(pane).getByText(/3 箇所/)).toBeVisible();

    fireEvent.click(within(pane).getByRole("button", { name: "再スキャン" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  test("distinguishes an incomplete scan from an empty reference result", () => {
    render(
      <DocumentReferencesPane
        error={null}
        loading={false}
        onOpen={vi.fn()}
        onRefresh={vi.fn()}
        references={{
          ...references,
          analysisComplete: false,
          outgoing: [],
          backlinks: [],
          broken: [],
        }}
      />,
    );

    expect(
      screen.getByText(
        "読み取れない参照元があるため、リンク関係は不完全です。",
      ),
    ).toBeVisible();
    expect(screen.queryByText("外向きリンクはありません")).toBeNull();
  });

  test("does not claim that an idle scanner is running", () => {
    render(
      <DocumentReferencesPane
        error={null}
        loading={false}
        onOpen={vi.fn()}
        onRefresh={vi.fn()}
        references={{
          ...references,
          status: "idle",
          analysisComplete: false,
          outgoing: [],
          backlinks: [],
          broken: [],
        }}
      />,
    );

    expect(
      screen.getByText(
        "Vaultスキャンが完了していないため、リンク関係はまだ確定していません。",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/Vaultスキャン中/)).toBeNull();
  });

  test("marks displayed reference results as stale while rescanning", () => {
    render(
      <DocumentReferencesPane
        error={null}
        loading
        onOpen={vi.fn()}
        onRefresh={vi.fn()}
        references={references}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      "再スキャン中です。表示中のリンク関係は前回の結果です。",
    );
    expect(screen.getByRole("button", { name: "再スキャン" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "projects/Target.md" }),
    ).toBeVisible();
  });

  test("distinguishes multiple raw links that resolve to the same file", () => {
    render(
      <DocumentReferencesPane
        error={null}
        loading={false}
        onOpen={vi.fn()}
        onRefresh={vi.fn()}
        references={{
          ...references,
          outgoing: [
            {
              ...references.outgoing[0],
              rawTarget: "Target#one",
              occurrences: 1,
            },
            {
              ...references.outgoing[0],
              rawTarget: "Target#two",
              occurrences: 1,
            },
          ],
        }}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: "projects/Target.md (Target#one, Wiki)",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: "projects/Target.md (Target#two, Wiki)",
      }),
    ).toBeVisible();
  });

  test("distinguishes link kinds when path and raw target are identical", () => {
    render(
      <DocumentReferencesPane
        error={null}
        loading={false}
        onOpen={vi.fn()}
        onRefresh={vi.fn()}
        references={{
          ...references,
          outgoing: [
            {
              ...references.outgoing[0],
              kind: "markdown",
              rawTarget: "Target.md",
            },
            {
              ...references.outgoing[0],
              kind: "html",
              rawTarget: "Target.md",
            },
          ],
        }}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: "projects/Target.md (Target.md, Markdown)",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: "projects/Target.md (Target.md, HTML)",
      }),
    ).toBeVisible();
  });
});
