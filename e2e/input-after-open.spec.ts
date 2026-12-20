import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";

const editorOf = (page: Page) =>
  page.getByRole("textbox", { name: "本文エディター" });
const treeItem = (page: Page, path: string) =>
  page.getByRole("treeitem", { name: path, exact: true });

async function pointBelowText(page: Page): Promise<[number, number]> {
  const box = await page.locator(".cm-scroller").boundingBox();
  if (!box) throw new Error("The editor has no box");
  return [box.x + box.width / 2, box.y + box.height - 40];
}

test("keeps every key typed as soon as an opened document appears", async ({
  page,
}) => {
  const paths = Array.from({ length: 6 }, (_, i) => `open-and-type-${i}.md`);
  for (const path of paths)
    await writeFile(resolve("data/e2e-vault", path), `text of ${path}\n`);
  await page.goto("/");
  // Each note is on the device, as it is in daily use.
  for (const path of paths) {
    await treeItem(page, path).click();
    await expect(editorOf(page)).toContainText(`text of ${path}`);
    await expect(editorOf(page)).toBeEditable();
  }

  const below = await pointBelowText(page);
  for (const path of paths) {
    await treeItem(page, path).click();
    await page.waitForFunction(
      (text) =>
        document.querySelector(".cm-content")?.textContent?.includes(text),
      `text of ${path}`,
      { polling: "raf" },
    );
    await page.mouse.click(...below);
    await page.keyboard.type("typed at once");
    await expect(editorOf(page)).toContainText("typed at once");
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", path), "utf8"))
      .toContain("typed at once");
  }
});

test.describe("while the next document is loading", () => {
  test.use({ serviceWorkers: "block" });

  test("moves a click in the editor to the document that replaces it", async ({
    page,
  }) => {
    await writeFile(resolve("data/e2e-vault", "shown.md"), "shown text\n");
    await writeFile(resolve("data/e2e-vault", "slow.md"), "slow text\n");
    const held = Promise.withResolvers<void>();
    await page.route(
      (url) =>
        url.pathname === "/api/v1/files" &&
        url.searchParams.get("path") === "slow.md",
      async (route) => {
        await held.promise;
        await route.continue().catch(() => undefined);
      },
    );
    await page.goto("/");
    await treeItem(page, "shown.md").click();
    await expect(editorOf(page)).toBeEditable();

    await treeItem(page, "slow.md").click();
    await expect(page.getByText("ファイルを読み込み中")).toBeVisible();
    await page.mouse.click(...(await pointBelowText(page)));
    await expect(editorOf(page)).toBeFocused();
    held.resolve();

    await expect(editorOf(page)).toContainText("slow text");
    await expect(editorOf(page)).toBeFocused();
    await page.keyboard.type("typed after it appeared");
    await expect(editorOf(page)).toContainText("typed after it appeared");
    await expect
      .poll(() => readFile(resolve("data/e2e-vault", "slow.md"), "utf8"))
      .toMatch(/slow text\n+typed after it appeared/);
    expect(
      await readFile(resolve("data/e2e-vault", "shown.md"), "utf8"),
    ).not.toContain("typed");
  });
});
