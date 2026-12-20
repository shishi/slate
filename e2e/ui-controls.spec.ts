import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { TextWriter, Uint8ArrayReader, ZipReader } from "@zip.js/zip.js";
import { reportTiming } from "../shared/test-timing";
import { expectRestoredEntry } from "./operation-refresh";
import { findWorkerUpdate, replaceServedFile } from "./served-file";

test("opens mobile sidebars only with interior header swipes and rotates the busy sync indicator", async ({
  page,
  browserName,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const content = `# Mobile swipe note\n\n${"A line of editable text\n".repeat(200)}`;
  const notePath = `mobile-swipe-${crypto.randomUUID()}.md`;
  await page.request.post("/api/v1/operations/create-file", {
    data: {
      path: notePath,
      content,
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "swipe",
    },
  });
  const originalContent = (
    await (
      await page.request.get("/api/v1/files", { params: { path: notePath } })
    ).json()
  ).content;
  const htmlPath = `mobile-panels-${crypto.randomUUID()}.html`;
  await page.request.post("/api/v1/operations/create-file", {
    data: {
      path: htmlPath,
      content: "<h1>Panel dismissal preview</h1>",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "swipe",
    },
  });
  const release = Promise.withResolvers<void>();
  await page.route("**/api/v1/files?*", async (route) => {
    await release.promise;
    await route.continue();
  });
  const touch =
    browserName === "chromium"
      ? await page.context().newCDPSession(page)
      : null;
  const swipe = async (
    startX: number,
    startY: number,
    endX: number,
    endY: number,
  ) => {
    if (touch) {
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: startX, y: startY }],
      });
      for (let step = 1; step <= 8; step++) {
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [
            {
              x: startX + ((endX - startX) * step) / 8,
              y: startY + ((endY - startY) * step) / 8,
            },
          ],
        });
        await page.waitForTimeout(20);
      }
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
    } else {
      await page.evaluate(
        ({ startX, startY, endX, endY }) => {
          const target = document.elementFromPoint(startX, startY);
          if (!target) throw new Error("Missing touch target");
          const dispatch = (type: string, x: number, y: number) => {
            const point = { identifier: 1, target, clientX: x, clientY: y };
            const event = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperties(event, {
              touches: { value: type === "touchend" ? [] : [point] },
              changedTouches: { value: [point] },
            });
            target.dispatchEvent(event);
          };
          dispatch("touchstart", startX, startY);
          dispatch("touchmove", endX, endY);
          dispatch("touchend", endX, endY);
        },
        { startX, startY, endX, endY },
      );
    }
  };
  try {
    await page.goto("/");
    const left = page.getByRole("button", {
      name: "ファイル一覧を開く",
      exact: true,
      includeHidden: true,
    });
    const right = page.locator(
      '.app-header button[aria-controls="right-pane-panel"]',
    );
    await swipe(2, 400, 4, 200);
    await expect(left).toHaveAttribute("aria-expanded", "false");
    await swipe(150, 100, 280, 100);
    await expect(left).toHaveAttribute("aria-expanded", "false");
    await swipe(2, 24, 120, 24);
    await expect(left).toHaveAttribute("aria-expanded", "false");
    await swipe(388, 24, 270, 24);
    await expect(right).toHaveAttribute("aria-expanded", "false");
    await swipe(150, 24, 270, 24);
    await expect(left).toHaveAttribute("aria-expanded", "true");
    const sync = page.locator('.sync-button[aria-busy="true"] svg');
    await expect(sync).toBeVisible();
    for (const reducedMotion of ["no-preference", "reduce"] as const) {
      await page.emulateMedia({ reducedMotion });
      const first = await sync.evaluate(
        (icon) => getComputedStyle(icon).transform,
      );
      await page.waitForTimeout(180);
      const second = await sync.evaluate(
        (icon) => getComputedStyle(icon).transform,
      );
      expect(
        second,
        `${reducedMotion}: busy indicator must visibly rotate`,
      ).not.toBe(first);
    }
    await page.locator(".explorer-panel .panel-heading h2").click();
    await expect(left).toHaveAttribute("aria-expanded", "true");
    await page.mouse.click(380, 400);
    await expect(left).toHaveAttribute("aria-expanded", "false");
    await swipe(240, 24, 120, 24);
    await expect(right).toHaveAttribute("aria-expanded", "true");
    await expect(left).toHaveAttribute("aria-expanded", "false");
    await page.locator(".status-panel .panel-heading h2").click();
    await expect(right).toHaveAttribute("aria-expanded", "true");
    await page.mouse.click(10, 400);
    await expect(right).toHaveAttribute("aria-expanded", "false");
    await swipe(388, 400, 386, 200);
    await expect(right).toHaveAttribute("aria-expanded", "false");
    release.resolve();
    await left.click();
    await page.getByRole("treeitem", { name: notePath, exact: true }).click();
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await expect(editor).toBeEditable();
    await swipe(388, 600, 386, 300);
    if (touch)
      await expect
        .poll(() =>
          page.locator(".cm-scroller").evaluate((element) => element.scrollTop),
        )
        .toBeGreaterThan(0);
    await expect(right).toHaveAttribute("aria-expanded", "false");
    await swipe(388, 300, 270, 305);
    await expect(right).toHaveAttribute("aria-expanded", "false");
    await swipe(240, 24, 120, 24);
    await expect(right).toHaveAttribute("aria-expanded", "true");
    await right.click();
    await swipe(2, 300, 120, 305);
    await expect(left).toHaveAttribute("aria-expanded", "false");
    await swipe(150, 24, 270, 24);
    await expect(left).toHaveAttribute("aria-expanded", "true");
    if (touch) {
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: 380, y: 400 }],
      });
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await expect(left).toHaveAttribute("aria-expanded", "false");
      await expect(editor).not.toBeFocused();
    } else {
      await left.click();
    }
    expect(
      (
        await (
          await page.request.get("/api/v1/files", {
            params: { path: notePath },
          })
        ).json()
      ).content,
    ).toBe(originalContent);
    await page.setViewportSize({ width: 320, height: 844 });
    await page
      .getByRole("button", { name: "新しいノートを作成", exact: true })
      .click();
    const createDialog = page.getByRole("dialog", {
      name: "ファイルを作成",
      exact: true,
    });
    await createDialog
      .getByRole("textbox")
      .fill(`swipe-notice-${crypto.randomUUID()}`);
    await createDialog
      .getByRole("button", { name: "作成", exact: true })
      .click();
    await expect(createDialog).toBeHidden();
    await left.click();
    await expect(left).toHaveAttribute("aria-expanded", "true");
    await page
      .getByRole("button", { name: "操作通知を閉じる", exact: true })
      .click();
    await expect(left).toHaveAttribute("aria-expanded", "true");
    const settings = page.locator('.app-header button[aria-label="設定"]');
    expect(
      await settings.evaluate((button) => button.getBoundingClientRect().right),
    ).toBeLessThanOrEqual(320);
    await settings.click();
    const settingsDialog = page.getByRole("dialog", {
      name: "設定",
      exact: true,
    });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog
      .getByRole("button", { name: "閉じる", exact: true })
      .click();
    await page.setViewportSize({ width: 390, height: 844 });
    await left.click();
    await page.getByRole("treeitem", { name: htmlPath, exact: true }).click();
    await page.getByRole("button", { name: "プレビュー", exact: true }).click();
    const frame = page.getByTitle("HTML プレビュー", { exact: true });
    await expect(frame).toBeVisible();
    const frameBounds = await frame.boundingBox();
    if (!frameBounds) throw new Error("Missing HTML preview bounds");
    await left.click();
    await expect(left).toHaveAttribute("aria-expanded", "true");
    await page.mouse.click(
      frameBounds.x + frameBounds.width - 2,
      frameBounds.y + 100,
    );
    await expect(left).toHaveAttribute("aria-expanded", "false");
    await right.click();
    await expect(right).toHaveAttribute("aria-expanded", "true");
    await page.mouse.click(frameBounds.x + 2, frameBounds.y + 100);
    await expect(right).toHaveAttribute("aria-expanded", "false");
    await page.setViewportSize({ width: 1000, height: 844 });
    await swipe(24, 200, 144, 200);
    await expect(left).toHaveAttribute("aria-expanded", "false");
  } finally {
    release.resolve();
    await touch?.detach();
  }
});

