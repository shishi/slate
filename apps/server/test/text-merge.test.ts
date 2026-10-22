import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeEditableText,
  type TextFormat,
} from "../../../shared/text-codec";
import { createApp } from "../src/app";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import { recoverPendingChanges } from "../src/change/recovery";
import { Ledger } from "../src/storage/ledger";

const audit = { actor: "alice", client: "browser" };
const hash = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const base = "red apple and blue sky\nlast line\n";
const local = "green apple and blue sky\nlast line\n";
const remote = "red apple and gray sky\nlast line\n";
const merged = "green apple and gray sky\nlast line\n";
const save = (
  operationId: string,
  baseRevision: string,
  content: string,
  path = "note.txt",
) => ({ ...audit, operationId, path, baseRevision, content });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "slate-text-merge-"));
  const vaultRoot = join(root, "vault");
  const stateRoot = join(root, "state");
  await mkdir(vaultRoot);
  await mkdir(stateRoot);
  const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
  const options = { vaultRoot, stateRoot, ledger };
  const coordinator = new ChangeCoordinator(options);
  return {
    ...options,
    coordinator,
    async close() {
      ledger.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("merges opted-in independent edits and atomically guards the actual current revision", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.vaultRoot, "note.txt"), base);
    await f.coordinator.saveText(save("remote", hash(base), remote));
    const result = await f.coordinator.saveText({
      ...save("merge", hash(base), local),
      autoMerge: true,
    });
    expect(result).toMatchObject({
      kind: "save",
      merged: true,
      content: merged,
      revision: hash(merged),
    });
    expect(await readFile(join(f.vaultRoot, "note.txt"), "utf8")).toBe(merged);
    expect(f.ledger.getOperation("merge")?.baseRevision).toBe(hash(remote));
    const racing = new ChangeCoordinator({
      ...f,
      writeFileTempSyncedBarrier: async () => {
        await writeFile(
          join(f.vaultRoot, "note.txt"),
          "external newer content",
        );
      },
    });
    await expect(
      racing.saveText({
        ...save("race", hash(base), local.replace("last", "LAST")),
        autoMerge: true,
      }),
    ).rejects.toMatchObject({ code: "revision_conflict" });
    expect(await readFile(join(f.vaultRoot, "note.txt"), "utf8")).toBe(
      "external newer content",
    );
  } finally {
    await f.close();
  }
});

