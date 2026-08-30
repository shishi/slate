import { expect, test } from "@playwright/test";

test("switches document links and opens the related file", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  await page
    .getByRole("treeitem", { name: "references.md", exact: true })
    .press("Enter");
  await page.getByRole("tab", { name: "リンク" }).click();

  const pane = page.getByRole("region", { name: "リンク関係" });
  await expect(
    pane.getByRole("button", { name: "reference-target.md" }),
  ).toBeVisible({ timeout: 10_000 });

  await pane.getByRole("button", { name: "バックリンク 1" }).click();
  await expect(
    pane.getByRole("button", { name: "reference-source.md" }),
  ).toBeVisible();

  await pane.getByRole("button", { name: "壊れたリンク 1" }).click();
  await expect(pane.getByText("missing-target")).toBeVisible();

  await pane.getByRole("button", { name: "外向きリンク 1" }).click();
  await pane.getByRole("button", { name: "reference-target.md" }).click();
  await expect(page.locator(".editor-toolbar strong")).toHaveText(
    "reference-target.md",
  );
});
