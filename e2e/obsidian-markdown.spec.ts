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

test("resizes an embedded image by dragging and persists the Markdown width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "obsidian.md" }).press("Enter");
  await page.getByRole("button", { name: "プレビュー" }).click();

  const image = page.getByRole("img", { name: "Embedded image" });
  const handle = page.getByRole("separator", { name: "画像幅を変更" });
  await expect(image).toBeVisible();
  const imageBounds = await image.boundingBox();
  const handleBounds = await handle.boundingBox();
  if (!imageBounds || !handleBounds) {
    throw new Error("Image resize bounds are unavailable");
  }
  const expectedWidth = Math.round(imageBounds.width + 80);
  await page.mouse.move(
    handleBounds.x + handleBounds.width / 2,
    handleBounds.y + handleBounds.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    handleBounds.x + handleBounds.width / 2 + 80,
    handleBounds.y + handleBounds.height / 2,
  );
  await page.mouse.up();

  await expect(image).toHaveAttribute(
    "style",
    new RegExp(`width: ${expectedWidth}px`),
  );
  const previewWidth = await page
    .getByRole("region", { name: "Markdown Safeプレビュー" })
    .evaluate((element) => element.clientWidth);
  const resizedBounds = await image.boundingBox();
  expect(resizedBounds?.width).toBeLessThanOrEqual(previewWidth);
  await page.getByRole("button", { name: "編集" }).click();
  const editor = page.getByRole("textbox", { name: "ソースエディター" });
  await expect(editor).toContainText(
    `![Embedded image|${expectedWidth}](image.png)`,
  );
  await editor.press("Control+z");
  await expect(editor).toContainText("![[image.png|Embedded image]]");
  await editor.press("Control+Shift+z");
  await expect(editor).toContainText(
    `![Embedded image|${expectedWidth}](image.png)`,
  );
  await expect(page.getByText("同期済み", { exact: true })).toBeVisible();

  await page.reload();
  await expect(editor).toContainText(
    `![Embedded image|${expectedWidth}](image.png)`,
  );
});
