import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

for (const collision of [false, true]) {
  test(`attaches an image offline and ${collision ? "exports both conflicting binaries" : "synchronizes its fixed link"}`, async ({
    context,
    page,
    request,
  }) => {
    const note = `offline-attachment-${collision}.html`;
    const name = `offline-attachment-${collision}.png`;
    const assetDirectory = `_assets/offline-e2e-${collision}`;
    const path = `${assetDirectory}/${name}`;
    expect(
      (
        await request.put("/api/v1/settings", { data: { assetDirectory } })
      ).ok(),
    ).toBe(true);
    const localBytes = await readFile(
      resolve(process.cwd(), "data/e2e-vault/image.png"),
    );
    const serverBytes = Buffer.from([1, 2, 255, 0]);
    expect(
      (
        await request.post("/api/v1/operations/create-file", {
          data: {
            operationId: crypto.randomUUID(),
            actor: "e2e",
            client: "playwright",
            path: note,
            content: "<p>offline attachment</p>",
          },
        })
      ).ok(),
    ).toBe(true);
    await page.goto("/");
    await page
      .getByRole("treeitem", { name: note, exact: true })
      .press("Enter");
    await page.getByRole("button", { name: "編集", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await expect
      .poll(() =>
        page.evaluate(() => navigator.serviceWorker.controller !== null),
      )
      .toBe(true);
    await context.setOffline(true);
    try {
      await page
        .getByLabel("添付ファイルを選択")
        .setInputFiles({ name, mimeType: "image/png", buffer: localBytes });
      await expect(editor).toContainText(path);
      await expect(page.locator(".save-state-current")).toHaveText(
        "この端末に保存済み・未同期",
      );
      await page.reload();
      await expect(editor).toContainText(path);
      expect(
        await page.evaluate(async (attachmentPath) => {
          const response = await fetch(
            `/api/v1/content?path=${encodeURIComponent(attachmentPath)}`,
          );
          return {
            status: response.status,
            bytes: [...new Uint8Array(await response.arrayBuffer())],
          };
        }, path),
      ).toEqual({ status: 200, bytes: [...localBytes] });
      expect(
        await page.evaluate(async (attachmentPath) => {
          const response = await fetch(
            `/api/v1/content?path=${encodeURIComponent(attachmentPath)}`,
            { headers: { Range: "bytes=1-3" } },
          );
          return {
            status: response.status,
            bytes: [...new Uint8Array(await response.arrayBuffer())],
          };
        }, path),
      ).toEqual({ status: 206, bytes: [...localBytes.subarray(1, 4)] });
      if (collision) {
        expect(
          (
            await request.post("/api/v1/operations/create-directory", {
              data: {
                operationId: crypto.randomUUID(),
                actor: "e2e",
                client: "playwright",
                path: assetDirectory,
              },
            })
          ).ok(),
        ).toBe(true);
        const existing = await request.post(
          `/api/v1/operations/upload?operationId=${crypto.randomUUID()}&actor=e2e&client=playwright&path=${encodeURIComponent(path)}&exactPath=true`,
          {
            headers: { "Content-Type": "application/octet-stream" },
            data: serverBytes,
          },
        );
        expect(existing.ok()).toBe(true);
      }
      await context.setOffline(false);
      if (collision) {
        await page.getByRole("treeitem", { name, exact: true }).press("Enter");
        await expect(
          page.getByText(
            "添付先に同じ名前のファイルがあります。両版を保持しています。ローカル版をダウンロードし、別の名前でアップロードできます。",
            { exact: true },
          ),
        ).toBeVisible();
        for (const [label, bytes] of [
          ["ローカル版をダウンロード", localBytes],
          ["サーバー版をダウンロード", serverBytes],
        ] as const) {
          const download = page.waitForEvent("download");
          await page.getByRole("button", { name: label, exact: true }).click();
          const downloaded = await download;
          expect(downloaded.suggestedFilename()).toBe(name);
          expect(await readFile((await downloaded.path()) as string)).toEqual(
            bytes,
          );
        }
        expect(
          await (
            await request.get(
              `/api/v1/content?path=${encodeURIComponent(path)}`,
            )
          ).body(),
        ).toEqual(serverBytes);
      } else {
        await expect
          .poll(async () => {
            const response = await request.get(
              `/api/v1/content?path=${encodeURIComponent(path)}`,
            );
            return response.ok()
              ? (await response.body()).equals(localBytes)
              : false;
          })
          .toBe(true);
        await expect
          .poll(
            async () =>
              (await (await request.get(`/api/v1/files?path=${note}`)).json())
                .content,
          )
          .toContain(path);
      }
    } finally {
      await context.setOffline(false);
      expect(
        (
          await request.put("/api/v1/settings", {
            data: { assetDirectory: "_assets" },
          })
        ).ok(),
      ).toBe(true);
    }
  });
}

test("attaches OS shared files offline and preserves bytes after consuming the inbox", async ({
  page,
  context,
  request,
}) => {
  const note = "offline-shared.html";
  const name = "offline-shared.bin";
  const bytes = [0, 255, 128, 1];
  expect(
    (
      await request.post("/api/v1/operations/create-file", {
        data: {
          operationId: crypto.randomUUID(),
          actor: "e2e",
          client: "playwright",
          path: note,
          content: "<p>shared offline</p>",
        },
      })
    ).ok(),
  ).toBe(true);
  await page.goto("/");
  await page.getByRole("treeitem", { name: note, exact: true }).press("Enter");
  await page.getByRole("button", { name: "編集", exact: true }).click();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.evaluate(
    async ({ name, bytes }) => {
      const cache = await caches.open("slate-shared-attachments");
      await cache.put(
        "/__slate-shares/offline-e2e/0",
        new Response(new Uint8Array(bytes), {
          headers: {
            "X-Slate-File-Name": encodeURIComponent(name),
            "Content-Type": "application/octet-stream",
          },
        }),
      );
      window.dispatchEvent(new Event("focus"));
    },
    { name, bytes },
  );
  const inbox = page.getByRole("region", {
    name: "共有されたファイル",
    exact: true,
  });
  await expect(inbox).toContainText(name);
  await context.setOffline(true);
  try {
    await inbox
      .getByRole("button", { name: "この文書の末尾に添付" })
      .click({ timeout: 2000 });
    await expect(inbox).toHaveCount(0);
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await expect(editor).toContainText(`_assets/${name}`);
    await page.reload();
    await expect(editor).toContainText(`_assets/${name}`);
    expect(
      await page.evaluate(async (name) => {
        const response = await fetch(
          `/api/v1/content?path=${encodeURIComponent(`_assets/${name}`)}`,
        );
        return [...new Uint8Array(await response.arrayBuffer())];
      }, name),
    ).toEqual(bytes);
    await context.setOffline(false);
    await expect
      .poll(async () => {
        const response = await request.get(
          `/api/v1/content?path=${encodeURIComponent(`_assets/${name}`)}`,
        );
        return response.ok() ? [...(await response.body())] : null;
      })
      .toEqual(bytes);
    await expect
      .poll(
        async () =>
          (await (await request.get(`/api/v1/files?path=${note}`)).json())
            .content,
      )
      .toContain(`_assets/${name}`);
  } finally {
    await context.setOffline(false);
  }
});

test("receives shared files, retains them offline and retries failed attachments", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.evaluate(() => {
    const form = document.createElement("form");
    form.action = "/share-target";
    form.method = "POST";
    form.enctype = "multipart/form-data";
    const input = document.createElement("input");
    input.type = "file";
    input.name = "files";
    input.multiple = true;
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["first share"], "shared-first.txt", { type: "text/plain" }),
    );
    transfer.items.add(
      new File([new Uint8Array([0, 255, 1])], "shared-second.bin", {
        type: "application/octet-stream",
      }),
    );
    input.files = transfer.files;
    form.append(input);
    document.body.append(form);
    form.submit();
  });
  const inbox = page.getByRole("region", {
    name: "共有されたファイル",
    exact: true,
  });
  await expect(inbox).toContainText("shared-first.txt");
  await expect(inbox).toContainText("shared-second.bin");
  await context.setOffline(true);
  await page.reload();
  await expect(inbox).toContainText("shared-second.bin");
  await expect(
    inbox.getByRole("button", { name: "この文書の末尾に添付" }),
  ).toBeDisabled();
  await context.setOffline(false);
  await page
    .getByRole("treeitem", { name: "attachment.md", exact: true })
    .press("Enter");
  const attempts: Array<{
    params: [string, string][];
    content: number[] | null;
    mediaType: string | undefined;
  }> = [];
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (
      request.method() === "POST" &&
      url.pathname === "/api/v1/operations/upload" &&
      url.searchParams.get("path")?.endsWith("shared-second.bin")
    ) {
      const body = request.postDataBuffer();
      attempts.push({
        params: [...url.searchParams].sort(([left], [right]) =>
          left.localeCompare(right),
        ),
        content: body === null ? null : [...body],
        mediaType: request.headers()["content-type"],
      });
    }
  });
  let holdRetry = false;
  let releaseUpload!: () => void;
  let uploadStarted!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  const started = new Promise<void>((resolve) => {
    uploadStarted = resolve;
  });
  // Any tab that starts online sends pending uploads, so fail them browser-wide.
  await context.route("**/api/v1/operations/upload?*", async (route) => {
    if (
      !new URL(route.request().url()).searchParams
        .get("path")
        ?.endsWith("shared-second.bin")
    ) {
      await route.continue();
    } else if (!holdRetry) await route.abort();
    else {
      uploadStarted();
      await held;
      await route.continue();
    }
  });
  await inbox.getByRole("button", { name: "この文書の末尾に添付" }).click();
  await expect(inbox).not.toContainText("shared-first.txt");
  await expect(inbox).toContainText("shared-second.bin");
  await expect(inbox).toContainText(
    "添付の結果を確認中です。元のファイルは保持しています。",
  );
  await expect(
    inbox.getByRole("button", { name: "この文書の末尾に添付" }),
  ).toBeEnabled();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await expect(editor).toContainText(
    "[shared-first.txt](_assets/shared-first.txt)",
  );
  const other = await context.newPage();
  await other.goto("/");
  await other
    .getByRole("treeitem", { name: "note.md", exact: true })
    .press("Enter");
  const otherInbox = other.getByRole("region", {
    name: "共有されたファイル",
    exact: true,
  });
  await expect(otherInbox).toContainText("shared-second.bin");
  holdRetry = true;
  await inbox.getByRole("button", { name: "この文書の末尾に添付" }).click();
  await started;
  await otherInbox
    .getByRole("button", { name: "この文書の末尾に添付" })
    .click();
  releaseUpload();
  await expect(inbox).toHaveCount(0);
  await expect(otherInbox).toHaveCount(0);
  expect(attempts.length).toBeGreaterThanOrEqual(2);
  for (const attempt of attempts) {
    expect(attempt.params).toEqual(attempts[0].params);
    expect(attempt.mediaType).toBe(attempts[0].mediaType);
    if (attempt.content !== null) expect(attempt.content).toEqual([0, 255, 1]);
  }
  test.info().annotations.push({
    type: "upload-body-observation",
    description: `${attempts.filter((attempt) => attempt.content !== null).length}/${attempts.length} request bodies captured. Uncaptured bodies are not compared; final file bytes are checked separately.`,
  });
  await expect(
    other.getByRole("textbox", { name: "本文エディター" }),
  ).not.toContainText("shared-second.bin");
  await other.close();
  await expect(editor).toContainText(
    "[shared-second.bin](_assets/shared-second.bin)",
  );
  expect(
    await readFile(
      resolve(process.cwd(), "data/e2e-vault/_assets/shared-second.bin"),
    ),
  ).toEqual(Buffer.from([0, 255, 1]));
});

