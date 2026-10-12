import { expect, test } from "@playwright/test";

for (const width of [1280, 390]) {
  test(`history and trash previews allow consecutive selection at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const path = `preview-${width}.html`;
    const operation = async (kind: string, data: object) => {
      const response = await page.request.post(`/api/v1/operations/${kind}`, {
        data: {
          operationId: crypto.randomUUID(),
          actor: "e2e",
          client: "preview",
          ...data,
        },
      });
      expect(response.ok()).toBe(true);
      return response.json();
    };
    await operation("create-file", { path, content: "first version" });
    const first = await (
      await page.request.get("/api/v1/files", { params: { path } })
    ).json();
    await operation("save", {
      path,
      baseRevision: first.revision,
      content: "second version",
    });
    const second = await (
      await page.request.get("/api/v1/files", { params: { path } })
    ).json();
    await operation("save", {
      path,
      baseRevision: second.revision,
      content: "current version",
    });
    await page.goto("/");
    if (width < 800)
      await page
        .getByRole("button", { name: "ファイル一覧を開く", exact: true })
        .click();
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    if (width < 800)
      await page
        .getByRole("button", { name: "右ペインを開く", exact: true })
        .click();
    await page.getByRole("tab", { name: "変更履歴", exact: true }).click();
    const history = page.getByRole("region", { name: "変更履歴", exact: true });
    await history
      .getByRole("button", { name: new RegExp(first.revision.slice(0, 8)) })
      .click();
    const diff = page.getByRole("dialog", {
      name: "履歴と現在の比較",
      exact: true,
    });
    await expect(diff).toContainText("first version");
    await history
      .getByRole("button", { name: new RegExp(second.revision.slice(0, 8)) })
      .click();
    await expect(diff).toContainText("second version");
    await expect(diff).not.toContainText("first version");
    await diff.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(diff).toBeHidden();
    await history
      .getByRole("button", { name: new RegExp(second.revision.slice(0, 8)) })
      .click();
    await expect(diff).toContainText("second version");
    await page.keyboard.press("Escape");
    await expect(diff).toBeHidden();

    const other = `preview-other-${width}.html`;
    await operation("create-file", {
      path: other,
      content: "other trash content",
    });
    for (const target of [path, other]) {
      const file = await (
        await page.request.get("/api/v1/files", { params: { path: target } })
      ).json();
      await operation("trash", { path: target, baseRevision: file.revision });
    }
    await page.reload();
    if (width < 800)
      await page
        .getByRole("button", { name: "ファイル一覧を開く", exact: true })
        .click();
    await page
      .getByRole("button", { name: "ごみ箱を開く", exact: true })
      .click();
    const trash = page.getByRole("region", { name: "ごみ箱", exact: true });
    await trash.getByRole("option").filter({ hasText: path }).click();
    const preview = page.getByRole("dialog", {
      name: "ごみ箱の内容",
      exact: true,
    });
    await expect(preview).toContainText("current version");
    await trash.getByRole("option").filter({ hasText: other }).click();
    await expect(preview).toContainText("other trash content");
    await expect(preview).not.toContainText("current version");
    await trash.getByRole("option").filter({ hasText: path }).click();
    await expect(preview).toContainText("current version");
    await page.screenshot({ path: `/tmp/slate-preview-${width}.png` });
    await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();
  });
}
