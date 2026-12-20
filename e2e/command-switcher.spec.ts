import { expect, test } from "@playwright/test";
import { reportTiming } from "../shared/test-timing";

test("deletes the current file from the command palette with confirmation and Undo", async ({
  page,
  request,
}, testInfo) => {
  const path = "palette-delete.md";
  const content = "# Content preserved by palette deletion Undo";
  const created = await request.post("/api/v1/operations/create-file", {
    data: {
      path,
      content,
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "command-palette",
    },
  });
  expect(created.ok()).toBe(true);
  await page.goto("/");
  const palette = page.getByRole("dialog", { name: "コマンドパレット" });
  const confirmation = page.getByRole("dialog", {
    name: "ごみ箱への移動を確認",
    exact: true,
  });
  const chooseDelete = async () => {
    await page
      .getByRole("button", { name: "コマンドパレット", exact: true })
      .click();
    await palette.getByRole("combobox").fill("現在のファイルを削除");
    return palette.getByRole("option", { name: /現在のファイルを削除/ });
  };
  await expect(await chooseDelete()).toBeDisabled();
  await palette.getByRole("combobox").press("Enter");
  await expect(confirmation).toHaveCount(0);
  await palette.getByRole("combobox").press("Escape");

  await page.getByRole("treeitem", { name: path, exact: true }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await expect(editor).toContainText(content);
  await page
    .getByRole("treeitem", { name: "note.md", exact: true })
    .click({ modifiers: ["Control"] });
  await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
    path,
  );
  await expect(await chooseDelete()).toBeEnabled();

  const armTiming = async (action: "palette" | "submit") => {
    await page.evaluate(
      ({ action, path }) => {
        const timings: {
          reactionMs: number | null;
          completeMs: number | null;
        } = {
          reactionMs: null,
          completeMs: null,
        };
        Object.assign(window, { paletteDeleteTiming: timings });
        const eventType = action === "palette" ? "keydown" : "click";
        const begin = (event: Event) => {
          if (
            action === "palette" &&
            (!(event instanceof KeyboardEvent) || event.key !== "Enter")
          )
            return;
          document.removeEventListener(eventType, begin, true);
          const started = performance.now();
          const observe = () => {
            const dialog =
              document.querySelector<HTMLDialogElement>(".operation-dialog");
            const elapsed = performance.now() - started;
            const reacted =
              action === "palette"
                ? Boolean(dialog?.open)
                : !dialog ||
                  Boolean(
                    dialog.querySelector<HTMLButtonElement>(
                      'button[type="submit"]',
                    )?.disabled,
                  );
            if (reacted && timings.reactionMs === null)
              timings.reactionMs = elapsed;
            const complete =
              action === "palette"
                ? Boolean(dialog?.open)
                : !dialog &&
                  !Array.from(
                    document.querySelectorAll('[role="treeitem"]'),
                  ).some(
                    (item) =>
                      item.getAttribute("aria-label") === path ||
                      item.textContent?.trim() === path,
                  );
            if (complete) timings.completeMs = elapsed;
            else requestAnimationFrame(observe);
          };
          requestAnimationFrame(observe);
        };
        document.addEventListener(eventType, begin, true);
      },
      { action, path },
    );
  };
  const recordTiming = async (action: string) => {
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as Window & {
                paletteDeleteTiming: { completeMs: number | null };
              }
            ).paletteDeleteTiming.completeMs,
        ),
      )
      .not.toBeNull();
    const timing = await page.evaluate(
      () =>
        (
          window as Window & {
            paletteDeleteTiming: { reactionMs: number; completeMs: number };
          }
        ).paletteDeleteTiming,
    );
    testInfo.annotations.push({
      type: action,
      description: JSON.stringify(timing),
    });
    reportTiming(`${action} feedback`, timing.reactionMs, 100);
    reportTiming(`${action} completion`, timing.completeMs, 2_000);
  };
  await armTiming("palette");
  await palette.getByRole("combobox").press("Enter");
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText(path);
  await recordTiming("palette-delete-confirmation");
  await confirmation
    .getByRole("button", { name: "キャンセル", exact: true })
    .click();
  await expect(editor).toContainText(content);
  await expect(
    page.getByRole("treeitem", { name: path, exact: true }),
  ).toBeVisible();

  await (await chooseDelete()).click();
  await expect(confirmation).toContainText(path);
  await armTiming("submit");
  await confirmation
    .getByRole("button", { name: "ごみ箱へ移動する", exact: true })
    .click();
  await expect(confirmation).toHaveCount(0);
  await expect(
    page.getByRole("treeitem", { name: path, exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole("tab", { name: path, exact: true })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("treeitem", { name: "note.md", exact: true }),
  ).toBeVisible();
  await recordTiming("palette-delete-completion");
  expect(
    (await (await request.get("/api/v1/trash")).json()).items.some(
      (item: { originalPath: string }) => item.originalPath === path,
    ),
  ).toBe(true);

  await page.locator(".operation-notice summary").press("Escape");
  await page.locator(".operation-notice summary").click();
  await page
    .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
    .click();
  await expect(
    page.getByRole("treeitem", { name: path, exact: true }),
  ).toBeVisible();
  await page.getByRole("treeitem", { name: path, exact: true }).click();
  await expect(editor).toContainText(content);
  await page.reload();
  await expect(editor).toContainText(content);
});

