import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  utimes,
} from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  copyEntryDurable,
  hashOpenFile,
  renameNoReplaceAndSync,
  syncDirectory,
  writeAtomicFile,
} from "./change/atomic-file";
import { assertStateRootOutsideVaultCanonical } from "./change/change-coordinator";
import { acquireStateLease } from "./change/runtime-lifecycle";
import type { ServerConfig } from "./config";
import {
  resolveVaultEntryPath,
  resolveWriteSafePath,
  resolveWriteSafeRoot,
  validateVaultPath,
} from "./domain/path-policy";
import { readSymlinkEntry } from "./domain/symlink-entry";

const restoreMarker = ".slate-restore-pending.json";
const excludedState = new Set([
  ".slate-runtime.sqlite",
  ".slate-runtime.sqlite-journal",
  ".slate-runtime.sqlite-wal",
  ".slate-runtime.sqlite-shm",
  restoreMarker,
  ".slate-tmp-restore-marker",
  ".slate-migration-backups",
  "ledger.sqlite-wal",
  "ledger.sqlite-shm",
  "ledger.sqlite-journal",
]);
const checksum = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const entrySchema = z
  .object({
    scope: z.enum(["vault", "state"]),
    path: z.string().refine((path) => {
      try {
        return validateVaultPath(path) === path;
      } catch {
        return false;
      }
    }),
    kind: z.enum(["directory", "file", "symlink"]),
    mode: z.number().int().min(0).max(0o777),
    modifiedAt: z.number().finite(),
    size: z.number().int().nonnegative().optional(),
    checksum: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    target: z.string().optional(),
  })
  .superRefine((entry, context) => {
    if (
      entry.kind !== "directory" &&
      (!entry.checksum || entry.size === undefined)
    )
      context.addIssue({ code: "custom", message: "missing_entry_checksum" });
    if (entry.kind === "symlink" && !entry.target)
      context.addIssue({ code: "custom", message: "missing_link_target" });
    if (entry.scope === "state" && excludedState.has(entry.path))
      context.addIssue({ code: "custom", message: "reserved_state_entry" });
  });
const manifestSchema = z.object({
  format: z.literal("slate-backup-v1"),
  createdAt: z.string(),
  config: z.object({
    vaultRoot: z.string(),
    stateRoot: z.string(),
    host: z.string(),
    port: z.number().int(),
    allowedOrigin: z.string(),
    version: z.string(),
    runOrigin: z.string().optional(),
  }),
  entries: z.array(entrySchema),
});
type Entry = z.infer<typeof entrySchema>;
type Manifest = z.infer<typeof manifestSchema>;

