import { expect, test } from "@playwright/test";

test("uses Safe previews and semantic standalone media viewers", async ({
  page,
}) => {
  await page.goto("/");

  await page.getByRole("treeitem", { name: "preview.md" }).press("Enter");
  await page.getByRole("button", { name: "Safeプレビュー" }).click();
  const markdownPreview = page.getByRole("region", {
    name: "Markdown Safeプレビュー",
  });
  await expect(markdownPreview).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Markdown Safe fixture" }),
  ).toBeVisible();
  await expect(markdownPreview.locator("script")).toHaveCount(0);
  expect(await page.evaluate(() => "__slateMarkdownExecuted" in window)).toBe(
    false,
  );

  await page.getByRole("treeitem", { name: "index.html" }).press("Enter");
  await page.getByRole("button", { name: "Safeプレビュー" }).click();
  const htmlFrame = page.getByTitle("HTML Safeプレビュー");
  await expect(htmlFrame).toHaveAttribute("sandbox", "");
  const srcDoc = (await htmlFrame.getAttribute("srcdoc")) ?? "";
  expect(srcDoc).toContain("HTML Safe fixture");
  expect(srcDoc).not.toContain("<script");
  expect(srcDoc).toContain("/api/v1/content?path=web%2Fassets%2Fpixel.png");
  expect(srcDoc).toContain("/api/v1/content?path=web%2Fnext.html");
  expect(await page.evaluate(() => "__slateHtmlExecuted" in window)).toBe(
    false,
  );

  await page.getByRole("treeitem", { name: "image.png" }).press("Enter");
  await expect(
    page.getByRole("region", { name: "画像ビューアー" }),
  ).toBeVisible();
  await expect(page.getByRole("img", { name: "image.png" })).toHaveAttribute(
    "src",
    "/api/v1/content?path=image.png",
  );

  await page.getByRole("treeitem", { name: "guide.pdf" }).press("Enter");
  await expect(
    page.getByRole("region", { name: "PDFビューアー" }),
  ).toBeVisible();
  await expect(page.locator('object[title="guide.pdf PDF"]')).toHaveAttribute(
    "data",
    "/api/v1/content?path=guide.pdf",
  );
});
