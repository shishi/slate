# Server configuration and operations

English | [日本語](server-operations.ja.md)

Main provides the vault, the HTTP API, and the browser interface. To run scripts in HTML, also start Run on a separate origin. Run the commands from the repository root.

## Requirements

The Nix devShell provides GNU coreutils and the Bun version specified in [package.json](../package.json). Linux requires coreutils 9.5 or later. Slate uses `mv -nT --no-copy` to prevent overwriting and copying to another file system. On storage that supports it, Slate exchanges files with `mv --exchange`.

For a service that builds and runs Slate from a working tree, use `packages.<system>.runtime` from the Slate flake. It contains the same Bun and coreutils as the devShell.

Give each Main one writable vault. The vault can be on a local disk or a mounted NAS. The state folder holds SQLite, history, the trash, and temporary files for recovery. Put it on a local disk outside the vault, and manage it as a pair with its vault.

By default, Slate listens on `127.0.0.1`. It has no built-in authentication, so control access on the host so that only devices you allow can connect.

## Start with Nix on Linux

Use Nix with flakes enabled. Each `nix run` command uses the same build output as its container image. Set environment variables in your shell. These commands ignore the checkout’s `.env` files.

1. Choose two writable directories for the vault and its state. Keep the state directory outside the vault. Start Main from your Slate checkout with both absolute paths.

   ```sh
   mkdir -p "$HOME/.local/share/slate/vault" "$HOME/.local/share/slate/state"
   SLATE_VAULT_ROOT="$HOME/.local/share/slate/vault" SLATE_STATE_ROOT="$HOME/.local/share/slate/state" nix run .
   ```

2. Open `http://127.0.0.1:8787`. To run scripts in HTML, start Run in a second terminal from the same checkout.

   ```sh
   nix run .#run
   ```

   Run listens at `http://127.0.0.1:8789`. If you change the ports or public URLs, set `SLATE_ALLOWED_ORIGIN` and `SLATE_RUN_ORIGIN` for Main and `SLATE_MAIN_ORIGIN` for Run to match those URLs.

3. To update, stop Run if it is running, then stop Main. Update the checkout and its lockfile to the desired version. Repeat the start commands with the same vault and state paths. Check that you can read and save files in the browser.

## Environment variables

These defaults apply when you start the server processes directly. The `nix run` launchers set the local origins above and serve the packaged web files.

| Variable               | When to set it                   | Default                         | Description                                           |
| ---------------------- | -------------------------------- | ------------------------------- | ----------------------------------------------------- |
| `SLATE_VAULT_ROOT`     | Required                         | None                            | Absolute path of the vault                            |
| `SLATE_STATE_ROOT`     | Required                         | None                            | Absolute path of the state folder, outside the vault  |
| `SLATE_ALLOWED_ORIGIN` | Match the public URL             | `http://localhost:5173`         | Origin allowed to send change requests from a browser |
| `SLATE_WEB_ROOT`       | When serving the built interface | None                            | Absolute path of the web build output                 |
| `SLATE_RUN_ORIGIN`     | When running HTML                | None                            | Public origin of Run, different from Main             |
| `SLATE_MAIN_ORIGIN`    | Run process                      | None                            | Origin of Main allowed to request and embed execution |
| `HOST`                 | Optional                         | `127.0.0.1`                     | Listening address                                     |
| `PORT`                 | Optional                         | `8787` for Main, `8789` for Run | Listening port of each process                        |
| `SLATE_VERSION`        | Optional                         | `0.1.0`                         | Version shown by the Status API                       |

Origins must match the actual public URL exactly, without a trailing `/`. You set the vault and state folder at startup. The browser settings cannot change them.

## Use a NAS as the vault

