import { readFile, rm, utimes, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { closeAfterServerCompletion } from "./operation-refresh";

test("shows managed dates above the editor on desktop and mobile", async ({
  page,
}, testInfo) => {
  const authoredAt = "2025-08-02T00:00:00.000+09:00";
  const created = await page.request.post("/api/v1/operations/create-file", {
    data: {
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "playwright",
      path: "timestamp-header.md",
      content: "---\ntitle: Header example\n---\n# Timestamp example\n",
      authoredAt,
    },
  });
  expect(created.ok()).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "timestamp-header.md", exact: true })
    .press("Enter");
  const header = page.locator(".managed-timestamps");
  await expect(header).toContainText("作成日時");
  await expect(header).toContainText("更新日時");
  await expect(header.locator("time")).toHaveCount(2);
  for (const time of await header.locator("time").all()) {
    await expect(time).toHaveAttribute("datetime", authoredAt);
    await expect(time).toHaveText("2025-08-02 00:00:00.000 +09:00");
  }
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  const headerBounds = await header.boundingBox();
  const editorBounds = await editor.boundingBox();
  expect(
    headerBounds &&
      editorBounds &&
      headerBounds.y + headerBounds.height <= editorBounds.y,
  ).toBeTruthy();
  await page.getByRole("tab", { name: "属性", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "属性 title", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "属性 created_at", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "属性 updated_at", exact: true }),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("managed-timestamps-desktop.png"),
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "右ペインを折りたたむ", exact: true })
    .click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".explorer-panel")).not.toBeInViewport();
  await expect(page.locator(".status-panel")).not.toBeInViewport();
  await expect(header).toBeInViewport();
  for (const time of await header.locator("time").all())
    await expect(time).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("managed-timestamps-mobile.png"),
    fullPage: true,
  });
});

test("shares property display types offline and confirms a recoverable Vault-wide conversion", async ({
  page,
  context,
}) => {
  const first = resolve("data/e2e-vault/typed-property-a.md");
  const second = resolve("data/e2e-vault/typed-property-b.md");
  const source = (value: string) =>
    `---\ntyped_score: "${value}" # retain\ntitle: Keep\n---\nBody\n`;
  await writeFile(first, source("12"));
  await writeFile(second, source("unknown"));
  try {
    await page.goto("/");
    await page
      .getByRole("treeitem", { name: "typed-property-a.md", exact: true })
      .press("Enter");
    await page.getByRole("tab", { name: "属性", exact: true }).click();
    let property = page.getByRole("region", {
      name: "属性 typed_score",
      exact: true,
    });
    await expect(property.getByLabel("Vault共通型")).toBeVisible();
    await property.getByLabel("Vault共通型").selectOption("number");
    await expect(property.getByText(/型が不一致/)).toBeVisible();
    expect(await readFile(first, "utf8")).toBe(source("12"));
    await page.waitForFunction(() =>
      Boolean(navigator.serviceWorker.controller),
    );
    await context.setOffline(true);
    await page.reload();
    await page.getByRole("tab", { name: "属性", exact: true }).click();
    property = page.getByRole("region", {
      name: "属性 typed_score",
      exact: true,
    });
    await expect(property.getByLabel("Vault共通型")).toHaveValue("number");
    await expect(property.getByText(/型が不一致/)).toBeVisible();
    await context.setOffline(false);
    await page.reload();
    await page.getByRole("tab", { name: "属性", exact: true }).click();
    await page
      .getByRole("region", { name: "属性 typed_score", exact: true })
      .getByRole("button", { name: "値の変換をプレビュー", exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "typed_score の型変換",
      exact: true,
    });
    await expect(
      dialog.getByText(/typed-property-b.md.*変換できない/),
    ).toBeVisible();
    await expect(dialog.getByLabel("typed-property-a.md を変換")).toBeChecked();
    await dialog
      .getByRole("button", { name: "選択した値を変換", exact: true })
      .click();
    await closeAfterServerCompletion(dialog);
    await expect
      .poll(() => readFile(first, "utf8"))
      .toContain("typed_score: 12 # retain");
    expect(await readFile(second, "utf8")).toBe(source("unknown"));
    await page.locator(".operation-notice summary").press("Escape");
    await page.locator(".operation-notice summary").click();
    await page
      .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
      .click();
    await expect.poll(() => readFile(first, "utf8")).toBe(source("12"));
  } finally {
    await context.setOffline(false);
    try {
      await page.request.put("/api/v1/property-types", {
        data: { key: "typed_score", kind: null },
        timeout: 5000,
      });
    } finally {
      await rm(first, { force: true });
      await rm(second, { force: true });
    }
  }
});

