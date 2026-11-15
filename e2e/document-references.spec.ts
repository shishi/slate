import { rename } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

test("closes link repair while a candidate lookup is unresponsive", async ({
  page,
}) => {
  await page.goto("/");
  for (const closeWithEscape of [false, true]) {
    const release = Promise.withResolvers<void>();
    const handled = Promise.withResolvers<void>();
    let requested = false;
    const routePattern = "**/api/v1/operations/link-repair-candidates";
    await page.route(routePattern, async (route) => {
      requested = true;
      await release.promise;
      try {
        await route.continue();
      } finally {
        handled.resolve();
      }
    });
    try {
      await page
        .getByRole("button", { name: "コマンドパレット", exact: true })
        .click();
      const palette = page.getByRole("dialog", {
        name: "コマンドパレット",
        exact: true,
      });
      await palette.getByRole("combobox").fill("リンクの修復候補を探す");
      await palette.getByRole("option").first().click();
      const repair = page.getByRole("dialog", {
        name: "壊れたリンクを修復",
        exact: true,
      });
      await expect.poll(() => requested).toBe(true);
      expect(
        await repair.getByRole("button", { name: "閉じる" }).isEnabled(),
      ).toBe(true);
      if (closeWithEscape) await page.keyboard.press("Escape");
      else await repair.getByRole("button", { name: "閉じる" }).click();
      await expect(repair).toHaveCount(0);
    } finally {
      release.resolve();
      if (requested) await handled.promise;
      await page.unroute(routePattern);
    }
  }
});

