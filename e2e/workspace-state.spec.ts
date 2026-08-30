import { expect, type Page, test } from "@playwright/test";

async function dragSeparator(
  page: Page,
  name: string,
  deltaX: number,
): Promise<void> {
  const separator = page.getByRole("separator", { name });
  const bounds = await separator.boundingBox();
  if (!bounds) throw new Error(`${name} is not visible`);
  const startX = bounds.x + bounds.width / 2;
  const y = bounds.y + Math.min(80, bounds.height / 2);
  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move(startX + deltaX, y, { steps: 4 });
  await page.mouse.up();
}

test("persists tabs, pane widths, view mode, and mobile recency", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "note.md", exact: true }).click();
  await page.getByRole("treeitem", { name: "preview.md", exact: true }).click();
  await page.getByRole("button", { name: "note.md を固定" }).click();
  await page
    .getByRole("tab", { name: "preview.md" })
    .dragTo(page.getByRole("tab", { name: "note.md" }));
  await expect(
    page.getByRole("tablist", { name: "開いているファイル" }).getByRole("tab"),
  ).toHaveText(["preview.md", "note.md"]);
  await page
    .getByRole("tab", { name: "preview.md" })
    .dragTo(page.getByRole("tab", { name: "note.md" }));
  await expect(
    page.getByRole("tablist", { name: "開いているファイル" }).getByRole("tab"),
  ).toHaveText(["note.md", "preview.md"]);
  await page
    .getByRole("tab", { name: "preview.md" })
    .dragTo(page.getByRole("tab", { name: "note.md" }));
  await expect(
    page.getByRole("tablist", { name: "開いているファイル" }).getByRole("tab"),
  ).toHaveText(["preview.md", "note.md"]);

  await page.getByRole("button", { name: "分割" }).click();
  await dragSeparator(page, "Explorer幅を変更", 48);
  await dragSeparator(page, "編集・プレビュー幅を変更", 72);
  await page.getByRole("button", { name: "目次パネルを折りたたむ" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem("slate.workspace-layout.v1") ?? "null",
          ).explorerWidth,
      ),
    )
    .toBeGreaterThan(280);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem("slate.workspace-layout.v1") ?? "null",
          ).splitPercent,
      ),
    )
    .toBeGreaterThan(50);
  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("slate.workspace-layout.v1") ?? "null"),
  );
  expect(saved.explorerWidth).toBeGreaterThan(280);
  expect(saved.splitPercent).toBeGreaterThan(50);
  expect(saved).toMatchObject({
    markdownViewMode: "split",
    tocCollapsed: true,
  });

  await page.reload();
  await expect(page.getByRole("tab", { name: "preview.md" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("button", { name: "分割" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(
    page.getByRole("button", { name: "目次パネルを展開" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "note.md の固定を解除" }),
  ).toHaveAttribute("aria-pressed", "true");

  await page.setViewportSize({ width: 390, height: 844 });
  const recent = page.getByRole("combobox", { name: "最近開いたファイル" });
  await expect(recent).toBeVisible();
  await expect(recent.locator("option")).toHaveText(["preview.md", "note.md"]);
  await recent.selectOption({ label: "note.md" });
  await expect(page.locator(".editor-toolbar strong")).toHaveText(/note\.md$/);
  await expect(recent.locator("option:checked")).toHaveText("note.md");
  const modeGroup = page.getByRole("group", { name: "表示モード" });
  await modeGroup.getByRole("button", { name: "編集", exact: true }).click();
  await expect(
    modeGroup.getByRole("button", { name: "編集", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});
