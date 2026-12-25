# Development and checks

English | [日本語](development.ja.md)

Run the commands below from the repository root. For deployment and backups, see [Server operations](server-operations.md).

## Set up the environment

The Nix devShell provides pinned versions of Bun and the browsers. The first time, install the dependencies and copy the sample environment file. If `.env` already exists, its settings are kept.

```sh
nix develop
bun install --frozen-lockfile
cp -n .env.example .env
```

In `.env`, set `SLATE_VAULT_ROOT` to the absolute path of a writable vault. Set `SLATE_STATE_ROOT` to an absolute path on a local disk outside the vault. Use dedicated folders for development and testing.

`default` and `ci` are the same shell. [flake.lock](../flake.lock) pins the OS-level dependencies, and [bun.lock](../bun.lock) pins the JavaScript dependencies. Vitest, Playwright, and the code generators also run on Bun.

### Update dependencies

Three values follow the lock files. In `package.json`, the version of `@playwright/test` equals Playwright in nixpkgs, and `packageManager` names the Bun that nixpkgs supplies. In [docker.nix](../docker.nix), `outputHash` is the hash of the dependencies that the Docker images install.

After you change `flake.lock`, `bun.lock`, `bunfig.toml`, or a `package.json`, run `scripts/sync-nix-pins.sh` on Linux and commit what it changes. The script sets the two versions from `flake.lock` and updates `bun.lock` to match. It then installs the dependencies with Nix and writes their hash to `outputHash`. Check that the hash changed only because you meant to change the dependencies, then [run the images built with Nix](server-operations.md#use-images-built-with-nix).

Nix reuses installed dependencies when the Bun version, `bun.lock`, `bunfig.toml`, and all workspace and root `package.json` files stay the same.

### Automatic dependency updates

[Renovate](https://docs.renovatebot.com/) reads [renovate.json](../renovate.json) and opens pull requests on Mondays between 0:00 and 6:00 in Japan. It opens a pull request for a security fix without waiting for those hours, when it finds a vulnerability report for a dependency.

| Pull request               | Contents                                              | Merge                            |
| -------------------------- | ----------------------------------------------------- | -------------------------------- |
| Lock file maintenance      | `flake.lock`                                          | Automatic                        |
| Lock file maintenance      | Indirect dependencies in `bun.lock`                   | Automatic                        |
| Non-major dependencies     | Minor and patch versions released at least 3 days ago | Automatic                        |
| GitHub Actions             | Actions in the workflows, except major versions       | Automatic                        |
| One for each security fix  | The version that fixes the vulnerability              | Automatic, except major versions |
| One for each major version | A major version released at least 7 days ago          | By hand                          |

Renovate cannot set the values that follow the lock files. When it pushes a branch, the [Renovate pins workflow](../.github/workflows/renovate-pins.yml) runs `scripts/sync-nix-pins.sh`. If the script changes a file, the workflow commits the change to the branch and starts CI for that commit. GitHub does not count the jobs of a run started this way as required checks, so the last job of CI reports the result as the commit status `ci`. A pull request from a fork gets no status, because its run cannot write one, and an administrator merges it after reading its checks. Because the two versions follow nixpkgs, Renovate leaves `@playwright/test` and `packageManager` alone, and they change with `flake.lock`.

GitHub merges an automatic pull request when the status `ci` succeeds on a branch that is up to date with `master`. A pull request that fails stays open until you fix or close it, together with the other updates in it. When CI passes on `master` after a merge, it publishes new Docker images.

Automatic merging needs these GitHub settings:

- The Renovate app is installed for the repository.
- The repository allows auto-merge.
- The branch protection of `master` requires the status check `ci`, and requires branches to be up to date before merging.

## Start the development servers

Start Main and Vite from the devShell. Give `.env` as an absolute path so that each workspace can load the root settings.

```sh
SLATE_RUN_ORIGIN=http://127.0.0.1:8789 bun --env-file="$PWD/.env" --filter '*' dev
```

Open `http://localhost:5173` in a browser. Vite forwards API and activity requests to Main at `127.0.0.1:8787`.

To run scripts in HTML, start Run from the same repository in another terminal. Pass Run the origin of Main as opened in the browser.

```sh
PORT=8789 SLATE_MAIN_ORIGIN=http://localhost:5173 nix develop -c bun run dev:run
```

When you [start a built server](server-operations.md#start-a-built-server), Main also serves the interface.

## Checks and builds

Run the following in the devShell.

```sh
bun run lint
bun run typecheck
bun run test
bun run build
```

`test` uses Bun to check the server, shared code, and E2E setup, and runs the web unit tests with Vitest. Only Vitest runs with `JSC_useFTLJIT=false`, which avoids hangs and memory growth with jsdom.
`build` regenerates the OpenAPI 3.1 document and the Orval client, then builds Main, Run, and Web. When you change the API, update `openapi/openapi.json` and `apps/web/src/api/generated.ts` together.

### Checks by browser

| Command                             | Target                                 |
| ----------------------------------- | -------------------------------------- |
| `bun run test:e2e`                  | Desktop Chromium                       |
| `bun run test:e2e:edge`             | Microsoft Edge                         |
| `bun run test:e2e:android:emulated` | Pixel 7 emulation in Chromium          |
| `bun run test:e2e:iphone`           | iPhone 13 emulation in WebKit          |
| `bun run test:e2e:ipad`             | iPad Pro 11 emulation in WebKit        |
| `bun run test:e2e:webkit`           | Desktop WebKit                         |
| `bun run test:e2e:release`          | All the browser checks above, in order |
| `bun run test:e2e:android`          | Android Chrome connected over ADB      |

The E2E tests recreate `data/e2e-vault` and `data/e2e-state` in the working tree and start test servers on ports 8787 and 8789. Use a dedicated working tree, make sure no other service uses those ports, and run one suite at a time. If you run the tests in a directory that is serving a live instance, the test build overwrites the served files.
The tests launch the executables provided by Nix directly and do not download browsers.
WebKit on Linux uses Mesa and EGL from Nix and does not need a Docker daemon.
Edge is subject to Microsoft's terms of use. The flake permits unfree packages only for Edge.
On aarch64 Linux, where there is no official Edge build, use Chromium and WebKit.

To use other executables, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`,
`PLAYWRIGHT_EDGE_EXECUTABLE_PATH`, or `PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH`.
Network isolation for HTML Run requires Chromium 152 or later.
The pinned input for Bun is separate from the `nixpkgs-browser` input for the browsers.

Device emulation covers only screen size, touch support, and the User-Agent.
Check adding to the OS home screen, software keyboards, device-specific codecs, and deletion of stored data separately.
The tests perform taps and long presses with touch input.
The release checks include device emulation. Run the real Android and NAS tests in their own environments.

The WebKit tab-closing test reproduces a lost connection and recovery by making connections to the backend fail.
In the pinned WebKit version, the offline setting also makes Service Worker responses fail. [Playwright report](https://github.com/microsoft/playwright/issues/42775)
During this test `navigator.onLine` stays true, so it does not replace testing airplane mode on a real iOS device.

### What to check through real use

Use the normal buttons, menus, keys, and touch gestures, and compare the selected target with what actually changed. After saving or syncing finishes, read the list and the text again. Check that changes survive a reload, that you can undo them, and that you can recover from conflicts or rejections.

For changes to closing tabs, check the tab order, pinned tabs, and reopening from the closed-tab history on screen.

Measure the first visible response separately from the time until the result is usable. The tab response test records the DOM update and the second frame callback after it. If the time from the action to that callback is within 100 ms, treat it as an upper bound on the visible response time. If it is longer, check the response with images that match the time of the action. Without images, you cannot determine the rendering time.

Use the `timing` lines in the test log to compare elapsed times with their targets. For example, `overTarget: true` means the operation took longer than its target. Repeat the measurement under comparable load before drawing conclusions. Tests still fail if an operation never finishes, the result is wrong, or a measurement is missing.

Tests that use mocks cannot verify real connections or the OS features for sharing, copying, and full screen. For changes to those features, start verification from the actual operation.

### Real Android devices

Connect an unlocked, dedicated test device with Chrome, or an Android emulator.
Set up USB access and debugging permission on the host and the device.
If several devices are connected, choose one with `SLATE_ANDROID_SERIAL`.
Set the ADB server port with `ANDROID_ADB_SERVER_PORT`. The default is 5037.

The test restarts Chrome and temporarily changes ADB port forwarding and the debug app setting.
When it ends, it removes the forwarding and restores the debug app setting.
It uses taps and Android key input to check closing tabs that contain unsent edits.
It covers closing the current tab, other tabs, tabs to the right or left, and all tabs, and checks that pinned tabs remain.
It also compares the full text after an offline reload and the server text after reconnecting.

## CI

[CI](../.github/workflows/ci.yml) runs on push, on pull requests, and manually. It first checks the flake, the workflows, and dependency installation, then runs lint, type checks, unit tests, and the build. After confirming that the generated API has no differences, it runs the E2E tests on Chromium, Android emulation, and WebKit, in that order. Edge, iPhone, and iPad are part of the release checks.

To run a command in the same environment as CI, prefix it with `nix develop .#ci -c`. The CI definition shows the job time limits and how long traces are kept after a failure.

## Features and the command palette

When you add a feature that people look up by name, register it in the command palette in the same change. Share the screen and the handler, and adapt the candidates, descriptions, and enabled state to the document or selection. Combine the single-selection and multiple-selection forms of an operation into one candidate.

History restore, repair, conflict resolution, erasing device data, and storage protection open a screen for choosing or confirming the target. Do not register form values, confirm and cancel buttons, individual candidates, or cursor movement. Use the standard keys for ordinary copy, paste, and select all. Register paste operations that are specific to Slate.

Check that commands act on the selection made before the palette opened and that focus returns after it closes. Test file selection, the clipboard, and full screen in a real browser.

## Interface text in English and Japanese

`apps/web/src/ui/ja.ts` defines the keys for the interface text, and `en.ts` needs the same keys. The type check fails if one is missing. In the code, read the text from `messages` in `messages.ts`, and use `locale` in `language.ts` to format dates and numbers. The activity page has its own text for both languages in `apps/server/src/routes/activity.ts`. A page opened directly reads the language stored by `LANGUAGE_KEY` (`shared/language.ts`) in a script that the page's CSP allows by hash. The server commands (`backup-cli.ts` and the migration failure message) choose the language from the locale environment with `pickEnvironmentLanguage` in the same file, and every message needs both texts.

The unit tests and the browser tests run in Japanese. To test the English interface, set the browser language as in `e2e/language.spec.ts`.

## Test on a real NAS

Set `SLATE_TEST_VAULT_PARENT` to a test folder on the share.
Do not use a vault in use or anything inside it. Use its parent folder or a location reserved for testing.

```sh
bun test apps/server/test/nas-vault.test.ts
```

The test creates a temporary vault named `.slate-nas-test-*` and a temporary local state folder.
When it ends, it deletes both. Check that no temporary vault remains on the share.