test("quick-opens files and runs fixed workspace commands", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("tree", { name: "ファイル一覧" })).toBeVisible();
  await page.getByRole("treeitem", { name: "note.md", exact: true }).focus();
  await page.keyboard.press("Alt+Shift+KeyO");
  const quickOpen = page.getByRole("dialog", { name: "クイックオープン" });
  await expect(quickOpen).toBeVisible();
  await quickOpen.getByRole("combobox").fill("math mermaid");
  await quickOpen.getByRole("combobox").press("Enter");
  await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
    "math-mermaid.md",
  );

  await page.keyboard.press("Alt+Shift+KeyE");
  await expect(
    page.getByRole("button", { name: "プレビュー", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".katex")).toHaveCount(2);

  await page.keyboard.press("Alt+Shift+KeyP");
  const palette = page.getByRole("dialog", { name: "コマンドパレット" });
  await palette.getByRole("combobox").fill("分割表示");
  await palette.getByRole("combobox").press("Enter");
  await expect(page.locator(".document-workspace")).toHaveAttribute(
    "data-view-mode",
    "split",
  );

  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await editor.click();
  await editor.press("Control+End");
  await page.keyboard.insertText("\npalette-word");
  await editor.press("Control+Shift+ArrowLeft");
  await page
    .getByRole("button", { name: "コマンドパレット", exact: true })
    .click();
  await palette.getByRole("combobox").fill("エディター: 太字");
  await palette.getByRole("option", { name: /エディター: 太字/ }).click();
  await expect(editor).toBeFocused();
  await expect(editor).toContainText("**word**");
  await editor.press("Control+End");
  await editor.press("Enter");
  await editor.press("Alt+Shift+KeyM");
  const tableDialog = page.getByRole("dialog", { name: "表を挿入" });
  await tableDialog.getByRole("spinbutton", { name: "本文行数" }).fill("2");
  await tableDialog.getByRole("spinbutton", { name: "列数" }).fill("3");
  await tableDialog.getByRole("button", { name: "挿入", exact: true }).click();
  await expect(editor).toContainText("列 3");
  await page.keyboard.press("Alt+Shift+KeyP");
  await palette.getByRole("combobox").fill("右に列を追加");
  await palette.getByRole("combobox").press("Enter");
  await expect(editor).toContainText(
    /\|\s*列 1\s*\|\s*列\s*\|\s*列 2\s*\|\s*列 3\s*\|/,
  );

  await page
    .getByRole("button", { name: "ファイル一覧を折りたたむ", exact: true })
    .click();
  await page
    .getByRole("button", { name: "右ペインを折りたたむ", exact: true })
    .click();
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileToolbar = page.locator(".app-header-actions");
  await expect(mobileToolbar).toBeVisible();
  await expect(
    mobileToolbar.getByRole("button", { name: "クイックオープン" }),
  ).toBeVisible();
  await expect(
    page
      .locator(".editor-toolbar")
      .getByRole("button", { name: "保存", exact: true }),
  ).toBeVisible();
  const modeGroup = page.getByRole("group", { name: "表示モード" });
  for (const name of ["編集", "プレビュー"]) {
    await expect(
      modeGroup.getByRole("button", { name, exact: true }),
    ).toBeVisible();
  }
  await expect(
    modeGroup.getByRole("button", { name: "分割表示", exact: true }),
  ).toHaveCount(0);

  for (const name of ["ファイル一覧を開く", "右ペインを開く"]) {
    await mobileToolbar
      .getByRole("button", { name: "コマンドパレット", exact: true })
      .click();
    await palette.getByRole("combobox").fill(name);
    await palette.getByRole("option", { name, exact: true }).click();
    await expect(
      name === "ファイル一覧を開く"
        ? page.getByRole("tree", { name: "ファイル一覧", exact: true })
        : page.getByRole("tabpanel", { name: "目次", exact: true }),
    ).toBeInViewport();
  }

  await mobileToolbar
    .getByRole("button", { name: "コマンドパレット", exact: true })
    .click();
  await palette.getByRole("combobox").fill("ファイルを表示");
  await palette
    .getByRole("option", { name: "ファイルを表示", exact: true })
    .click();
  await expect(
    page.getByRole("tree", { name: "ファイル一覧", exact: true }),
  ).toBeInViewport();
  await mobileToolbar
    .getByRole("button", { name: "コマンドパレット", exact: true })
    .click();
  await palette.getByRole("combobox").fill("目次を表示");
  await palette
    .getByRole("option", { name: "目次を表示", exact: true })
    .click();
  await expect(
    page.getByRole("tabpanel", { name: "目次", exact: true }),
  ).toBeInViewport();

  await page.keyboard.press("Alt+Shift+KeyN");
  const newNote = page.getByRole("dialog", { name: "ファイルを作成" });
  await expect(newNote).toBeVisible();
  await newNote.getByRole("button", { name: "キャンセル" }).click();

  await page.keyboard.press("Alt+Shift+KeyW");
  await expect(page.getByRole("tab", { name: "math-mermaid.md" })).toHaveCount(
    0,
  );

  await mobileToolbar.getByRole("button", { name: "コマンドパレット" }).click();
  await expect(
    page.getByRole("dialog", { name: "コマンドパレット" }),
  ).toBeVisible();
});

