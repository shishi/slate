import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { exerciseTouchTabClose, touchTabCloseCases } from "./touch-tab-close";

for (const scenario of touchTabCloseCases) {
  test(`mobile touch tab results: ${scenario.name}, pinned=${scenario.pinned}`, async ({
    page,
    hasTouch,
    browserName,
  }) => {
    test.skip(!hasTouch, "Requires touch input");
    // WebKit disconnects from the server and recovers five edited notes per case.
    if (browserName === "webkit") test.setTimeout(45_000);
    await exerciseTouchTabClose(
      page,
      scenario,
      async (text) => {
        await page.keyboard.press("ControlOrMeta+End");
        await page.keyboard.insertText(text);
      },
      undefined,
      browserName === "webkit",
    );
  });
}

test("closes tab groups and toggles locks through the desktop tab menu", async ({
  page,
}) => {
  const paths = [
    "tabs-a.html",
    "tabs-b.html",
    "tabs-c.html",
    "tabs-d.html",
    "tabs-e.html",
  ];
  for (const path of paths) {
    const created = await page.request.post("/api/v1/operations/create-file", {
      data: {
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "playwright",
        path,
        content: "initial",
      },
    });
    expect(created.ok()).toBe(true);
  }
  await page.goto("/");
  for (const path of paths) {
    await page.getByRole("treeitem", { name: path, exact: true }).click();
    await expect(
      page.getByRole("tab", { name: path, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  }
  const tabs = page
    .getByRole("tablist", { name: "開いているファイル" })
    .getByRole("tab");
  const pinned = page.getByRole("tab", { name: "tabs-b.html", exact: true });
  await pinned.focus();
  await pinned.press("Shift+F10");
  await page.getByRole("menuitem", { name: "固定", exact: true }).click();
  await expect(
    page.getByRole("img", { name: "固定中", exact: true }),
  ).toHaveText("");
  await page.getByRole("img", { name: "固定中", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "tabs-b.html を閉じる" }),
  ).toBeDisabled();
  await page
    .getByRole("tab", { name: "tabs-c.html", exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "右側のタブを閉じる" }).click();
  await expect(tabs).toHaveText(paths.slice(0, 3));
  for (const path of paths.slice(3)) {
    await page.getByRole("treeitem", { name: path, exact: true }).click();
    await expect(
      page.getByRole("tab", { name: path, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  }
  await page
    .getByRole("tab", { name: "tabs-c.html", exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "左側のタブを閉じる" }).click();
  await expect(tabs).toHaveText(paths.slice(1));
  await page
    .getByRole("tab", { name: "tabs-d.html", exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "他のタブを閉じる" }).click();
  await expect(tabs).toHaveText(["tabs-b.html", "tabs-d.html"]);
  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker?.controller)),
    )
    .toBe(true);
  await page.getByRole("button", { name: "編集", exact: true }).click();
  await page.context().setOffline(true);
  expect(await page.evaluate(() => navigator.onLine)).toBe(false);
  await page
    .getByRole("textbox", { name: "本文エディター" })
    .fill("draft survives closing");
  await expect(page.locator(".save-state-current")).toHaveText(
    "この端末に保存済み・未同期",
  );
  const readSavedDraft = async () =>
    (await (await page.request.get("/api/v1/files?path=tabs-d.html")).json())
      .content;
  expect(await readSavedDraft()).toBe("initial");
  expect(await readFile(resolve("data/e2e-vault/tabs-d.html"), "utf8")).toBe(
    "initial",
  );
  await page
    .getByRole("button", { name: "コマンドパレット", exact: true })
    .click();
  const palette = page.getByRole("dialog", {
    name: "コマンドパレット",
    exact: true,
  });
  await palette.getByRole("combobox").fill("すべてのタブを閉じる");
  await palette.getByRole("option", { name: /すべてのタブを閉じる/ }).click();
  await expect(tabs).toHaveText(["tabs-b.html"]);
  await page.reload();
  await expect(tabs).toHaveText(["tabs-b.html"]);
  await expect(
    page.getByRole("button", { name: "tabs-b.html を閉じる" }),
  ).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  const trigger = page.getByRole("button", { name: "タブの操作", exact: true });
  await trigger.click();
  await page.getByRole("menuitem", { name: "固定を解除", exact: true }).click();
  await trigger.click();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.getByRole("menuitem", { name: "すべてのタブを閉じる" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("slate.workspace.v1") ?? "{}").tabs,
      ),
    )
    .toEqual([]);
  await page.reload();
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toHaveCount(0);
  const recent = page.getByRole("combobox", {
    name: "開いているファイル",
    exact: true,
  });
  await recent.selectOption("tabs-d.html");
  await expect(
    recent.locator('optgroup[label="開いているファイル"] option'),
  ).toHaveText(["tabs-d.html"]);
  await expect(
    recent.locator(
      'optgroup[label="最近閉じたファイル"] option[value="tabs-d.html"]',
    ),
  ).toHaveCount(0);
  if (
    !(await page.getByRole("textbox", { name: "本文エディター" }).isVisible())
  )
    await page.getByRole("button", { name: "編集", exact: true }).click();
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toHaveText("draft survives closing");
  await page.reload();
  await expect(
    recent.locator('optgroup[label="開いているファイル"] option'),
  ).toHaveText(["tabs-d.html"]);
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toHaveText("draft survives closing");
  expect(await readSavedDraft()).toBe("initial");
  await page.context().setOffline(false);
  await expect.poll(readSavedDraft).toBe("draft survives closing");
  await expect
    .poll(() => readFile(resolve("data/e2e-vault/tabs-d.html"), "utf8"))
    .toBe("draft survives closing");
});

test("coordinates editing ownership and handoff between same-origin tabs", async ({
  page,
  context,
}) => {
  const path = "tab-ownership.html";
  const otherPath = "tab-independent.html";
  for (const name of [path, otherPath]) {
    const response = await page.request.post("/api/v1/operations/create-file", {
      data: {
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "playwright",
        path: name,
        content: "<p>initial</p>",
      },
    });
    expect(response.ok()).toBe(true);
  }
  await page.goto("/");
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  await page.getByRole("button", { name: "編集", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await expect(editor).toHaveAttribute("contenteditable", "true");
  let follower = await context.newPage();
  const independent = await context.newPage();
  try {
    await follower.goto("/");
    await expect(
      follower.getByRole("tab", { name: path, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await follower
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await follower.getByRole("button", { name: "編集", exact: true }).click();
    const followerEditor = follower.getByRole("textbox", {
      name: "本文エディター",
    });
    await expect(followerEditor).toHaveAttribute("contenteditable", "false");
    await editor.fill("<p>owner typing</p>");
    await expect(followerEditor).toContainText("owner typing");
    await independent.goto("/");
    await independent
      .getByRole("treeitem", { name: otherPath, exact: true })
      .press("Enter");
    await independent
      .getByRole("button", { name: "編集", exact: true })
      .click();
    await expect(
      independent.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveAttribute("contenteditable", "true");
    await page.getByRole("tab", { name: path, exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            JSON.parse(localStorage.getItem("slate.workspace.v1") ?? "{}")
              .activePath,
        ),
      )
      .toBe(path);
    await independent.waitForFunction(
      () => navigator.serviceWorker.controller !== null,
    );
    await context.setOffline(true);
    await independent.reload();
    await expect(
      independent.getByRole("tab", { name: otherPath, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      independent.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveText("<p>initial</p>");
    await expect(
      independent.getByRole("textbox", { name: "本文エディター" }),
    ).toHaveAttribute("contenteditable", "true");
    await expect(
      page.getByRole("tab", { name: path, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await context.setOffline(false);
    await independent.close();

    await editor.fill("<p>dirty handoff</p>");
    await follower.getByRole("button", { name: "このタブで編集" }).click();
    await expect(editor).toHaveAttribute("contenteditable", "false");
    await expect(followerEditor).toHaveAttribute("contenteditable", "true");
    await expect(followerEditor).toContainText("dirty handoff");
    const read = async () =>
      (await page.request.get(`/api/v1/files?path=${path}`)).json();
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>dirty handoff</p>");
    await followerEditor.fill("<p>new owner</p>");
    await expect(editor).toContainText("new owner");
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>new owner</p>");
    await follower.close();
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await expect(editor).toContainText("new owner");
    await editor.fill("<p>owner closed and resumed</p>");
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>owner closed and resumed</p>");
    follower = await context.newPage();
    await follower.goto("/");
    await follower
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await follower.getByRole("button", { name: "編集", exact: true }).click();
    const offlineFollowerEditor = follower.getByRole("textbox", {
      name: "本文エディター",
    });
    await expect(offlineFollowerEditor).toHaveAttribute(
      "contenteditable",
      "false",
    );
    for (const tab of [page, follower]) {
      await tab.waitForFunction(
        () => navigator.serviceWorker.controller !== null,
      );
    }
    await context.setOffline(true);
    await editor.fill("<p>offline handoff survives</p>");
    await expect(offlineFollowerEditor).toContainText(
      "offline handoff survives",
    );
    await follower.getByRole("button", { name: "このタブで編集" }).click();
    await expect(editor).toHaveAttribute("contenteditable", "false");
    await expect(offlineFollowerEditor).toHaveAttribute(
      "contenteditable",
      "true",
    );
    await expect(offlineFollowerEditor).toContainText(
      "offline handoff survives",
    );
    await context.setOffline(false);
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>offline handoff survives</p>");
    await offlineFollowerEditor.fill("<p>editing after reconnect</p>");
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>editing after reconnect</p>");
    await expect(editor).toContainText("editing after reconnect");
    await context.setOffline(true);
    await offlineFollowerEditor.fill("<p>offline owner closed</p>");
    await page.getByRole("button", { name: "このタブで編集" }).click();
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await expect(editor).toContainText("offline owner closed");
    await follower.close();
    await context.setOffline(false);
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>offline owner closed</p>");
    await editor.fill("<p>continued after closed owner</p>");
    await expect
      .poll(async () => (await read()).content)
      .toBe("<p>continued after closed owner</p>");
  } finally {
    await context.setOffline(false);
    if (!follower.isClosed()) await follower.close();
    if (!independent.isClosed()) await independent.close();
  }
});

async function dragSeparator(
  page: Page,
  name: string,
  deltaX: number,
): Promise<void> {
  const separator = page.getByRole("separator", { name });
  const bounds = await separator.boundingBox();
  if (!bounds) throw new Error(`${name} is not visible`);
  const startX = bounds.x + bounds.width / 2;
  const y = bounds.y + Math.min(80, bounds.height / 2);
  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move(startX + deltaX, y, { steps: 4 });
  await page.mouse.up();
}

test("persists tabs, pane widths, view mode, and recent file navigation", async ({
  page,
  context,
  browser,
}) => {
  await page.setViewportSize({ width: 1440, height: 400 });
  await page.goto("/");
  for (const path of ["note.md", "preview.md"]) {
    await page.getByRole("treeitem", { name: path, exact: true }).click();
    await expect(
      page.getByRole("tab", { name: path, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  }
  await page.getByRole("tab", { name: "note.md" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "固定", exact: true }).click();
  await expect(
    page.getByRole("img", { name: "固定中", exact: true }),
  ).toBeVisible();
  await page
    .locator(".workspace-tabs")
    .screenshot({ path: "/tmp/slate-pinned-tabs.png" });
  await page
    .getByRole("tab", { name: "preview.md" })
    .dragTo(page.getByRole("tab", { name: "note.md" }));
  await expect(
    page.getByRole("tablist", { name: "開いているファイル" }).getByRole("tab"),
  ).toHaveText(["preview.md", "note.md"]);
  await page
    .getByRole("tab", { name: "preview.md" })
    .dragTo(page.getByRole("tab", { name: "note.md" }));
  await expect(
    page.getByRole("tablist", { name: "開いているファイル" }).getByRole("tab"),
  ).toHaveText(["note.md", "preview.md"]);
  await page
    .getByRole("tab", { name: "preview.md" })
    .dragTo(page.getByRole("tab", { name: "note.md" }));
  await expect(
    page.getByRole("tablist", { name: "開いているファイル" }).getByRole("tab"),
  ).toHaveText(["preview.md", "note.md"]);

  await page.getByRole("button", { name: "分割表示" }).click();
  await page.locator(".file-tree").hover();
  await page.mouse.wheel(0, 3000);
  await expect(
    page.getByRole("separator", { name: "ファイル一覧幅を変更" }),
  ).toBeInViewport({ ratio: 1 });
  await expect(
    page.getByRole("button", { name: "ごみ箱を開く", exact: true }),
  ).toBeInViewport();
  await dragSeparator(page, "ファイル一覧幅を変更", 48);
  await dragSeparator(page, "編集・プレビュー幅を変更", 72);
  await page.getByRole("button", { name: "右ペインを折りたたむ" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem("slate.workspace-layout.v1") ?? "null",
          ).explorerWidth,
      ),
    )
    .toBeGreaterThan(280);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem("slate.workspace-layout.v1") ?? "null",
          ).splitPercent,
      ),
    )
    .toBeGreaterThan(50);
  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("slate.workspace-layout.v1") ?? "null"),
  );
  expect(saved.explorerWidth).toBeGreaterThan(280);
  expect(saved.splitPercent).toBeGreaterThan(50);
  expect(saved).toMatchObject({
    markdownViewMode: "split",
    tocCollapsed: true,
  });

  const shared = await (await page.request.get("/api/v1/settings")).json();
  const settingsWrites: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      request.url().endsWith("/api/v1/settings")
    )
      settingsWrites.push(request.url());
  });
  await page.getByRole("button", { name: "設定", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "設定" });
  await expect(settings.getByLabel("添付先フォルダー")).toBeEnabled();
  await context.setOffline(true);
  await settings.getByRole("checkbox", { name: "長い行を折り返す" }).check();
  await settings.getByRole("checkbox", { name: "行番号を表示" }).uncheck();
  await settings.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
  await expect(page.locator(".cm-lineNumbers")).toHaveCount(0);
  await context.setOffline(false);
  expect(settingsWrites).toEqual([]);
  expect(await (await page.request.get("/api/v1/settings")).json()).toEqual(
    shared,
  );

  const separate = await browser.newContext({
    baseURL: new URL(page.url()).origin,
  });
  try {
    const other = await separate.newPage();
    await other.goto("/");
    await other.getByRole("button", { name: "設定", exact: true }).click();
    const otherSettings = other.getByRole("dialog", { name: "設定" });
    await expect(
      otherSettings.getByRole("checkbox", { name: "長い行を折り返す" }),
    ).not.toBeChecked();
    await expect(
      otherSettings.getByRole("checkbox", { name: "行番号を表示" }),
    ).toBeChecked();
    await expect(otherSettings.getByLabel("添付先フォルダー")).toHaveValue(
      shared.assetDirectory,
    );
  } finally {
    await separate.close();
  }

  await page.reload();
  await expect(page.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
  await expect(page.locator(".cm-lineNumbers")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "preview.md" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("button", { name: "分割表示" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(
    page.getByRole("button", { name: "右ペインを展開" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "note.md を閉じる" }),
  ).toBeDisabled();
  await page.getByRole("tab", { name: "note.md" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "固定を解除", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "note.md を閉じる" }),
  ).toBeEnabled();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "note.md を閉じる" }),
  ).toBeEnabled();

  await page.setViewportSize({ width: 390, height: 844 });
  const recent = page.getByRole("combobox", { name: "開いているファイル" });
  await expect(recent).toBeVisible();
  await expect(recent.locator("option")).toHaveText(["preview.md", "note.md"]);
  await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
    "preview.md",
  );
  await recent.selectOption({ label: "note.md" });
  await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
    /note\.md$/,
  );
  await expect(recent.locator("option:checked")).toHaveText("note.md");
  const modeGroup = page.getByRole("group", { name: "表示モード" });
  await modeGroup.getByRole("button", { name: "編集", exact: true }).click();
  await expect(
    modeGroup.getByRole("button", { name: "編集", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
});
