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

const languageKey = "slate.language.v1";

test("opens /activity directly in the language chosen in Slate, not the browser's", async ({
  browser,
}) => {
  for (const [browserLocale, setting, other] of [
    ["ja-JP", "en", "ja"],
    ["en-GB", "ja", "en"],
  ] as const) {
    const context = await browser.newContext({ locale: browserLocale });
    try {
      const page = await context.newPage();
      await page.goto("/");
      await page.evaluate(
        ([key, value]) => localStorage.setItem(key, value),
        [languageKey, setting],
      );
      const title = { en: "Activity", ja: "アクティビティ" };
      await page.goto("/activity");
      await expect(page.locator("html")).toHaveAttribute("lang", setting);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(
        title[setting],
      );

      // A filter keeps the chosen language.
      await page.locator("select[name=source]").selectOption("web");
      await page.locator(".filters button").click();
      await expect(page).toHaveURL(/source=web/);
      await expect(page.locator("html")).toHaveAttribute("lang", setting);

      // A link that carries the other language still follows the setting.
      await page.goto(`/activity?lang=${other}&source=web`);
      await expect(page.locator("html")).toHaveAttribute("lang", setting);
      expect(new URL(page.url()).searchParams.get("source")).toBe("web");

      // Back to the browser's language.
      await page.goto("/");
      await page.evaluate((key) => localStorage.removeItem(key), languageKey);
      await page.goto(`/activity?lang=${setting}`);
      await expect(page.locator("html")).toHaveAttribute("lang", other);
      expect(new URL(page.url()).searchParams.has("lang")).toBe(false);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(
        title[other],
      );
    } finally {
      await context.close();
    }
  }
});

test("opens /activity in the language changed in Slate's settings", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByLabel("Language (表示言語)").selectOption("ja");
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await page.goto("/activity");
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await page.goto("/");
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await page.getByLabel("表示言語 (Language)").selectOption("browser");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.goto("/activity");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});
