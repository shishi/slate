import { expect, test } from "@playwright/test";

test("moves a file by dropping it on an Explorer directory", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.goto("/");

  const source = page.getByRole("treeitem", { name: "note.md" });
  const directory = page.getByRole("treeitem", { name: "web", exact: true });
  await source.dragTo(directory.locator(":scope > .tree-entry-label"));

  await expect(page.getByRole("treeitem", { name: "note.md" })).toBeVisible();
  await expect(
    directory.getByRole("treeitem", { name: "note.md" }),
  ).toBeVisible();
  await expect(
    page.getByRole("dialog", { name: "名前変更・移動" }),
  ).toHaveCount(0);
});