Mount the share in the server OS and set `SLATE_VAULT_ROOT` to a folder in it. Put `SLATE_STATE_ROOT` on a local disk. The share must support the following operations. [How to test on a share](development.md#test-on-a-real-nas)

- Reading and writing
- Hard links
- Moves that do not overwrite
- Syncing files and directories to storage

Choose a vault path that disappears when you unmount the share. If a local directory remains at the same path, Slate cannot distinguish it from the vault.

If the file system refuses a write and Slate can confirm that nothing changed, you can still open other files. If the vault disappears before Slate can verify the result, Slate keeps the operation pending. Reconnect the same share and restore write access. Leave the temporary files in place. While Main is running, the next vault read, write, or periodic scan retries recovery automatically. If Main stopped during startup, start it again after restoring access.

On storage that cannot exchange files atomically, Slate moves the old revision aside within the same folder and then puts the new one in place. Slate controls the order of saves and reads so that text, lists, search, and scans never read an intermediate state. Reads run in parallel with one another. If a save is unfinished, Slate returns HTTP 503 instead of making the file appear to be missing.

External apps may temporarily be unable to see the original path. If an external app creates a file with the same name during that time, Slate keeps both versions and reports a conflict. Keep `.slate-tmp-*` files, because recovery uses them.

## Start a built server

Set the environment variables for the vault and state folder, then install the dependencies and build in the Nix environment.

```sh
nix develop -c bun install --frozen-lockfile
nix develop -c bun run build
```

Start Main.

```sh
SLATE_WEB_ROOT="$PWD/apps/web/dist" SLATE_ALLOWED_ORIGIN=http://127.0.0.1:8787 SLATE_RUN_ORIGIN=http://127.0.0.1:8789 nix develop -c bun apps/server/dist/index.js
```

The interface is at `http://127.0.0.1:8787`. To run scripts in HTML, start Run in another terminal or service.

```sh
HOST=127.0.0.1 PORT=8789 SLATE_MAIN_ORIGIN=http://127.0.0.1:8787 nix develop -c bun apps/server/dist/html-run-server.js
```

Request `/readyz` from Main and `/` from Run, then check that you can read and save files in the interface.

## Update a server that runs from a working tree

1. Bring in the new source and lockfile, and stop Main and Run. The build rewrites the web files being served, so keep both services stopped until the build succeeds.
2. Install the dependencies and build in the devShell at the repository root.

   ```sh
   bun install --frozen-lockfile
   bun run build
   ```

3. After both commands succeed, start Main and Run with the same environment variables as before. Check `/readyz` on Main, `/` on Run, and reading and writing the vault in a browser. If either command fails, keep the services stopped in the process manager too, so that incomplete build output does not start automatically.

Before you roll back, check that the version you are returning to can read the data formats on the server and devices. To roll back, follow the same steps with the old source and lockfile. Keep the vault and state folder.

The IndexedDB on each device is at version 9. Drafts, unsent operations, and conflicts carry over after an update. When uploads, moves, and other operations need the same original data, their records all refer to a single copy.

- On devices at versions 1 to 7, the first tab started after the update moves original data out of the old format. During migration, the device needs about as much free space as the pending original data occupies.
- On devices at version 8, the existing original data can be read as is.

Where files were stored in IndexedDB instead of OPFS, Slate moves them to the new location one at a time. The file being processed exists in both places during migration, so extra free space is required.

Where Web Locks are available, Slate does not migrate while a tab with an old version is open. It shows **Close other Slate tabs, then try again.** Close the old tabs and select **Retry** to migrate and start.

If there is not enough free space, free some up and then select **Retry**.

Migration proceeds record by record. If it stops partway, the device holds both records already in the new format and records still in the original format. Neither is lost, and migration continues on retry or at the next start. Slate does not start until migration finishes.

Where Web Locks are unavailable, the tab that starts performs the migration immediately. Save what you are editing in the old version and close its tab before you open the new version.

If the Service Worker that reads files is outdated, Slate shows a screen that asks you to update the app. Select **Retry** to apply the downloaded update and reopen the page. If a connection is required, reconnect and retry.

### Roll back to a version that cannot read device data version 9

A device that has migrated to version 9 cannot open an old version that supports only up to 8. The same applies to a device whose migration stopped partway. Opening the old version there shows **ローカルデータを準備できませんでした。再試行してください。** (Local data could not be prepared. Try again.), and selecting **再試行** (Retry) does not open it either. The only way to open the old version is to delete the Slate site data for that device in the browser settings.

Deleting site data permanently removes everything that exists only on that device. [Server backups](#back-up-and-restore) do not include it either. Even if the sync status is **Synced**, the device may still hold data that exists nowhere else. Examples, not a complete list:

- Edits and uploads not yet sent
- Originals of uploads and attachments that the server did not accept
- Items awaiting recovery. An item for a move to the trash or a copy may hold the only copy of a file
- Drafts
- Text from a bulk replacement that was only partly applied
- Shared files not yet attached
- Device settings such as fonts, pane layout, recently opened paths, and pinned tabs

For each device, choose one of the following.

- **Devices on which you have confirmed that every file you need is on the server.** After rolling back the server, delete the site data and use the old version.
- **Devices on which you cannot confirm this.** Do not delete the site data. Only versions that support 9 can open that device's data. If you roll back the server, you cannot open Slate on that device or retrieve data that exists only there. If you need that data, keep using a version that supports 9.

To confirm a device:

1. Open the new version of Slate on each device and use **Sync the whole vault** to send everything that can be sent. If a device shows **Conflict**, **Save error**, or **Storage error**, resolve it and sync again.
2. Send anything that remains only on the device to the server through the interface, or save it outside Slate. The following are examples of what you can do. On devices from which you sent something, finish sending with **Sync the whole vault** again.
   - Open the sync details from the **Sync the whole vault** button. For upload items that begin with **The operation was not accepted.** or **Some changes are complete.**, you can save the original with **Download the original file**.
   - You can also open items under **Recover edits from before the move** from the command palette with **Show recovery candidates for unsynced edits**. Send edits with **Reapply to the current file**. Alternatively, enter a destination in **Destination path** and select **Copy to the specified destination**. Send uploaded files with **Copy to the specified destination**. Leave items that you can neither reapply nor copy. Discarding an item also removes its file from the device.
   - For files that remain under **Shared files**, open the target document and select **Attach to the end of this document**.
3. Compare the files you created, edited, or uploaded on that device with the vault on the server. Open the files in the server's vault folder and confirm that every file you need is there and up to date. If a device still holds something you cannot retrieve through the interface, treat it as a device you cannot confirm until you have confirmed that the file is on the server. An example is a file held by an item awaiting recovery from a move to the trash or a copy. You also cannot retrieve drafts of files that cannot be opened, or text from a partly applied replacement.
4. After you have decided on one option for every device, roll back the server.
5. Only on confirmed devices, delete the Slate site data in the browser settings and reopen Slate. The old version creates new device data and starts. Set up the device settings again.

Data on devices where you kept the site data can be opened again after the server returns to a version that supports 9. If you find an unconfirmed device after rolling back, do not delete its site data. Return the server to a version that supports 9, complete steps 1 to 3 on that device, and roll back again.

## OCI containers

Slate publishes images for x86_64 and arm64 Linux to GitHub Container Registry: `ghcr.io/shishi/slate` for Main and `ghcr.io/shishi/slate-run` for Run. Each push to `master` that passes CI adds a tag with the full commit ID. The `latest` tag then moves to that commit only if it is still the newest commit on `master`, so an older commit that finishes later, or a re-run of one, never replaces a newer `latest`. To use these images, install Docker with Compose, or Podman, on the host. You need Nix only if you [build the images yourself](#use-images-built-with-nix).

Main keeps no notes inside its container. Mount a writable vault folder at `/vault` and a state folder at `/state`, both owned by UID/GID `10001`. If either mount is missing, or Main cannot write to either folder, Main stops before it listens for connections. Its log names each folder with a problem and how to fix it.

Named volumes need the same owner. Docker creates a new named volume owned by root, and does the same for a bind-mounted host folder that does not exist yet. Change the owner before the first start. For example, for volumes named `slate-vault` and `slate-state`, run:

```sh
docker run --rm --user 0 -v slate-vault:/vault -v slate-state:/state ghcr.io/shishi/slate:latest chown 10001:10001 /vault /state
```

### Start Main and Run with Docker

`compose.yaml` starts Main and Run in separate containers as UID/GID `10001`. It publishes Main at `http://127.0.0.1:8787` and Run at `http://127.0.0.1:8789`. It mounts `data/compose-vault` at `/vault` and `data/compose-state` at `/state`. Run serves only the static execution host from a read-only file system. It mounts no vault, SQLite, environment files, or credentials.

1. Clone the repository and run the following commands in its root.

2. Set up the storage folders if you are starting with an empty vault and state folder. Only the `chown` command runs as root inside the container. If you are reusing existing data, make sure UID/GID `10001` can read and write the data and its folders. Git and the Nix image build exclude both folders.

   ```sh
   mkdir -p data/compose-vault data/compose-state
   docker compose run --rm --no-deps --user 0 slate chown 10001:10001 /vault /state
   ```

3. Start Slate. Compose downloads the `latest` images the first time.

   ```sh
   docker compose up -d
   ```

`docker compose up -d` reports that the containers started even when Main stops right after it starts. If Slate does not respond, run `docker compose ps --all` to see whether `slate` has exited, and `docker compose logs slate` to read why it stopped.

To update Slate, download the latest images and start the containers again. Compose replaces only the containers whose image changed. Your notes and state stay in the two folders.

```sh
docker compose pull
docker compose up -d
```

To run a specific build, set `SLATE_IMAGE_TAG` in `.env` to its full commit ID. Use the tag without the `-amd64` or `-arm64` suffix. Those tags hold the image for one CPU only. For HTTPS, keep both [origin settings](#access-and-host-management) in `.env` for every start and update.

### Use images built with Nix

Follow this section only if you build the images on your own machine, for example to run changes that are not published yet. To run the published images, leave `SLATE_IMAGE_TAG` unset.

Nix on Linux builds the same images from your checkout and loads them as `ghcr.io/shishi/slate:nix` and `ghcr.io/shishi/slate-run:nix`.

1. Add the following line to `.env` in the repository root, so that Compose uses the local images instead of the published ones.

   ```dotenv
   SLATE_IMAGE_TAG=nix
   ```

2. Build and load the images.

   ```sh
   nix run .#docker-load
   ```

3. If the storage folders do not exist yet, set them up as in [step 2 above](#start-main-and-run-with-docker). Then start Slate.

   ```sh
   docker compose up -d
   ```

To update Slate, update the checkout and repeat steps 2 and 3. Nix builds Main and Run separately and skips loading an image if Docker already has it with the same inputs. The `nix` tags are shared across Compose projects on the same Docker daemon. Use separate Docker daemons to run different builds in parallel.

### Switch from the earlier Compose setup

Earlier versions of `compose.yaml` used only the local images `slate:nix` and `slate-run:nix`. After you update the checkout, `docker compose up -d` uses the published images unless `.env` sets `SLATE_IMAGE_TAG`. The vault and state in `data/compose-vault` and `data/compose-state` stay in place, so both choices keep your notes.

- To use the published images, run `docker compose up -d`. Compose recreates both containers from the new images.
- To keep building with Nix, follow [Use images built with Nix](#use-images-built-with-nix). The Nix build names the images `ghcr.io/shishi/slate:nix` and `ghcr.io/shishi/slate-run:nix`, so Compose finds them only when `.env` sets `SLATE_IMAGE_TAG=nix`.

If you used `compose.tailscale.yaml`, keep [both HTTPS origins](#access-and-host-management) in `.env` and use only `compose.yaml`. You can delete the old images with `docker image rm slate:nix slate-run:nix`.

### Start Main with Podman

The following example starts Main with rootless Podman. You can preview HTML. To run scripts in HTML, you also need a separate Run.

```sh
mkdir -p data/podman-vault data/podman-state
podman unshare chown -R 10001:10001 data/podman-vault data/podman-state
podman run --rm -p 127.0.0.1:8787:8787 -v "$PWD/data/podman-vault:/vault" -v "$PWD/data/podman-state:/state" ghcr.io/shishi/slate:latest
```

To use an image built with Nix, load it with `podman load --input "$(nix build --no-link --print-out-paths .#docker)"` and replace `ghcr.io/shishi/slate:latest` with `ghcr.io/shishi/slate:nix`. To build a Run archive, use `.#docker-run` in place of `.#docker`.

## Access and host management

Manage TLS, Tailscale Services, and tailnet access policy on the host. Inside the container, Main listens on `0.0.0.0`. Keep the host port bindings limited to localhost.

To use two fixed HTTPS hosts, define the Services `slate` and `slate-run` in Tailscale. Register `tcp:443` for each, and prepare a tagged host. You also need MagicDNS and HTTPS. Follow the [official Tailscale instructions](https://tailscale.com/docs/features/tailscale-services) for Service approval and access settings. Clients on Tailscale 1.94 or later do not need to enable `accept-routes` to connect to Services.

In the repository root, create or edit the Git-ignored `.env` file. Set both origins there so Compose uses them on future updates. Replace the example DNS suffix with the value shown in your admin console. Shell variables take precedence over `.env`.

```dotenv
SLATE_MAIN_ORIGIN=https://slate.tailnet-name.ts.net
SLATE_RUN_ORIGIN=https://slate-run.tailnet-name.ts.net
```

With these variables set, [start Main and Run with Docker](#start-main-and-run-with-docker). Then configure Tailscale Serve.

```sh
tailscale serve --service=svc:slate --https=443 http://127.0.0.1:8787
tailscale serve --service=svc:slate-run --https=443 http://127.0.0.1:8789
tailscale serve status
```

If the host needs approval, complete it first, and then open the HTTPS URL shown for Main. Preserve Run's network restriction headers in the proxy. Outside localhost, installing the PWA and working offline require HTTPS.

Use plain HTTP only to check online viewing and basic editing. For the conditions on exposing MCP, see the [MCP reference](mcp-reference.md).

## Migrate timestamps in existing notes

`scripts/migrate-note-timestamps.ts` converts the old `created` and `updated` values in Markdown to managed timestamps. Normal editing does not run this bulk migration automatically.

| Input                           | Conversion                                            |
| ------------------------------- | ----------------------------------------------------- |
| Date-time with `Z` or an offset | The same instant in JST (`+09:00`)                    |
| Date-time without a time zone   | Interpreted as JST                                    |
| Date only                       | 00:00 JST on that day                                 |
| Both old and managed keys       | The earliest creation date and the latest update date |

The migration removes the old keys. It preserves the text, other properties, character encoding, BOM, and line endings.

Set the environment variables for the vault and state folder, and check the number of planned changes first. By default, the script writes nothing. It scans hidden directories but does not follow links.

```sh
bun scripts/migrate-note-timestamps.ts
```

Stop Slate and external editors, and make a backup before you apply the changes.

```sh
bun scripts/migrate-note-timestamps.ts --apply
```

The script reads every target before it writes. If a date or YAML is invalid, or a file has no source value for the creation or update date, it stops without writing. It also does not apply changes if there are pending operations. If a file changes externally during saving, the script stops without overwriting it. Completed changes remain in history and operation undo. Running the script again does not change files already migrated. After applying, confirm that no planned changes remain, and then start Slate.

## Back up and restore

Stop Slate. Also stop any external tools that write to the vault or state folder. Specify a backup destination that does not exist yet. Create its parent folder first.

```sh
SLATE_VAULT_ROOT=/data/vault SLATE_STATE_ROOT=/data/state bun run backup --output /backups/slate-copy
```

The backup contains every vault entry and the committed SQLite content. It also contains history, the trash, and shared settings. It stores symbolic links themselves and does not follow them. It preserves the bytes, permission bits, and modification times of regular files. It does not include owners or extended attributes.

The included manifest records the startup settings and every item. Slate verifies the copy with SHA-256 and an SQLite integrity check. If it detects an external change during copying, it does not finalize the backup.

If there are unfinished operations, start Slate and let it complete its startup recovery. Then stop Slate and back up.

To restore, specify a vault and a state folder that do not exist yet. Create the parent folders of both, and use a dry run to check the checksums, SQLite, and destinations.

```sh
bun run restore --input /backups/slate-copy --vault-root /data/restored-vault --state-root /data/restored-state --dry-run
bun run restore --input /backups/slate-copy --vault-root /data/restored-vault --state-root /data/restored-state
```

The dry run does not create the destinations. The actual restore does not overwrite existing data either. After it succeeds, change the startup settings to the restored locations. Slate does not apply the settings in the manifest automatically. Start Slate from the restored locations and check the file contents, history, trash, and shared settings. Inside a container, pass the same arguments to `bun /app/apps/server/dist/backup-cli.js backup` or `restore`.

The messages of `backup` and `restore` are in Japanese or English. The language comes from the first non-empty value of `LC_ALL`, `LC_MESSAGES`, and `LANG`, such as `ja_JP.UTF-8`. Any other value, including `C` and `POSIX`, or no value at all, gives English. The JSON output, the exit codes, and the error codes do not change. The migration failure message in the next section follows the same rule.

If the restore is interrupted, you can run the same restore command again. The server refuses to start until both the vault and the state folder are in place. If an incomplete destination was changed externally, the restore stops without overwriting it.

### Backup before a database format update

If Slate needs to migrate an existing database to a new format at startup, it first creates a backup in `.slate-migration-backups/` in the state folder. Copies exclude this internal folder, which prevents nesting. The state disk needs enough free space for a copy of the vault and state. Slate does not make this copy when it initializes a new database or restarts with the same format. If there are unfinished operations, Slate does not migrate. Complete the startup recovery with the original version of the app.

After the backup, the database migration runs in a single transaction. On failure, Slate rolls back, aborts startup, and shows the backup location and a dry-run restore command. The restored database is in the format from before the migration, so configure the original version of the app with the restored locations and start it. Slate refuses to start if the database format is newer than the formats it supports. Slate does not delete internal backups automatically.
