// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import "../../test/setup";
import {
  CommandSwitcher,
  rankSwitcherItems,
  type SwitcherItem,
} from "./command-switcher";

const items: SwitcherItem[] = [
  {
    id: "save",
    label: "現在のファイルを保存",
    detail: "Ctrl+S",
    searchText: "save write",
  },
  {
    id: "day",
    label: "day.md",
    detail: "notes/day.md",
    searchText: "notes/day.md",
  },
  {
    id: "draft",
    label: "draft.md",
    detail: "archive/draft.md",
    searchText: "archive/draft.md",
  },
];

test("ranks prefix matches before fuzzy path matches", () => {
  expect(rankSwitcherItems(items, "day").map(({ id }) => id)).toEqual(["day"]);
  expect(rankSwitcherItems(items, "ntdy").map(({ id }) => id)).toEqual(["day"]);
  expect(rankSwitcherItems(items, "md").map(({ id }) => id)).toEqual([
    "day",
    "draft",
  ]);
});

test("ranks a literal match before a fuzzy match across sigma forms", () => {
  const choices = [
    { id: "fuzzy", label: "ο.ς" },
    { id: "literal", label: "ΟΣ" },
    { id: "unrelated", label: "οx" },
  ];
  expect(rankSwitcherItems(choices, "οσ").map(({ id }) => id)).toEqual([
    "literal",
    "fuzzy",
  ]);
});

test("matches case across the whole switcher query after width normalization", () => {
  const choices: SwitcherItem[] = [
    { id: "upper", label: "Alpha note" },
    { id: "lower", label: "alpha note" },
    { id: "upper-note", label: "Alpha Note" },
  ];

  for (const [query, expected] of [
    ["alpha note", ["upper", "lower", "upper-note"]],
    ["Ａlpha note", ["upper"]],
    ["alpha note", ["upper", "lower", "upper-note"]],
  ] as const) {
    expect(rankSwitcherItems(choices, query).map(({ id }) => id)).toEqual(
      expected,
    );
  }
});

test("ranks a command's own words above the document name shown beside another command", () => {
  const commands: SwitcherItem[] = [
    {
      id: "close-all",
      label: "Close all tabs",
      detail: "font-settings.md",
      searchText: "close all tabs",
    },
    {
      id: "settings",
      label: "Open settings",
      searchText: "settings preferences font",
    },
  ];
  expect(rankSwitcherItems(commands, "font").map(({ id }) => id)).toEqual([
    "settings",
    "close-all",
  ]);
});

test("limits an unfiltered result set to 100 items", () => {
  const manyItems = Array.from({ length: 101 }, (_, index) => ({
    id: String(index),
    label: `note-${index}.md`,
  }));

  expect(rankSwitcherItems(manyItems, "")).toHaveLength(100);
});

test("filters, navigates, selects, and closes from the keyboard", async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  const onSelect = vi.fn();
  render(
    <CommandSwitcher
      items={items}
      label="クイックオープン"
      onClose={onClose}
      onSelect={onSelect}
      placeholder="ファイル名を入力"
    />,
  );

  const input = screen.getByRole("combobox", { name: "クイックオープン" });
  expect(input).toHaveFocus();
  await user.type(input, "md");
  expect(
    screen.getAllByRole("option").map((option) => option.textContent),
  ).toEqual(["day.mdnotes/day.md", "draft.mdarchive/draft.md"]);
  for (const option of screen.getAllByRole("option")) {
    expect(option).toHaveAttribute("tabindex", "-1");
  }

  const draftOption = screen.getByRole("option", { name: /draft\.md/u });
  const activeOption = input.getAttribute("aria-activedescendant");
  for (const key of ["Enter", "ArrowDown", "ArrowUp", "Escape"]) {
    expect(fireEvent.keyDown(input, { key, isComposing: true })).toBe(true);
  }
  expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(true);
  expect(onSelect).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  expect(input).toHaveAttribute("aria-activedescendant", activeOption);
  const scrollIntoView = vi.fn();
  draftOption.scrollIntoView = scrollIntoView;
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(draftOption).toHaveAttribute("aria-selected", "true");
  await waitFor(() =>
    expect(scrollIntoView).toHaveBeenCalledWith({
      block: "nearest",
    }),
  );
  expect(input).toHaveFocus();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onSelect).toHaveBeenCalledWith(
    expect.objectContaining({ id: "draft" }),
  );

  fireEvent.keyDown(input, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("reports an empty result without leaving a stale active option", async () => {
  const user = userEvent.setup();
  render(
    <CommandSwitcher
      emptyMessage="一致するファイルがありません"
      items={items}
      label="クイックオープン"
      onClose={() => undefined}
      onSelect={() => undefined}
      placeholder="ファイル名を入力"
    />,
  );

  const input = screen.getByRole("combobox", { name: "クイックオープン" });
  await user.type(input, "zzzzzz");

  expect(screen.getByRole("status")).toHaveTextContent(
    "一致するファイルがありません",
  );
  expect(input).not.toHaveAttribute("aria-activedescendant");
  expect(input).toHaveAttribute("aria-expanded", "false");
  expect(input).not.toHaveAttribute("aria-controls");
});