test("opens related screens and runs viewer and attachment commands in their current context", async ({
  page,
}) => {
  const choose = async (query: string) => {
    await page
      .getByRole("button", { name: "コマンドパレット", exact: true })
      .click();
    const palette = page.getByRole("dialog", {
      name: "コマンドパレット",
      exact: true,
    });
    await palette.getByRole("combobox").fill(query);
    return palette.getByRole("option").first();
  };
  await page.goto("/");
  await (await choose("設定を開く")).click();
  await expect(
    page.getByRole("dialog", { name: "設定", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("dialog", { name: "設定", exact: true })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await (await choose("アクティビティを開く")).click();
  await expect(
    page.getByRole("dialog", { name: "アクティビティ", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("dialog", { name: "アクティビティ", exact: true })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await (await choose("端末内データの消去画面を開く")).click();
  const erase = page.getByRole("dialog", {
    name: "端末内データの消去",
    exact: true,
  });
  await expect(erase).toBeVisible();
  await erase.getByRole("button", { name: "キャンセル", exact: true }).click();
  await page
    .getByRole("dialog", { name: "設定", exact: true })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await page.getByRole("treeitem", { name: "note.md", exact: true }).click();
  await expect(
    page.getByRole("textbox", { name: "本文エディター", exact: true }),
  ).toBeEditable();
  const attachment = await choose("attach files");
  const picker = page.waitForEvent("filechooser");
  await attachment.click();
  await (await picker).setFiles([]);
  await page.getByRole("treeitem", { name: "guide.pdf", exact: true }).click();
  await (await choose("PDF内検索")).click();
  await expect(
    page.getByRole("textbox", { name: "PDF内検索", exact: true }),
  ).toBeFocused();
  await page.getByRole("treeitem", { name: "image.png", exact: true }).click();
  await (await choose("全画面")).click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement !== null))
    .toBe(true);
  await page.evaluate(() => document.exitFullscreen());
});
