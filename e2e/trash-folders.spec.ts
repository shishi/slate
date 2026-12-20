import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { reportTiming } from "../shared/test-timing";

const vault = resolve(process.cwd(), "data/e2e-vault");
const root = join(vault, "trash-folders");
const excluded = [".DS_Store", "Thumbs.db", "a.md.swp", "b~"];
const trashed = "ごみ箱へ移動しました。";
const queued = /ごみ箱への移動を端末に保持しました/;
const trashedFolders = resolve(process.cwd(), "data/e2e-state/trash");

test.afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function createFolder(name: string, files: string[]): Promise<void> {
  await mkdir(join(root, name), { recursive: true });
  for (const file of files) await writeFile(join(root, name, file), file);
}

const names = (path: string) =>
  readdir(path).then(
    (entries) => entries.sort(),
    (error: NodeJS.ErrnoException) => error.code,
  );

const entry = (page: Page, name: string) =>
  page.getByRole("treeitem", { name, exact: true });

async function openVault(page: Page, folder: string): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await entry(page, "trash-folders").click();
  await expect(entry(page, folder)).toBeVisible();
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

async function moveToTrash(page: Page, name: string): Promise<void> {
  await openMenuItem(page, name, "ごみ箱へ移動");
  await page
    .getByRole("button", { name: "ごみ箱へ移動する", exact: true })
    .click();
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

/** The dialog closes after the last message of the operation was chosen. */
async function expectSettledNotice(page: Page, text: string): Promise<void> {
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText(text, { exact: true })).toHaveCount(1);
  await expect(page.getByText(queued)).toHaveCount(0);
}

for (const [kind, files] of [
  ["mixed", ["n.txt", ...excluded]],
  ["only", excluded],
] as const) {
  test(`trashes a folder with ${kind} excluded names and undoes it`, async ({
    page,
  }) => {
    const name = `online-${kind}`;
    await createFolder(name, [...files]);
    await openVault(page, name);

    const started = Date.now();
    await moveToTrash(page, name);
    await expectSettledNotice(page, trashed);
    reportTiming("trash folder", Date.now() - started, 2000);
    await expect(entry(page, name)).toHaveCount(0);
    expect(await names(join(root, name))).toBe("ENOENT");
    const stored = (await readdir(trashedFolders)).filter((id) =>
      id.endsWith(`-${name}`),
    );
    expect(stored).toHaveLength(1);
    expect(await names(join(trashedFolders, stored[0] as string))).toEqual(
      [...files].sort(),
    );

    await undo(page);
    await expect(entry(page, name)).toBeVisible();
    expect(await names(join(root, name))).toEqual([...files].sort());
  });

  test(`sends an offline Trash of a folder with ${kind} excluded names`, async ({
    page,
    context,
  }) => {
    const name = `offline-${kind}`;
    await createFolder(name, [...files]);
    await openVault(page, name);
    await context.setOffline(true);
    try {
      await moveToTrash(page, name);
      await expect(page.getByText(queued)).toBeVisible();
      expect(await names(join(root, name))).toEqual([...files].sort());
    } finally {
      await context.setOffline(false);
    }
    await expect.poll(() => names(join(root, name))).toBe("ENOENT");
    await expectSettledNotice(page, trashed);
    await page.reload();
    await expect(entry(page, "trash-folders")).toBeVisible();
    await expect(entry(page, name)).toHaveCount(0);
  });

  test(`sends an offline rename of a folder with ${kind} excluded names`, async ({
    page,
    context,
  }) => {
    const name = `rename-${kind}`;
    await createFolder(name, [...files]);
    await openVault(page, name);
    await context.setOffline(true);
    try {
      await openMenuItem(page, name, "名前変更・移動");
      const dialog = page.getByRole("dialog", { name: "名前変更・移動" });
      await dialog.getByRole("textbox").fill(`trash-folders/${name}-new`);
      await dialog.getByRole("button", { name: "移動", exact: true }).click();
      await expect(entry(page, `${name}-new`)).toBeVisible();
    } finally {
      await context.setOffline(false);
    }
    // The server lists the Vault again only after it has recorded the move.
    await expect
      .poll(async () => {
        const response = await page.request.get("/api/v1/tree");
        return response.ok() ? await response.text() : "";
      })
      .toContain(`"trash-folders/${name}-new"`);
    expect(await names(join(root, `${name}-new`))).toEqual([...files].sort());
    expect(await names(join(root, name))).toBe("ENOENT");
    await expect(page.getByText(/移動の競合/)).toHaveCount(0);
  });
}

