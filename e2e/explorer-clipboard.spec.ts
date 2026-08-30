import { unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const fixturePaths = [
  "copy-me.txt",
  "cut-me.txt",
  "web/copy-me.txt",
  "web/cut-me.txt",
].map((path) => resolve(process.cwd(), "data/e2e-vault", path));

test.afterEach(async () => {
  await Promise.all(
    fixturePaths.map(async (path) => {
      try {
        await unlink(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }),
  );
});

test("uploads, copies, cuts, and pastes Explorer files", async ({ page }) => {
  await page.goto("/");

  const explorer = page.getByRole("region", { name: "Explorer" });
  await explorer.focus();
  await explorer.press("Shift+F10");
  const rootMenu = page.getByRole("menu", { name: "Explorer の操作" });
  const chooserPromise = page.waitForEvent("filechooser");
  await rootMenu
    .getByRole("menuitem", { name: "ファイルをアップロード" })
    .click();
  const chooser = await chooserPromise;
  await chooser.setFiles([
    {
      name: "copy-me.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("copy source"),
    },
    {
      name: "cut-me.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("cut source"),
    },
  ]);

  await expect(
    page.getByText("Vaultルートへ2件のファイルをアップロードしました。"),
  ).toBeVisible();
  const copySource = page.getByRole("treeitem", {
    name: "copy-me.txt",
    exact: true,
  });
  const cutSource = page.getByRole("treeitem", {
    name: "cut-me.txt",
    exact: true,
  });
  await expect(copySource).toBeVisible();
  await expect(cutSource).toBeVisible();

  await copySource.click({ button: "right" });
  await page
    .getByRole("menu", { name: "copy-me.txt の操作" })
    .getByRole("menuitem", { name: "コピー", exact: true })
    .click();
  const web = page.getByRole("treeitem", { name: "web", exact: true });
  await web.locator(":scope > .tree-entry-label").click({ button: "right" });
  await page
    .getByRole("menu", { name: "web の操作" })
    .getByRole("menuitem", { name: "貼り付け" })
    .click();
  await expect(
    web.getByRole("treeitem", { name: /copy-me\.txt/ }),
  ).toBeVisible();

  await cutSource.click({ button: "right" });
  await page
    .getByRole("menu", { name: "cut-me.txt の操作" })
    .getByRole("menuitem", { name: "切り取り" })
    .click();
  await expect(cutSource).toHaveAttribute("data-clipboard", "cut");
  await web.locator(":scope > .tree-entry-label").click({ button: "right" });
  await page
    .getByRole("menu", { name: "web の操作" })
    .getByRole("menuitem", { name: "貼り付け" })
    .click();
  await expect(
    web.getByRole("treeitem", { name: "cut-me.txt", exact: true }),
  ).toBeVisible();
  await expect(
    page.locator('[role="tree"] > [role="treeitem"][aria-label="cut-me.txt"]'),
  ).toHaveCount(0);
});
