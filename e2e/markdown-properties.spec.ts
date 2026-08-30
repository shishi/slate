import { expect, test } from "@playwright/test";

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