test("confirms estimated timestamp repair and keeps it after offline reload", async ({
  page,
  context,
}) => {
  const fixture = resolve("data/e2e-vault/timestamp-repair.md");
  const original =
    "\ufeff---\r\ncreated_at: 2019-01-01T00:00:00.000Z\r\ntitle: keep\r\n---\r\nBody\r\nMixed newline\n";
  const modified = "2020-01-02T03:04:05.000Z";
  await writeFile(fixture, original);
  await utimes(fixture, new Date(modified), new Date(modified));
  try {
    await page.goto("/");
    await page
      .getByRole("treeitem", { name: "timestamp-repair.md", exact: true })
      .press("Enter");
    await page.getByRole("tab", { name: "属性" }).click();
    const previewButton = page.getByRole("button", {
      name: "管理日時の修復プレビュー",
      exact: true,
    });
    await expect(previewButton).toBeEnabled();
    const firstPreview = page.waitForResponse(
      (response) =>
        response.url().endsWith("/timestamp-repair-preview") &&
        response.request().method() === "POST",
    );
    await previewButton.click();
    const proposal = await (await firstPreview).json();
    expect(proposal.estimates).toEqual([
      { field: "updated_at", value: modified, source: "filesystem_mtime" },
    ]);
    const preview = page.getByRole("region", {
      name: "管理日時の修復",
      exact: true,
    });
    await expect(preview.getByText(/ファイル更新日時/)).toBeVisible();
    expect(await readFile(fixture, "utf8")).toBe(original);
    await preview
      .getByRole("button", { name: "修復をキャンセル", exact: true })
      .click();
    await expect(preview).toHaveCount(0);
    expect(await readFile(fixture, "utf8")).toBe(original);
    await previewButton.click();
    await preview
      .getByRole("button", { name: "確認した推定値で修復", exact: true })
      .click();
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await expect(editor).toContainText(`updated_at: ${modified}`);
    await expect(page.locator(".save-state-current")).toHaveText("同期済み");
    const saved = await readFile(fixture, "utf8");
    expect(saved.startsWith("\ufeff---\r\n")).toBe(true);
    expect(saved).toContain("created_at: 2019-01-01T00:00:00.000Z\r\n");
    expect(saved).toContain(`updated_at: ${modified}\r\n`);
    expect(saved.endsWith("Body\r\nMixed newline\n")).toBe(true);
    await expect
      .poll(
        () => page.evaluate(() => navigator.serviceWorker.controller !== null),
        { timeout: 10_000 },
      )
      .toBe(true);
    await context.setOffline(true);
    await page.reload();
    await page
      .getByRole("treeitem", { name: "timestamp-repair.md", exact: true })
      .press("Enter");
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toContainText(`updated_at: ${modified}`);
    await expect(
      page.getByRole("textbox", { name: "本文エディター" }),
    ).toContainText("created_at: 2019-01-01T00:00:00.000Z");
  } finally {
    await context.setOffline(false);
    await rm(fixture, { force: true });
  }
});

test("edits Markdown properties through canonical save and reload", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "properties.md", exact: true })
    .press("Enter");
  await page.getByRole("tab", { name: "属性" }).click();

  const titleProperty = page.getByRole("region", {
    name: "属性 title",
  });
  const sourceEditor = page.getByRole("textbox", {
    name: "本文エディター",
  });
  const propertiesPane = page.getByRole("region", {
    name: "属性",
    exact: true,
  });
  await expect(sourceEditor).toBeVisible();
  await expect(propertiesPane).toBeVisible();
  await expect(async () => {
    const [editorBox, propertiesBox] = await Promise.all([
      sourceEditor.boundingBox(),
      propertiesPane.boundingBox(),
    ]);
    expect(editorBox).not.toBeNull();
    expect(propertiesBox).not.toBeNull();
    expect(propertiesBox?.x).toBeGreaterThan(
      (editorBox?.x ?? 0) + (editorBox?.width ?? 0),
    );
  }).toPass({ timeout: 5000 });
  await expect(titleProperty.getByRole("textbox", { name: "値" })).toHaveValue(
    "Initial title",
  );
  await titleProperty.getByRole("textbox", { name: "値" }).fill("Edited title");

  await expect(sourceEditor).toContainText("title: Edited title");
  await expect(sourceEditor).not.toContainText(
    "updated_at: 2026-08-28T00:00:00.000Z",
  );
  await expect(sourceEditor).toContainText("created_at:");
  await expect(sourceEditor).toContainText("updated_at:");
  await expect(page.locator(".save-state-current")).toHaveText("同期済み");

  await page.reload();
  await page
    .getByRole("treeitem", { name: "properties.md", exact: true })
    .press("Enter");
  await page.getByRole("tab", { name: "属性" }).click();
  await expect(
    page
      .getByRole("region", { name: "属性 title" })
      .getByRole("textbox", { name: "値" }),
  ).toHaveValue("Edited title");
  await expect(
    page.getByRole("textbox", { name: "本文エディター" }),
  ).toContainText("title: Edited title");
});

test("reports invalid frontmatter positions without mutation controls", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: "invalid-properties.md", exact: true })
    .press("Enter");
  await page.getByRole("tab", { name: "属性" }).click();

  await expect(
    page.getByRole("region", { name: "属性", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(
    /\d+行\d+列のYAMLが不正です。本文を修正してください。/,
  );
  await expect(page.getByRole("region", { name: "属性を追加" })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /属性を追加|属性名を変更|属性を削除/ }),
  ).toHaveCount(0);
});
