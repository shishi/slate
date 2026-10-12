import { expect, test } from "@playwright/test";

test("pinned tabs and read-only Trash content", async ({
  page,
  browser,
  baseURL,
}) => {
  await page.goto("/");
  const path = "activity-trash.md";
  await page
    .locator(".app-header")
    .getByRole("button", { name: "新しいノートを作成", exact: true })
    .click();
  const create = page.getByRole("dialog", { name: "ファイルを作成" });
  await create.getByRole("textbox").fill(path.slice(0, -3));
  await create.getByRole("button", { name: "作成", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await editor.fill("# ごみ箱で読む本文");
  await editor.press("Control+s");
  await expect
    .poll(
      async () =>
        (
          await (
            await page.request.get("/api/v1/files", { params: { path } })
          ).json()
        ).content,
    )
    .toContain("# ごみ箱で読む本文");
  const created = await (
    await page.request.get("/api/v1/files", { params: { path } })
  ).json();
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    )
    .toBe(true);
  const pageCount = page.context().pages().length;
  await page
    .getByRole("button", { name: "アクティビティ", exact: true })
    .click();
  const activityDialog = page.getByRole("dialog", { name: "アクティビティ" });
  await expect(activityDialog).toBeVisible();
  expect(page.context().pages()).toHaveLength(pageCount);
  const activity = activityDialog.frameLocator('iframe[title="操作記録"]');
  const recordedSave = activity
    .getByRole("listitem")
    .filter({ hasText: path })
    .filter({ hasText: "save" })
    .first();
  await expect(recordedSave).toBeVisible();
  const recordId = await recordedSave.getAttribute("data-record-id");
  await activity
    .getByRole("combobox", { name: "実行元", exact: true })
    .selectOption("web");
  await activity
    .getByRole("combobox", { name: "操作種別", exact: true })
    .selectOption("save");
  await activity.getByRole("button", { name: "絞り込む", exact: true }).click();
  await expect(
    activity.getByRole("combobox", { name: "実行元", exact: true }),
  ).toHaveValue("web");
  await expect(
    activity.getByRole("combobox", { name: "操作種別", exact: true }),
  ).toHaveValue("save");
  await expect(
    activity.locator(`[data-record-id="${recordId}"]`),
  ).toContainText("保存");
  await expect(
    activity.getByRole("listitem").filter({ hasText: "ファイル作成" }),
  ).toHaveCount(0);
  await activity
    .getByRole("link", { name: "最新の記録を表示", exact: true })
    .click();
  await expect(
    activity.getByRole("combobox", { name: "操作種別", exact: true }),
  ).toHaveValue("save");
  await activity
    .getByRole("combobox", { name: "実行元", exact: true })
    .selectOption("mcp");
  await activity.getByRole("button", { name: "絞り込む", exact: true }).click();
  await expect(
    activity.getByText("条件に一致する記録はありません。", { exact: true }),
  ).toBeVisible();
  await activity.getByRole("link", { name: "解除", exact: true }).click();
  await expect(
    activity.getByRole("combobox", { name: "実行元", exact: true }),
  ).toHaveValue("");
  await expect(
    activity.getByRole("combobox", { name: "操作種別", exact: true }),
  ).toHaveValue("");
  await expect(
    activity.getByRole("listitem").filter({ hasText: "ファイル作成" }),
  ).not.toHaveCount(0);
  await recordedSave.getByText("記録の詳細", { exact: true }).click();
  await page.waitForTimeout(5500);
  await expect(recordedSave.locator("details")).toHaveAttribute("open", "");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    activityDialog.getByRole("button", { name: "閉じる", exact: true }),
  ).toBeInViewport();
  await expect(recordedSave.getByRole("heading")).toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 720 });
  const independent = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 390, height: 844 },
  });
  try {
    const otherDevice = await independent.newPage();
    const response = await otherDevice.goto(new URL("/activity", baseURL).href);
    expect(response?.headers()["cache-control"]).toBe("no-store");
    const sameRecord = otherDevice.locator(`[data-record-id="${recordId}"]`);
    await expect(sameRecord).toContainText(path);
    await expect(sameRecord).toContainText("save");
    await expect(sameRecord).toBeInViewport();
    expect(await response?.text()).toContain(path);
  } finally {
    await independent.close();
    await activityDialog
      .getByRole("button", { name: "閉じる", exact: true })
      .click();
    await expect(activityDialog).toBeHidden();
  }
  await page.getByRole("treeitem", { name: path, exact: true }).click();
  await page
    .getByRole("tab", { name: path, exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "固定", exact: true }).click();
  await expect(
    page.getByRole("button", { name: `${path} を閉じる`, exact: true }),
  ).toBeDisabled();
  await page
    .getByRole("tab", { name: path, exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "固定を解除", exact: true }).click();
  await expect(
    page.getByRole("button", { name: `${path} を閉じる`, exact: true }),
  ).toBeEnabled();
  await page.request.post("/api/v1/operations/trash", {
    data: {
      path,
      baseRevision: created.revision,
      actor: "user",
      client: "slate-web",
      operationId: crypto.randomUUID(),
    },
  });
  await page.reload();
  await page.getByRole("button", { name: "ごみ箱を開く", exact: true }).click();
  const trash = page.getByRole("region", { name: "ごみ箱", exact: true });
  await trash.getByRole("option").filter({ hasText: path }).click();
  const preview = page.getByRole("dialog", { name: "ごみ箱の内容" });
  await expect(preview).toContainText("# ごみ箱で読む本文");
  await expect(preview.getByRole("textbox")).toHaveCount(0);
  await expect
    .poll(async () =>
      (await page.request.get("/api/v1/files", { params: { path } })).status(),
    )
    .toBe(404);
});

test("opens a child of a trashed folder on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const folder = "activity-trash-folder";
  expect(
    (
      await page.request.post("/api/v1/operations/create-directory", {
        data: {
          path: folder,
          actor: "e2e",
          client: "activity-test",
          operationId: crypto.randomUUID(),
        },
      })
    ).ok(),
  ).toBe(true);
  expect(
    (
      await page.request.post("/api/v1/operations/create-file", {
        data: {
          path: `${folder}/next.html`,
          content: "<h1>Relative destination</h1>",
          actor: "e2e",
          client: "activity-test",
          operationId: crypto.randomUUID(),
        },
      })
    ).ok(),
  ).toBe(true);
  const response = await page.request.post("/api/v1/operations/trash", {
    data: {
      path: folder,
      actor: "user",
      client: "slate-web",
      operationId: crypto.randomUUID(),
    },
  });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await page.getByRole("button", { name: "ファイル一覧を開く" }).click();
  await page.getByRole("button", { name: "ごみ箱を開く", exact: true }).click();
  const trash = page.getByRole("region", { name: "ごみ箱", exact: true });
  await trash.getByRole("option").filter({ hasText: folder }).click();
  const preview = page.getByRole("dialog", { name: "ごみ箱の内容" });
  await preview.getByRole("button", { name: "next.html", exact: true }).click();
  await expect(preview).toContainText("<h1>Relative destination</h1>");
  await expect(preview.getByRole("textbox")).toHaveCount(0);
  const bounds = await preview.boundingBox();
  if (!bounds) throw new Error("Trash preview is not visible");
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  await preview.screenshot({ path: "/tmp/slate-trash-mobile.png" });
});
