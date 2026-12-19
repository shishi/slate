import { expect, type Locator, type Page } from "@playwright/test";

// After a server operation, Slate waits 500 ms. When the server finished but
// the device copy is still refreshing, it shows refreshPending. When the
// server has not answered yet, it shows confirmationPending and keeps the
// request queued. Both finish in the background.
export const refreshPending =
  "操作はサーバーで完了しました。最新の表示には自動で切り替わります。ほかの作業を続けられます。";
export const confirmationPending =
  "操作の結果を確認できていません。要求は端末に保持しています。同期の詳細から送信を再試行して確認できます。";

/** Waits until a submitted operation's dialog closes, closing it when it stayed open only to report background completion. */
export async function closeAfterServerCompletion(
  dialog: Locator,
): Promise<void> {
  const pending = dialog
    .getByText(refreshPending, { exact: true })
    .or(dialog.getByText(confirmationPending, { exact: true }));
  await expect
    .poll(async () =>
      (await dialog.count()) === 0
        ? "closed"
        : (await pending.count()) > 0
          ? "pending"
          : "unsettled",
    )
    .toMatch(/^(closed|pending)$/);
  if (await dialog.count())
    await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

/** Expects a Trash restore to show its entry, opening the file list when background completion kept Trash open. */
export async function expectRestoredEntry(
  page: Page,
  entry: Locator,
): Promise<void> {
  await expect(
    entry
      .or(page.getByText(refreshPending, { exact: true }))
      .or(page.getByText(confirmationPending, { exact: true }))
      .first(),
  ).toBeVisible();
  if (!(await entry.isVisible()))
    await page
      .getByRole("button", { name: "ファイルを表示", exact: true })
      .click();
  await expect(entry).toBeVisible();
}

/** Matches the notice of a completed operation, or a notice that it completes in the background. */
export function completionNotice(page: Page, text: string): Locator {
  return page
    .getByText(text, { exact: true })
    .or(page.getByText(refreshPending, { exact: true }))
    .or(page.getByText(confirmationPending, { exact: true }))
    .first();
}
