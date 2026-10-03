import { rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

test("HTML Run isolates a fixed Vault snapshot and runs it again offline", async ({
  page,
  context,
}) => {
  const nonce = crypto.randomUUID();
  const name = `run-${nonce}`;
  const root = resolve(process.cwd(), "data/e2e-vault");
  const requests: string[] = [];
  const receiver = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.end("outside");
  });
  await new Promise<void>((resolve) =>
    receiver.listen(0, "127.0.0.1", resolve),
  );
  const address = receiver.address();
  if (!address || typeof address === "string")
    throw new Error("receiver_unavailable");
  const outside = `http://127.0.0.1:${address.port}`;
  const files = [
    `${name}.html`,
    `${name}.css`,
    `${name}-nested.css`,
    `${name}.js`,
    `${name}-value.js`,
    `${name}-classic.js`,
    `${name}.png`,
  ];
  const probe = `
  (async () => {
    const denied = {};
    for (const [key, action] of Object.entries({
      parentDOM: () => parent.document.body,
      topDOM: () => top.document.body,
      localStorage: () => localStorage.setItem('leak', '1'),
      sessionStorage: () => sessionStorage.setItem('leak', '1'),
      indexedDB: () => indexedDB.open('leak'),
      cacheStorage: () => caches.open('leak'),
      opfs: () => navigator.storage.getDirectory(),
      topNavigation: () => top.location.href = '${outside}/top-navigation',
      cookie: () => document.cookie = 'leak=1',
      serviceWorker: () => navigator.serviceWorker.register('${outside}/sw.js'),
    })) { try { await action(); denied[key] = false; } catch { denied[key] = true; } }
    denied.popup = window.open('${outside}/popup') === null;
    for (const [key, url] of Object.entries({externalFetch: '${outside}/fetch', apiFetch: 'http://127.0.0.1:8787/api/v1/status?runProbe=${nonce}'})) {
      try { await fetch(url, {method:'POST'}); denied[key] = false; } catch { denied[key] = true; }
    }
    const peer = new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:3478'}]});
    denied.webRTC = peer.getConfiguration().iceServers.length === 0;
    peer.createDataChannel('leak'); await peer.setLocalDescription(await peer.createOffer()); peer.close();
    new Image().src = '${outside}/image';
    const form = document.createElement('form'); form.action = '${outside}/form'; document.body.append(form); form.submit();
    const link = document.createElement('a'); link.download = 'leak.txt'; link.href = 'data:text/plain,leak'; document.body.append(link); link.click();
    document.getElementById('probe').textContent = JSON.stringify(denied);
    const navigate = document.createElement('button'); navigate.id = 'navigate'; navigate.textContent = 'Try navigation'; navigate.onclick = () => location.href = '${outside}/navigation'; document.body.append(navigate);
  })();`;
  try {
    await Promise.all([
      writeFile(
        resolve(root, files[0]),
        `<link rel="stylesheet" href="${name}.css"><h1>Run fixture</h1><p id="classic">waiting</p><p id="module">waiting</p><pre id="probe"></pre><img id="pixel" src="${name}.png"><script src="${name}-classic.js"></script><script type="module" src="${name}.js"></script><script>${probe}</script>`,
      ),
      writeFile(
        resolve(root, files[1]),
        `@import "${name}-nested.css"; h1{color:rgb(12,34,56)}`,
      ),
      writeFile(resolve(root, files[2]), "h1{font-size:20px}"),
      writeFile(
        resolve(root, files[3]),
        `import {value} from './${name}-value.js'; document.getElementById('module').textContent = value;`,
      ),
      writeFile(
        resolve(root, files[4]),
        "export const value = 'frozen module';",
      ),
      writeFile(
        resolve(root, files[5]),
        "document.getElementById('classic').textContent = 'classic ran';",
      ),
      writeFile(
        resolve(root, files[6]),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=",
          "base64",
        ),
      ),
    ]);
    await page.goto("/");
    await expect
      .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller))
      .toBe(true);
    await page
      .getByRole("treeitem", { name: files[0], exact: true })
      .press("Enter");
    await expect(page.getByTitle("HTML Run ホスト")).toHaveCount(0);
    const apiRequests: string[] = [];
    const downloads: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes(`runProbe=${nonce}`))
        apiRequests.push(request.url());
    });
    page.on("download", (download) =>
      downloads.push(download.suggestedFilename()),
    );
    await page.getByRole("button", { name: "HTML Run", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "HTML Run" });
    const run = page
      .frameLocator('iframe[title="HTML Run ホスト"]')
      .frameLocator('iframe[title="HTML Run 実行"]');
    await expect(run.locator("#module")).toHaveText("frozen module");
    await expect(run.locator("#classic")).toHaveText("classic ran");
    await expect(run.locator("h1")).toHaveCSS("color", "rgb(12, 34, 56)");
    await expect(run.locator("h1")).toHaveCSS("font-size", "20px");
    await expect
      .poll(() =>
        run
          .locator("#pixel")
          .evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBe(1);
    await expect
      .poll(async () =>
        JSON.parse((await run.locator("#probe").textContent()) || "{}"),
      )
      .toEqual({
        parentDOM: true,
        topDOM: true,
        localStorage: true,
        sessionStorage: true,
        indexedDB: true,
        cacheStorage: true,
        opfs: true,
        topNavigation: true,
        cookie: true,
        serviceWorker: true,
        popup: true,
        externalFetch: true,
        apiFetch: true,
        webRTC: true,
      });
    expect(apiRequests).toEqual([]);
    expect(requests).toEqual([]);
    expect(downloads).toEqual([]);
    expect(context.pages()).toHaveLength(1);
    await run.locator("#navigate").click();
    expect(requests).toEqual([]);
    await dialog.getByRole("button", { name: "閉じる" }).click();
    await context.setOffline(true);
    await writeFile(
      resolve(root, files[4]),
      "export const value = 'changed server';",
    );
    await page.reload();
    await page.getByRole("button", { name: "HTML Run", exact: true }).click();
    await expect(run.locator("#module")).toHaveText("frozen module");
    await expect(run.locator("#classic")).toHaveText("classic ran");
    await expect(run.locator("h1")).toHaveCSS("color", "rgb(12, 34, 56)");
    expect(requests).toEqual([]);
  } finally {
    await context.setOffline(false);
    await Promise.all(
      files.map((file) => rm(resolve(root, file), { force: true })),
    );
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("HTML Run refuses to execute when the browser does not enforce the network policy", async ({
  page,
  context,
}) => {
  const path = `run-unsupported-${crypto.randomUUID()}.html`;
  const file = resolve(process.cwd(), "data/e2e-vault", path);
  try {
    await writeFile(
      file,
      '<h1 id="executed">Must not run</h1><script>document.body.dataset.executed = "yes"</script>',
    );
    await context.route("http://127.0.0.1:8789/**", async (route) => {
      const response = await route.fetch();
      const headers = { ...response.headers() };
      delete headers["connection-allowlist"];
      await route.fulfill({ response, headers });
    });
    await page.goto("/");
    await page
      .getByRole("treeitem", { name: path, exact: true })
      .press("Enter");
    await page.getByRole("button", { name: "HTML Run", exact: true }).click();
    await expect(
      page.getByRole("dialog", { name: "HTML Run" }).getByRole("alert"),
    ).toContainText("通信隔離に対応していません");
    await expect(page.getByTitle("HTML Run ホスト")).toHaveCount(0);
  } finally {
    await rm(file, { force: true });
  }
});
