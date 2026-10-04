import { expect, test } from "@playwright/test";

test("quick-opens files and runs fixed workspace commands", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("tree", { name: "ファイル" })).toBeVisible();
  await page.getByRole("treeitem", { name: "note.md", exact: true }).focus();
  await page.keyboard.press("Control+KeyO");
  const quickOpen = page.getByRole("dialog", { name: "クイックオープン" });
  await expect(quickOpen).toBeVisible();
  await quickOpen.getByRole("combobox").fill("math mermaid");
  await quickOpen.getByRole("combobox").press("Enter");
  await expect(page.locator(".editor-toolbar strong")).toHaveText(
    "math-mermaid.md",
  );

  await page.keyboard.press("Control+KeyE");
  await expect(
    page.getByRole("button", { name: "プレビュー", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".katex")).toHaveCount(2);

  await page.keyboard.press("Control+KeyP");
  const palette = page.getByRole("dialog", { name: "コマンドパレット" });
  await palette.getByRole("combobox").fill("分割表示");
  await palette.getByRole("combobox").press("Enter");
  await expect(page.locator(".document-workspace")).toHaveAttribute(
    "data-view-mode",
    "split",
  );

  const editor = page.getByRole("textbox", { name: "ソースエディター" });
  await editor.click();
  await editor.press("Control+End");
  await editor.press("Control+Shift+KeyT");
  const tableDialog = page.getByRole("dialog", { name: "表を挿入" });
  await tableDialog.getByRole("spinbutton", { name: "本文行数" }).fill("2");
  await tableDialog.getByRole("spinbutton", { name: "列数" }).fill("3");
  await tableDialog.getByRole("button", { name: "挿入", exact: true }).click();
  await expect(editor).toContainText("列 3");
  await page.keyboard.press("Control+KeyP");
  await palette.getByRole("combobox").fill("右に列を追加");
  await palette.getByRole("combobox").press("Enter");
  await expect(editor).toContainText(
    /\|\s*列 1\s*\|\s*列\s*\|\s*列 2\s*\|\s*列 3\s*\|/,
  );

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileToolbar = page.getByRole("toolbar", { name: "モバイル編集" });
  await expect(mobileToolbar).toBeVisible();
  await expect(
    mobileToolbar.getByRole("button", { name: "クイックオープン" }),
  ).toBeVisible();
  await expect(
    mobileToolbar.getByRole("button", { name: "保存", exact: true }),
  ).toBeVisible();
  const modeGroup = page.getByRole("group", { name: "表示モード" });
  for (const name of ["編集", "プレビュー"]) {
    await expect(
      modeGroup.getByRole("button", { name, exact: true }),
    ).toBeVisible();
  }
  await expect(
    modeGroup.getByRole("button", { name: "分割", exact: true }),
  ).toHaveCount(0);

  await page.keyboard.press("Control+KeyN");
  const newNote = page.getByRole("dialog", { name: "ファイルを作成" });
  await expect(newNote).toBeVisible();
  await newNote.getByRole("button", { name: "キャンセル" }).click();

  await page.keyboard.press("Control+KeyW");
  await expect(page.getByRole("tab", { name: "math-mermaid.md" })).toHaveCount(
    0,
  );

  await mobileToolbar.getByRole("button", { name: "コマンド" }).click();
  await expect(
    page.getByRole("dialog", { name: "コマンドパレット" }),
  ).toBeVisible();
});
