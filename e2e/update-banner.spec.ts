import { expect, test } from "@playwright/test";

test("prepares an available update while initial replication has a quota error", async ({
  page,
}) => {
  await page.route("**/api/v1/tree", (route) =>
    route.fulfill({
      json: {
        entries: [{ path: "quota.md", type: "file", hidden: false, size: 5 }],
      },
    }),
  );
  await page.route("**/api/v1/files?path=quota.md", (route) =>
    route.fulfill({
      json: {
        kind: "text",
        content: "quota",
        revision: "quota-1",
        size: 5,
        encoding: "utf-8",
        bom: false,
        newline: "lf",
      },
    }),
  );
  await page.addInitScript(() => {
    const registration = Object.assign(new EventTarget(), {
      active: { state: "activated" },
      waiting: Object.assign(new EventTarget(), {
        state: "installed",
        postMessage: (message: { type: string }) => {
          if (message.type === "SKIP_WAITING")
            sessionStorage.setItem("quota-update-prepared", "true");
        },
      }),
    });
    Object.defineProperty(navigator.serviceWorker, "register", {
      value: async () => registration,
    });
    Object.defineProperty(navigator.storage, "getDirectory", {
      value: undefined,
    });
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.transaction.db.name === "slate" && this.name === "localFiles")
        throw new DOMException(
          "initial replication is full",
          "QuotaExceededError",
        );
      return put.apply(this, args);
    };
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Vault 全体を同期", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Vault 全体の同期" }),
  ).toContainText("容量エラー");
  const banner = page.getByRole("status", { name: "アプリ更新" });
  await expect(banner).toBeVisible();
  await expect(
    banner.getByRole("button", { name: "更新を適用" }),
  ).toBeEnabled();
  await banner.getByRole("button", { name: "更新を適用" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => sessionStorage.getItem("quota-update-prepared")),
    )
    .toBe("true");
});

test("detects a deployment in an open page and applies it with one click", async ({
  page,
}) => {
  await page.clock.install();
  await page.addInitScript(() => {
    sessionStorage.setItem(
      "update-test-loads",
      String(Number(sessionStorage.getItem("update-test-loads") ?? "0") + 1),
    );
    const worker = Object.assign(new EventTarget(), {
      state: "installing",
      postMessage: (message: { type: string }) => {
        if (message.type !== "SKIP_WAITING") return;
        sessionStorage.setItem("update-test-applied", "true");
        navigator.serviceWorker.dispatchEvent(new Event("controllerchange"));
      },
    });
    const registration = Object.assign(new EventTarget(), {
      waiting: null as typeof worker | null,
      installing: null as typeof worker | null,
      update: async () => {
        if (
          sessionStorage.getItem("update-test-deployed") !== "true" ||
          sessionStorage.getItem("update-test-applied") === "true"
        )
          return;
        registration.installing = worker;
        registration.dispatchEvent(new Event("updatefound"));
        registration.waiting = worker;
        registration.installing = null;
        worker.state = "installed";
        worker.dispatchEvent(new Event("statechange"));
      },
    });
    Object.defineProperty(navigator.serviceWorker, "controller", {
      value: {
        postMessage(message: { type: string }, ports: MessagePort[]) {
          if (message.type === "SLATE_CONTENT_READER") ports[0].postMessage(9);
        },
      },
    });
    Object.defineProperty(navigator.serviceWorker, "register", {
      value: async () => registration,
    });
  });
  await page.goto("/");
  await expect(page.getByRole("tree")).toBeVisible();
  const banner = page.getByRole("status", { name: "アプリ更新" });
  await expect(banner).toHaveCount(0);
  await page.evaluate(() =>
    sessionStorage.setItem("update-test-deployed", "true"),
  );
  await page.clock.fastForward(60_000);
  await expect(banner).toBeVisible();
  expect(
    await page.evaluate(() => sessionStorage.getItem("update-test-loads")),
  ).toBe("1");

  await banner.getByRole("button", { name: "更新を適用" }).click();

  await expect
    .poll(() =>
      page.evaluate(() => sessionStorage.getItem("update-test-loads")),
    )
    .toBe("2");
  expect(
    await page.evaluate(() => sessionStorage.getItem("update-test-applied")),
  ).toBe("true");
  await expect(page.getByRole("tree")).toBeVisible();
  await expect(banner).toHaveCount(0);
});

test("keeps an available update clear of desktop and mobile controls", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const registration = Object.assign(new EventTarget(), {
      active: { state: "activated" },
      waiting: { postMessage: () => undefined },
    });
    Object.defineProperty(navigator.serviceWorker, "register", {
      value: async () => registration,
    });
  });
  await page.goto("/");
  const banner = page.getByRole("status", { name: "アプリ更新" });
  const apply = banner.getByRole("button", { name: "更新を適用" });
  await expect(banner).toContainText("更新を利用できます。");
  await expect(apply).toBeEnabled();

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect
      .poll(() =>
        banner.evaluate((element) => {
          const header = document.querySelector(".app-header");
          const shell = document.querySelector(".app-shell");
          if (!header || !shell) return false;
          return (
            element.getBoundingClientRect().bottom <=
              header.getBoundingClientRect().top &&
            shell.getBoundingClientRect().bottom <= window.innerHeight
          );
        }),
      )
      .toBe(true);
    await apply.click({ trial: true });
    if (width === 390) {
      await page.getByRole("button", { name: "ファイル一覧を開く" }).click();
      await apply.click({ trial: true });
      await expect(page.getByRole("tree")).toBeInViewport();
    }
  }
});