for (const mobile of [false, true]) {
  test(`creates and edits notes from welcome, ribbon, palette, and shortcut (${mobile ? "mobile" : "desktop"})`, async ({
    page,
    browserName,
  }) => {
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    const mod = browserName === "webkit" ? "Meta" : "Control";
    await page.goto("/");
    const workspaceBefore = await page
      .locator(".workspace-layout")
      .boundingBox();
    for (const entry of ["welcome", "ribbon", "palette", "shortcut"]) {
      const path = `操作確認-${mobile ? "mobile" : "desktop"}-${entry}-${crypto.randomUUID()}.md`;
      const scaleBefore = await page.evaluate(() => visualViewport?.scale);
      if (entry === "welcome" || entry === "ribbon") {
        await page
          .locator(entry === "welcome" ? ".empty-workspace" : ".app-header")
          .getByRole("button", { name: "新しいノートを作成" })
          .click();
      } else if (entry === "palette") {
        await page
          .getByRole("button", { name: "コマンドパレット", exact: true })
          .click();
        const palette = page.getByRole("dialog", { name: "コマンドパレット" });
        await palette.getByRole("combobox").fill("新しいノートを作成");
        await palette.getByRole("option").click();
      } else {
        await page.keyboard.press("Alt+Shift+KeyN");
      }
      const dialog = page.getByRole("dialog", { name: "ファイルを作成" });
      if (mobile) {
        const geometry = await dialog.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const input = element.querySelector("input");
          if (!input) throw new Error("Missing file name input");
          return {
            x: bounds.x,
            right: bounds.right,
            height: bounds.height,
            fontSize: Number.parseFloat(getComputedStyle(input).fontSize),
          };
        });
        expect.soft(geometry.x).toBeGreaterThanOrEqual(12);
        expect.soft(geometry.right).toBeLessThanOrEqual(378);
        expect.soft(geometry.height).toBeLessThanOrEqual(200);
        expect.soft(geometry.fontSize).toBeGreaterThanOrEqual(16);
        expect(await page.evaluate(() => visualViewport?.scale)).toBe(
          scaleBefore,
        );
      }
      await dialog
        .getByRole("textbox")
        .fill(
          entry === "welcome" || entry === "ribbon" ? path.slice(0, -3) : path,
        );
      if (entry === "welcome" || entry === "shortcut")
        await dialog.getByRole("textbox").press("Enter");
      else
        await dialog.getByRole("button", { name: "作成", exact: true }).click();
      await expect(dialog).toBeHidden();
      expect(await page.evaluate(() => visualViewport?.scale)).toBe(
        scaleBefore,
      );
      const notice = page.locator(".operation-notice");
      await expect(notice).toBeVisible();
      await expect(page.locator(".app-header .operation-notice")).toHaveCount(
        1,
      );
      await expect(
        page.getByRole("status", { name: "アプリ更新" }),
      ).toHaveCount(0);
      const workspaceAfter = await page
        .locator(".workspace-layout")
        .boundingBox();
      expect(workspaceAfter?.y).toBe(workspaceBefore?.y);
      expect(workspaceAfter?.height).toBe(workspaceBefore?.height);
      await notice.getByRole("button", { name: "操作通知を閉じる" }).click();
      await expect(
        notice.getByText(`取り消し対象: 作成 — ${path}`),
      ).toBeHidden();
      await notice.locator("summary").click();
      await expect(
        notice.getByText(`取り消し対象: 作成 — ${path}`),
      ).toBeVisible();
      await notice.getByRole("button", { name: "操作通知を閉じる" }).click();
      await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
        path,
      );
      const editor = page.getByRole("textbox", { name: "本文エディター" });
      await expect(editor).toBeEditable();
      await editor.press("Control+End");
      await page.keyboard.insertText(`\n# ${entry} から作成\n`);
      if (mobile)
        await page
          .locator(".editor-toolbar")
          .getByRole("button", { name: "保存", exact: true })
          .click();
      else await editor.press(`${mod}+s`);
      await expect
        .poll(
          async () =>
            (
              await (
                await page.request.get("/api/v1/files", { params: { path } })
              ).json()
            ).content,
        )
        .toContain(`# ${entry} から作成`);
      if (entry !== "shortcut")
        await page
          .getByRole("button", { name: "プレビュー", exact: true })
          .click();
    }
    await page.getByRole("button", { name: "編集", exact: true }).click();
    await page.reload();
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toContainText("# shortcut から作成");
  });
}