test("repairs externally renamed link targets from retained hashes after diff confirmation and undoes together", async ({
  page,
  request,
}) => {
  const original = new Map<string, string>();
  for (const [path, content] of [
    ["repair-old.md", "Distinct retained repair target"],
    [
      "repair-source.md",
      "[[repair-old|Repair alias]]\n[Repair standard](repair-old.md#part)",
    ],
    ["repair-second.md", "[Repair second](repair-old.md)"],
    [
      "repair-page.html",
      '<a href="repair-old.md?a=1&amp;b=2#part">Repair HTML</a><link rel="stylesheet" href="repair-old.css">',
    ],
  ]) {
    expect(
      (
        await request.post("/api/v1/operations/create-file", {
          data: {
            path,
            content,
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "link-repair",
          },
        })
      ).ok(),
    ).toBe(true);
    original.set(
      path,
      (await (await request.get("/api/v1/files", { params: { path } })).json())
        .content,
    );
  }
  for (const [path, content] of [
    ["repair-old.css", ".target { color: green; }"],
    ["repair-style.css", '@import "repair-old.css"; /* repair-old.css */'],
  ]) {
    expect(
      (
        await request.post("/api/v1/operations/upload", {
          params: {
            path,
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "link-repair",
          },
          headers: { "Content-Type": "application/octet-stream" },
          data: Buffer.from(content),
        })
      ).ok(),
    ).toBe(true);
    original.set(path, content);
  }
  await rename(
    join(process.cwd(), "data/e2e-vault/repair-old.md"),
    join(process.cwd(), "data/e2e-vault/repair-new.md"),
  );
  await rename(
    join(process.cwd(), "data/e2e-vault/repair-old.css"),
    join(process.cwd(), "data/e2e-vault/repair-new.css"),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "repair-source.md", exact: true })
    .press("Enter");
  await page.getByRole("tab", { name: "リンク関係", exact: true }).click();
  await page
    .getByRole("button", { name: "修復候補を探す", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "壊れたリンクを修復",
    exact: true,
  });
  await dialog
    .getByRole("combobox", { name: "repair-old.md の移動先", exact: true })
    .selectOption("repair-new.md");
  await dialog
    .getByRole("combobox", { name: "repair-old.css の移動先", exact: true })
    .selectOption("repair-new.css");
  await dialog
    .getByRole("button", { name: "修復をプレビュー", exact: true })
    .click();
  const comparison = dialog.getByRole("region", {
    name: "修復前と修復後の比較",
    exact: true,
  });
  await dialog
    .getByRole("combobox", { name: "差分を表示するファイル", exact: true })
    .selectOption("repair-source.md");
  await expect(comparison.locator(".cm-editor").nth(1)).toContainText(
    "[[repair-new|Repair alias]]",
  );
  await expect(comparison.locator(".cm-editor").nth(1)).toContainText(
    "repair-new.md#part",
  );
  await dialog
    .getByRole("combobox", { name: "差分を表示するファイル", exact: true })
    .selectOption("repair-page.html");
  await expect(comparison.locator(".cm-editor").nth(1)).toContainText(
    "repair-new.md?a=1&amp;b=2#part",
  );
  await expect(comparison.locator(".cm-editor").nth(1)).toContainText(
    'href="repair-new.css"',
  );
  await dialog
    .getByRole("combobox", { name: "差分を表示するファイル", exact: true })
    .selectOption("repair-style.css");
  await expect(comparison.locator(".cm-editor").nth(1)).toContainText(
    '@import "repair-new.css"; /* repair-old.css */',
  );
  await dialog
    .getByRole("button", { name: "確認したリンクを一括修復", exact: true })
    .click();
  const refreshPending =
    "操作はサーバーで完了しています。最新の表示を取得中です。ほかの作業を続けられます。";
  await expect
    .poll(async () => {
      if ((await dialog.count()) === 0) return "closed";
      return (await dialog.getByRole("status").allTextContents()).includes(
        refreshPending,
      )
        ? "confirmed-refresh"
        : "unsettled";
    })
    .toMatch(/^(closed|confirmed-refresh)$/);
  if (await dialog.count()) {
    await expect(
      dialog.getByText(refreshPending, { exact: true }),
    ).toBeVisible();
    const close = dialog.getByRole("button", { name: "閉じる", exact: true });
    await expect(close).toBeEnabled();
    await close.click();
  }
  await expect(dialog).toHaveCount(0);
  for (const path of [
    "repair-source.md",
    "repair-second.md",
    "repair-page.html",
    "repair-style.css",
  ])
    expect(
      (await (await request.get("/api/v1/files", { params: { path } })).json())
        .content,
    ).toContain("repair-new");
  await expect(page.locator(".source-editor .cm-content")).toContainText(
    "repair-new",
  );
  await page.locator(".operation-notice summary").press("Escape");
  await page.locator(".operation-notice summary").click();
  await page
    .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
    .click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "ファイル操作を元に戻しました。" }),
  ).toBeVisible();
  for (const path of [
    "repair-source.md",
    "repair-second.md",
    "repair-page.html",
    "repair-style.css",
  ])
    expect(
      (await (await request.get("/api/v1/files", { params: { path } })).json())
        .content,
    ).toBe(original.get(path));
});

test("switches document links and opens the related file", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  await page
    .getByRole("treeitem", { name: "references.md", exact: true })
    .press("Enter");
  await page.getByRole("tab", { name: "リンク関係" }).click();

  const pane = page.getByRole("region", { name: "リンク関係" });
  await expect(
    pane.getByRole("button", { name: "reference-target.md" }),
  ).toBeVisible({ timeout: 10_000 });

  await pane.getByRole("button", { name: "バックリンク 1" }).click();
  await expect(
    pane.getByRole("button", { name: "reference-source.md" }),
  ).toBeVisible();

  await pane.getByRole("button", { name: "壊れたリンク 1" }).click();
  await expect(pane.getByText("missing-target")).toBeVisible();

  await pane.getByRole("button", { name: "外向きリンク 1" }).click();
  await pane.getByRole("button", { name: "reference-target.md" }).click();
  await expect(page.locator(".editor-toolbar > .document-path")).toHaveText(
    "reference-target.md",
  );
});
