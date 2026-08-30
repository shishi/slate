import { expect, test } from "@playwright/test";

test("opens root actions from the visible blank Explorer area", async ({
  page,
}) => {
  let viewportHeight = 1200;
  await page.setViewportSize({ width: 1280, height: viewportHeight });
  await page.goto("/");

  const panel = page.locator(".explorer-panel");
  const lastEntry = page.getByRole("treeitem").last();
  let panelBounds = await panel.boundingBox();
  let lastEntryBounds = await lastEntry.boundingBox();
  if (!panelBounds || !lastEntryBounds) {
    throw new Error("Explorer bounds are unavailable");
  }
  if (lastEntryBounds.y + lastEntryBounds.height >= viewportHeight - 48) {
    viewportHeight = Math.ceil(lastEntryBounds.y + lastEntryBounds.height + 96);
    await page.setViewportSize({ width: 1280, height: viewportHeight });
    panelBounds = await panel.boundingBox();
    lastEntryBounds = await lastEntry.boundingBox();
    if (!panelBounds || !lastEntryBounds) {
      throw new Error("Explorer bounds are unavailable after resize");
    }
  }
  const blankX = panelBounds.x + panelBounds.width / 2;
  const blankY =
    Math.min(panelBounds.y + panelBounds.height, viewportHeight) - 24;
  expect(blankY).toBeGreaterThan(lastEntryBounds.y + lastEntryBounds.height);
  const hitTest = await page.evaluate(
    ({ x, y }) => {
      const root = document.querySelector(".file-tree");
      const hit = document.elementFromPoint(x, y);
      return {
        hitClass: hit?.className ?? null,
        hitTag: hit?.tagName ?? null,
        rootBounds: root?.getBoundingClientRect().toJSON() ?? null,
        withinRoot: Boolean(root && hit && root.contains(hit)),
      };
    },
    { x: blankX, y: blankY },
  );
  expect(hitTest.withinRoot).toBe(true);

  await page.mouse.click(blankX, blankY, { button: "right" });

  const rootMenu = page.getByRole("menu", { name: "Explorer の操作" });
  await expect(rootMenu).toBeVisible();
  await expect(rootMenu.getByRole("menuitem")).toHaveCount(3);
});

test("closes the Explorer drawer after choosing a file on mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  await page.getByRole("button", { name: "Explorerを開く" }).click();
  const explorer = page.locator(".explorer-panel");
  await expect(explorer).toHaveClass(/drawer-open/);

  await page.getByRole("treeitem", { name: "preview.md" }).click();

  await expect(explorer).not.toHaveClass(/drawer-open/);
  await expect(page.locator(".editor-toolbar strong")).toHaveText("preview.md");
  await expect(page.locator(".document-source-pane")).toBeVisible();
});

test("switches editing, preview, and split layouts at every width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 801, height: 720 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "preview.md" }).press("Enter");

  const workspace = page.locator(".document-workspace");
  const sourcePane = workspace.locator(".document-source-pane");
  const previewPane = workspace.locator(".document-preview-pane");
  const modeGroup = page.getByRole("group", { name: "表示モード" });
  const editor = page.getByRole("textbox", { name: "ソースエディター" });

  await expect(editor).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Markdown Safeプレビュー" }),
  ).toBeHidden();
  await expect(modeGroup).toBeVisible();
  await expect(sourcePane).toBeVisible();
  await expect(previewPane).toBeHidden();

  await modeGroup.getByRole("button", { name: "分割" }).click();
  await expect(sourcePane).toBeVisible();
  await expect(previewPane).toBeVisible();
  expect(
    await workspace.evaluate((element) => {
      const source = element.querySelector<HTMLElement>(
        ".document-source-pane",
      );
      const preview = element.querySelector<HTMLElement>(
        ".document-preview-pane",
      );
      if (!source || !preview) {
        throw new Error("document workspace panes are missing");
      }

      const sourceStyle = getComputedStyle(source);
      const previewStyle = getComputedStyle(preview);
      return {
        display: getComputedStyle(element).display,
        previewMinInlineSize: previewStyle.minInlineSize,
        previewOverflow: previewStyle.overflow,
        sourceMinInlineSize: sourceStyle.minInlineSize,
        sourceOverflow: sourceStyle.overflow,
      };
    }),
  ).toEqual({
    display: "grid",
    previewMinInlineSize: "0px",
    previewOverflow: "auto",
    sourceMinInlineSize: "0px",
    sourceOverflow: "hidden",
  });

  const originalEditor = await editor.elementHandle();
  if (!originalEditor) {
    throw new Error("source editor is missing");
  }

  await modeGroup.getByRole("button", { name: "プレビュー" }).click();
  await expect(sourcePane).toBeHidden();
  await expect(previewPane).toBeVisible();
  const editorAfterSafe = await sourcePane
    .locator('[aria-label="ソースエディター"]')
    .elementHandle();
  expect(editorAfterSafe).not.toBeNull();
  expect(
    await originalEditor.evaluate(
      (element, currentEditor) => element === currentEditor,
      editorAfterSafe,
    ),
  ).toBe(true);

  await page.setViewportSize({ width: 800, height: 720 });
  await expect(modeGroup).toBeVisible();
  await expect(sourcePane).toBeHidden();
  await expect(previewPane).toBeVisible();

  await modeGroup.getByRole("button", { name: "編集" }).click();
  await expect(sourcePane).toBeVisible();
  await expect(previewPane).toBeHidden();
  const editorAfterSource = await editor.elementHandle();
  expect(editorAfterSource).not.toBeNull();
  expect(
    await originalEditor.evaluate(
      (element, currentEditor) => element === currentEditor,
      editorAfterSource,
    ),
  ).toBe(true);
});

test("uses Safe previews and semantic standalone media viewers", async ({
  page,
}) => {
  await page.goto("/");

  await page.getByRole("treeitem", { name: "preview.md" }).press("Enter");
  await page.getByRole("button", { name: "プレビュー" }).click();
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
  const htmlFrame = page.getByTitle("HTML Safeプレビュー");
  await expect(htmlFrame).toHaveAttribute("sandbox", "allow-same-origin");
  const srcDoc = (await htmlFrame.getAttribute("srcdoc")) ?? "";
  expect(srcDoc).toContain("HTML Safe fixture");
  expect(srcDoc).not.toContain("<script");
  expect(srcDoc).toContain("/api/v1/content?path=web%2Fassets%2Fpixel.png");
  expect(srcDoc).toContain("/api/v1/content?path=web%2Fnext.html");
  expect(await page.evaluate(() => "__slateHtmlExecuted" in window)).toBe(
    false,
  );

  await page
    .getByRole("treeitem", { name: "image.png", exact: true })
    .press("Enter");
  await expect(
    page.getByRole("region", { name: "画像ビューアー" }),
  ).toBeVisible();
  const standaloneImage = page.getByRole("img", { name: "image.png" });
  await expect(standaloneImage).toHaveAttribute(
    "src",
    "/api/v1/content?path=image.png",
  );
  await expect
    .poll(() =>
      standaloneImage.evaluate((image: HTMLImageElement) => ({
        height: image.naturalHeight,
        width: image.naturalWidth,
      })),
    )
    .toEqual({ height: 360, width: 640 });

  await page.getByRole("treeitem", { name: "guide.pdf" }).press("Enter");
  await expect(
    page.getByRole("region", { name: "PDFビューアー" }),
  ).toBeVisible();
  await expect(page.locator('object[title="guide.pdf PDF"]')).toHaveAttribute(
    "data",
    "/api/v1/content?path=guide.pdf",
  );
});