async function status(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
async function readBytes(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("backup_invalid_file");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
async function snapshot(root: string, scope: Entry["scope"]): Promise<Entry[]> {
  if (!(await lstat(root)).isDirectory())
    throw new Error("backup_invalid_root");
  const entries: Entry[] = [];
  const visit = async (prefix: string) => {
    const directory = prefix
      ? await resolveWriteSafePath(root, prefix)
      : await resolveWriteSafeRoot(root);
    for (const name of (await readdir(directory)).sort()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (scope === "state" && excludedState.has(path)) continue;
      const absolute = await resolveVaultEntryPath(root, path);
      const info = await lstat(absolute);
      const base = {
        scope,
        path,
        mode: info.mode & 0o777,
        modifiedAt: Math.floor(info.mtimeMs),
      };
      if (info.isSymbolicLink()) {
        const link = await readSymlinkEntry(absolute);
        entries.push({
          ...base,
          kind: "symlink",
          size: link.size,
          checksum: link.revision,
          target: link.targetBytes.toString("base64"),
        });
      } else if (info.isDirectory()) {
        entries.push({ ...base, kind: "directory" });
        await visit(path);
      } else if (info.isFile()) {
        const handle = await open(
          absolute,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        try {
          const opened = await handle.stat();
          if (
            !opened.isFile() ||
            opened.dev !== info.dev ||
            opened.ino !== info.ino
          )
            throw new Error("backup_source_changed");
          entries.push({
            ...base,
            kind: "file",
            size: opened.size,
            checksum: await hashOpenFile(handle),
          });
        } finally {
          await handle.close();
        }
      } else throw new Error("backup_unsupported_entry");
    }
  };
  await visit("");
  return entries;
}
async function copyEntries(
  source: string,
  destination: string,
  entries: Entry[],
) {
  for (const entry of entries) {
    if (entry.kind === "directory")
      await mkdir(await resolveVaultEntryPath(destination, entry.path));
  }
  const files = entries.filter((entry) => entry.kind !== "directory");
  // Bound open descriptors while allowing independent durable copies to overlap.
  for (let offset = 0; offset < files.length; offset += 16) {
    const results = await Promise.allSettled(
      files
        .slice(offset, offset + 16)
        .map(async (entry) =>
          copyEntryDurable(
            await resolveVaultEntryPath(source, entry.path),
            await resolveVaultEntryPath(destination, entry.path),
          ),
        ),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  const metadata = [...entries].reverse();
  for (let offset = 0; offset < metadata.length; ) {
    const batch = [metadata[offset]];
    if (batch[0].kind !== "directory")
      while (
        batch.length < 16 &&
        offset + batch.length < metadata.length &&
        metadata[offset + batch.length].kind !== "directory"
      )
        batch.push(metadata[offset + batch.length]);
    // Parent permissions and times are restored only after all children finish.
    const results = await Promise.allSettled(
      batch.map(async (entry) => {
        const target = await resolveVaultEntryPath(destination, entry.path);
        const date = new Date(entry.modifiedAt);
        if (entry.kind === "symlink") await lutimes(target, date, date);
        else {
          await chmod(target, entry.mode);
          await utimes(target, date, date);
          const handle = await open(
            target,
            constants.O_RDONLY | constants.O_NOFOLLOW,
          );
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
        }
      }),
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    offset += batch.length;
  }
  await syncDirectory(destination);
  if (
    !isDeepStrictEqual(
      await snapshot(destination, entries[0]?.scope ?? "state"),
      entries,
    )
  )
    throw new Error("backup_checksum_mismatch");
}
function separate(left: string, right: string) {
  for (const [parent, child] of [
    [left, right],
    [right, left],
  ]) {
    const path = relative(parent, child);
    if (!path || (path !== ".." && !path.startsWith("../")))
      throw new Error("backup_root_overlap");
  }
}
function checkDatabase(path: string) {
  const database = new Database(path, { readonly: true });
  try {
    const checks = database
      .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
      .all();
    if (
      checks.length !== 1 ||
      checks[0]?.integrity_check !== "ok" ||
      database.query("PRAGMA foreign_key_check").all().length
    )
      throw new Error("backup_invalid_database");
  } finally {
    database.close(false);
  }
}
export async function createBackup(
  config: ServerConfig,
  output: string,
): Promise<void> {
  await assertStateRootOutsideVaultCanonical(
    config.vaultRoot,
    config.stateRoot,
  );
  const release = await acquireStateLease(
    await resolveWriteSafeRoot(config.stateRoot),
  );
  try {
    await createBackupWhileLocked(config, output);
  } finally {
    release();
  }
}

// Runtime migration holds the same lease throughout backup and schema commit.
export async function createBackupWhileLocked(
  config: ServerConfig,
  output: string,
): Promise<void> {
  await assertStateRootOutsideVaultCanonical(
    config.vaultRoot,
    config.stateRoot,
  );
  const vaultRoot = await resolveWriteSafeRoot(config.vaultRoot);
  const stateRoot = await resolveWriteSafeRoot(config.stateRoot);
  const destination = await resolveWriteSafeRoot(output);
  separate(vaultRoot, destination);
  // Internal migration copies live on the persistent state volume and are excluded from snapshots.
  if (dirname(destination) !== join(stateRoot, ".slate-migration-backups"))
    separate(stateRoot, destination);
  let stage: string | undefined;
  let database: Database | undefined;
  try {
    if (await status(join(stateRoot, restoreMarker)))
      throw new Error("restore_incomplete");
    if (await status(destination)) throw new Error("backup_destination_exists");
    database = new Database(
      await resolveWriteSafePath(stateRoot, "ledger.sqlite"),
      { readonly: true },
    );
    database.exec("PRAGMA synchronous = FULL");
    if (
      database
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM operations WHERE state = 'pending'",
        )
        .get()?.count
    )
      throw new Error("backup_pending_operations");
    const dataVersion = database.query("PRAGMA data_version").get();
    const before = [
      ...(await snapshot(vaultRoot, "vault")),
      ...(await snapshot(stateRoot, "state")),
    ];
    stage = await mkdtemp(join(dirname(destination), ".slate-backup-"));
    await mkdir(join(stage, "vault"));
    await mkdir(join(stage, "state"));
    await copyEntries(
      vaultRoot,
      join(stage, "vault"),
      before.filter((entry) => entry.scope === "vault"),
    );
    await copyEntries(
      stateRoot,
      join(stage, "state"),
      before.filter(
        (entry) => entry.scope === "state" && entry.path !== "ledger.sqlite",
      ),
    );
    database.query("VACUUM INTO ?").run(join(stage, "state/ledger.sqlite"));
    checkDatabase(join(stage, "state/ledger.sqlite"));
    const after = [
      ...(await snapshot(vaultRoot, "vault")),
      ...(await snapshot(stateRoot, "state")),
    ];
    if (
      !isDeepStrictEqual(before, after) ||
      JSON.stringify(dataVersion) !==
        JSON.stringify(database.query("PRAGMA data_version").get())
    )
      throw new Error("backup_source_changed");
    const entries = [
      ...(await snapshot(join(stage, "vault"), "vault")),
      ...(await snapshot(join(stage, "state"), "state")),
    ];
    const manifest: Manifest = {
      format: "slate-backup-v1",
      createdAt: new Date().toISOString(),
      config,
      entries,
    };
    const body = JSON.stringify(manifest, null, 2);
    await writeAtomicFile(
      join(stage, "manifest.json"),
      join(stage, ".slate-tmp-manifest"),
      new TextEncoder().encode(body),
    );
    await writeAtomicFile(
      join(stage, "manifest.sha256"),
      join(stage, ".slate-tmp-checksum"),
      new TextEncoder().encode(`${checksum(body)}\n`),
    );
    await syncDirectory(join(stage, "state"));
    await renameNoReplaceAndSync(stage, destination);
    stage = undefined;
  } finally {
    database?.close(false);
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}
async function verifyArchive(input: string) {
  const root = await resolveWriteSafeRoot(input);
  const body = await readBytes(
    await resolveWriteSafePath(root, "manifest.json"),
  );
  const digest = checksum(body);
  if (
    (await readBytes(await resolveWriteSafePath(root, "manifest.sha256")))
      .toString()
      .trim() !== digest
  )
    throw new Error("backup_checksum_mismatch");
  const manifest = manifestSchema.parse(JSON.parse(body.toString()));
  const actual = [
    ...(await snapshot(join(root, "vault"), "vault")),
    ...(await snapshot(join(root, "state"), "state")),
  ];
  if (!isDeepStrictEqual(actual, manifest.entries))
    throw new Error("backup_checksum_mismatch");
  checkDatabase(await resolveWriteSafePath(root, "state/ledger.sqlite"));
  return { root, manifest, digest };
}
const markerSchema = z.object({
  digest: z.string(),
  vaultRoot: z.string(),
  stage: z.string().optional(),
  identity: z.object({ dev: z.number(), ino: z.number() }).optional(),
});
export async function restoreBackup(
  input: string,
  vaultPath: string,
  statePath: string,
  dryRun = false,
): Promise<{ entries: number }> {
  const { root, manifest, digest } = await verifyArchive(input);
  const vaultRoot = await resolveWriteSafeRoot(vaultPath);
  const stateRoot = await resolveWriteSafeRoot(statePath);
  separate(vaultRoot, stateRoot);
  separate(root, vaultRoot);
  separate(root, stateRoot);
  for (const parent of [dirname(vaultRoot), dirname(stateRoot)]) {
    if (!(await status(parent))?.isDirectory())
      throw new Error("restore_parent_not_found");
  }
  const markerPath = await resolveWriteSafePath(stateRoot, restoreMarker);
  const existingState = await status(stateRoot);
  let marker =
    existingState && (await status(markerPath))
      ? markerSchema.parse(JSON.parse((await readBytes(markerPath)).toString()))
      : undefined;
  if (
    (existingState && !marker) ||
    (marker && (marker.digest !== digest || marker.vaultRoot !== vaultRoot))
  )
    throw new Error("restore_destination_exists");
  let existingVault = await status(vaultRoot);
  if (
    existingVault &&
    (!marker?.identity ||
      existingVault.dev !== marker.identity.dev ||
      existingVault.ino !== marker.identity.ino)
  )
    throw new Error("restore_destination_exists");
  const stateEntries = manifest.entries.filter(
    (entry) => entry.scope === "state",
  );
  if (
    existingState &&
    !isDeepStrictEqual(await snapshot(stateRoot, "state"), stateEntries)
  )
    throw new Error("restore_destination_changed");
  if (dryRun) return { entries: manifest.entries.length };
  let release: (() => void) | undefined;
  let stateStage: string | undefined;
  let stage: string | undefined;
  try {
    if (!existingState) {
      stateStage = await mkdtemp(
        join(dirname(stateRoot), ".slate-restore-state-"),
      );
      await copyEntries(join(root, "state"), stateStage, stateEntries);
      release = await acquireStateLease(stateStage);
      await writeAtomicFile(
        join(stateStage, restoreMarker),
        join(stateStage, ".slate-tmp-restore-marker"),
        new TextEncoder().encode(JSON.stringify({ digest, vaultRoot })),
      );
      await renameNoReplaceAndSync(stateStage, stateRoot, {
        expectedSource: await lstat(stateStage),
      });
      stateStage = undefined;
    } else release = await acquireStateLease(stateRoot);
    // Re-read after acquisition: another restore may have completed while we waited.
    if (!(await status(markerPath)))
      throw new Error("restore_destination_changed");
    marker = markerSchema.parse(
      JSON.parse((await readBytes(markerPath)).toString()),
    );
    if (marker.digest !== digest || marker.vaultRoot !== vaultRoot)
      throw new Error("restore_destination_changed");
    existingVault = await status(vaultRoot);
    if (
      existingVault &&
      (!marker.identity ||
        existingVault.dev !== marker.identity.dev ||
        existingVault.ino !== marker.identity.ino)
    )
      throw new Error("restore_destination_exists");
    if (
      existingState &&
      !isDeepStrictEqual(await snapshot(stateRoot, "state"), stateEntries)
    )
      throw new Error("restore_destination_changed");
    if (existingVault) {
      if (
        !isDeepStrictEqual(
          await snapshot(vaultRoot, "vault"),
          manifest.entries.filter((entry) => entry.scope === "vault"),
        )
      )
        throw new Error("restore_destination_changed");
    } else {
      if (marker?.stage && marker.identity) {
        if (
          dirname(marker.stage) !== dirname(vaultRoot) ||
          !basename(marker.stage).startsWith(".slate-restore-vault-")
        )
          throw new Error("restore_invalid_marker");
        const old = await status(marker.stage);
        if (old) {
          if (
            !old.isDirectory() ||
            old.dev !== marker.identity.dev ||
            old.ino !== marker.identity.ino
          )
            throw new Error("restore_destination_changed");
          await rm(marker.stage, { recursive: true });
        }
      }
      stage = await mkdtemp(join(dirname(vaultRoot), ".slate-restore-vault-"));
      const identity = await lstat(stage);
      await rm(
        await resolveVaultEntryPath(stateRoot, ".slate-tmp-restore-marker"),
        { force: true },
      );
      await writeAtomicFile(
        markerPath,
        join(stateRoot, ".slate-tmp-restore-marker"),
        new TextEncoder().encode(
          JSON.stringify({
            digest,
            vaultRoot,
            stage,
            identity: { dev: identity.dev, ino: identity.ino },
          }),
        ),
        { replaceExisting: true },
      );
      await copyEntries(
        join(root, "vault"),
        stage,
        manifest.entries.filter((entry) => entry.scope === "vault"),
      );
      // State is complete before Vault publication. The marker prevents startup until both are ready.
      await renameNoReplaceAndSync(stage, vaultRoot, {
        expectedSource: identity,
      });
      stage = undefined;
    }
    await rm(markerPath);
    await syncDirectory(stateRoot);
    return { entries: manifest.entries.length };
  } finally {
    try {
      if (stage) await rm(stage, { recursive: true, force: true });
      if (stateStage) await rm(stateStage, { recursive: true, force: true });
    } finally {
      release?.();
    }
  }
}