test("offers mobile Undo when a delayed note creation is confirmed", async ({
  page,
}, testInfo) => {
  const path = `late-create-${crypto.randomUUID()}.md`;
  const release = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<string>();
  await page.route("**/api/v1/operations/create-file", async (route) => {
    const response = await route.fetch();
    sent.resolve(route.request().postDataJSON().operationId);
    await release.promise;
    await route.fulfill({ response });
  });
  const activate = (button: ReturnType<typeof page.getByRole>) =>
    testInfo.project.use.hasTouch ? button.tap() : button.click();
  try {
    await page.goto("/");
    await activate(
      page
        .getByRole("button", { name: "新しいノートを作成", exact: true })
        .first(),
    );
    const dialog = page.getByRole("dialog", {
      name: "ファイルを作成",
      exact: true,
    });
    await dialog.getByRole("textbox").fill(path);
    await activate(dialog.getByRole("button", { name: "作成", exact: true }));
    const undo = page.getByRole("button", {
      name: "ファイル操作を元に戻す",
      exact: true,
    });
    const openDocument = page.locator(".editor-toolbar > .document-path");
    await expect(openDocument).toHaveText(path);
    await expect(undo).toHaveCount(0);
    const operationId = await sent.promise;
    release.resolve();
    const undone = page.waitForResponse((response) =>
      response.url().endsWith("/api/v1/operations/undo"),
    );
    await activate(undo);
    expect(await (await undone).json()).toMatchObject({
      undoneOperationId: operationId,
      originalPath: path,
    });
    await expect(openDocument.filter({ hasText: path })).toHaveCount(0);
    const trash = await (await page.request.get("/api/v1/trash")).json();
    expect(
      trash.items.filter(
        (item: { originalPath: string }) => item.originalPath === path,
      ),
    ).toHaveLength(1);
  } finally {
    release.resolve();
  }
});

test("shows create errors in the dialog, corrects a name, and cancels creation", async ({
  page,
}) => {
  await page.request.post("/api/v1/operations/create-file", {
    data: {
      path: "controls-existing.md",
      content: "",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "controls",
    },
  });
  await page.goto("/");
  await page
    .locator(".app-header")
    .getByRole("button", { name: "新しいノートを作成" })
    .click();
  const dialog = page.getByRole("dialog", { name: "ファイルを作成" });
  await dialog.getByRole("textbox").fill("CON");
  await dialog.getByRole("button", { name: "作成", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("使用できない文字");
  await dialog.getByRole("textbox").fill("controls-existing");
  await dialog.getByRole("button", { name: "作成", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
    "controls-existing-2.md",
  );
  await page
    .locator(".app-header")
    .getByRole("button", { name: "新しいノートを作成" })
    .click();
  await dialog.getByRole("textbox").fill("cancelled-create.md");
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  expect(
    (await page.request.get("/api/v1/files?path=cancelled-create.md")).status(),
  ).toBe(404);
});

test("persists device settings, shared limits, and storage controls", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "preview.md", exact: true })
    .press("Enter");
  await page.getByRole("button", { name: "設定", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "設定", exact: true });
  const checks = [
    "長い行を折り返す",
    "行番号を表示",
    "編集とプレビューのスクロールを連動",
  ];
  const values: boolean[] = [];
  for (const label of checks) {
    const control = settings.getByRole("checkbox", { name: label });
    values.push(!(await control.isChecked()));
    await control.click();
  }
  await settings.getByLabel("Markdownの表示モード").selectOption("source");
  await settings.getByLabel("HTMLの表示モード").selectOption("split");
  await settings.getByLabel("大容量テキストの警告閾値 (MiB)").fill("1");
  await settings.getByLabel("テキスト編集の上限 (MiB)").fill("2");
  await settings.getByLabel("名前変更・移動時にリンクを自動更新").uncheck();
  await settings.getByRole("button", { name: "保存", exact: true }).click();
  await expect(
    settings.getByText("設定を保存しました。", { exact: true }),
  ).toBeVisible();
  await settings.getByRole("button", { name: "表示を更新" }).click();
  await expect(
    settings.getByRole("button", { name: "表示を更新" }),
  ).toBeEnabled();
  const protection = settings.getByRole("button", {
    name: "保存の保護をリクエスト",
    exact: true,
  });
  if (await protection.count()) {
    await protection.click();
    await expect(
      settings.getByRole("status").filter({ hasText: /許可/ }),
    ).toBeVisible();
  }
  await settings.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.locator(".document-workspace")).toHaveAttribute(
    "data-view-mode",
    "source",
  );
  await page.reload();
  await page.getByRole("button", { name: "設定", exact: true }).click();
  for (const [index, label] of checks.entries())
    await expect(settings.getByRole("checkbox", { name: label })).toBeChecked({
      checked: values[index],
    });
  await expect(settings.getByLabel("Markdownの表示モード")).toHaveValue(
    "source",
  );
  await expect(settings.getByLabel("HTMLの表示モード")).toHaveValue("split");
  await expect(
    settings.getByLabel("名前変更・移動時にリンクを自動更新"),
  ).not.toBeChecked();
  await settings.getByLabel("名前変更・移動時にリンクを自動更新").check();
  await expect(
    settings.getByLabel("大容量テキストの警告閾値 (MiB)"),
  ).toHaveValue("1");
  await expect(settings.getByLabel("テキスト編集の上限 (MiB)")).toHaveValue(
    "2",
  );
  await settings.getByLabel("大容量テキストの警告閾値 (MiB)").fill("10");
  await settings.getByLabel("テキスト編集の上限 (MiB)").fill("50");
  await settings.getByRole("button", { name: "保存", exact: true }).click();
  await expect(
    settings.getByText("設定を保存しました。", { exact: true }),
  ).toBeVisible();
  await settings.press("Escape");
  await expect(settings).toBeHidden();
});

