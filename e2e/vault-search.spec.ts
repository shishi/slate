import { expect, test } from "@playwright/test";
import {
  closeAfterServerCompletion,
  completionNotice,
} from "./operation-refresh";

test("searches and replaces within a directory online and searches cached contents offline", async ({
  page,
  request,
}) => {
  const paths = [
    "scope-context/scope-one.html",
    "scope-context/nested/scope-two.html",
    "scope-context-other/scope-three.html",
  ];
  for (const path of [
    "scope-context",
    "scope-context/nested",
    "scope-context-other",
  ]) {
    expect(
      (
        await request.post("/api/v1/operations/create-directory", {
          data: {
            path,
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "search-scope",
          },
        })
      ).ok(),
    ).toBe(true);
  }
  for (const path of paths) {
    expect(
      (
        await request.post("/api/v1/operations/create-file", {
          data: {
            path,
            content: "Ruby scope",
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "search-scope",
          },
        })
      ).ok(),
    ).toBe(true);
  }
  await page.goto("/");
  for (const path of ["scope-context", "nested", "scope-context-other"]) {
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("ArrowRight");
  }
  for (const path of paths) {
    await page
      .getByRole("treeitem", { name: path.split("/").at(-1), exact: true })
      .press("Enter");
    await page.getByRole("button", { name: "編集", exact: true }).click();
    await expect(
      page.getByRole("textbox", { name: "本文エディター", exact: true }),
    ).toContainText("Ruby scope");
  }
  await page.getByRole("button", { name: "全文検索", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "全文検索", exact: true });
  const query = dialog.getByRole("textbox", { name: "検索語", exact: true });
  const scope = dialog.getByRole("textbox", {
    name: "検索対象パス",
    exact: true,
  });
  await scope.fill("scope-context/");
  await query.fill("Ruby");
  await expect(dialog.locator("ol > li")).toHaveCount(2);
  await expect(
    dialog.getByRole("button", { name: /scope-context-other/ }),
  ).toHaveCount(0);
  await dialog
    .getByRole("checkbox", { name: "正規表現（RE2）", exact: true })
    .check();
  await expect(dialog.locator("ol > li")).toHaveCount(2);
  await dialog
    .getByRole("textbox", { name: "置換後", exact: true })
    .fill("Garnet");
  let outsideReads = 0;
  await page.route(
    (url) =>
      url.pathname === "/api/v1/files" &&
      url.searchParams.get("path") === paths[2],
    async (route) => {
      outsideReads += 1;
      await route.abort();
    },
  );
  await dialog
    .getByRole("button", { name: "置換をプレビュー", exact: true })
    .click();
  await expect(
    dialog.getByText("2件の候補、2件を選択", { exact: true }),
  ).toBeVisible();
  expect(outsideReads).toBe(0);
  await dialog
    .getByRole("button", { name: "選択した候補を置換", exact: true })
    .click();
  await closeAfterServerCompletion(dialog);
  for (const path of paths)
    await expect
      .poll(
        async () =>
          (
            await (
              await request.get("/api/v1/files", { params: { path } })
            ).json()
          ).content,
      )
      .toBe(path.startsWith("scope-context/") ? "Garnet scope" : "Ruby scope");
  // The offline search below needs the device copy, which may still be refreshing.
  await page
    .getByRole("treeitem", { name: "scope-one.html", exact: true })
    .press("Enter");
  await expect(
    page.getByRole("textbox", { name: "本文エディター", exact: true }),
  ).toContainText("Garnet scope");
  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    )
    .toBe(true);
  await page.context().setOffline(true);
  await page.getByRole("button", { name: "全文検索", exact: true }).click();
  await dialog
    .getByRole("checkbox", { name: "正規表現（RE2）", exact: true })
    .uncheck();
  await scope.fill("scope-context/");
  await query.fill("scope");
  await expect(dialog.locator("ol > li")).toHaveCount(2);
  await expect(
    dialog.getByText("この端末に保持したファイルを検索しています。", {
      exact: true,
    }),
  ).toBeVisible();
  await scope.fill(paths[0]);
  await expect(dialog.locator("ol > li")).toHaveCount(1);
  await dialog.getByRole("button", { name: new RegExp(paths[0]) }).click();
  await expect(dialog).not.toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "本文エディター", exact: true }),
  ).toContainText("Garnet scope");
});

