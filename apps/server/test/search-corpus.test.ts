import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChangeCoordinator } from "../src/change/change-coordinator";
import { startVaultWatcher } from "../src/change/watcher";
import { Ledger } from "../src/storage/ledger";
import { VaultSearchCorpus } from "../src/vault/search-corpus";
import { VaultReader } from "../src/vault/vault-reader";

async function withVault(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "slate-search-corpus-"));
  try {
    await writeFile(join(root, "alpha.md"), "# Alpha\n\nfirst draft\n");
    await writeFile(join(root, "beta.md"), "# Beta\n\nsecond note\n");
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const paths = async (
  corpus: VaultSearchCorpus,
  query: string,
  options: { path?: string } = {},
) => (await corpus.search(query, options)).results.map((result) => result.path);

test("an unwatched corpus sees external edits, additions and deletions on every search", async () => {
  await withVault(async (root) => {
    const corpus = new VaultSearchCorpus(new VaultReader(root));
    expect(await paths(corpus, "draft")).toEqual(["alpha.md"]);

    await writeFile(join(root, "alpha.md"), "# Alpha\n\nfinal text\n");
    await writeFile(join(root, "gamma.md"), "another draft\n");
    await rm(join(root, "beta.md"));

    expect(await paths(corpus, "draft")).toEqual(["gamma.md"]);
    expect(await paths(corpus, "final")).toEqual(["alpha.md"]);
    expect(await paths(corpus, "second")).toEqual([]);
  });
});

test("a watched corpus answers repeated searches without reading the Vault again", async () => {
  await withVault(async (root) => {
    const reader = new VaultReader(root);
    const corpus = new VaultSearchCorpus(reader, true);
    await corpus.warm();
    const listTree = spyOn(reader, "listTree");
    const readForSearch = spyOn(reader, "readForSearch");

    expect(await paths(corpus, "draft")).toEqual(["alpha.md"]);
    expect(await paths(corpus, "note")).toEqual(["beta.md"]);

    expect(listTree).not.toHaveBeenCalled();
    expect(readForSearch).not.toHaveBeenCalled();
  });
});

test("a watched corpus rereads only changed files after a change is reported", async () => {
  await withVault(async (root) => {
    const reader = new VaultReader(root);
    const corpus = new VaultSearchCorpus(reader, true);
    await corpus.warm();
    const readForSearch = spyOn(reader, "readForSearch");

    // Same size as before, so only the modification time reveals the edit.
    await writeFile(join(root, "alpha.md"), "# Alpha\n\nfixed draft\n");
    corpus.invalidate();

    expect(await paths(corpus, "fixed")).toEqual(["alpha.md"]);
    expect(await paths(corpus, "first")).toEqual([]);
    expect(readForSearch.mock.calls.map(([path]) => path)).toEqual([
      "alpha.md",
    ]);
  });
});

test("a change reported while a sync is reading is applied before the next search", async () => {
  await withVault(async (root) => {
    const reader = new VaultReader(root);
    const corpus = new VaultSearchCorpus(reader, true);
    const readForSearch = reader.readForSearch.bind(reader);
    let changeAfterRead = true;
    spyOn(reader, "readForSearch").mockImplementation(async (path) => {
      const file = await readForSearch(path);
      if (path === "beta.md" && changeAfterRead) {
        changeAfterRead = false;
        await writeFile(join(root, "beta.md"), "# Beta\n\nlate edit\n");
        corpus.invalidate();
      }
      return file;
    });

    expect(await paths(corpus, "second")).toEqual(["beta.md"]);
    expect(await paths(corpus, "late")).toEqual(["beta.md"]);
  });
});

test("a file that could not be read is retried by the next search", async () => {
  await withVault(async (root) => {
    const reader = new VaultReader(root);
    const corpus = new VaultSearchCorpus(reader, true);
    const readForSearch = reader.readForSearch.bind(reader);
    let failures = 1;
    spyOn(reader, "readForSearch").mockImplementation(async (path) => {
      if (path === "alpha.md" && failures-- > 0) throw new Error("EIO");
      return readForSearch(path);
    });

    expect(await corpus.search("draft", {})).toMatchObject({
      results: [],
      unavailablePaths: ["alpha.md"],
    });
    expect(await corpus.search("draft", {})).toMatchObject({
      results: [{ path: "alpha.md" }],
      unavailablePaths: [],
    });
  });
});

test("a Slate change and an external edit both reach a watched corpus", async () => {
  const root = await mkdtemp(join(tmpdir(), "slate-search-corpus-wired-"));
  const vaultRoot = join(root, "vault");
  const stateRoot = join(root, "state");
  await mkdir(vaultRoot);
  await mkdir(stateRoot);
  const ledger = Ledger.open(join(stateRoot, "ledger.sqlite"));
  let corpus: VaultSearchCorpus | undefined;
  const coordinator = new ChangeCoordinator({
    vaultRoot,
    stateRoot,
    ledger,
    onMutation: () => corpus?.invalidate(),
  });
  const watcher = await startVaultWatcher({
    vaultRoot,
    ledger,
    onChange: () => corpus?.invalidate(),
  });
  try {
    corpus = new VaultSearchCorpus(new VaultReader(vaultRoot), true);
    await corpus.warm();

    await coordinator.createFile({
      operationId: "create",
      path: "saved.md",
      content: "saved in Slate\n",
      actor: "alice",
      client: "browser",
    });
    expect(await paths(corpus, "saved")).toEqual(["saved.md"]);

    await writeFile(join(vaultRoot, "outside.md"), "edited elsewhere\n");
    const deadline = performance.now() + 5_000;
    while (
      !(await paths(corpus, "elsewhere")).length &&
      performance.now() < deadline
    )
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await paths(corpus, "elsewhere")).toEqual(["outside.md"]);
  } finally {
    await watcher.close();
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
});