test("uses every image control and downloads original bytes", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "image.png", exact: true })
    .press("Enter");
  const viewer = page.getByRole("region", { name: "画像ビューアー" });
  const picture = viewer.getByRole("img");
  await expect
    .poll(() =>
      picture.evaluate((image: HTMLImageElement) => image.naturalWidth),
    )
    .toBe(640);
  await viewer.getByRole("button", { name: "実寸", exact: true }).click();
  await expect(picture).toHaveAttribute("data-sizing", "actual");
  await expect
    .poll(() =>
      picture.evaluate((image) => image.getBoundingClientRect().width),
    )
    .toBe(640);
  await viewer.getByRole("button", { name: "拡大", exact: true }).click();
  await expect
    .poll(() =>
      picture.evaluate((image) => image.getBoundingClientRect().width),
    )
    .toBe(800);
  await viewer.getByRole("button", { name: "縮小", exact: true }).click();
  await expect
    .poll(() =>
      picture.evaluate((image) => image.getBoundingClientRect().width),
    )
    .toBe(640);
  await viewer.getByRole("button", { name: "左回転" }).click();
  await expect
    .poll(() =>
      picture.evaluate((image) => image.getBoundingClientRect().width),
    )
    .toBe(360);
  await viewer.getByRole("button", { name: "右回転" }).click();
  await expect
    .poll(() =>
      picture.evaluate((image) => image.getBoundingClientRect().width),
    )
    .toBe(640);
  await viewer.getByRole("button", { name: "画面に合わせる" }).click();
  await expect(picture).toHaveAttribute("data-sizing", "fit");
  await viewer.getByRole("button", { name: "全画面" }).click();
  await expect
    .poll(() => page.evaluate(() => Boolean(document.fullscreenElement)))
    .toBe(true);
  await page.evaluate(() => document.exitFullscreen());
  const download = page.waitForEvent("download");
  await viewer.getByRole("link", { name: "ダウンロード", exact: true }).click();
  const downloaded = await download;
  expect(downloaded.suggestedFilename()).toBe("image.png");
  expect(await readFile((await downloaded.path()) ?? "")).toEqual(
    await readFile("data/e2e-vault/image.png"),
  );
});

test("applies every Markdown insertion menu item, formatting buttons, links, and attachment picker", async ({
  page,
}) => {
  await page.request.post("/api/v1/operations/create-file", {
    data: {
      path: "controls-edit.md",
      content: "",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "controls",
    },
  });
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "controls-edit.md", exact: true })
    .press("Enter");
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await expect(editor).toBeEditable();
  const frontmatter =
    (await editor.innerText()).match(/^---[\s\S]*?---/)?.[0] ?? "";
  for (const [command, expected] of [
    ["heading-1", "# sample"],
    ["heading-2", "## sample"],
    ["heading-3", "### sample"],
    ["heading-4", "#### sample"],
    ["heading-5", "##### sample"],
    ["heading-6", "###### sample"],
    ["blockquote", "> sample"],
    ["bullet-list", "- sample"],
    ["ordered-list", "1. sample"],
    ["task-list", "- [ ] sample"],
    ["strikethrough", "~~sample~~"],
    ["highlight", "==sample=="],
    ["inline-code", "`sample`"],
    ["inline-math", "$sample$"],
    ["callout", "> [!NOTE]"],
    ["footnote", "sample[^1]"],
    ["code-block", "```"],
    ["math-block", "$$"],
    ["mermaid", "```mermaid"],
  ]) {
    await test.step(command, async () => {
      await editor.fill(`${frontmatter}\n\nsample`);
      await editor.press("Control+End");
      await editor.press("Shift+Home");
      await page
        .getByRole("combobox", { name: "Markdown挿入", exact: true })
        .selectOption(command);
      await expect(editor).toContainText(expected);
    });
  }
  for (const [label, expected] of [
    ["太字", "**sample**"],
    ["斜体", "*sample*"],
  ]) {
    await editor.fill(`${frontmatter}\n\nsample`);
    await editor.press("Control+End");
    await editor.press("Shift+Home");
    await page.getByRole("button", { name: label, exact: true }).click();
    await expect(editor).toContainText(expected);
  }
  for (const [style, expected] of [
    ["wiki", "[[/preview.md|表示名]]"],
    ["markdown", "[表示名](preview.md)"],
  ]) {
    await editor.press("Control+End");
    await page
      .getByRole("button", { name: "リンクを挿入", exact: true })
      .click();
    const link = page.getByRole("dialog", {
      name: "リンクを挿入",
      exact: true,
    });
    await link.getByLabel("リンク形式").selectOption(style);
    await link.getByLabel("リンク先", { exact: true }).fill("preview.md");
    await link.getByLabel("リンク表示名").fill("表示名");
    await link.getByRole("button", { name: "挿入", exact: true }).click();
    await expect(editor).toContainText(expected);
  }
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "添付", exact: true }).click();
  await (await chooser).setFiles({
    name: "controls-attachment.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("controls attachment"),
  });
  await expect(editor).toContainText("controls-attachment.txt");
  await editor.press("Control+s");
  await expect(page.locator(".save-state-current")).toHaveText("同期済み");
  await page.reload();
  await expect(editor).toContainText("controls-attachment.txt");
});

