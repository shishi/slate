import { expect, test } from "@playwright/test";

test("navigates the sandboxed HTML preview with a named-frame fragment", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("treeitem", { name: "index.html" }).press("Enter");

  const htmlFrame = page.getByTitle("HTML プレビュー");
  await expect(htmlFrame).toHaveAttribute("name", "slate-html-safe-preview");
  await expect(htmlFrame).toHaveAttribute("sandbox", "allow-same-origin");
  const repeatedLinks = page.getByRole("link", { name: "Repeated section" });
  await expect(repeatedLinks).toHaveCount(2);
  await expect(repeatedLinks.nth(0)).toHaveAttribute(
    "href",
    "about:srcdoc#repeated-section",
  );
  await expect(repeatedLinks.nth(1)).toHaveAttribute(
    "href",
    "about:srcdoc#repeated-section-2",
  );

  const tocLink = page.getByRole("link", { name: "末尾の章" });
  await expect(tocLink).toHaveAttribute(
    "href",
    "about:srcdoc#%E7%AB%A0%2F%E4%B8%80%3F%CE%B1",
  );
  await tocLink.click();

  const element = await htmlFrame.elementHandle();
  const frame = await element?.contentFrame();
  if (!frame) throw new Error("HTML プレビュー frame was not available");
  await expect
    .poll(() => frame.url())
    .toBe("about:srcdoc#%E7%AB%A0%2F%E4%B8%80%3F%CE%B1");
  await expect(tocLink).toHaveAttribute("aria-current", "location");
  await expect(
    frame.getByRole("heading", { name: "末尾の章" }),
  ).toBeInViewport();
  expect(await page.evaluate(() => "__slateHtmlExecuted" in window)).toBe(
    false,
  );
});

test("restores HTML プレビュー scrolling after switching tabs", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("treeitem", { name: "index.html" }).press("Enter");
  const htmlFrame = page.getByTitle("HTML プレビュー");
  const element = await htmlFrame.elementHandle();
  const frame = await element?.contentFrame();
  if (!frame) throw new Error("HTML プレビュー frame was not available");
  await expect(page.locator(".save-state-current")).toHaveText("同期済み");
  const savedViewportHeight = await frame.evaluate(() => window.innerHeight);
  await frame.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(page.getByRole("link", { name: "末尾の章" })).toHaveAttribute(
    "aria-current",
    "location",
  );
  const savedScrollTop = await frame.evaluate(() => window.scrollY);
  expect(savedScrollTop).toBeGreaterThan(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem("slate.workspace.v1") ?? "null",
          ).tabs.find((tab) => tab.path.endsWith("index.html"))
            ?.previewScrollTop ?? 0,
      ),
    )
    .toBe(savedScrollTop);

  await page.getByRole("treeitem", { name: "preview.md" }).press("Enter");
  await page.getByRole("tab", { name: "index.html" }).click();

  const restoredElement = await htmlFrame.elementHandle();
  const restoredFrame = await restoredElement?.contentFrame();
  if (!restoredFrame) throw new Error("restored HTML frame was not available");
  await expect(page.locator(".save-state-current")).toHaveText("同期済み");
  expect(await restoredFrame.evaluate(() => window.innerHeight)).toBe(
    savedViewportHeight,
  );
  await expect
    .poll(() => restoredFrame.evaluate(() => window.scrollY))
    .toBe(savedScrollTop);
});

test("synchronizes Markdown source and preview scrolling and opens preview source", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 720 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "preview.md" }).press("Enter");
  await page.getByRole("button", { name: "分割表示" }).click();

  const sync = page.getByRole("button", { name: "スクロール連動" });
  await expect(sync).toHaveAttribute("aria-pressed", "true");
  const source = page.locator(".cm-scroller");
  const preview = page.locator(".document-preview-pane");
  await source.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel"));
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect
    .poll(() => preview.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  await expect(
    page.getByRole("button", { name: "Markdown final section", exact: true }),
  ).toHaveAttribute("aria-current", "location");

  await preview.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    element.scrollTop = 0;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect
    .poll(() => source.evaluate((element) => element.scrollTop))
    .toBeLessThan(40);

  await sync.click();
  await expect(sync).toHaveAttribute("aria-pressed", "false");
  const previewBefore = await preview.evaluate((element) => element.scrollTop);
  await source.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect
    .poll(() => preview.evaluate((element) => element.scrollTop))
    .toBe(previewBefore);

  await page
    .getByRole("heading", { name: "Markdown final section" })
    .dblclick();
  await expect
    .poll(() => source.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(40);
  await page.reload();
  await expect(sync).toHaveAttribute("aria-pressed", "false");
});

