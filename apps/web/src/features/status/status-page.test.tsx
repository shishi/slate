// @vitest-environment jsdom

import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import "../../test/setup";
import { StatusPage } from "./status-page";

describe("StatusPage", () => {
  test("shows path-specific repair requests from existing scan issues", () => {
    render(
      <StatusPage
        scan={{
          status: "complete",
          progress: { completed: 3, total: 3 },
          issues: [
            { code: "invalid_frontmatter", path: "broken.md" },
            { code: "missing_timestamp", path: "missing.md" },
            { code: "broken_wikilink", path: "links.md" },
          ],
          limitations: [],
          orphanAssets: [],
          orphanAnalysisComplete: true,
        }}
      />,
    );
    const requests = screen.getByRole("region", { name: "修復が必要" });
    expect(within(requests).getByText(/broken.md/)).toHaveTextContent(
      "YAML が不正です。内容を変更せず保持しています。修復してください。",
    );
    expect(within(requests).getByText(/missing.md/)).toHaveTextContent(
      "管理日時が不足しています。推定値の確認付き修復が必要です。",
    );
    expect(within(requests).queryByText(/links.md/)).toBeNull();
  });

  test("does not claim capabilities are available without measuring their state", () => {
    render(<StatusPage scan={null} />);
    expect(
      screen.queryByRole("heading", { name: /Available$/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("現在報告されている項目はありません。"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("スキャン状態を確認中")).toBeVisible();
  });
});
