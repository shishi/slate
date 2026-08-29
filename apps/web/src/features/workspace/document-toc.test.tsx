// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import "../../test/setup";
import { DocumentToc } from "./document-toc";

function directEntryLabels(list: HTMLElement): (string | null)[] {
  return [...list.children].map(
    (item) =>
      item.querySelector(":scope > a, :scope > button")?.textContent ?? null,
  );
}

describe("DocumentToc", () => {
  test("renders skipped heading levels as a source-ordered TOC tree without placeholders", () => {
    const onNavigate = vi.fn();
    const headings = [
      { id: "leading", level: 3, label: "Leading h3" },
      { id: "root", level: 1, label: "Root h1" },
      { id: "skipped", level: 3, label: "Skipped h3" },
      { id: "return", level: 2, label: "Return h2" },
      { id: "deep", level: 4, label: "Deep h4" },
      { id: "second", level: 2, label: "Second h2" },
    ] as const;

    render(
      <DocumentToc
        activeId="skipped"
        headings={headings}
        kind="markdown"
        onNavigate={onNavigate}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "文書の目次" });
    const rootList = within(nav).getAllByRole("list")[0];
    if (!rootList) throw new Error("TOC root list was not rendered");
    expect(directEntryLabels(rootList)).toEqual(["Leading h3", "Root h1"]);

    const rootItem = screen.getByText("Root h1").closest("li");
    const rootChildren = rootItem?.querySelector(":scope > ol");
    if (!(rootChildren instanceof HTMLElement)) {
      throw new Error("Root heading children were not rendered");
    }
    expect(directEntryLabels(rootChildren)).toEqual([
      "Skipped h3",
      "Return h2",
      "Second h2",
    ]);

    const returnItem = screen.getByText("Return h2").closest("li");
    const returnChildren = returnItem?.querySelector(":scope > ol");
    if (!(returnChildren instanceof HTMLElement)) {
      throw new Error("Returned heading children were not rendered");
    }
    expect(directEntryLabels(returnChildren)).toEqual(["Deep h4"]);
    expect(within(nav).getAllByRole("button")).toHaveLength(headings.length);
    expect(screen.getByRole("button", { name: "Skipped h3" })).toHaveAttribute(
      "aria-current",
      "location",
    );
    for (const heading of headings.filter(({ id }) => id !== "skipped")) {
      expect(
        screen.getByRole("button", { name: heading.label }),
      ).not.toHaveAttribute("aria-current");
    }

    const locationBefore = window.location.href;
    fireEvent.click(screen.getByRole("button", { name: "Skipped h3" }));
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(onNavigate).toHaveBeenCalledWith("skipped");
    expect(window.location.href).toBe(locationBefore);
  });

  test("renders encoded HTML TOC fragments for the named Safe Preview", () => {
    const onNavigate = vi.fn();
    render(
      <DocumentToc
        activeId="章/一?α"
        headings={[{ id: "章/一?α", level: 2, label: "Unicode heading" }]}
        kind="html"
        onNavigate={onNavigate}
      />,
    );

    const link = screen.getByRole("link", { name: "Unicode heading" });
    expect(link).toHaveAttribute(
      "href",
      "about:srcdoc#%E7%AB%A0%2F%E4%B8%80%3F%CE%B1",
    );
    expect(link).toHaveAttribute("target", "slate-html-safe-preview");
    expect(link).toHaveAttribute("aria-current", "location");

    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(onNavigate).toHaveBeenCalledWith("章/一?α");
  });

  test("renders an empty TOC without dead navigation controls", () => {
    render(
      <DocumentToc
        activeId={null}
        headings={[]}
        kind="markdown"
        onNavigate={vi.fn()}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "文書の目次" });
    expect(within(nav).getByText("見出しはありません")).toBeVisible();
    expect(within(nav).queryByRole("link")).toBeNull();
    expect(within(nav).queryByRole("button")).toBeNull();
  });
});