test("restores independent Markdown source and preview positions without synchronizing them", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 720 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "preview.md" }).press("Enter");
  await page.getByRole("button", { name: "分割表示" }).click();
  const sync = page.getByRole("button", { name: "スクロール連動" });
  await sync.click();
  await expect(sync).toHaveAttribute("aria-pressed", "false");

  const source = page.locator(".cm-scroller");
  const preview = page.locator(".document-preview-pane");
  await source.evaluate((element) => {
    element.scrollTop = 1200;
    element.dispatchEvent(new Event("scroll"));
  });
  await preview.evaluate((element) => {
    element.scrollTop = 200;
    element.dispatchEvent(new Event("scroll"));
  });
  const saved = await page.evaluate(() => {
    const state = JSON.parse(
      localStorage.getItem("slate.workspace.v1") ?? "null",
    );
    return state.tabs.find((tab) => tab.path === "preview.md");
  });
  expect(saved).toMatchObject({
    sourceScrollTop: 1200,
    previewScrollTop: 200,
  });

  await sync.click();
  await page.getByRole("treeitem", { name: "note.md" }).press("Enter");
  await expect(page.getByRole("tab", { name: "note.md" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.getByRole("tab", { name: "preview.md" }).click();
  await expect
    .poll(() =>
      source.evaluate((element) => element.scrollHeight - element.clientHeight),
    )
    .toBeGreaterThanOrEqual(1200);
  await expect
    .poll(() => source.evaluate((element) => element.scrollTop))
    .toBe(1200);
  await expect
    .poll(() => preview.evaluate((element) => element.scrollTop))
    .toBe(200);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const state = JSON.parse(
          localStorage.getItem("slate.workspace.v1") ?? "null",
        );
        const tab = state.tabs.find(
          (candidate) => candidate.path === "preview.md",
        );
        return [tab?.sourceScrollTop, tab?.previewScrollTop];
      }),
    )
    .toEqual([1200, 200]);
});

test("navigates Markdown and switches the TOC pane at the 800px boundary", async ({
  page,
}) => {
  await page.setViewportSize({ width: 801, height: 720 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "preview.md" }).press("Enter");
  await page.getByRole("button", { name: "分割表示", exact: true }).click();

  const toc = page.getByRole("navigation", { name: "文書の目次" });
  const mobileTrigger = page.getByRole("button", { name: "右ペインを開く" });
  await expect(toc).toBeVisible();
  await expect(mobileTrigger).toBeHidden();

  const finalHeading = page.getByRole("heading", {
    name: "Markdown final section",
  });
  const finalTocEntry = toc.getByRole("button", {
    name: "Markdown final section",
  });
  await finalTocEntry.click();
  await expect(
    page.getByRole("button", { name: "分割表示", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(finalTocEntry).toHaveAttribute("aria-current", "location");
  await expect(finalHeading).toBeInViewport();

  await page.setViewportSize({ width: 800, height: 720 });
  await expect(mobileTrigger).toBeVisible();
  await expect(mobileTrigger).toHaveAttribute("aria-expanded", "false");
  await expect(toc.locator("xpath=ancestor::aside")).not.toHaveClass(
    /drawer-open/,
  );
  await mobileTrigger.click();
  await expect(
    page.getByRole("button", { name: "右ペインを閉じる" }),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(toc.locator("xpath=ancestor::aside")).toHaveClass(/drawer-open/);
});
