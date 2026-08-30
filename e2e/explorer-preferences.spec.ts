import { expect, test } from "@playwright/test";

test("persists Explorer visibility, sorting, and expansion preferences", async ({
  page,
}) => {
  await page.goto("/");

  const hidden = page.getByRole("checkbox", {
    name: "隠しファイルを表示",
  });
  const sort = page.getByRole("combobox", { name: "並べ替え" });
  const web = page.getByRole("treeitem", { name: "web", exact: true });
  await expect(page.getByRole("treeitem", { name: ".obsidian" })).toBeVisible();
  await expect(hidden).toBeChecked();
  await expect(web).toHaveAttribute("aria-expanded", "true");

  await hidden.uncheck();
  await sort.selectOption("type");
  await web.locator(":scope > .tree-entry-label").click();
  await expect(web).toHaveAttribute("aria-expanded", "false");
  await expect
    .poll(() =>
      page.evaluate(() =>
        localStorage.getItem("slate.explorer.preferences.v1"),
      ),
    )
    .toContain('"collapsedPaths":["web"]');
  await page.reload();

  await expect(hidden).not.toBeChecked();
  await expect(sort).toHaveValue("type");
  await expect(page.getByRole("treeitem", { name: ".obsidian" })).toHaveCount(
    0,
  );
  await expect(page.getByRole("treeitem", { name: "web" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});

test("copies Explorer references and downloads a file", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  const openActions = async (name: string) => {
    await page
      .getByRole("treeitem", { name, exact: true })
      .click({ button: "right" });
    return page.getByRole("menu", { name: `${name} の操作` });
  };

  await (await openActions("preview.md"))
    .getByRole("menuitem", { name: "パスをコピー" })
    .click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("preview.md");

  await (await openActions("preview.md"))
    .getByRole("menuitem", { name: "内部リンクをコピー" })
    .click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("[[preview]]");

  const download = page.waitForEvent("download");
  await (await openActions("image.png"))
    .getByRole("menuitem", { name: "ダウンロード" })
    .click();
  expect((await download).suggestedFilename()).toBe("image.png");
});

test.describe("touch Explorer", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("opens entry actions with a long press", async ({ page }) => {
    await page.goto("/");
    const file = page.getByRole("treeitem", {
      name: "image.png",
      exact: true,
    });
    const bounds = await file.boundingBox();
    if (!bounds) throw new Error("Explorer entry is not visible");
    const point = {
      clientX: bounds.x + bounds.width / 2,
      clientY: bounds.y + bounds.height / 2,
      pointerId: 1,
      pointerType: "touch",
    };

    await file.dispatchEvent("pointerdown", point);
    await page.waitForTimeout(600);
    await file.dispatchEvent("pointerup", point);

    await expect(
      page.getByRole("menu", { name: "image.png の操作" }),
    ).toBeVisible();
  });
});
