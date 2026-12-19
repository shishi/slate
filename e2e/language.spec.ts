import { expect, test } from "@playwright/test";

test.use({ locale: "en-GB" });

test("follows the browser's language and switches in settings without losing offline edits", async ({
  page,
  context,
}) => {
  const path = `switch-${crypto.randomUUID()}.md`;
  await page.request.post("/api/v1/operations/create-file", {
    data: {
      path,
      content: "Saved text",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "language",
    },
  });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.getByRole("treeitem", { name: path }).click();
  const editor = page.getByRole("textbox", { name: "Text editor" });
  await expect(editor).toContainText("Saved text");
  await expect(editor).toBeEditable();

  await context.setOffline(true);
  await editor.press("Control+End");
  await page.keyboard.type(" edited offline");
  await expect(editor).toContainText("Saved text edited offline");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const language = page.getByLabel("Language (表示言語)");
  await expect(language).toHaveValue("browser");
  await language.selectOption("ja");
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toContainText("Saved text edited offline");
  await context.setOffline(false);
  await expect
    .poll(
      async () =>
        (
          await (
            await page.request.get("/api/v1/files", { params: { path } })
          ).json()
        ).content,
    )
    .toContain("Saved text edited offline");

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await page
    .getByRole("button", { name: "アクティビティ", exact: true })
    .click();
  await expect(
    page
      .frameLocator('iframe[title="操作記録"]')
      .getByRole("combobox", { name: "実行元", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  // The command finds the setting in either language.
  await page.keyboard.press("Alt+Shift+P");
  await page
    .getByRole("combobox", { name: "コマンドパレット" })
    .fill("language");
  await page.keyboard.press("Enter");
  const japaneseLabel = page.getByLabel("表示言語 (Language)");
  await expect(japaneseLabel).toBeFocused();
  await japaneseLabel.selectOption("browser");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await expect(
    page
      .frameLocator('iframe[title="Operation records"]')
      .getByRole("combobox", { name: "Source", exact: true }),
  ).toBeVisible();
});