test("uses shared nested attachment settings for picker, drop, and paste while retaining reuse and numbering", async ({
  page,
}) => {
  await page.goto("/");
  try {
    await page.getByRole("button", { name: "設定", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "設定" });
    await expect(settings.getByLabel("添付先フォルダー")).toHaveValue(
      "_assets",
    );
    await settings.getByLabel("添付先フォルダー").fill("media/picker-assets");
    await settings.getByRole("button", { name: "保存", exact: true }).click();
    await expect(settings.getByText("設定を保存しました。")).toBeVisible();
    await settings.getByRole("button", { name: "閉じる", exact: true }).click();
    await page.reload();
    await page.getByRole("button", { name: "設定", exact: true }).click();
    await expect(settings.getByLabel("添付先フォルダー")).toHaveValue(
      "media/picker-assets",
    );
    await expect(
      settings.getByRole("button", { name: "閉じる", exact: true }),
    ).toBeFocused();
    await settings.getByLabel("添付先フォルダー").press("Escape");
    await expect(settings).not.toBeVisible();
    await expect(
      page.getByRole("button", { name: "設定", exact: true }),
    ).toBeFocused();
    await page.getByRole("treeitem", { name: "attachment.md" }).press("Enter");
    const editor = page.getByRole("textbox", { name: "本文エディター" });
    await page.getByLabel("添付ファイルを選択").setInputFiles({
      name: "configured-picker.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("configured picker"),
    });
    await expect(editor).toContainText(
      "[configured-picker.txt](media/picker-assets/configured-picker.txt)",
    );

    const changed = await page.request.put("/api/v1/settings", {
      data: { assetDirectory: "media/next-assets" },
    });
    expect(changed.ok()).toBe(true);
    await editor.evaluate((element) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File(["configured drop"], "configured-drop.txt", {
          type: "text/plain",
        }),
      );
      element.dispatchEvent(
        new DragEvent("drop", { bubbles: true, dataTransfer: transfer }),
      );
    });
    await expect(editor).toContainText(
      "[configured-drop.txt](media/next-assets/configured-drop.txt)",
    );
    await page.getByLabel("添付ファイルを選択").setInputFiles({
      name: "configured-reused.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("configured drop"),
    });
    await expect(editor).toContainText(
      "[configured-reused.txt](media/next-assets/configured-drop.txt)",
    );
    await editor.evaluate((element) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File(["configured collision"], "configured-drop.txt", {
          type: "text/plain",
        }),
      );
      element.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, clipboardData: transfer }),
      );
    });
    await expect(editor).toContainText(
      "[configured-drop.txt](media/next-assets/configured-drop-2.txt)",
    );
    await expect(editor).toContainText(
      "[configured-picker.txt](media/picker-assets/configured-picker.txt)",
    );
    await expect(
      page.getByRole("treeitem", { name: "configured-drop-2.txt" }),
    ).toBeVisible();
  } finally {
    const restored = await page.request.put("/api/v1/settings", {
      data: { assetDirectory: "_assets" },
    });
    expect(restored.ok()).toBe(true);
  }
});

