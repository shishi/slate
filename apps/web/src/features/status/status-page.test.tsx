// @vitest-environment jsdom

import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import "../../test/setup";
import { StatusPage } from "./status-page";

const available = [
  "real-file Vault",
  "Explorer operations",
  "Source editing",
  "automatic timestamps",
  "recovery drafts",
  "basic offline replica/sync",
  "conflict preservation",
  "Markdown Safe Preview",
  "HTML Safe Preview",
  "image/PDF standalone viewing",
  "document TOC",
] as const;

const planned = [
  "Live Preview",
  "Reading View extensions",
  "table/link helpers and shortcuts",
  "full-text bigram search",
  "reference graph",
  "backlinks pane",
  "vault-wide property type registry",
  "bulk property conversion",
  "HTML Run isolation",
  "revision UI",
  "Trash restore UI",
  "Remote MCP",
  "backup command",
  "advanced multi-device merge",
] as const;

const unsupported = [
  "Obsidian community plugins",
  "Canvas",
  "Bases",
  "graph visualization",
  "arbitrary app plugins",
  "symlink traversal",
  "physical delete",
] as const;

const availableWithLimitations = [
  "frontmatter properties",
  "large text editing",
  "UTF-16 editing",
  "offline binary cache",
  "persistent browser storage",
  "local replica storage",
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
  });
});
