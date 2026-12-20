import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { reportTiming } from "../shared/test-timing";
import { confirmationPending } from "./operation-refresh";

const vault = resolve(process.cwd(), "data/e2e-vault");

async function prepareMove(page: Page, source: string, destination: string) {
  await page
    .getByRole("treeitem", { name: source.split("/").at(-1), exact: true })
    .locator(":scope > .tree-entry-label")
    .click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "名前変更・移動", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "名前変更・移動" });
  await dialog.getByRole("textbox").fill(destination);
  return dialog;
}

for (const delayed of [false, true]) {
  test(`renames an externally copied folder using the server's current files${delayed ? " after a slow preview" : ""}`, async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(60_000);
    const parent = delayed ? "copied-slow" : "copied-fast";
    const source = `${parent}/_evidence`;
    const destination = `${parent}/evidence-renamed`;
    const reference = `${parent}/reference.md`;
    const staging = await mkdtemp(resolve(tmpdir(), "slate-copy-acceptance-"));
    const seed = Buffer.from("Original evidence\n日本語\n");
    const expected = new Map<string, Buffer>([["seed.txt", seed]]);
    try {
      await mkdir(resolve(vault, source), { recursive: true });
      await writeFile(resolve(vault, source, "seed.txt"), seed);
      await writeFile(
        resolve(vault, reference),
        `[evidence](_evidence/seed.txt)\n`,
      );
      await page.goto("/");
      await page
        .getByRole("treeitem", { name: parent, exact: true })
        .press("ArrowRight");
      await expect(
        page.getByRole("treeitem", { name: "_evidence", exact: true }),
      ).toBeVisible();
      await page
        .getByRole("treeitem", { name: "seed.txt", exact: true })
        .press("Enter");
      await expect(page.locator(".save-state-current")).toHaveText("同期済み");

      const count = delayed ? 175 : 2;
      for (let index = 0; index < count; index++) {
        const name = `copied-${index}.bin`;
        const bytes = Buffer.alloc(delayed ? 64 * 1024 : 32, index % 256);
        bytes.writeUInt32LE(index);
        expected.set(name, bytes);
        await writeFile(resolve(staging, name), bytes);
      }
      await mkdir(resolve(staging, "empty"));
      await cp(staging, resolve(vault, source), { recursive: true });

      let serverConfirmation: string | undefined;
      const confirmationIds: string[] = [];
      page.on("request", (outgoing) => {
        if (outgoing.url().endsWith("/api/v1/operations/move")) {
          confirmationIds.push(outgoing.postDataJSON().confirmationId);
        }
      });
      await page.route("**/api/v1/operations/move-preview", async (route) => {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        serverConfirmation = (await response.json()).confirmationId;
        if (delayed) await new Promise((resolve) => setTimeout(resolve, 2_500));
        await route.fulfill({ response });
      });
      const dialog = await prepareMove(page, source, destination);
      await dialog
        .getByRole("button", { name: "移動", exact: true })
        .evaluate((button) => {
          const timing = { start: 0, reaction: 0, preview: 0 };
          Object.assign(window, { copyMoveTiming: timing });
          button.addEventListener(
            "click",
            () => {
              timing.start = performance.now();
            },
            { once: true },
          );
          const observer = new MutationObserver(() => {
            if (!timing.reaction && button.hasAttribute("disabled"))
              timing.reaction = performance.now();
            if (button.textContent === "リンクを更新して移動") {
              timing.preview = performance.now();
              observer.disconnect();
            }
          });
          observer.observe(button, {
            attributes: true,
            childList: true,
            subtree: true,
          });
        });
      await dialog.getByRole("button", { name: "移動", exact: true }).click();
      await expect(
        dialog.getByRole("button", {
          name: "リンクを更新して移動",
          exact: true,
        }),
      ).toBeVisible({ timeout: 10_000 });
      const timing = await page.evaluate(
        () =>
          (
            window as unknown as {
              copyMoveTiming: {
                start: number;
                reaction: number;
                preview: number;
              };
            }
          ).copyMoveTiming,
      );
      expect(timing.reaction).toBeGreaterThan(timing.start);
      reportTiming("preview feedback", timing.reaction - timing.start, 100);
      if (!delayed)
        reportTiming("preview", timing.preview - timing.start, 2_000);
      else expect(timing.preview - timing.start).toBeGreaterThanOrEqual(2_500);
      await dialog
        .getByRole("button", { name: "リンクを更新して移動", exact: true })
        .evaluate((button) => {
          const timing = { start: 0, usable: 0 };
          Object.assign(window, { copyMoveConfirmationTiming: timing });
          button.addEventListener(
            "click",
            () => {
              timing.start = performance.now();
            },
            { once: true },
          );
          const observer = new MutationObserver(() => {
            if (
              !document.querySelector("dialog[open]") &&
              document.querySelector(
                '[role="treeitem"][aria-label="evidence-renamed"]',
              )
            ) {
              timing.usable = performance.now();
              observer.disconnect();
            }
          });
          observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
          });
        });
      await dialog
        .getByRole("button", { name: "リンクを更新して移動", exact: true })
        .click();
      // A move the server takes over 1.5 s to confirm is reported as
      // unconfirmed; syncing the Vault resends the kept request.
      const unconfirmed = dialog.getByText(confirmationPending, {
        exact: true,
      });
      await expect
        .poll(async () =>
          (await dialog.count()) === 0
            ? "closed"
            : (await unconfirmed.count()) > 0
              ? "unconfirmed"
              : "unsettled",
        )
        .toMatch(/^(closed|unconfirmed)$/);
      if (await dialog.count()) {
        await dialog
          .getByRole("button", { name: "キャンセル", exact: true })
          .click();
        await page.getByRole("button", { name: /^Vault 全体を同期/ }).click();
      }
      await expect(dialog).toHaveCount(0);
      await expect(
        page.getByRole("treeitem", { name: "evidence-renamed", exact: true }),
      ).toBeVisible();
      const confirmationTiming = await page.evaluate(
        () =>
          (
            window as unknown as {
              copyMoveConfirmationTiming: { start: number; usable: number };
            }
          ).copyMoveConfirmationTiming,
      );
      expect(confirmationTiming.usable).toBeGreaterThan(
        confirmationTiming.start,
      );
      const confirmMs = confirmationTiming.usable - confirmationTiming.start;
      if (!delayed) reportTiming("confirmation", confirmMs, 2_000);
      expect(serverConfirmation).toBeTruthy();
      expect(confirmationIds).toContain(serverConfirmation);
      expect(
        confirmationIds.every((id) => !id.startsWith("offline-move:")),
      ).toBe(true);
      await expect(
        page.getByText("移動を端末に保持しました。再接続後に同期します。", {
          exact: true,
        }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("heading", { name: "移動の競合から復旧", exact: true }),
      ).toHaveCount(0);
      for (const [name, bytes] of expected) {
        const response = await request.get("/api/v1/content", {
          params: { path: `${destination}/${name}` },
        });
        expect(response.ok()).toBe(true);
        expect(await response.body()).toEqual(bytes);
      }
      expect(await readFile(resolve(vault, reference), "utf8")).toContain(
        "evidence-renamed/seed.txt",
      );
      await page.reload();
      await expect(
        page.getByRole("treeitem", { name: "evidence-renamed", exact: true }),
      ).toBeVisible();
      await page
        .getByRole("treeitem", { name: "evidence-renamed", exact: true })
        .press("ArrowRight");
      await page
        .getByRole("treeitem", { name: "seed.txt", exact: true })
        .press("Enter");
      await expect(
        page.getByText("Original evidence", { exact: false }),
      ).toBeVisible();
      await testInfo.attach("copy-move-timing", {
        body: JSON.stringify(
          {
            delayed,
            files: expected.size,
            bytes: [...expected.values()].reduce(
              (sum, value) => sum + value.length,
              0,
            ),
            reactionMs: timing.reaction - timing.start,
            previewMs: timing.preview - timing.start,
            confirmMs,
            confirmationIds,
          },
          null,
          2,
        ),
        contentType: "application/json",
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
      await rm(resolve(vault, parent), { recursive: true, force: true });
    }
  });
}