test("selects Vault-wide replacement candidates, undoes all files and refuses a stale batch", async ({
  page,
  request,
}) => {
  const paths = ["batch-replace-one.html", "batch-replace-two.html"];
  const sources = ["VaultBatch1 VaultBatch2", "VaultBatch3"];
  for (const [index, path] of paths.entries()) {
    expect(
      (
        await request.post("/api/v1/operations/create-file", {
          data: {
            path,
            content: sources[index],
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "batch-replace",
          },
        })
      ).ok(),
    ).toBe(true);
  }
  await page.goto("/");
  await page
    .getByRole("treeitem", { name: paths[0], exact: true })
    .press("Enter");
  const dialog = page.getByRole("dialog", { name: "全文検索", exact: true });
  const preview = async (holdRead = false) => {
    await page.getByRole("button", { name: "全文検索", exact: true }).click();
    await dialog
      .getByRole("checkbox", { name: "正規表現（RE2）", exact: true })
      .check();
    await dialog
      .getByRole("textbox", { name: "検索語", exact: true })
      .fill("VaultBatch(\\d)");
    await dialog
      .getByRole("textbox", { name: "置換後", exact: true })
      .fill("BatchDone$1");
    await expect(dialog.locator("ol > li")).toHaveCount(2);
    await expect(
      dialog.getByRole("status").filter({ hasText: "検索中です。" }),
    ).toHaveCount(0);
    const submit = dialog.getByRole("button", {
      name: "置換をプレビュー",
      exact: true,
    });
    const release = Promise.withResolvers<void>();
    let readHeld = false;
    if (holdRead) {
      await page.route(
        "**/api/v1/files?path=batch-replace-one.html",
        async (route) => {
          readHeld = true;
          await release.promise;
          await route.continue();
        },
      );
      await submit.evaluate((button) => {
        button.addEventListener(
          "click",
          () => {
            const started = performance.now();
            const dialog = button.closest("dialog");
            if (!dialog) throw new Error("Search dialog is missing");
            const observer = new MutationObserver(() => {
              const processing = [
                ...dialog.querySelectorAll('[role="status"]'),
              ].some((status) => status.textContent === "処理中…");
              if (!processing) return;
              observer.disconnect();
              requestAnimationFrame(() =>
                requestAnimationFrame(() => {
                  button.dataset.feedbackMs = String(
                    performance.now() - started,
                  );
                }),
              );
            });
            observer.observe(dialog, {
              childList: true,
              characterData: true,
              subtree: true,
            });
          },
          { once: true },
        );
      });
    }
    try {
      await submit.click();
      if (holdRead) {
        const processing = dialog.getByRole("status").filter({
          hasText: "処理中…",
        });
        await expect(processing).toBeVisible({ timeout: 200 });
        await expect(submit).toHaveAttribute("data-feedback-ms", /\d/, {
          timeout: 200,
        });
        const feedbackMs = Number(
          await submit.getAttribute("data-feedback-ms"),
        );
        expect(
          feedbackMs,
          "preview click feedback must appear within 200 ms",
        ).toBeLessThanOrEqual(200);
        console.info(
          `Replacement preview feedback: ${feedbackMs.toFixed(1)} ms`,
        );
        await expect.poll(() => readHeld).toBe(true);
        // Check while the read is held: the client abandons reads after 1.5 s.
        await expect(processing).toBeVisible();
        await expect(submit).toBeDisabled();
      }
    } finally {
      release.resolve();
      if (holdRead) await page.unrouteAll({ behavior: "wait" });
    }
    await expect(
      dialog.getByRole("checkbox", { name: "置換候補3", exact: true }),
    ).toBeVisible();
  };
  await preview(true);
  await dialog
    .getByRole("checkbox", { name: "置換候補2", exact: true })
    .uncheck();
  const comparison = dialog.getByRole("region", {
    name: "置換前と置換後の比較",
    exact: true,
  });
  await expect(comparison.locator(".cm-editor").nth(1)).toContainText(
    "BatchDone1 VaultBatch2",
  );
  await dialog
    .getByRole("combobox", { name: "差分を表示するファイル", exact: true })
    .selectOption("1");
  await expect(comparison.locator(".cm-editor").nth(1)).toContainText(
    "BatchDone3",
  );
  await dialog
    .getByRole("button", { name: "選択した候補を置換", exact: true })
    .click();
  const content = async (path: string) =>
    (await (await request.get("/api/v1/files", { params: { path } })).json())
      .content;
  await closeAfterServerCompletion(dialog);
  for (const [index, path] of paths.entries())
    await expect
      .poll(() => content(path))
      .toBe(index === 0 ? "BatchDone1 VaultBatch2" : "BatchDone3");
  await page.locator(".operation-notice summary").press("Escape");
  await page.locator(".operation-notice summary").click();
  await page
    .getByRole("button", { name: "ファイル操作を元に戻す", exact: true })
    .click();
  await expect(
    completionNotice(page, "ファイル操作を元に戻しました。"),
  ).toBeVisible();
  for (const [index, path] of paths.entries())
    await expect.poll(() => content(path)).toBe(sources[index]);
  await preview();
  const other = await (
    await request.get("/api/v1/files", { params: { path: paths[1] } })
  ).json();
  expect(
    (
      await request.post("/api/v1/operations/save", {
        data: {
          path: paths[1],
          baseRevision: other.revision,
          content: "external",
          operationId: crypto.randomUUID(),
          actor: "other",
          client: "other-device",
          autoMerge: false,
        },
      })
    ).ok(),
  ).toBe(true);
  await dialog
    .getByRole("button", { name: "選択した候補を置換", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText("置換できませんでした");
  expect(
    (
      await (
        await request.get("/api/v1/files", { params: { path: paths[0] } })
      ).json()
    ).content,
  ).toBe(sources[0]);
  expect(
    (
      await (
        await request.get("/api/v1/files", { params: { path: paths[1] } })
      ).json()
    ).content,
  ).toBe("external");
});

test("previews selected current-file replacements and refuses a changed revision", async ({
  page,
  request,
}) => {
  const path = "regex-replace.html";
  const source = "<p>日本語 1234 / 日本語 5678</p>";
  expect(
    (
      await request.post("/api/v1/operations/create-file", {
        data: {
          path,
          content: source,
          operationId: crypto.randomUUID(),
          actor: "e2e",
          client: "replace",
        },
      })
    ).ok(),
  ).toBe(true);
  await page.goto("/");
  await page.getByRole("treeitem", { name: path, exact: true }).press("Enter");
  await page.getByRole("button", { name: "全文検索", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "全文検索", exact: true });
  await dialog
    .getByRole("checkbox", { name: "正規表現（RE2）", exact: true })
    .check();
  await dialog
    .getByRole("checkbox", { name: "現在のファイルだけ", exact: true })
    .check();
  await dialog
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill("(日本語) (\\d{4})");
  await dialog
    .getByRole("textbox", { name: "置換後", exact: true })
    .fill("$1 [$2]");
  await dialog
    .getByRole("button", { name: "置換をプレビュー", exact: true })
    .click();
  await dialog
    .getByRole("checkbox", { name: "置換候補2", exact: true })
    .uncheck();
  const comparison = dialog.getByRole("region", {
    name: "置換前と置換後の比較",
    exact: true,
  });
  await expect(comparison.locator(".cm-editor").nth(1)).toContainText(
    "日本語 [1234] / 日本語 5678",
  );
  await dialog
    .getByRole("button", { name: "選択した候補を置換", exact: true })
    .click();
  await closeAfterServerCompletion(dialog);
  // The next preview reads the open document, which a pending refresh updates.
  await expect(
    page
      .frameLocator('iframe[title="HTML プレビュー"]')
      .getByText("日本語 [1234] / 日本語 5678", { exact: true }),
  ).toBeVisible();
  const after = await (
    await request.get("/api/v1/files", { params: { path } })
  ).json();
  expect(after.content).toBe("<p>日本語 [1234] / 日本語 5678</p>");
  await page.getByRole("button", { name: "全文検索", exact: true }).click();
  await dialog
    .getByRole("checkbox", { name: "正規表現（RE2）", exact: true })
    .check();
  await dialog
    .getByRole("checkbox", { name: "現在のファイルだけ", exact: true })
    .check();
  await dialog
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill("日本語");
  await dialog
    .getByRole("textbox", { name: "置換後", exact: true })
    .fill("changed");
  await dialog
    .getByRole("button", { name: "置換をプレビュー", exact: true })
    .click();
  expect(
    (
      await request.post("/api/v1/operations/save", {
        data: {
          path,
          content: "external content",
          baseRevision: after.revision,
          operationId: crypto.randomUUID(),
          actor: "e2e",
          client: "other-device",
        },
      })
    ).ok(),
  ).toBe(true);
  await dialog
    .getByRole("button", { name: "選択した候補を置換", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText("置換できませんでした");
  expect(
    (await (await request.get("/api/v1/files", { params: { path } })).json())
      .content,
  ).toBe("external content");
});

test("full-text search agrees with the server and prioritizes offline edits", async ({
  page,
  request,
}) => {
  for (const [path, content] of [
    ["search-alpha.html", "<p>日本語 <strong>赤い</strong> 花 &amp; 件</p>"],
    ["search-beta.html", "<p>日本語 赤い花</p>"],
    [
      "search-tagged.md",
      "---\ntitle: search metadata\ntags: [work/team]\nstatus: done\n---\n# heading\n本文",
    ],
  ]) {
    expect(
      (
        await request.post("/api/v1/operations/create-file", {
          data: {
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "playwright",
            path,
            content,
          },
        })
      ).ok(),
    ).toBe(true);
  }
  const query = '日本語 "赤い 花"';
  const response = await request.get("/api/v1/search", { params: { query } });
  expect(response.ok()).toBe(true);
  const server = await response.json();
  expect(server.results.map((result: { path: string }) => result.path)).toEqual(
    ["search-alpha.html"],
  );
  await page.goto("/");
  await page.getByRole("button", { name: "全文検索", exact: true }).click();
  const search = page.getByRole("dialog", { name: "全文検索", exact: true });
  await search
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill(query);
  await expect(
    search.getByRole("button", { name: /search-alpha.html/ }),
  ).toHaveCount(1);
  await expect(
    search.getByRole("button", { name: /search-beta.html/ }),
  ).toHaveCount(0);
  await expect(search.locator("mark")).toContainText("日本語");
  const pattern = "日本語 (?:<strong>)?赤い";
  const regexResponse = await request.get("/api/v1/search", {
    params: { query: pattern, mode: "regex" },
  });
  expect(
    (await regexResponse.json()).results
      .map((result: { path: string }) => result.path)
      .sort(),
  ).toEqual(["search-alpha.html", "search-beta.html"]);
  expect(
    (
      await (
        await request.get("/api/v1/search", {
          params: { query: pattern, mode: "regex", path: "search-alpha.html" },
        })
      ).json()
    ).results.map((result: { path: string }) => result.path),
  ).toEqual(["search-alpha.html"]);
  expect(
    (
      await request.get("/api/v1/search", {
        params: { query: "(?=日本語)", mode: "regex" },
      })
    ).status(),
  ).toBe(400);
  await search
    .getByRole("checkbox", { name: "正規表現（RE2）", exact: true })
    .check();
  await search
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill(pattern);
  await expect(
    search.getByRole("button", { name: /search-alpha.html/ }),
  ).toHaveCount(1);
  await expect(
    search.getByRole("button", { name: /search-beta.html/ }),
  ).toHaveCount(1);
  await search
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill("(?=日本語)");
  await expect(search.getByRole("alert")).toContainText(
    "RE2で使える正規表現を入力してください",
  );
  await search
    .getByRole("checkbox", { name: "正規表現（RE2）", exact: true })
    .uncheck();
  const filtered = "ext:md tags:work property:status=done";
  expect(
    (
      await (
        await request.get("/api/v1/search", { params: { query: filtered } })
      ).json()
    ).results.map((result: { path: string }) => result.path),
  ).toEqual(["search-tagged.md"]);
  await search
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill(filtered);
  await expect(
    search.getByRole("button", { name: /search-tagged.md/ }),
  ).toHaveCount(1);
  await expect(
    search.getByRole("button", { name: /search-alpha.html/ }),
  ).toHaveCount(0);
  await search.getByRole("button", { name: /search-tagged.md/ }).click();
  await page.getByRole("button", { name: "編集", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    )
    .toBe(true);
  await page.context().setOffline(true);
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await editor.fill(
    "---\ntitle: local metadata\ntags: [personal]\nstatus: draft\n---\n未同期だけの検索 👩‍💻",
  );
  await expect(page.locator(".save-state-current")).toHaveText(
    "この端末に保存済み・未同期",
  );
  await page.getByRole("button", { name: "全文検索", exact: true }).click();
  await search
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill("tags:personal property:status=draft 未同期 👩‍💻");
  await expect(
    search.getByRole("button", { name: /search-tagged.md/ }),
  ).toHaveCount(1);
  await expect(
    search.getByText("この端末に保持したファイルを検索しています。", {
      exact: true,
    }),
  ).toBeVisible();
  await search
    .getByRole("checkbox", { name: "正規表現（RE2）", exact: true })
    .check();
  await search
    .getByRole("checkbox", { name: "現在のファイルだけ", exact: true })
    .check();
  await search.getByRole("textbox", { name: "検索語", exact: true }).fill(".*");
  await expect(search.locator("ol > li")).toHaveCount(1);
  await search
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill("未同期.*👩‍💻");
  await expect(
    search.getByRole("button", { name: /search-tagged.md/ }),
  ).toHaveCount(1);
  await expect(search.locator("mark")).toContainText("未同期だけの検索 👩‍💻");
  await search.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "全文検索", exact: true }).click();
  await expect(
    search.getByRole("checkbox", { name: "正規表現（RE2）", exact: true }),
  ).toBeChecked();
  await expect(
    search.getByRole("checkbox", { name: "現在のファイルだけ", exact: true }),
  ).toBeChecked();
  await search.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.reload();
  await page.getByRole("button", { name: "全文検索", exact: true }).click();
  await expect(
    search.getByRole("checkbox", { name: "正規表現（RE2）", exact: true }),
  ).toBeChecked();
  await expect(
    search.getByRole("checkbox", { name: "現在のファイルだけ", exact: true }),
  ).toBeChecked();
  await search.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "設定", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "設定", exact: true });
  await expect(
    settings.getByRole("checkbox", { name: "検索に正規表現を使う" }),
  ).toHaveCount(0);
  await expect(
    settings.getByRole("checkbox", { name: "検索を現在のファイルに絞る" }),
  ).toHaveCount(0);
  await settings.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "全文検索", exact: true }).click();
  await expect(
    search.getByRole("checkbox", { name: "正規表現（RE2）", exact: true }),
  ).toBeChecked();
  await expect(
    search.getByRole("checkbox", { name: "現在のファイルだけ", exact: true }),
  ).toBeChecked();
  await search
    .getByRole("checkbox", { name: "正規表現（RE2）", exact: true })
    .uncheck();
  await search
    .getByRole("textbox", { name: "検索語", exact: true })
    .fill(filtered);
  await expect(
    search.getByRole("button", { name: /search-tagged.md/ }),
  ).toHaveCount(0);
  await expect(
    search.getByText("一致するファイルがありません", { exact: true }),
  ).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/operations/save", async (route) => {
    await held;
    await route.continue();
  });
  try {
    await page.context().setOffline(false);
    await search
      .getByRole("textbox", { name: "検索語", exact: true })
      .fill("tags:personal property:status=draft 未同期 👩‍💻");
    await expect(
      search.getByRole("button", { name: /search-tagged.md/ }),
    ).toHaveCount(1);
    await expect(
      search.getByText("未同期の内容", { exact: true }),
    ).toBeVisible();
    await search
      .getByRole("textbox", { name: "検索語", exact: true })
      .fill(filtered);
    await expect(
      search.getByText("一致するファイルがありません", { exact: true }),
    ).toBeVisible();
    expect(
      (
        await (
          await request.get("/api/v1/search", { params: { query: filtered } })
        ).json()
      ).results.map((result: { path: string }) => result.path),
    ).toEqual(["search-tagged.md"]);
  } finally {
    release();
  }
});
