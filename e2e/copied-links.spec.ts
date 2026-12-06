import { expect, test } from "@playwright/test";

test("copied internal links reach their original files when pasted into another folder", async ({
  page,
  context,
  request,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const suffix = crypto.randomUUID().slice(0, 8);
  const folder = `copy-destination-${suffix}`;
  expect(
    (
      await request.post("/api/v1/operations/create-directory", {
        data: {
          path: folder,
          operationId: crypto.randomUUID(),
          actor: "e2e",
          client: "copied-links",
        },
      })
    ).ok(),
  ).toBe(true);
  const names = [
    `copy-${suffix}`,
    `copy-${suffix}.md`,
    `A#B-${suffix}.md`,
    `dotted.name-${suffix}.md`,
  ];
  const expectedLinks = [
    `[copy-${suffix}](/copy-${suffix})`,
    `[copy-${suffix}](/copy-${suffix}.md)`,
    `[A#B-${suffix}](/A%23B-${suffix}.md)`,
    `[dotted.name-${suffix}](/dotted.name-${suffix}.md)`,
  ];
  const fixtures = new Map([[`${folder}/current.md`, "paste here"]]);
  for (const name of names) {
    fixtures.set(name, `# Original ${name}`);
    fixtures.set(`${folder}/${name}`, `# Wrong sibling ${name}`);
  }
  for (const [path, content] of fixtures) {
    expect(
      (
        await request.post("/api/v1/operations/upload", {
          params: {
            path,
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "copied-links",
          },
          headers: { "Content-Type": "application/octet-stream" },
          data: Buffer.from(content),
        })
      ).ok(),
    ).toBe(true);
  }
  await page.goto("/");
  for (const [index, name] of names.entries()) {
    await page
      .getByRole("treeitem", { name: `${name}（${name}）`, exact: true })
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "内部リンクをコピー", exact: true })
      .click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(expectedLinks[index]);
    await page
      .getByRole("button", { name: "クイックオープン", exact: true })
      .click();
    const picker = page.getByRole("dialog", { name: "クイックオープン" });
    await picker.getByRole("combobox").fill(`${folder}/current.md`);
    await picker.getByRole("option").first().click();
    await page.getByRole("button", { name: "編集", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await editor.fill("");
    await editor.press("Control+v");
    await expect(editor.locator(".cm-line").last()).toHaveText(
      expectedLinks[index],
    );
    await editor.press("Control+s");
    await expect
      .poll(async () =>
        (
          await request.get("/api/v1/content", {
            params: { path: `${folder}/current.md` },
          })
        ).text(),
      )
      .toContain(expectedLinks[index]);
    const scan = await request.post("/api/v1/scan");
    expect([202, 409]).toContain(scan.status());
    await expect
      .poll(async () => {
        const response = await request.get("/api/v1/references", {
          params: { path: `${folder}/current.md` },
        });
        const references = await response.json();
        return references.outgoing?.map(
          (link: { targetPath: string }) => link.targetPath,
        );
      })
      .toEqual([name]);
    await page.getByRole("button", { name: "プレビュー", exact: true }).click();
    await page.locator(".safe-preview a").click();
    await expect(page.locator(".editor-toolbar .document-path")).toHaveText(
      name,
    );
    if (name.endsWith(".md")) {
      await page
        .getByRole("button", { name: "プレビュー", exact: true })
        .click();
      await expect(page.locator(".safe-preview")).toHaveText(
        `Original ${name}`,
      );
    } else {
      await expect(
        page.getByRole("textbox", { name: "本文エディター" }),
      ).toHaveText(`# Original ${name}`);
    }
  }
});
