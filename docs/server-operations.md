# Server configuration and operations

English | [日本語](server-operations.ja.md)

Main provides the vault, the HTTP API, and the browser interface. To run scripts in HTML, also start Run on a separate origin. Run the commands from the repository root.

## Requirements

The Nix devShell provides GNU coreutils and the Bun version specified in [package.json](../package.json). Linux requires coreutils 9.5 or later. Slate uses `mv -nT --no-copy` to prevent overwriting and copying to another file system. On storage that supports it, Slate exchanges files with `mv --exchange`.

Give each Main one writable vault. The vault can be on a local disk or a mounted NAS. The state folder holds SQLite, history, the trash, and temporary files for recovery. Put it on a local disk outside the vault, and manage it as a pair with its vault.

By default, Slate listens on `127.0.0.1`. It has no built-in authentication, so control access on the host so that only devices you allow can connect.

## Environment variables

| Variable | When to set it | Default | Description |
| --- | --- | --- | --- |
| `SLATE_VAULT_ROOT` | Required | None | Absolute path of the vault |
| `SLATE_STATE_ROOT` | Required | None | Absolute path of the state folder, outside the vault |
| `SLATE_ALLOWED_ORIGIN` | Match the public URL | `http://localhost:5173` | Origin allowed to send change requests from a browser |
| `SLATE_WEB_ROOT` | When serving the built interface | None | Absolute path of the web build output |
| `SLATE_RUN_ORIGIN` | When running HTML | None | Public origin of Run, different from Main |
| `SLATE_MAIN_ORIGIN` | Run process | None | Origin of Main allowed to request and embed execution |
| `HOST` | Optional | `127.0.0.1` | Listening address |
| `PORT` | Optional | `8787` for Main, `8789` for Run | Listening port of each process |
| `SLATE_VERSION` | Optional | `0.1.0` | Version shown by the Status API |

Origins must match the actual public URL exactly, without a trailing `/`. You set the vault and state folder at startup. The browser settings cannot change them.

## Use a NAS as the vault

