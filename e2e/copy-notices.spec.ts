import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";

const root = join(resolve(process.cwd(), "data/e2e-vault"), "copy-notices");
const held = "複製を端末に保持しました。再接続後に同期します。";
const refused =
  "複製先に同名の項目があるため、複製を保留しています。保存したローカル版を保持しています。複製後に編集していなければ保留を取り消せます。";

test.beforeEach(async () => {
  await mkdir(join(root, "to"), { recursive: true });
  await writeFile(join(root, "one.txt"), "one");
  await writeFile(join(root, "two.txt"), "two");
});

test.afterEach(() => rm(root, { recursive: true, force: true }));

const entry = (page: Page, name: string) =>
  page.getByRole("treeitem", { name, exact: true });

async function openVault(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await entry(page, "copy-notices").click();
  await expect(entry(page, "one.txt")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Vault 全体を同期", exact: true }),
  ).toBeVisible();
}

async function openMenuItem(
  page: Page,
  name: string,
  item: string,
): Promise<void> {
  await entry(page, name)
    .locator(":scope > .tree-entry-label")
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

/**
 * Stops the copy on its way to the server until it is released.
 * Chromium can miss requests if this starts after the page has loaded.
 */
async function holdCopy(
  page: Page,
): Promise<{ sent: Promise<void>; release: () => void }> {
  const sent = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await page.route(
    /\/api\/v1\/operations\/duplicate(-batch)?$/,
    async (route) => {
      sent.resolve();
      await held.promise;
      await route.continue();
    },
  );
  return { sent: sent.promise, release: held.resolve };
}

async function expectNotice(page: Page, text: string): Promise<void> {
  // A later message would replace this one as soon as the action returns.
  await page.waitForTimeout(700);
  await expect(page.getByText(text, { exact: true })).toHaveCount(1);
}

async function undo(page: Page): Promise<void> {
  const button = page.getByRole("button", {
    name: "ファイル操作を元に戻す",
    exact: true,
  });
  if (!(await button.isVisible()))
    await page.locator(".operation-notice summary").click();
  await button.click();
}

const copies: Record<
  string,
  { start: (page: Page) => Promise<void>; destination: string; done: string }
> = {
  "pasting a file": {
    start: async (page) => {
      await openMenuItem(page, "one.txt", "コピー");
      await openMenuItem(page, "to", "貼り付け");
    },
    destination: "to/one.txt",
    done: "copy-notices/one.txt を copy-notices/to へコピーしました。",
  },
  "pasting several files": {
    start: async (page) => {
      await entry(page, "one.txt").click();
      await entry(page, "two.txt").click({ modifiers: ["Control"] });
      await entry(page, "two.txt").click({ button: "right" });
      await page
        .getByRole("menuitem", { name: "選択項目をコピー", exact: true })
        .click();
      await openMenuItem(page, "to", "貼り付け");
    },
    destination: "to/one.txt",
    done: "copy-notices/one.txt、copy-notices/two.txt を copy-notices/to へコピーしました。",
  },
  "duplicating a file": {
    start: async (page) => {
      await openMenuItem(page, "one.txt", "複製");
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("textbox").fill("copy-notices/copied.txt");
      await dialog.getByRole("button", { name: "複製", exact: true }).click();
    },
    destination: "copied.txt",
    done: "1項目を複製しました。",
  },
};

for (const [kind, { start, destination, done }] of Object.entries(copies)) {
  test(`reports ${kind}`, async ({ page }) => {
    await openVault(page);
    await start(page);
    await expectNotice(page, done);
    expect(await readFile(join(root, destination), "utf8")).toBe("one");
    await undo(page);
    await expect
      .poll(() =>
        access(join(root, destination)).then(
          () => true,
          () => false,
        ),
      )
      .toBe(false);
  });

  for (const slow of [false, true])
    test(`explains why ${kind} was refused, slow=${slow}`, async ({ page }) => {
      const { sent, release } = await holdCopy(page);
      await openVault(page);
      await start(page);
      await sent;
      await writeFile(join(root, destination), "outside");
      if (slow)
        await expect(page.getByText(held, { exact: true })).toBeVisible();
      release();
      await expectNotice(page, refused);
      expect(await readFile(join(root, destination), "utf8")).toBe("outside");
      await undo(page);
      await expect(
        page.getByText("ファイル操作を元に戻しました。", { exact: true }),
      ).toBeVisible();
      expect(await readFile(join(root, destination), "utf8")).toBe("outside");
      expect(await readFile(join(root, "one.txt"), "utf8")).toBe("one");
    });
}

test("reports a cut file pasted offline as held on the device", async ({
  page,
  context,
}) => {
  await openVault(page);
  await openMenuItem(page, "one.txt", "切り取り");
  await context.setOffline(true);
  try {
    await openMenuItem(page, "to", "貼り付け");
    await expectNotice(
      page,
      "移動を端末に保持しました。再接続後に同期します。",
    );
  } finally {
    await context.setOffline(false);
  }
  await expect
    .poll(() => readFile(join(root, "to/one.txt"), "utf8").catch(() => null))
    .toBe("one");
  await page.request.get("/api/v1/tree");
});