test("keeps overlapping, missing, cross-path, and noneditable bases from changing the Vault", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.vaultRoot, "note.txt"), base);
    await f.coordinator.saveText(save("remote", hash(base), remote));
    await expect(
      f.coordinator.saveText({
        ...save("overlap", hash(base), base.replace("blue", "pink")),
        autoMerge: true,
      }),
    ).rejects.toMatchObject({ code: "revision_conflict" });
    const otherBase = `${base}other path\n`;
    await writeFile(join(f.vaultRoot, "other.txt"), otherBase);
    await f.coordinator.saveText(
      save("other", hash(otherBase), "other", "other.txt"),
    );
    const binary = new Uint8Array([0xff]);
    await f.coordinator.revisionStore.captureBytes(binary);
    f.ledger.recordExternalRevision(
      "note.txt",
      hash(binary),
      new Date().toISOString(),
      "baseline",
    );
    for (const revision of [hash("missing"), hash(otherBase), hash(binary)]) {
      await expect(
        f.coordinator.saveText({
          ...save(`guard-${revision}`, revision, local),
          autoMerge: true,
        }),
      ).rejects.toMatchObject({ code: "revision_conflict" });
    }
    expect(await readFile(join(f.vaultRoot, "note.txt"), "utf8")).toBe(remote);
    expect(f.ledger.getOperation("overlap")).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("normalizes managed Markdown timestamps while merging properties and body safely", async () => {
  const f = await fixture();
  try {
    const original =
      "---\ncreated_at: 2020-01-01T00:00:00.000Z\nupdated_at: 2020-01-01T00:00:00.000Z\ntitle: original\n---\nred apple and blue sky\n";
    const path = "note.md";
    await writeFile(join(f.vaultRoot, path), original);
    await f.coordinator.saveText(
      save("remote", hash(original), original.replace("blue", "gray"), path),
    );
    const now = new Date("2026-10-03T01:02:03.000Z");
    const coordinator = new ChangeCoordinator({ ...f, now: () => now });
    const result = await coordinator.saveText({
      ...save(
        "merge",
        hash(original),
        original
          .replace("title: original", "title: local")
          .replace("red", "green")
          .replace("2020-01-01T00:00:00.000Z", "1999-01-01T00:00:00.000Z"),
        path,
      ),
      autoMerge: true,
    });
    expect(result.merged).toBe(true);
    expect(result.content).toContain("created_at: 2020-01-01T00:00:00.000Z");
    expect(result.content).toContain(now.toISOString());
    expect(result.content).toContain("title: local");
    expect(result.content).toContain("green apple and gray sky");
    await expect(
      coordinator.saveText({
        ...save(
          "invalid",
          hash(original),
          "---\ntitle: [broken\n---\nlocal",
          path,
        ),
        autoMerge: true,
      }),
    ).rejects.toMatchObject({ code: "revision_conflict" });
    expect(result.content).toBe(
      await readFile(join(f.vaultRoot, path), "utf8"),
    );
    const lastValid = result.content as string;
    const frame = lastValid.slice(0, lastValid.indexOf("\n---\n") + 5);
    const broken = lastValid.slice(4);
    const brokenRemote = await coordinator.saveText({
      ...save("broken-remote", result.revision as string, broken, path),
      frontmatterSource: frame,
    });
    expect(brokenRemote).toMatchObject({
      content: broken,
      frontmatterSource: frame,
      warnings: ["invalid_frontmatter"],
    });
    await expect(
      coordinator.saveText({
        ...save(
          "stale-valid-editor",
          result.revision as string,
          `${lastValid}Local append\n`,
          path,
        ),
        authoredAt: now.toISOString(),
        autoMerge: true,
      }),
    ).rejects.toMatchObject({ code: "revision_conflict" });
    expect(await readFile(join(f.vaultRoot, path), "utf8")).toBe(broken);
    expect(f.ledger.getOperation("stale-valid-editor")).toBeUndefined();
    const repaired = await coordinator.saveText(
      save("repair-remote", brokenRemote.revision as string, lastValid, path),
    );
    expect(repaired.content).toBe(lastValid);
    expect(repaired.frontmatterSource).toBeUndefined();
    await expect(
      coordinator.saveText({
        ...save(
          "stale-broken-base",
          brokenRemote.revision as string,
          `${lastValid}Local append\n`,
          path,
        ),
        autoMerge: true,
      }),
    ).rejects.toMatchObject({ code: "revision_conflict" });
    expect(await readFile(join(f.vaultRoot, path), "utf8")).toBe(lastValid);
    expect(f.ledger.getOperation("stale-broken-base")).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("preserves current encodings and exact legacy fingerprints with strict API opt-in", async () => {
  const f = await fixture();
  try {
    const formats: TextFormat[] = [
      { encoding: "utf-8", bom: true, newline: "crlf" },
      { encoding: "utf-16le", bom: true, newline: "crlf" },
      { encoding: "utf-16be", bom: true, newline: "crlf" },
    ];
    const app = createApp(
      {
        ...f,
        host: "127.0.0.1",
        port: 8787,
        allowedOrigin: "http://localhost:5173",
        version: "0.1.0",
      },
      { coordinator: f.coordinator },
    );
    const request = (input: object) =>
      app.request("/api/v1/operations/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
    for (const format of formats) {
      const path = `${format.encoding}.txt`;
      const before = encodeEditableText(base.replaceAll("\n", "\r\n"), format);
      await writeFile(join(f.vaultRoot, path), before);
      const input = save(`remote-${path}`, hash(before), remote, path);
      await f.coordinator.saveText(input);
      const legacyFingerprint = hash(
        JSON.stringify([
          "slate-mutation-request-v1",
          ["kind", "string", "save"],
          ["operationId", "string", input.operationId],
          ["actor", "string", input.actor],
          ["client", "string", input.client],
          ["path", "string", input.path],
          ["baseRevision", "string", input.baseRevision],
          ["content", "string", input.content],
        ]),
      );
      expect(f.ledger.getOperation(input.operationId)?.requestFingerprint).toBe(
        legacyFingerprint,
      );
      expect(
        (await f.coordinator.saveText({ ...input, autoMerge: false })).replayed,
      ).toBe(true);
      await expect(
        f.coordinator.saveText({ ...input, autoMerge: true }),
      ).rejects.toMatchObject({ code: "operation_id_conflict" });
      const stale = save(`merge-${path}`, hash(before), local, path);
      for (const autoMerge of [undefined, false, "true"]) {
        const response = await request({ ...stale, autoMerge });
        expect(response.status).toBe(autoMerge === "true" ? 400 : 409);
      }
      const response = await request({ ...stale, autoMerge: true });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        merged: true,
        content: merged.replaceAll("\n", "\r\n"),
      });
      expect(await readFile(join(f.vaultRoot, path))).toEqual(
        Buffer.from(
          encodeEditableText(merged.replaceAll("\n", "\r\n"), format),
        ),
      );
      expect(
        await (await request({ ...stale, autoMerge: true })).json(),
      ).toMatchObject({ merged: true, replayed: true });
    }
  } finally {
    await f.close();
  }
});

test("recovers and replays a merged save after replacement and Undo restores exact premerge bytes", async () => {
  const f = await fixture();
  try {
    const before = Buffer.from(`\ufeff${base.replaceAll("\n", "\r\n")}`);
    const current = Buffer.from(`\ufeff${remote.replaceAll("\n", "\r\n")}`);
    await writeFile(join(f.vaultRoot, "note.txt"), before);
    await f.coordinator.saveText(save("remote", hash(before), remote));
    const crash = new ChangeCoordinator({
      ...f,
      writeFileDestinationReplacedBarrier: async () => {
        throw new Error("crash after replacement");
      },
    });
    const input = { ...save("merge", hash(before), local), autoMerge: true };
    await expect(crash.saveText(input)).rejects.toThrow();
    expect(f.ledger.getOperation("merge")?.state).toBe("pending");
    expect((await recoverPendingChanges(f.coordinator)).finalized).toContain(
      "merge",
    );
    const count = f.ledger.revisionCount("note.txt");
    const replay = await f.coordinator.saveText(input);
    expect(replay).toMatchObject({
      merged: true,
      replayed: true,
      content: merged.replaceAll("\n", "\r\n"),
    });
    expect(f.ledger.revisionCount("note.txt")).toBe(count);
    expect(f.ledger.getOperation("merge")?.baseRevision).toBe(hash(current));
    await f.coordinator.undoOperation({
      ...audit,
      operationId: "undo",
      targetOperationId: "merge",
    });
    expect(await readFile(join(f.vaultRoot, "note.txt"))).toEqual(current);
  } finally {
    await f.close();
  }
});
