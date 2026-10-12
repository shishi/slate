// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import "../../test/setup";
import { StatusPage } from "./status-page";

describe("StatusPage", () => {
  test("explains every reported issue and offers the corresponding action", () => {
    const onOpenIssue = vi.fn();
    const onRefresh = vi.fn();
    const issues = [
      { code: "invalid_frontmatter", path: "broken.md" },
      { code: "missing_timestamp", path: "missing.md" },
      { code: "broken_wikilink", path: "wiki.md" },
      { code: "broken_markdown_link", path: "links.md" },
      { code: "reference_history_unavailable", path: "" },
      { code: "reference_source_too_complex", path: "complex.md" },
      { code: "reference_source_unreadable", path: "large.html" },
      { code: "symlink_unsupported", path: "shortcut" },
      { code: "unsupported_encoding", path: "legacy.txt" },
      { code: "unsupported_path", path: "bad\\name.md" },
      { code: "vault_unavailable", path: "private" },
      { code: "new_server_issue", path: "future.md" },
    ];
    render(
      <StatusPage
        scan={{
          status: "complete",
          progress: { completed: 12, total: 12 },
          issues,
          limitations: [],
          orphanAssets: [],
          orphanAnalysisComplete: true,
        }}
        onOpenIssue={onOpenIssue}
        onRefresh={onRefresh}
      />,
    );
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(issues.length);
    for (const [index, issue] of issues.entries()) {
      const row = rows[index];
      if (!row) throw new Error("Missing diagnostic row");
      expect(row).toHaveTextContent(issue.path || "Vault 全体");
      expect(row.querySelector("strong")?.textContent).toBeTruthy();
      expect(row.querySelector("p")?.textContent).toBeTruthy();
    }
    if (!rows[1] || !rows[2] || !rows[9])
      throw new Error("Missing diagnostic rows");
    expect(rows[2]).toHaveTextContent("リンク先が見つかりません");
    expect(rows[2]).toHaveTextContent("リンク関係");
    fireEvent.click(
      within(rows[2]).getByRole("button", { name: "リンク関係を開く" }),
    );
    expect(onOpenIssue).toHaveBeenCalledWith(issues[2]);
    fireEvent.click(
      within(rows[1]).getByRole("button", { name: "属性を開く" }),
    );
    expect(onOpenIssue).toHaveBeenCalledWith(issues[1]);
    expect(within(rows[9]).queryByRole("button")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "再確認" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  test("keeps a refresh failure visible alongside the previous results", () => {
    render(
      <StatusPage
        scan={{
          status: "complete",
          progress: { completed: 1, total: 1 },
          issues: [],
          limitations: [],
          orphanAssets: [],
          orphanAnalysisComplete: true,
        }}
        unavailable
        onRefresh={() => {}}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("再確認");
  });

  test("does not claim capabilities are available without measuring their state", () => {
    render(<StatusPage scan={null} />);
    expect(
      screen.queryByText("問題は見つかりませんでした。"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("スキャン状態を確認中")).toBeVisible();
  });
});