test("runs every table menu operation on selected cells", async ({ page }) => {
  await page.request.post("/api/v1/operations/create-file", {
    data: {
      path: "controls-table.md",
      content: "",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "controls",
    },
  });
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "controls-table.md", exact: true })
    .press("Enter");
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  const menu = page.getByRole("combobox", { name: "表編集", exact: true });
  await menu.selectOption("insert-table");
  let dialog = page.getByRole("dialog", { name: "表を挿入" });
  await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect(dialog).toBeHidden();
  await menu.selectOption("insert-table");
  dialog = page.getByRole("dialog", { name: "表を挿入" });
  await dialog.getByLabel("本文行数").fill("3");
  await dialog.getByLabel("列数", { exact: true }).fill("3");
  await dialog.getByRole("button", { name: "挿入", exact: true }).click();
  await expect(editor).toContainText("列 3");
  const table =
    "| A | B | C |\n| --- | --- | --- |\n| a | b | c |\n| d | e | f |\n| g | h | i |";
  for (const command of [
    "format-table",
    "table-row-before",
    "table-row-after",
    "table-row-delete",
    "table-row-up",
    "table-row-down",
    "table-column-before",
    "table-column-after",
    "table-column-delete",
    "table-column-left",
    "table-column-right",
    "table-align-left",
    "table-align-center",
    "table-align-right",
  ]) {
    await test.step(command, async () => {
      await editor.fill(table);
      await editor.press("Control+End");
      await editor.press("ArrowUp");
      await editor.press("Home");
      for (let i = 0; i < 6; i++) await editor.press("ArrowRight");
      await menu.selectOption(command);
      const value = await editor.innerText();
      expect(value).not.toBe(table);
      const rows = value
        .trim()
        .split("\n")
        .filter((line) => line.startsWith("|"))
        .map((line) =>
          line
            .split("|")
            .slice(1, -1)
            .map((cell) => cell.trim()),
        );
      const expected = [
        ["A", "B", "C"],
        ["a", "b", "c"],
        ["d", "e", "f"],
        ["g", "h", "i"],
      ];
      if (command === "table-row-before") expected.splice(2, 0, ["", "", ""]);
      if (command === "table-row-after") expected.splice(3, 0, ["", "", ""]);
      if (command === "table-row-delete") expected.splice(2, 1);
      if (command === "table-row-up")
        [expected[1], expected[2]] = [expected[2], expected[1]];
      if (command === "table-row-down")
        [expected[2], expected[3]] = [expected[3], expected[2]];
      for (const [index, row] of expected.entries()) {
        if (command === "table-column-before")
          row.splice(1, 0, index === 0 ? "列" : "");
        if (command === "table-column-after")
          row.splice(2, 0, index === 0 ? "列" : "");
        if (command === "table-column-delete") row.splice(1, 1);
        if (command === "table-column-left")
          [row[0], row[1]] = [row[1], row[0]];
        if (command === "table-column-right")
          [row[1], row[2]] = [row[2], row[1]];
      }
      expect(rows.filter((_, index) => index !== 1)).toEqual(expected);
      if (command === "table-align-center") expect(value).toMatch(/:-+:/);
      if (command === "table-align-left") expect(value).toMatch(/:-+/);
      if (command === "table-align-right") expect(value).toMatch(/-+:/);
    });
  }
});

test("adds, renames, edits, and removes typed properties and list items", async ({
  page,
}) => {
  await page.request.post("/api/v1/operations/create-file", {
    data: {
      path: "controls-properties.md",
      content: "---\naudit_list: []\n---\n# Properties\n",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "controls",
    },
  });
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "controls-properties.md", exact: true })
    .press("Enter");
  await page.getByRole("tab", { name: "属性", exact: true }).click();
  const add = page.getByRole("region", { name: "属性を追加", exact: true });
  for (const [name, kind, value] of [
    ["audit_text", "text", "text value"],
    ["audit_number", "number", "42"],
    ["audit_bool", "boolean", "true"],
    ["audit_date", "date", "2026-10-08"],
    ["audit_datetime", "datetime", "2026-10-08T12:34:00.000Z"],
    ["audit_link", "link", "[[preview.md]]"],
  ]) {
    await add.getByLabel("新しい属性名").fill(name);
    await add.getByLabel("新しい属性の種類").selectOption(kind);
    if (kind === "boolean") await add.getByLabel("新しい属性の値").check();
    else await add.getByLabel("新しい属性の値").fill(value);
    await add.getByRole("button", { name: "属性を追加", exact: true }).click();
    await expect(
      page.getByRole("region", { name: `属性 ${name}`, exact: true }),
    ).toBeVisible();
  }
  const list = page.getByRole("region", {
    name: "属性 audit_list",
    exact: true,
  });
  await list.getByLabel("追加する項目の種類").selectOption("text");
  await list.getByLabel("追加する項目の値").fill("first item");
  await list.getByRole("button", { name: "項目を追加", exact: true }).click();
  await expect(list.getByLabel("項目 1", { exact: true })).toHaveValue(
    "first item",
  );
  await list.getByLabel("項目 1", { exact: true }).fill("edited item");
  await list.getByRole("button", { name: "項目 1を削除", exact: true }).click();
  await expect(list.getByLabel("項目 1", { exact: true })).toHaveCount(0);
  const text = page.getByRole("region", {
    name: "属性 audit_text",
    exact: true,
  });
  await text.getByLabel("属性名", { exact: true }).fill("audit_renamed");
  await text.getByRole("button", { name: "属性名を変更", exact: true }).click();
  const renamed = page.getByRole("region", {
    name: "属性 audit_renamed",
    exact: true,
  });
  await expect(renamed).toBeVisible();
  await renamed
    .getByRole("button", { name: "属性を削除", exact: true })
    .click();
  await expect(renamed).toHaveCount(0);
  await expect(page.locator(".save-state-current")).toHaveText("同期済み");
  await page.reload();
  await page.getByRole("tab", { name: "属性", exact: true }).click();
  await expect(
    page
      .getByRole("region", { name: "属性 audit_number", exact: true })
      .getByLabel("値", { exact: true }),
  ).toHaveValue("42");
  await expect(renamed).toHaveCount(0);
});

