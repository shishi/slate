import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";

const root = process.cwd();
const vaultRoot = resolve(root, "data/e2e-vault");
const stateRoot = resolve(root, "data/e2e-state");
const webRoot = resolve(root, "apps/web/dist");
const chromiumExecutable =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  (() => {
    try {
      return execFileSync("which", ["google-chrome"], {
        encoding: "utf8",
      }).trim();
    } catch {
      return undefined;
    }
  })();

export default defineConfig({
  testDir: "./e2e",
  outputDir: resolve("/tmp", "slate-playwright-test-results"),
  fullyParallel: false,
  retries: 0,
  use: {
    baseURL: "http://127.0.0.1:8787",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: chromiumExecutable
          ? { executablePath: chromiumExecutable }
          : undefined,
      },
    },
  ],
  webServer: {
    command: `bun e2e/global-setup.ts && bun run build && SLATE_VAULT_ROOT=${vaultRoot} SLATE_STATE_ROOT=${stateRoot} SLATE_ALLOWED_ORIGIN=http://127.0.0.1:8787 SLATE_WEB_ROOT=${webRoot} bun apps/server/src/index.ts`,
    cwd: root,
    url: "http://127.0.0.1:8787/healthz",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
