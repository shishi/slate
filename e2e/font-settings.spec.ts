import { rm, writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("bundled fonts and client font choices survive offline reload", async ({
  page,
  browser,
  context,
}) => {
  const path = "data/e2e-vault/font-settings.md";
  await writeFile(
    path,
    "# フォント\n\n本文 Abc 日本語\n\n`code 日本語`\n\n```\nconst 日本語 = 123;\n```\n",
  );
  try {
    await page.goto("/");
    await page
      .getByRole("treeitem", { name: "font-settings.md", exact: true })
      .click();
    await page.getByRole("button", { name: "分割表示", exact: true }).click();
    const code = page.locator(".safe-preview pre code");
    await expect(code).toHaveCSS("font-family", /NOTONOTO/);
    await expect(page.locator(".cm-content").first()).toHaveCSS(
      "font-family",
      /NOTONOTO/,
    );
    await expect(page.locator(".safe-preview p").first()).toHaveCSS(
      "font-family",
      /Noto Sans JP/,
    );
    const fonts = [
      "Noto Sans JP",
      "Noto Serif JP",
      "BIZ UDPGothic",
      "BIZ UDPMincho",
      "NOTONOTO",
      "UDEV Gothic NF",
    ];
    for (const family of fonts) {
      const loaded = await page.evaluate(async (family) => {
        const faces = await document.fonts.load(
          `16px "${family}"`,
          "Abc 日本語",
        );
        return faces.map((face) => face.status);
      }, family);
      expect(loaded.length, family).toBeGreaterThan(0);
      expect(
        loaded.every((status) => status === "loaded"),
        family,
      ).toBe(true);
    }
    await page.keyboard.press("Alt+Shift+KeyP");
    const palette = page.getByRole("dialog", { name: "コマンドパレット" });
    await palette.getByRole("combobox").fill("フォント");
    await palette.getByRole("combobox").press("Enter");
    const settings = page.getByRole("dialog", { name: "設定", exact: true });
    await settings
      .getByRole("combobox", { name: "画面のフォント", exact: true })
      .selectOption("BIZ UDPGothic");
    await settings
      .getByRole("combobox", { name: "本文のフォント", exact: true })
      .selectOption("Noto Serif JP");
    await settings
      .getByRole("combobox", { name: "コードのフォント", exact: true })
      .selectOption("UDEV Gothic NF");
    await settings.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(code).toHaveCSS("font-family", /"UDEV Gothic NF"/);
    await expect(page.locator(".safe-preview p").first()).toHaveCSS(
      "font-family",
      /"Noto Serif JP"/,
    );
    await expect(page.locator(".cm-content").first()).toHaveCSS(
      "font-family",
      /"UDEV Gothic NF"/,
    );
    await expect(page.locator(".app-shell")).toHaveCSS(
      "font-family",
      /"BIZ UDPGothic"/,
    );
    await page
      .getByRole("treeitem", { name: "font-settings.md", exact: true })
      .click({ button: "right" });
    await expect(
      page.getByRole("menu", { name: "font-settings.md の操作", exact: true }),
    ).toHaveCSS("font-family", /"BIZ UDPGothic"/);
    await page.keyboard.press("Escape");
    const other = await browser.newContext();
    try {
      const second = await other.newPage();
      await second.goto("http://127.0.0.1:8787");
      await second.getByRole("button", { name: "設定", exact: true }).click();
      await expect(
        second.getByRole("combobox", { name: "コードのフォント", exact: true }),
      ).toHaveValue("");
    } finally {
      await other.close();
    }
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((resolve) =>
          navigator.serviceWorker.addEventListener(
            "controllerchange",
            () => resolve(),
            { once: true },
          ),
        );
      }
    });
    await context.setOffline(true);
    await page.reload();
    await expect(page.locator(".cm-content").first()).toHaveCSS(
      "font-family",
      /"UDEV Gothic NF"/,
    );
    const offlineFaces = await page.evaluate(async () =>
      (await document.fonts.load('16px "UDEV Gothic NF"', "日本語")).map(
        (face) => face.status,
      ),
    );
    expect(offlineFaces).toEqual(["loaded"]);
    await page.getByRole("button", { name: "設定", exact: true }).click();
    await expect(
      settings.getByRole("combobox", { name: "本文のフォント", exact: true }),
    ).toHaveValue("Noto Serif JP");
    await settings
      .getByRole("button", { name: "フォントを標準に戻す" })
      .click();
    await expect(
      settings.getByRole("combobox", { name: "コードのフォント", exact: true }),
    ).toHaveValue("");
  } finally {
    await context.setOffline(false);
    await rm(path, { force: true });
  }
});

test("local font selection and manual names work without enumeration", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["local-fonts"]);
  await page.goto("/");
  await page.getByRole("button", { name: "設定", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "設定", exact: true });
  await settings
    .getByRole("button", { name: "ローカルフォントを読み込む" })
    .click();
  const localOption = settings
    .getByRole("combobox", { name: "画面のフォント", exact: true })
    .locator('optgroup[label="ローカルフォント"] option')
    .first();
  await expect(localOption).toBeAttached();
  const family = await localOption.getAttribute("value");
  if (!family) throw new Error("No local fonts available");
  await settings
    .getByRole("combobox", { name: "画面のフォント", exact: true })
    .selectOption(family);
  expect(
    await page
      .locator(".app-shell")
      .evaluate((el) => getComputedStyle(el).fontFamily),
  ).toContain(family);
  await page.reload();
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await expect(
    settings.getByRole("combobox", { name: "画面のフォント", exact: true }),
  ).toHaveValue(family);
  await page.addInitScript(() =>
    Object.defineProperty(window, "queryLocalFonts", { value: undefined }),
  );
  await page.reload();
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await expect(
    settings.getByRole("button", { name: "ローカルフォントを読み込む" }),
  ).toBeDisabled();
  await settings
    .getByRole("combobox", { name: "コードのフォント", exact: true })
    .selectOption("custom");
  await settings.getByLabel("コードのフォント名", { exact: true }).fill(family);
  await settings.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.reload();
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await expect(
    settings.getByRole("combobox", { name: "コードのフォント", exact: true }),
  ).toHaveValue(family);
});