for (const directory of [false, true]) {
  test(`restores Trash to a different path, cancels deletion, and refreshes the list (${directory ? "folder" : "file"})`, async ({
    page,
    request,
  }) => {
    const sourcePath = directory
      ? "controls-trash-folder"
      : "controls-trash.md";
    const destinationPath = directory
      ? "controls-restored-folder"
      : "controls-restored.md";
    if (directory)
      expect(
        (
          await request.post("/api/v1/operations/create-directory", {
            data: {
              path: sourcePath,
              operationId: crypto.randomUUID(),
              actor: "e2e",
              client: "controls",
            },
          })
        ).ok(),
      ).toBe(true);
    const created = await request.post("/api/v1/operations/create-file", {
      data: {
        path: directory ? `${sourcePath}/note.md` : sourcePath,
        content: "# Keep this content",
        operationId: crypto.randomUUID(),
        actor: "e2e",
        client: "controls",
      },
    });
    expect(created.ok()).toBe(true);
    await page.goto("/");
    await page
      .getByRole("treeitem", { name: sourcePath, exact: true })
      .locator(":scope > .tree-entry-label")
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "ごみ箱へ移動", exact: true })
      .click();
    await page
      .getByRole("button", { name: "ごみ箱へ移動する", exact: true })
      .click();
    await page
      .getByRole("button", { name: "ごみ箱を開く", exact: true })
      .click();
    await page.getByRole("button", { name: "表示を更新", exact: true }).click();
    // Each Trash item also shows its deletion time.
    const trashItem = page
      .getByRole("option")
      .filter({ has: page.getByText(sourcePath, { exact: true }).first() });
    await trashItem.click();
    await page
      .getByRole("dialog", { name: "ごみ箱の内容" })
      .getByRole("button", { name: "閉じる", exact: true })
      .click();
    await page.getByRole("button", { name: "完全に削除", exact: true }).click();
    await page
      .getByRole("dialog", { name: "完全削除の確認" })
      .getByRole("button", { name: "キャンセル", exact: true })
      .click();
    await expect(trashItem).toBeVisible();
    await page
      .getByRole("button", { name: "別の場所へ復元", exact: true })
      .click();
    const restore = page.getByRole("dialog", {
      name: "別の場所へ復元",
      exact: true,
    });
    await restore.getByLabel("復元先", { exact: true }).fill(destinationPath);
    await restore
      .getByRole("button", { name: "この場所へ復元", exact: true })
      .click();
    await expectRestoredEntry(
      page,
      page.getByRole("treeitem", { name: destinationPath, exact: true }),
    );
    expect(
      (
        await (
          await request.get("/api/v1/files", {
            params: {
              path: directory ? `${destinationPath}/note.md` : destinationPath,
            },
          })
        ).json()
      ).content,
    ).toContain("# Keep this content");
    // Let the filesystem watcher observe the restored descendants before Undo.
    await page.waitForTimeout(800);
    await page.locator(".operation-notice summary").press("Escape");
    await page.locator(".operation-notice summary").click();
    await page
      .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
      .click();
    await expect(
      page.getByRole("treeitem", { name: destinationPath, exact: true }),
    ).toHaveCount(0);
  });
}

test("downloads a folder and file as one ZIP through the Explorer menu", async ({
  page,
  request,
}) => {
  for (const path of ["download-folder", "download-folder/empty"]) {
    expect(
      (
        await request.post("/api/v1/operations/create-directory", {
          data: {
            path,
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "controls",
          },
        })
      ).ok(),
    ).toBe(true);
  }
  for (const name of ["download-a.md", "download-folder/download-a.md"]) {
    expect(
      (
        await request.post("/api/v1/operations/create-file", {
          data: {
            path: name,
            content: name,
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "controls",
          },
        })
      ).ok(),
    ).toBe(true);
  }
  await page.goto("/");
  const downloads: import("@playwright/test").Download[] = [];
  page.on("download", (download) => downloads.push(download));
  await page
    .getByRole("button", { name: "複数選択を開始", exact: true })
    .click();
  const rootEntries = page
    .getByRole("tree", { name: "ファイル一覧", exact: true })
    .locator(':scope > [role="treeitem"]');
  for (const name of ["download-a.md（download-a.md）", "download-folder"]) {
    const entry = rootEntries.and(
      page.getByRole("treeitem", { name, exact: true }),
    );
    await entry.locator(":scope > .tree-entry-label").click();
    await expect(entry).toHaveAttribute("aria-selected", "true");
  }
  await rootEntries
    .and(
      page.getByRole("treeitem", {
        name: "download-a.md（download-a.md）",
        exact: true,
      }),
    )
    .click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "選択項目をダウンロード", exact: true })
    .click();
  await expect
    .poll(() => downloads.map((item) => item.suggestedFilename()).sort())
    .toEqual(["slate-selection.zip"]);
  const reader = new ZipReader(
    new Uint8ArrayReader(await readFile((await downloads[0]?.path()) ?? "")),
  );
  const files = await reader.getEntries();
  expect(files.map((file) => file.filename).sort()).toEqual([
    "download-a.md",
    "download-folder/",
    "download-folder/download-a.md",
    "download-folder/empty/",
  ]);
  expect(
    files.find((file) => file.filename === "download-folder/empty/")?.directory,
  ).toBe(true);
  for (const file of files) {
    if (!file.directory) {
      const original = await request.get("/api/v1/content", {
        params: { path: file.filename },
      });
      expect(original.ok()).toBe(true);
      expect(await file.getData(new TextWriter())).toBe(await original.text());
    }
  }
  await reader.close();
  await page
    .getByRole("button", { name: "複数選択を終了", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "複数選択を開始", exact: true }),
  ).toBeVisible();
});

test("plays, pauses, and downloads real audio and video", async ({
  page,
  request,
}) => {
  const rate = 8000;
  const audio = Buffer.alloc(44 + rate * 2 * 3);
  audio.write("RIFF", 0);
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(rate, 24);
  audio.writeUInt32LE(rate * 2, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(audio.length - 44, 40);
  for (let i = 0; i < rate * 3; i++)
    audio.writeInt16LE(
      Math.round(Math.sin((i * 440 * 2 * Math.PI) / rate) * 1000),
      44 + i * 2,
    );
  expect(
    (
      await request.post("/api/v1/operations/upload", {
        params: {
          path: "controls-audio.wav",
          operationId: crypto.randomUUID(),
          actor: "e2e",
          client: "controls",
          exactPath: true,
        },
        headers: { "Content-Type": "application/octet-stream" },
        data: audio,
      })
    ).ok(),
  ).toBe(true);
  await page.goto("/");
  const video = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 90;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas context is unavailable");
    const stream = canvas.captureStream(10);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
    const chunks: BlobPart[] = [];
    recorder.ondataavailable = (event) => chunks.push(event.data);
    const complete = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
    });
    recorder.start();
    for (let frame = 0; frame < 20; frame++) {
      context.fillStyle = frame % 2 ? "blue" : "red";
      context.fillRect(0, 0, 160, 90);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    recorder.stop();
    await complete;
    for (const track of stream.getTracks()) track.stop();
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
  });
  expect(
    (
      await request.post("/api/v1/operations/upload", {
        params: {
          path: "controls-video.webm",
          operationId: crypto.randomUUID(),
          actor: "e2e",
          client: "controls",
          exactPath: true,
        },
        headers: { "Content-Type": "application/octet-stream" },
        data: Buffer.from(video),
      })
    ).ok(),
  ).toBe(true);
  await page.reload();
  for (const [name, kind] of [
    ["controls-audio.wav", "audio"],
    ["controls-video.webm", "video"],
  ]) {
    await page.getByRole("treeitem", { name, exact: true }).press("Enter");
    const media = page.locator(kind);
    await expect
      .poll(() =>
        media.evaluate((element: HTMLMediaElement) => element.readyState),
      )
      .toBeGreaterThanOrEqual(2);
    await media.press("Space");
    await expect
      .poll(() =>
        media.evaluate((element: HTMLMediaElement) => element.currentTime),
      )
      .toBeGreaterThan(0);
    await media.press("Space");
    await expect
      .poll(() => media.evaluate((element: HTMLMediaElement) => element.paused))
      .toBe(true);
    const downloading = page.waitForEvent("download");
    await page
      .getByRole("region", {
        name: kind === "audio" ? "音声ビューアー" : "動画ビューアー",
      })
      .getByRole("link", { name: "ダウンロード", exact: true })
      .click();
    const downloaded = await downloading;
    expect(downloaded.suggestedFilename()).toBe(name);
    expect(await readFile((await downloaded.path()) ?? "")).toEqual(
      kind === "audio" ? audio : Buffer.from(video),
    );
  }
});

