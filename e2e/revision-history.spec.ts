import { expect, test } from "@playwright/test";

test("save Undo and confirmed history restore Undo persist after reload", async ({
  page,
}) => {
  const mobile = process.env.SLATE_HISTORY_MOBILE === "1";
  if (mobile) await page.setViewportSize({ width: 390, height: 844 });
  const showHistory = async () => {
    if (mobile)
      await page
        .getByRole("button", { name: "右ペインを開く", exact: true })
        .click();
    await page.getByRole("tab", { name: "変更履歴", exact: true }).click();
  };
  const hideHistory = async () => {
    if (mobile)
      await page
        .getByRole("button", { name: "右ペインを閉じる", exact: true })
        .click();
  };
  const path = "history-journey.html";
  const read = async () =>
    (await page.request.get(`/api/v1/files?path=${path}`)).json();
  const created = await page.request.post("/api/v1/operations/create-file", {
    data: {
      operationId: crypto.randomUUID(),
      actor: "e2e",
      client: "playwright",
      path,
      content: "<p>initial history</p>",
    },
  });
  expect(created.ok()).toBe(true);
  await page.goto("/");
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  await page.getByRole("button", { name: "編集", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await editor.fill("<p>saved history</p>");
  await expect
    .poll(async () => (await read()).content)
    .toBe("<p>saved history</p>");
  await showHistory();
  const pane = page.getByRole("region", { name: "変更履歴", exact: true });
  await pane
    .getByRole("button", { name: "直前の保存・復元を取り消す" })
    .click();
  await page.getByRole("button", { name: "取り消しを実行" }).click();
  await expect
    .poll(async () => (await read()).content)
    .toBe("<p>initial history</p>");
  await expect(editor).toHaveText("<p>initial history</p>");
  await hideHistory();
  await editor.fill("<p>new current</p>");
  await expect
    .poll(async () => (await read()).content)
    .toBe("<p>new current</p>");
  await showHistory();
  await pane.getByRole("button", { name: "表示を更新" }).click();
  await pane
    .getByRole("button", { name: /user.*slate-web/ })
    .last()
    .click();
  await expect(
    page.getByRole("region", { name: "履歴と現在の比較" }),
  ).toContainText("saved history");
  await pane.getByRole("button", { name: "この版を復元" }).click();
  await page.getByRole("button", { name: "復元を実行" }).click();
  await expect
    .poll(async () => (await read()).content)
    .toBe("<p>saved history</p>");
  await expect(editor).toHaveText("<p>saved history</p>");
  await pane
    .getByRole("button", { name: "直前の保存・復元を取り消す" })
    .click();
  await page.getByRole("button", { name: "取り消しを実行" }).click();
  await expect
    .poll(async () => (await read()).content)
    .toBe("<p>new current</p>");
  await expect(editor).toHaveText("<p>new current</p>");
  const remote = await read();
  const replica = await page.evaluate(async (entryPath) => {
    const opening = indexedDB.open("slate");
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    const request = database
      .transaction("replica")
      .objectStore("replica")
      .get(entryPath);
    const record = await new Promise<{ revision: string; onlineOnly: boolean }>(
      (resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      },
    );
    database.close();
    return record;
  }, path);
  expect(replica.revision).toBe(remote.revision);
  expect(replica.onlineOnly).toBe(false);
  await page.reload();
  await expect(editor).toHaveText("<p>new current</p>");
  await showHistory();
  await expect(
    pane.getByText("restore_revision", { exact: false }),
  ).toBeVisible();
  const history = await (
    await page.request.get(`/api/v1/revisions?path=${path}`)
  ).json();
  expect(
    history.revisions.filter((row: { kind: string }) => row.kind === "undo"),
  ).toHaveLength(2);

  const undoIntentCount = async () =>
    page.evaluate(async () => {
      const opening = indexedDB.open("slate");
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        opening.onsuccess = () => resolve(opening.result);
        opening.onerror = () => reject(opening.error);
      });
      const request = database
        .transaction("undoIntents")
        .objectStore("undoIntents")
        .count();
      const count = await new Promise<number>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      database.close();
      return count;
    });
  await hideHistory();
  await editor.fill("<p>save before lost Undo response</p>");
  await expect
    .poll(async () => (await read()).content)
    .toBe("<p>save before lost Undo response</p>");
  await showHistory();
  await page.route("**/api/v1/operations/undo", async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.abort("failed");
  });
  await pane
    .getByRole("button", { name: "直前の保存・復元を取り消す" })
    .click();
  await page.getByRole("button", { name: "取り消しを実行" }).click();
  await expect.poll(undoIntentCount).toBe(1);
  await expect
    .poll(async () => (await read()).content)
    .toBe("<p>new current</p>");
  await page.unroute("**/api/v1/operations/undo");
  const afterUndo = await read();
  const external = await page.request.post("/api/v1/operations/save", {
    data: {
      operationId: crypto.randomUUID(),
      actor: "other-device",
      client: "playwright",
      path,
      baseRevision: afterUndo.revision,
      content: "<p>newer device revision</p>",
    },
  });
  expect(external.ok()).toBe(true);
  await page.reload();
  await expect.poll(undoIntentCount).toBe(0);
  await expect(editor).toHaveText("<p>newer device revision</p>");
  await showHistory();

  // Hold the successful server response while a real user edit arrives.
  let releaseResponse = () => {};
  let serverFinished = () => {};
  const heldResponse = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  const committed = new Promise<void>((resolve) => {
    serverFinished = resolve;
  });
  await page.route("**/api/v1/operations/restore-revision", async (route) => {
    const response = await route.fetch();
    serverFinished();
    await heldResponse;
    await route.fulfill({ response });
  });
  await pane
    .getByRole("button", { name: /user.*slate-web/ })
    .last()
    .click();
  await pane.getByRole("button", { name: "この版を復元" }).click();
  await page.getByRole("button", { name: "復元を実行" }).click();
  await committed;
  await hideHistory();
  await editor.fill("<p>typed during restore</p>");
  releaseResponse();
  await expect(editor).toHaveText("<p>typed during restore</p>");
  await expect
    .poll(async () => (await read()).content)
    .toBe("<p>saved history</p>");
  await expect(
    page.getByRole("region", { name: `同期競合: ${path}` }),
  ).toBeVisible();
  await expect(editor).toHaveText("<p>typed during restore</p>");
});
