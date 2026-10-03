import { readFile, rm, utimes, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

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
    const editor = page.getByRole("textbox", { name: "ソースエディター" });
    await expect(editor).toContainText(`updated_at: ${modified}`);
    await expect(page.getByText("同期済み", { exact: true })).toBeVisible();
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
      page.getByRole("textbox", { name: "ソースエディター" }),
    ).toContainText(`updated_at: ${modified}`);
    await expect(
      page.getByRole("textbox", { name: "ソースエディター" }),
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
    name: "プロパティー title",
  });
  const sourceEditor = page.getByRole("textbox", {
    name: "ソースエディター",
  });
  const propertiesPane = page.getByRole("region", {
    name: "属性",
    exact: true,
  });
  const [editorBox, propertiesBox] = await Promise.all([
    sourceEditor.boundingBox(),
    propertiesPane.boundingBox(),
  ]);
  expect(editorBox).not.toBeNull();
  expect(propertiesBox).not.toBeNull();
  expect(propertiesBox?.x).toBeGreaterThan(
    (editorBox?.x ?? 0) + (editorBox?.width ?? 0),
  );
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
  await expect(page.getByText("同期済み", { exact: true })).toBeVisible();

  await page.reload();
  await page
    .getByRole("treeitem", { name: "properties.md", exact: true })
    .press("Enter");
  await page.getByRole("tab", { name: "属性" }).click();
  await expect(
    page
      .getByRole("region", { name: "プロパティー title" })
      .getByRole("textbox", { name: "値" }),
  ).toHaveValue("Edited title");
  await expect(
    page.getByRole("textbox", { name: "ソースエディター" }),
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
    /\d+行\d+列のYAMLが不正です。ソースを修正してください。/,
  );
  await expect(page.getByRole("region", { name: "属性を追加" })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /属性を追加|属性名を変更|属性を削除/ }),
  ).toHaveCount(0);
});
