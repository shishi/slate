import { rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

const batchPaths = [
  "batch-one.txt",
  "batch-two.txt",
  "web/batch-one.txt",
  "web/batch-two.txt",
].map((path) => resolve(process.cwd(), "data/e2e-vault", path));

test.beforeEach(async () => {
  await Promise.all([
    writeFile(batchPaths[0] as string, "batch one"),
    writeFile(batchPaths[1] as string, "batch two"),
  ]);
});

test.afterEach(async () => {
  await Promise.all(
    batchPaths.map((path) => rm(path, { force: true, recursive: true })),
  );
});

test("moves a file by dropping it on an Explorer directory", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.goto("/");

  const source = page.getByRole("treeitem", { name: "note.md" });
  const directory = page.getByRole("treeitem", { name: "web", exact: true });
  await source.dragTo(directory.locator(":scope > .tree-entry-label"));

  await expect(page.getByRole("treeitem", { name: "note.md" })).toBeVisible();
  await expect(
    directory.getByRole("treeitem", { name: "note.md" }),
  ).toBeVisible();
  await expect(
    page.getByRole("dialog", { name: "名前変更・移動" }),
  ).toHaveCount(0);
});

test("moves a multi-selection together by dragging one selected entry", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.goto("/");

  const first = page.getByRole("treeitem", {
    name: "batch-one.txt",
    exact: true,
  });
  const second = page.getByRole("treeitem", {
    name: "batch-two.txt",
    exact: true,
  });
  await first.click({ modifiers: ["Control"] });
  await second.click({ modifiers: ["Control"] });
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(second).toHaveAttribute("aria-selected", "true");

  const directory = page.getByRole("treeitem", { name: "web", exact: true });
  await second.dragTo(directory.locator(":scope > .tree-entry-label"));

  const dialog = page.getByRole("dialog", { name: "2項目を移動" });
  await expect(
    dialog.getByRole("textbox", { name: "移動先ディレクトリ" }),
  ).toHaveValue("web");
  await dialog.getByRole("button", { name: "2項目を移動" }).click();

  await expect(
    directory.getByRole("treeitem", { name: "batch-one.txt", exact: true }),
  ).toBeVisible();
  await expect(
    directory.getByRole("treeitem", { name: "batch-two.txt", exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: "移動を元に戻す" }).click();

  await expect(
    page.getByRole("treeitem", { name: "batch-one.txt", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("treeitem", { name: "batch-two.txt", exact: true }),
  ).toBeVisible();
  await expect(
    directory.getByRole("treeitem", { name: "batch-one.txt", exact: true }),
  ).toHaveCount(0);
  await expect(
    directory.getByRole("treeitem", { name: "batch-two.txt", exact: true }),
  ).toHaveCount(0);
});
