import { expect, test } from "@playwright/test";

test("renders Obsidian Markdown and follows a wiki heading link", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "obsidian.md" }).press("Enter");
  await page.getByRole("button", { name: "プレビュー" }).click();

  const preview = page.getByRole("region", {
    name: "Markdown Safeプレビュー",
  });
  await expect(preview.locator("mark")).toHaveText("Highlighted text");
  await expect(preview.locator(".obsidian-tag")).toHaveText("#project/slate");
  await expect(preview.locator(".obsidian-callout-warning")).toContainText(
    "Callout body",
  );
  await expect(preview.getByText("hidden comment")).toHaveCount(0);
  await expect(page.getByAltText("Embedded image")).toHaveAttribute(
    "src",
    /path=image\.png$/,
  );
  await expect(preview.getByText("Footnote body")).toBeVisible();

  await page.getByRole("link", { name: "Open destination" }).click();

  await expect(page.locator(".editor-toolbar strong")).toHaveText(
    "wiki-target.md",
  );
  await expect(
    page.getByRole("button", { name: "プレビュー" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("heading", { name: "Destination heading" }),
  ).toBeInViewport();
});
