import { expect, test } from "@playwright/test";

test("reloads offline, queues an edit, and synchronizes after reconnect", async ({
  context,
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("treeitem", { name: "note.md" })).toBeVisible();

  const explorerRoot = page.getByRole("region", { name: "Explorer" });
  await explorerRoot.focus();
  await explorerRoot.press("Shift+F10");
  await page
    .getByRole("menu", { name: "Explorer の操作" })
    .getByRole("menuitem", { name: "ファイルを作成" })
    .click();
  await page
    .getByRole("textbox", { name: "新しいファイルのパス" })
    .fill("offline.md");
  await page.getByRole("button", { name: "作成" }).click();
  await expect(
    page.getByRole("dialog", { name: "ファイルを作成" }),
  ).toBeHidden();
  await expect(
    page.getByRole("treeitem", { name: "offline.md" }),
  ).toBeVisible();
  await page.getByRole("treeitem", { name: "offline.md" }).press("Enter");
  await expect(
    page.getByRole("textbox", { name: "ソースエディター" }),
  ).toBeVisible();

  await expect
    .poll(
      () => page.evaluate(() => navigator.serviceWorker?.controller !== null),
      { timeout: 10_000 },
    )
    .toBe(true);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Slate" })).toBeVisible();
  await expect(
    page.getByRole("treeitem", { name: "offline.md" }),
  ).toBeVisible();
  await page.getByRole("treeitem", { name: "offline.md" }).press("Enter");
  await page
    .getByRole("textbox", { name: "ソースエディター" })
    .fill("offline literal edit");
  await expect(page.getByText("ローカル保留", { exact: true })).toBeVisible();

  await context.setOffline(false);
  await expect(page.getByText("同期済み", { exact: true })).toBeVisible({
    timeout: 15_000,
  });
});