test("reports a finished Trash of several files", async ({ page }) => {
  await createFolder("several", ["one.txt", "two.txt"]);
  await openVault(page, "several");
  await entry(page, "several").click();
  await entry(page, "one.txt").click();
  await entry(page, "two.txt").click({ modifiers: ["Control"] });
  await entry(page, "two.txt").click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "選択項目をごみ箱へ移動", exact: true })
    .click();
  await page
    .getByRole("button", { name: "2項目をごみ箱へ移動する", exact: true })
    .click();
  await expectSettledNotice(page, "2項目をごみ箱へ移動しました。");
  expect(await names(join(root, "several"))).toEqual([]);
  await undo(page);
  await expect(entry(page, "one.txt")).toBeVisible();
  expect(await readFile(join(root, "several/one.txt"), "utf8")).toBe("one.txt");
});

const stopped = (path: string, next: string) =>
  `${path} の確認した版とサーバーの状態が一致しないため、ごみ箱への移動を停止しました。${next}`;
const checkList =
  "最新の一覧を確認してから、もう一度ごみ箱へ移動してください。";
const chooseVersion =
  "競合しているファイルを開いて版を選んでから、もう一度ごみ箱へ移動してください。";

/**
 * Changes the folder while its first Trash is on the way to the server.
 * Chromium can miss requests if this starts after the page has loaded.
 */
async function changeDuringTrash(
  page: Page,
  change: () => Promise<void>,
): Promise<void> {
  await page.route(
    "**/api/v1/operations/trash",
    async (route) => {
      await change();
      await route.continue();
    },
    { times: 1 },
  );
}

for (const [kind, files, change, remaining] of [
  [
    "a file was added",
    ["a.txt", "b.txt"],
    (folder: string) => writeFile(join(folder, "c.txt"), "added"),
    ["a.txt", "b.txt", "c.txt"],
  ],
  [
    "a file was removed",
    ["a.txt", "b.txt"],
    (folder: string) => rm(join(folder, "a.txt")),
    ["b.txt"],
  ],
  [
    "its only file was removed",
    ["a.txt"],
    (folder: string) => rm(join(folder, "a.txt")),
    [],
  ],
  [
    "an empty folder received a file",
    [],
    (folder: string) => writeFile(join(folder, "c.txt"), "added"),
    ["c.txt"],
  ],
] as const)
  for (const offline of [false, true])
    test(`explains a Trash refused because ${kind}, offline=${offline}`, async ({
      page,
      context,
    }) => {
      const name = "refused";
      const folder = join(root, name);
      await createFolder(name, [...files]);
      if (!offline) await changeDuringTrash(page, () => change(folder));
      await openVault(page, name);
      if (offline) {
        await context.setOffline(true);
        try {
          await moveToTrash(page, name);
          await expect(page.getByText(queued)).toBeVisible();
          await change(folder);
        } finally {
          await context.setOffline(false);
        }
      } else await moveToTrash(page, name);
      await expectSettledNotice(
        page,
        stopped(`trash-folders/${name}`, checkList),
      );
      await expect(
        page.getByRole("button", { name: "ファイル操作を元に戻す" }),
      ).toHaveCount(0);
      await entry(page, name).click();
      for (const file of ["a.txt", "b.txt", "c.txt"])
        await expect(entry(page, file)).toHaveCount(
          (remaining as readonly string[]).includes(file) ? 1 : 0,
        );
      expect(await names(folder)).toEqual([...remaining]);

      await moveToTrash(page, name);
      await expectSettledNotice(page, trashed);
      expect(await names(folder)).toBe("ENOENT");
    });

test("keeps both versions of only the changed file when a Trash is refused", async ({
  page,
}) => {
  const name = "changed";
  const folder = join(root, name);
  await createFolder(name, ["a.txt", "b.txt"]);
  await changeDuringTrash(page, () =>
    writeFile(join(folder, "a.txt"), "outside"),
  );
  await openVault(page, name);
  await moveToTrash(page, name);
  await expectSettledNotice(
    page,
    stopped(`trash-folders/${name}`, chooseVersion),
  );
  await entry(page, name).click();
  const heading = page.getByRole("heading", {
    name: "保存競合の解消",
    exact: true,
  });
  await entry(page, "b.txt").click();
  await expect(page.getByRole("tab", { name: "b.txt" })).toBeVisible();
  await expect(heading).toHaveCount(0);
  await entry(page, "a.txt").click();
  await expect(heading).toBeVisible();
  await expect(page.locator(".conflict-resolution")).toContainText("outside");
  await page
    .getByRole("button", { name: "サーバー版を使用", exact: true })
    .click();
  await expect(heading).toHaveCount(0);

  await moveToTrash(page, name);
  await expectSettledNotice(page, trashed);
  expect(await names(folder)).toBe("ENOENT");
});
