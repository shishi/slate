import { copyFile, mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { expect, type Page } from "@playwright/test";

// The app checks for updates as soon as it comes back online, so the browser
// can fetch a served file while a test rewrites it. writeFile truncates first
// and cp unlinks first, so the browser could install an empty worker or miss
// a script it imports. Renaming swaps each whole file at once.
export async function replaceServedFile(
  path: string,
  content: string,
): Promise<void> {
  const staging = `${path}.${crypto.randomUUID()}.tmp`;
  await writeFile(staging, content);
  await rename(staging, path);
}

// The worker goes last so the browser cannot install it before the files it
// imports and precaches are in place.
export async function replaceServedRoot(
  source: string,
  root: string,
): Promise<void> {
  const files = (
    await readdir(source, { recursive: true, withFileTypes: true })
  )
    .filter((entry) => entry.isFile())
    .map((entry) => relative(source, resolve(entry.parentPath, entry.name)))
    .sort(
      (left, right) => Number(left === "sw.js") - Number(right === "sw.js"),
    );
  for (const file of files) {
    const target = resolve(root, file);
    const staging = `${target}.${crypto.randomUUID()}.tmp`;
    await mkdir(dirname(target), { recursive: true });
    await copyFile(resolve(source, file), staging);
    await rename(staging, target);
  }
}

// An update check that was already running when the worker changed can absorb
// a new one and report no change, so ask again until the browser finds it.
export async function findWorkerUpdate(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const registration = await navigator.serviceWorker.ready;
          if (!registration.installing && !registration.waiting)
            await registration.update();
          return Boolean(registration.installing || registration.waiting);
        }),
      { timeout: 120_000 },
    )
    .toBe(true);
}