Mount the share in the server OS and set `SLATE_VAULT_ROOT` to a folder in it. Put `SLATE_STATE_ROOT` on a local disk. The share must support the following operations. [How to test on a share](development.md#test-on-a-real-nas)

- Reading and writing
- Hard links
- Moves that do not overwrite
- Syncing files and directories to storage

On storage that cannot exchange files atomically, Slate moves the old revision aside within the same folder and then puts the new one in place. Slate controls the order of saves and reads so that text, lists, search, and scans never read an intermediate state. Reads run in parallel with one another. If a save is unfinished, Slate returns HTTP 503 instead of making the file appear to be missing.

External apps may temporarily be unable to see the original path. If an external app creates a file with the same name during that time, Slate keeps both versions and reports a conflict. After a lost connection or a shutdown, reconnect the NAS and start Main to recover from the ledger. Keep `.slate-tmp-*` files, because recovery uses them.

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

Containers are an alternative environment for deployment and running. Use Nix for development and standard checks. Provide Docker or Podman on the host.

`compose.yaml` starts Main and Run in separate containers and publishes them only to localhost on the host. They run as UID/GID `10001`. The first time, create empty storage folders. Use root only for the initialization that sets the owner.

```sh
mkdir -p data/compose-vault data/compose-state
docker compose build
docker compose run --rm --no-deps --user 0 slate chown 10001:10001 /vault /state
docker compose up
```

For existing data, UID/GID `10001` must also be able to read and write everything inside. Both folders are excluded from Git and the container build.

Main is at `http://127.0.0.1:8787`, and Run is at `http://127.0.0.1:8789`. The `html-run` target in `Containerfile` builds Run. Run contains only a static execution host. It mounts no vault, SQLite, environment files, or credentials, and its file system is read-only.

### Build Docker images with Nix

On Linux, use these commands in place of the Docker Compose steps above to match the development shell's Bun and GNU coreutils. Use a version of Docker Compose that supports `!reset`. Run `mkdir` and `chown` only when setting up empty storage for the first time.

```sh
nix run .#docker-load
mkdir -p data/compose-vault data/compose-state
docker compose -f compose.yaml -f compose.nix.yaml run --rm --no-deps --user 0 slate chown 10001:10001 /vault /state
docker compose -f compose.yaml -f compose.nix.yaml up
```

To update Slate, run the following command. Nix builds Main and Run separately and skips loading an image if Docker already has it with the same inputs. For example, changing only `html-run-server.ts` updates only Run.

```sh
nix run .#docker-load && docker compose -f compose.yaml -f compose.nix.yaml up -d
```

`compose.nix.yaml` uses the local images `slate:nix` and `slate-run:nix`. These tags are shared across Compose projects on the same Docker daemon. Use separate Docker daemons to run different builds from multiple working trees in parallel.

To build archives without loading them, run `nix build --no-link --print-out-paths .#docker` for Main and `nix build --no-link --print-out-paths .#docker-run` for Run.

### Start Main with Podman

The following example starts only Main with rootless Podman. The normal HTML preview still works in this setup. Running scripts requires a separate Run.

```sh
mkdir -p data/podman-vault data/podman-state
podman unshare chown -R 10001:10001 data/podman-vault data/podman-state
podman build -f Containerfile -t slate:local .
podman run --rm -p 127.0.0.1:8787:8787 -v "$PWD/data/podman-vault:/vault" -v "$PWD/data/podman-state:/state" slate:local
```

## Access and host management

Manage TLS, Tailscale Services, and tailnet access policy on the host. Inside the container, Main listens on `0.0.0.0`, so keep the host side limited to localhost.

To use two fixed HTTPS hosts, define the Services `slate` and `slate-run` in Tailscale. Register `tcp:443` for each, and prepare a tagged host. You also need MagicDNS and HTTPS. Follow the [official Tailscale instructions](https://tailscale.com/docs/features/tailscale-services) for Service approval and access settings. Clients on Tailscale 1.94 or later do not need to enable `accept-routes` to connect to Services.

Change the DNS suffix below to the value shown in your admin console. The first time, initialize the Compose storage folders before you run these commands.

```sh
export SLATE_MAIN_ORIGIN=https://slate.tailnet-name.ts.net
export SLATE_RUN_ORIGIN=https://slate-run.tailnet-name.ts.net
docker compose -f compose.yaml -f compose.tailscale.yaml up --build -d
tailscale serve --service=svc:slate --https=443 http://127.0.0.1:8787
tailscale serve --service=svc:slate-run --https=443 http://127.0.0.1:8789
tailscale serve status
```

For Nix images, set both origin variables above and replace only the `docker compose` line with the following command.

```sh
nix run .#docker-load && docker compose -f compose.yaml -f compose.nix.yaml -f compose.tailscale.yaml up -d
```

If the host needs approval, complete it first, and then open the HTTPS URL shown for Main. Set the origin of Main to that URL. Do not let the proxy remove Run's network restriction headers. Outside localhost, installing the PWA and working offline require HTTPS.

Use plain HTTP only to check online viewing and basic editing. For the conditions on exposing MCP, see the [MCP reference](mcp-reference.md).

## Migrate timestamps in existing notes

`scripts/migrate-note-timestamps.ts` converts the old `created` and `updated` values in Markdown to managed timestamps. Normal editing does not run this bulk migration automatically.

| Input | Conversion |
| --- | --- |
| Date-time with `Z` or an offset | The same instant in JST (`+09:00`) |
| Date-time without a time zone | Interpreted as JST |
| Date only | 00:00 JST on that day |
| Both old and managed keys | The earliest creation date and the latest update date |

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

If the restore is interrupted, you can run the same restore command again. The server refuses to start until both the vault and the state folder are in place. If an incomplete destination was changed externally, the restore stops without overwriting it.

### Backup before a database format update

If Slate needs to migrate an existing database to a new format at startup, it first creates a backup in `.slate-migration-backups/` in the state folder. Copies exclude this internal folder, which prevents nesting. The state disk needs enough free space for a copy of the vault and state. Slate does not make this copy when it initializes a new database or restarts with the same format. If there are unfinished operations, Slate does not migrate. Complete the startup recovery with the original version of the app.

After the backup, the database migration runs in a single transaction. On failure, Slate rolls back, aborts startup, and shows the backup location and a dry-run restore command. The restored database is in the format from before the migration, so configure the original version of the app with the restored locations and start it. Slate refuses to start if the database format is newer than the formats it supports. Slate does not delete internal backups automatically.