test("uploads arbitrary attachments, previews an image, and opens an attached PDF", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("treeitem", { name: "attachment.md" }).press("Enter");
  const fixtureRoot = resolve(process.cwd(), "data/e2e-vault");

  await page.getByLabel("添付ファイルを選択").setInputFiles([
    {
      name: "uploaded image.png",
      mimeType: "image/png",
      buffer: await readFile(resolve(fixtureRoot, "image.png")),
    },
    {
      name: "uploaded manual.pdf",
      mimeType: "application/pdf",
      buffer: await readFile(resolve(fixtureRoot, "guide.pdf")),
    },
    {
      name: "draft.swp",
      mimeType: "application/octet-stream",
      buffer: Buffer.from("temporary editor bytes"),
    },
  ]);

  await expect(page.getByText("3件のファイルを添付しました。")).toBeVisible();
  await expect(page.getByRole("treeitem", { name: "_assets" })).toBeVisible();
  await expect(
    page.getByRole("treeitem", { name: "uploaded image.png" }),
  ).toBeVisible();
  await expect(
    page.getByRole("treeitem", { name: "draft.swp_" }),
  ).toBeVisible();
  const editor = page.getByRole("textbox", { name: "本文エディター" });
  await expect(editor).toContainText(
    "![uploaded image.png](_assets/uploaded%20image.png)",
  );
  await expect(editor).toContainText(
    "[uploaded manual.pdf](_assets/uploaded%20manual.pdf)",
  );
  await expect(editor).toContainText("[draft.swp](_assets/draft.swp_)");

  await editor.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([new Uint8Array([0, 255, 42])], "dropped.bin", {
        type: "application/octet-stream",
      }),
    );
    element.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, dataTransfer: transfer }),
    );
    element.dispatchEvent(
      new DragEvent("drop", { bubbles: true, dataTransfer: transfer }),
    );
  });
  await expect(
    page.getByRole("treeitem", { name: "dropped.bin" }),
  ).toBeVisible();
  await expect(editor).toContainText("[dropped.bin](_assets/dropped.bin)");

  await editor.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["pasted"], "pasted.txt", { type: "text/plain" }),
    );
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        clipboardData: transfer,
      }),
    );
  });
  await expect(
    page.getByRole("treeitem", { name: "pasted.txt" }),
  ).toBeVisible();
  await expect(editor).toContainText("[pasted.txt](_assets/pasted.txt)");

  await page.getByRole("button", { name: "プレビュー", exact: true }).click();
  const image = page.getByRole("img", { name: "uploaded image.png" });
  await expect(image).toHaveAttribute(
    "src",
    "/api/v1/content?path=_assets%2Fuploaded%20image.png",
  );
  await expect
    .poll(() =>
      image.evaluate((element: HTMLImageElement) => ({
        height: element.naturalHeight,
        width: element.naturalWidth,
      })),
    )
    .toEqual({ height: 360, width: 640 });

  await page.getByRole("link", { name: "uploaded manual.pdf" }).click();
  await expect(
    page.getByRole("region", { name: "PDFビューアー" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "PDFビューアー" })
      .getByRole("link", { name: "ダウンロード" }),
  ).toHaveAttribute(
    "href",
    "/api/v1/content?path=_assets%2Fuploaded%20manual.pdf",
  );
  await expect(page.locator(".pdf-page .textLayer")).toContainText(
    "Slate PDF fixture",
  );
});