test("accepts a tag completion and persists the inserted tag", async ({
  page,
}) => {
  const path = "controls-tags.md";
  await page.request.post("/api/v1/operations/create-file", {
    data: {
      path,
      content: "#controls/complete\n\n",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "controls",
    },
  });
  await page.goto("/");
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await expect(editor).toBeEditable();
  await editor.press("Control+End");
  await editor.pressSequentially("#controls/c");
  await page
    .getByRole("option", { name: "controls/complete", exact: true })
    .click();
  await expect(editor).toContainText(
    "#controls/complete\n\n#controls/complete",
    { useInnerText: true },
  );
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
    .toMatch(/#controls\/complete\s+#controls\/complete/);
});

test("applies a real service worker update while edits cannot synchronize and preserves the workspace on empty shares", async ({
  page,
  context,
}) => {
  const webRoot = resolve(process.env.SLATE_UPDATE_WEB_ROOT ?? "apps/web/dist");
  const workerPath = resolve(webRoot, "sw.js");
  const originalWorker = await readFile(workerPath, "utf8");
  const helperScripts = await Promise.all(
    ["share-target.js", "vault-content.js"].map(async (name) => {
      const path = resolve(webRoot, name);
      const content = await readFile(path, "utf8");
      return {
        name,
        path,
        content,
        digest: createHash("sha256").update(content).digest("hex"),
      };
    }),
  );
  const shareTarget = helperScripts[0];
  const legacyWorker = helperScripts.reduce(
    (worker, helper) =>
      worker.replace(`/${helper.name}?v=${helper.digest}`, `/${helper.name}`),
    originalWorker,
  );
  const updatedShareTarget = shareTarget.content.replace(
    "encodeURIComponent(file.name)",
    'encodeURIComponent("updated-" + file.name)',
  );
  expect(updatedShareTarget).not.toBe(shareTarget.content);
  const updatedDigest = createHash("sha256")
    .update(updatedShareTarget)
    .digest("hex");
  const originalPrecacheEntry = `url:"share-target.js",revision:"${createHash(
    "md5",
  )
    .update(shareTarget.content)
    .digest("hex")}"`;
  const updatedPrecacheEntry = `url:"share-target.js",revision:"${createHash(
    "md5",
  )
    .update(updatedShareTarget)
    .digest("hex")}"`;
  expect(originalWorker).toContain(originalPrecacheEntry);
  const updatedWorker = originalWorker
    .replace(
      `/share-target.js?v=${shareTarget.digest}`,
      `/share-target.js?v=${updatedDigest}`,
    )
    .replace(originalPrecacheEntry, updatedPrecacheEntry);
  const shareFile = async (name?: string) => {
    await page.evaluate((name) => {
      const form = document.createElement("form");
      form.action = "/share-target";
      form.method = "POST";
      form.enctype = "multipart/form-data";
      if (name !== undefined) {
        const input = document.createElement("input");
        input.type = "file";
        input.name = "files";
        const transfer = new DataTransfer();
        transfer.items.add(new File(["shared update"], name));
        input.files = transfer.files;
        form.append(input);
      }
      document.body.append(form);
      form.submit();
    }, name);
  };
  const path = `controls-update-${crypto.randomUUID()}.md`;
  await page.request.post("/api/v1/operations/create-file", {
    data: {
      path,
      content: "# Before update\n",
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "controls",
    },
  });
  try {
    await page.addInitScript(() => {
      document.addEventListener(
        "click",
        (event) => {
          const target = event.target;
          if (
            target instanceof HTMLElement &&
            target.closest("button")?.textContent === "更新を適用"
          ) {
            sessionStorage.setItem("update-click-time", String(Date.now()));
            requestAnimationFrame(() => {
              if (!target.closest("button")?.disabled) return;
              sessionStorage.setItem(
                "update-response-time",
                String(Date.now()),
              );
            });
          }
        },
        true,
      );
      const observer = new MutationObserver(() => {
        if (
          sessionStorage.getItem("update-click-time") &&
          !sessionStorage.getItem("update-usable-time") &&
          document
            .querySelector('[aria-label="本文エディター"]')
            ?.textContent?.includes("Keep this pending edit") &&
          !document.querySelector('[aria-label="アプリ更新"]')
        ) {
          requestAnimationFrame(() => {
            sessionStorage.setItem("update-usable-time", String(Date.now()));
            observer.disconnect();
          });
        }
      });
      observer.observe(document, { childList: true, subtree: true });
    });
    await replaceServedFile(workerPath, legacyWorker);
    await page.goto("/");
    await page.waitForFunction(() =>
      Boolean(navigator.serviceWorker.controller),
    );
    const sharedName = `worker-update-${crypto.randomUUID()}.txt`;
    await shareFile(sharedName);
    const inbox = page.getByRole("region", {
      name: "共有されたファイル",
      exact: true,
    });
    await expect(inbox.getByText(sharedName, { exact: true })).toBeVisible();
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await replaceServedFile(shareTarget.path, updatedShareTarget);
    await replaceServedFile(
      workerPath,
      `${updatedWorker}\n// E2E update ${crypto.randomUUID()}\n`,
    );
    await findWorkerUpdate(page);
    const banner = page.getByRole("status", { name: "アプリ更新" });
    const apply = banner.getByRole("button", { name: "更新を適用" });
    await expect(apply).toBeEnabled();
    await context.setOffline(true);
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await expect(editor).toBeEditable();
    await editor.press("Control+End");
    await page.keyboard.insertText("\nKeep this pending edit\n");
    await editor.press("Control+s");
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await expect(apply).toBeEnabled();
    const reloaded = page.waitForEvent("load");
    await apply.click();
    await reloaded;
    await expect(editor).toContainText("Keep this pending edit");
    await expect(page.locator(".save-state-current")).toHaveText(
      "この端末に保存済み・未同期",
    );
    await expect
      .poll(() =>
        page.evaluate(() => sessionStorage.getItem("update-usable-time")),
      )
      .not.toBeNull();
    const timing = await page.evaluate(() => ({
      reaction:
        Number(sessionStorage.getItem("update-response-time")) -
        Number(sessionStorage.getItem("update-click-time")),
      usable:
        Number(sessionStorage.getItem("update-usable-time")) -
        Number(sessionStorage.getItem("update-click-time")),
    }));
    console.log("real-update-timing", JSON.stringify(timing));
    expect(timing.reaction).toBeGreaterThanOrEqual(0);
    reportTiming("control feedback", timing.reaction, 100);
    reportTiming("control result", timing.usable, 2000);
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
      .toContain("Keep this pending edit");
    const updatedName = `worker-update-${crypto.randomUUID()}.txt`;
    await shareFile(updatedName);
    await expect(
      inbox.getByText(`updated-${updatedName}`, { exact: true }),
    ).toBeVisible();
    await expect(banner).toBeHidden();
    await shareFile();
    await expect(page.getByRole("alert")).toHaveText(
      "共有元からファイルを受け取れませんでした。元のファイルを端末へ保存し、添付ボタンから選択してください。",
    );
    await expect(editor).toContainText("Keep this pending edit");
    await expect(editor).toBeEditable();
    await expect(inbox.locator("li")).toHaveText([
      sharedName,
      `updated-${updatedName}`,
    ]);
    await page.reload();
    await expect(editor).toContainText("Keep this pending edit");
    await expect(inbox.locator("li")).toHaveText([
      sharedName,
      `updated-${updatedName}`,
    ]);
    await expect(page.getByRole("alert")).toBeHidden();
    for (const helper of helperScripts) {
      expect(originalWorker).toContain(`/${helper.name}?v=${helper.digest}`);
    }
  } finally {
    await context.setOffline(false);
    await replaceServedFile(workerPath, originalWorker);
    await replaceServedFile(shareTarget.path, shareTarget.content);
  }
});

test("confirms editing above the configured text warning limit", async ({
  page,
  request,
}) => {
  const settings = await (await request.get("/api/v1/settings")).json();
  const path = "controls-large.md";
  try {
    expect(
      (
        await request.put("/api/v1/settings", {
          data: { ...settings, textWarningMiB: 0.001 },
        })
      ).ok(),
    ).toBe(true);
    expect(
      (
        await request.post("/api/v1/operations/create-file", {
          data: {
            path,
            content: "paragraph\n".repeat(150),
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "controls",
          },
        })
      ).ok(),
    ).toBe(true);
    await page.goto("/");
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await expect(editor).not.toBeEditable();
    await page
      .getByRole("button", { name: "大容量テキストを編集", exact: true })
      .click();
    await expect(editor).toBeEditable();
    await editor.press("Control+End");
    await page.keyboard.insertText("\nConfirmed large edit");
    await editor.press("Control+s");
    await expect
      .poll(
        async () =>
          (
            await (
              await request.get("/api/v1/files", { params: { path } })
            ).json()
          ).content,
      )
      .toContain("Confirmed large edit");
  } finally {
    expect(
      (await request.put("/api/v1/settings", { data: settings })).ok(),
    ).toBe(true);
  }
});

test("honors the automatic link update setting when moving a file", async ({
  page,
  request,
}) => {
  const settings = await (await request.get("/api/v1/settings")).json();
  try {
    for (const enabled of [false, true]) {
      const target = `controls-links-${enabled}`;
      const source = `controls-link-source-${enabled}.md`;
      for (const [path, content] of [
        [`${target}.md`, "# Target"],
        [source, `[[${target}]]`],
      ]) {
        expect(
          (
            await request.post("/api/v1/operations/create-file", {
              data: {
                path,
                content,
                operationId: crypto.randomUUID(),
                actor: "e2e",
                client: "controls",
              },
            })
          ).ok(),
        ).toBe(true);
      }
      if (enabled) {
        await request.post("/api/v1/scan");
        await expect
          .poll(async () => {
            const references = await (
              await request.get("/api/v1/references", {
                params: { path: `${target}.md` },
              })
            ).json();
            return references.backlinks.some(
              (link: { sourcePath: string }) => link.sourcePath === source,
            );
          })
          .toBe(true);
      }
      await page.goto("/");
      await page.getByRole("button", { name: "設定", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "設定", exact: true });
      const autoUpdateLinks = dialog.getByLabel(
        "名前変更・移動時にリンクを自動更新",
      );
      await expect(autoUpdateLinks).toBeEnabled();
      await autoUpdateLinks.setChecked(enabled);
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await expect(
        dialog.getByText("設定を保存しました。", { exact: true }),
      ).toBeVisible();
      await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
      await page
        .getByRole("treeitem", { name: `${target}.md`, exact: true })
        .click({ button: "right" });
      await page
        .getByRole("menuitem", { name: "名前変更・移動", exact: true })
        .click();
      const move = page.getByRole("dialog", {
        name: "名前変更・移動",
        exact: true,
      });
      await move.getByRole("textbox").fill(`${target}-moved.md`);
      await move.getByRole("button", { name: "移動", exact: true }).click();
      if (enabled)
        await move
          .getByRole("button", { name: "リンクを更新して移動", exact: true })
          .click();
      await expect(move).toBeHidden();
      await expect(
        page.getByRole("treeitem", { name: `${target}-moved.md`, exact: true }),
      ).toBeVisible();
      expect(
        (
          await (
            await request.get("/api/v1/files", { params: { path: source } })
          ).json()
        ).content,
      ).toContain(`[[${target}${enabled ? "-moved" : ""}]]`);
    }
  } finally {
    expect(
      (await request.put("/api/v1/settings", { data: settings })).ok(),
    ).toBe(true);
  }
});
