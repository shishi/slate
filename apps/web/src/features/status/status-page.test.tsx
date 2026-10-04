// @vitest-environment jsdom

import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import "../../test/setup";
import { StatusPage } from "./status-page";

const available = [
  "safe database migration",
  "consistent backup and restore",
  "OCI and Tailscale deployment",
  "real-file Vault",
  "Explorer operations",
  "Explorer drag and drop",
  "Explorer sorting and mobile state",
  "Explorer clipboard and uploads",
  "Explorer batch operations",
  "hidden-file default setting",
  "shared attachment directory",
  "periodic external-change scan",
  "Source editing",
  "extended syntax highlighting",
  "tabs and session restore",
  "resizable workspace",
  "source/preview scroll sync",
  "automatic timestamps",
  "recovery drafts",
  "basic offline replica/sync",
  "conflict preservation",
  "Markdown Safe Preview",
  "Obsidian syntax rendering",
  "math and Mermaid rendering",
  "HTML Safe Preview",
  "image/PDF standalone viewing",
  "document TOC",
  "command palette and quick open",
  "Markdown editing helpers",
  "Markdown table helpers",
  "Markdown link helpers",
  "image/audio/video/file viewers",
  "Markdown image resizing",
  "Japanese UI catalog",
  "MCP audit activity",
] as const;

const planned = [
  "full offline mutations",
  "multi-device merge",
  "MCP conflict discard",
  "link repair setting",
  "cross-browser release tests",
] as const;

const unsupported = [
  "multiple Vaults",
  "built-in authentication and agents",
  "non-MCP agent integration",
  "Obsidian community plugins",
  "Dataview",
  "Canvas",
  "Bases",
  "block references",
  "graph visualization",
  "arbitrary app plugins",
  "inline editor Live Preview",
  "arbitrary split panes",
  "arbitrary shortcuts",
  "symlink traversal",
  "automatic Trash purge",
  "PDF text extraction/search and OCR",
  "HTML Run network and storage",
  "public Internet MCP",
  "light theme",
] as const;

const availableWithLimitations = [
  "symlink metadata",
  "external link repair",
  "HTML site Safe Preview",
  "HTML Run isolation",
  "single-writer tab coordination",
  "timestamp repair",
  "external-change reconciliation",
  "frontmatter properties",
  "large text editing",
  "UTF-16 editing",
  "offline binary cache",
  "persistent browser storage",
  "local replica storage",
  "replica priority and storage UI",
  "local replica erase",
  "full-text bigram search",
  "attachments",
  "orphan asset detection",
  "references pane",
  "move link maintenance",
  "recoverable file Undo",
  "Trash restore and manual purge",
  "durable online batch Trash",
  "revision content store and UI",
  "Remote MCP",
] as const;

const expectedByCategory = [
  ["Available", available],
  ["Available with limitations", availableWithLimitations],
  ["Planned", planned],
  ["Unsupported", unsupported],
  ["Temporarily unavailable", []],
] as const;

function capabilityLabels(region: HTMLElement): Array<string | null> {
  return within(region)
    .queryAllByRole("listitem")
    .map((item) => item.querySelector('[lang="en"]')?.textContent ?? null);
}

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

  test("shows the exact ordered unique contract for all five status categories", () => {
    render(<StatusPage scan={null} />);

    for (const [category, capabilities] of expectedByCategory) {
      const heading = screen.getByRole("heading", {
        name: new RegExp(`${category}$`),
      });
      expect(heading).toBeVisible();
      const region = screen.getByRole("region", {
        name: new RegExp(`${category}$`),
      });
      expect(capabilityLabels(region)).toEqual([...capabilities]);
    }

    const availableRegion = screen.getByRole("region", {
      name: /Available$/,
    });
    for (const capability of available) {
      expect(within(availableRegion).getByText(capability)).toBeVisible();
    }
    for (const capability of planned) {
      expect(within(availableRegion).queryByText(capability)).toBeNull();
    }

    const renderedLabels = screen
      .getAllByRole("listitem")
      .map((item) => item.querySelector('[lang="en"]')?.textContent ?? null);
    expect(renderedLabels).not.toContain(null);
    expect(new Set(renderedLabels).size).toBe(renderedLabels.length);

    const temporarilyUnavailable = screen.getByRole("region", {
      name: /Temporarily unavailable$/,
    });
    expect(within(temporarilyUnavailable).queryByRole("list")).toBeNull();
    expect(
      within(temporarilyUnavailable).getByText(
        "現在報告されている項目はありません。",
      ),
    ).toBeVisible();

    const frontmatterProperties = within(
      screen.getByRole("region", { name: /Available with limitations$/ }),
    )
      .getByText("frontmatter properties")
      .closest("li");
    expect(frontmatterProperties).toHaveTextContent(
      "ファイル単位のloss-aware編集。未対応のYAML値と自動管理日時は読み取り専用",
    );

    const attachments = within(
      screen.getByRole("region", { name: /Available with limitations$/ }),
    )
      .getByText("attachments")
      .closest("li");
    expect(attachments).toHaveTextContent("オフラインでも1ファイル最大50 MiB");

    const fileUndo = within(
      screen.getByRole("region", { name: /Available with limitations$/ }),
    )
      .getByText("recoverable file Undo")
      .closest("li");
    expect(fileUndo).toHaveTextContent(
      "作成、単一・一括複製、Explorer単一・複数アップロード、単一Trash、復元と一括Trashを、対象が変わっていない場合だけ元に戻す。複数項目の作成処理は1操作として扱い、作成途中の失敗は補償する。Undo中に外部変更で一部だけ処理できた場合は上書きせず部分競合にする",
    );
  });
});
