import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) {
    await chmod(root, 0o700);
    await rm(root, { recursive: true, force: true });
  }
});

async function startServer(vaultRoot: string, stateRoot: string) {
  const server = Bun.spawn(["bun", join(import.meta.dir, "../src/index.ts")], {
    env: {
      ...process.env,
      SLATE_VAULT_ROOT: vaultRoot,
      SLATE_STATE_ROOT: stateRoot,
      PORT: "18797",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => server.kill(), 15_000);
  const exitCode = await server.exited;
  clearTimeout(timer);
  return {
    exitCode,
    stdout: await new Response(server.stdout).text(),
    stderr: await new Response(server.stderr).text(),
  };
}

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "slate-startup-"));
  roots.push(root);
  return root;
}

test("startup explains a missing vault folder without a stack trace", async () => {
  const root = await temporaryRoot();
  const vaultRoot = join(root, "vault");
  const result = await startServer(vaultRoot, join(root, "state"));

  expect(result.exitCode).toBe(1);
  expect(result.stdout).not.toContain("listening");
  expect(result.stderr).toContain(
    `The vault folder ${vaultRoot} does not exist.`,
  );
  expect(result.stderr).toContain("SLATE_VAULT_ROOT");
  expect(result.stderr).not.toContain("statfs");
});

test.skipIf(process.getuid?.() === 0)(
  "startup explains a state folder that cannot be created without a stack trace",
  async () => {
    const root = await temporaryRoot();
    const vaultRoot = join(root, "vault");
    await mkdir(vaultRoot);
    await chmod(root, 0o500);
    const stateRoot = join(root, "state");
    const result = await startServer(vaultRoot, stateRoot);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("listening");
    expect(result.stderr).toContain(
      `Slate cannot create the state folder ${stateRoot}`,
    );
    expect(result.stderr).toContain("SLATE_STATE_ROOT");
    expect(result.stderr).not.toContain("mkdir");
  },
);

test.skipIf(process.getuid?.() === 0)(
  "startup explains an existing state folder it cannot write to",
  async () => {
    const root = await temporaryRoot();
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    await chmod(stateRoot, 0o500);
    const result = await startServer(vaultRoot, stateRoot);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("listening");
    expect(result.stderr).toContain(
      `Slate cannot write to the state folder ${stateRoot}`,
    );
    expect(result.stderr).toContain(`UID ${process.getuid?.()}`);
    expect(result.stderr).toContain("owner or permissions");
    expect(result.stderr).not.toContain("SQLITE_CANTOPEN");
  },
);

test.skipIf(process.getuid?.() === 0)(
  "startup names both folders when neither the vault nor the state folder is available",
  async () => {
    const root = await temporaryRoot();
    await chmod(root, 0o500);
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    const result = await startServer(vaultRoot, stateRoot);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      `The vault folder ${vaultRoot} does not exist`,
    );
    expect(result.stderr).toContain(
      `Slate cannot create the state folder ${stateRoot}`,
    );
    expect(result.stderr).toContain("SLATE_VAULT_ROOT");
    expect(result.stderr).toContain("SLATE_STATE_ROOT");
  },
);

test.skipIf(process.getuid?.() === 0)(
  "startup explains an existing vault folder it cannot write to",
  async () => {
    const root = await temporaryRoot();
    const vaultRoot = join(root, "vault");
    await mkdir(vaultRoot);
    await chmod(vaultRoot, 0o500);
    roots.push(vaultRoot);
    const result = await startServer(vaultRoot, join(root, "state"));

    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("listening");
    expect(result.stderr).toContain(
      `Slate cannot read and write the vault folder ${vaultRoot}`,
    );
    expect(result.stderr).toContain(`UID ${process.getuid?.()}`);
    expect(result.stderr).toContain("SLATE_VAULT_ROOT");
  },
);

test.skipIf(process.getuid?.() === 0)(
  "startup names both folders when neither existing folder is writable",
  async () => {
    const root = await temporaryRoot();
    const vaultRoot = join(root, "vault");
    const stateRoot = join(root, "state");
    await mkdir(vaultRoot);
    await mkdir(stateRoot);
    await chmod(vaultRoot, 0o500);
    await chmod(stateRoot, 0o500);
    roots.push(vaultRoot, stateRoot);
    const result = await startServer(vaultRoot, stateRoot);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      `Slate cannot read and write the vault folder ${vaultRoot}`,
    );
    expect(result.stderr).toContain(
      `Slate cannot write to the state folder ${stateRoot}`,
    );
  },
);
