import { expect, spyOn, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportTiming } from "../../../shared/test-timing";
import { createApp } from "../src/app";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import { Ledger } from "../src/storage/ledger";
import { VaultReader } from "../src/vault/vault-reader";

const audit = { actor: "move-test", client: "browser" };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "slate-move-response-"));
  const vaultRoot = join(root, "vault");
  const stateRoot = join(root, "state");
  await mkdir(vaultRoot);
  const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
  const coordinator = new ChangeCoordinator({ vaultRoot, stateRoot, ledger });
  const app = createApp(
    {
      host: "127.0.0.1",
      port: 0,
      vaultRoot,
      stateRoot,
      allowedOrigin: "http://localhost",
      version: "test",
    },
    { coordinator, ledger },
  );
  const pending = new Set<Promise<Response>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const response = Promise.resolve(app.fetch(request));
      pending.add(response);
      void response.then(
        () => pending.delete(response),
        () => pending.delete(response),
      );
      return response;
    },
  });
  return {
    vaultRoot,
    async post(operation: string, body: object) {
      return fetch(`${server.url}api/v1/operations/${operation}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
        },
        body: JSON.stringify({ ...audit, ...body }),
      });
    },
    async close() {
      await server.stop(true);
      await Promise.allSettled([...pending]);
      ledger.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("completes folder preview plus move, and Undo with network-file read latency", async () => {
  const f = await fixture();
  const original = VaultReader.prototype.read;
  const note = Buffer.from("# Kept note\n");
  const image = Buffer.from([0, 255, 1, 128]);
  const reference = Buffer.from("[note](folder/note.md)\n");
  let delay: ReturnType<typeof spyOn> | undefined;
  try {
    await mkdir(join(f.vaultRoot, "folder/empty"), { recursive: true });
    await mkdir(join(f.vaultRoot, "notes"));
    await mkdir(join(f.vaultRoot, "_assets"));
    await Promise.all([
      writeFile(join(f.vaultRoot, "folder/note.md"), note),
      writeFile(join(f.vaultRoot, "folder/image.png"), image),
      writeFile(join(f.vaultRoot, "reference.md"), reference),
      ...Array.from({ length: 320 }, (_, index) =>
        writeFile(
          join(f.vaultRoot, `notes/note-${index}.md`),
          `# Note ${index}\n`,
        ),
      ),
      ...Array.from({ length: 344 }, (_, index) =>
        writeFile(join(f.vaultRoot, `_assets/attachment-${index}.bin`), image),
      ),
    ]);
    // Retain real reads, parsing, HTTP, writes and recovery; model only read latency.
    delay = spyOn(VaultReader.prototype, "read").mockImplementation(
      async function (this: VaultReader, ...args) {
        await Bun.sleep(8);
        return original.apply(this, args);
      },
    );
    for (const batch of [false, true]) {
      const move = { sourcePath: "folder", destinationPath: "moved" };
      const request = batch ? { moves: [move] } : move;
      const started = performance.now();
      const previewResponse = await f.post(
        batch ? "move-batch-preview" : "move-preview",
        request,
      );
      expect(previewResponse.status).toBe(200);
      const preview = await previewResponse.json();
      expect(preview.totalOccurrences).toBe(1);

      const operationId = crypto.randomUUID();
      const response = await f.post(batch ? "move-batch" : "move", {
        ...request,
        operationId,
        confirmationId: preview.confirmationId,
      });
      expect(response.status).toBe(200);
      expect((await response.json()).operationId).toBe(operationId);
      expect(await new VaultReader(f.vaultRoot).listTree()).toContainEqual(
        expect.objectContaining({ path: "moved/note.md", type: "file" }),
      );
      reportTiming("preview and move", performance.now() - started, 2_000);
      expect(await Bun.file(join(f.vaultRoot, "folder/note.md")).exists()).toBe(
        false,
      );
      expect(await readFile(join(f.vaultRoot, "moved/note.md"))).toEqual(note);
      expect(await readFile(join(f.vaultRoot, "moved/image.png"))).toEqual(
        image,
      );
      expect(
        await readFile(join(f.vaultRoot, "reference.md"), "utf8"),
      ).toContain("[note](moved/note.md)");

      const undoing = performance.now();
      const undo = await f.post("undo", {
        operationId: crypto.randomUUID(),
        targetOperationId: operationId,
      });
      expect(undo.status).toBe(200);
      await undo.json();
      reportTiming("undo move", performance.now() - undoing, 2_000);
      expect(await Bun.file(join(f.vaultRoot, "moved/note.md")).exists()).toBe(
        false,
      );
      expect(await readFile(join(f.vaultRoot, "folder/note.md"))).toEqual(note);
      expect(await readFile(join(f.vaultRoot, "folder/image.png"))).toEqual(
        image,
      );
      expect(await readFile(join(f.vaultRoot, "reference.md"))).toEqual(
        reference,
      );
    }
  } finally {
    await f.close();
    delay?.mockRestore();
  }
}, 60_000);

test.each([
  ["complex.md", "[".repeat(8_193)],
  ["unreadable.html", Buffer.from([255, 0, 254])],
  ["unreadable.css", Buffer.from([255, 0, 254])],
  ["no-read.md", "# Restricted"],
  ["hidden\\reference.md", "[note](note.md)"],
  ["hidden\\folder/reference.md", "[note](../note.md)"],
])(
  "refuses both move previews when reference coverage is incomplete: %s",
  async (path, content) => {
    const f = await fixture();
    try {
      await writeFile(join(f.vaultRoot, "note.md"), "# Original\n");
      if (path.includes("/"))
        await mkdir(join(f.vaultRoot, path.split("/")[0]!));
      await writeFile(join(f.vaultRoot, path), content);
      if (path === "no-read.md") await chmod(join(f.vaultRoot, path), 0);
      const move = { sourcePath: "note.md", destinationPath: "renamed.md" };
      for (const batch of [false, true]) {
        const response = await f.post(
          batch ? "move-batch-preview" : "move-preview",
          batch ? { moves: [move] } : move,
        );
        expect(response.ok).toBe(false);
        expect(await response.json()).toMatchObject({
          code: "reference_analysis_incomplete",
        });
        expect(await readFile(join(f.vaultRoot, "note.md"), "utf8")).toBe(
          "# Original\n",
        );
        expect(await Bun.file(join(f.vaultRoot, "renamed.md")).exists()).toBe(
          false,
        );
      }
    } finally {
      await f.close();
    }
  },
);
