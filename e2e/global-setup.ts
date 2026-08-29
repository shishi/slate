import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export default async function globalSetup(): Promise<void> {
  const root = process.cwd();
  const vaultRoot = resolve(root, "data/e2e-vault");
  const stateRoot = resolve(root, "data/e2e-state");
  for (const directory of [vaultRoot, stateRoot]) {
    if (!directory.startsWith(`${resolve(root, "data/")}/`)) {
      throw new Error("unsafe_e2e_data_path");
    }
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
  }
  await writeFile(
    resolve(vaultRoot, "note.md"),
    "---\ncreated_at: 2026-08-28T00:00:00.000Z\nupdated_at: 2026-08-28T00:00:00.000Z\n---\nseed\n",
  );
  await writeFile(
    resolve(vaultRoot, "properties.md"),
    [
      "---",
      "created_at: 2026-08-28T00:00:00.000Z",
      "updated_at: 2026-08-28T00:00:00.000Z",
      "title: Initial title",
      "priority: 2",
      "published: false",
      "due: 2026-09-01",
      'meeting: "2026-09-01T10:30:00+09:00"',
      'related: "[[Folder/Note|Alias]]"',
      "tags: [one, 3, false]",
      "---",
      "# Property fixture",
      "",
    ].join("\n"),
  );
  await writeFile(
    resolve(vaultRoot, "invalid-properties.md"),
    "---\nbroken: [one\n---\n# Invalid property fixture\n",
  );
  await writeFile(
    resolve(vaultRoot, "preview.md"),
    [
      "# Markdown Safe fixture",
      "",
      "| viewer | state |",
      "| --- | --- |",
      "| Markdown | safe |",
      "",
      "<script>window.__slateMarkdownExecuted = true</script>",
      ...Array.from(
        { length: 60 },
        (_, index) => `Markdown scrolling fixture ${index + 1}\n`,
      ),
      "## Markdown final section",
    ].join("\n"),
  );

  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z5vYAAAAASUVORK5CYII=",
    "base64",
  );
  await writeFile(resolve(vaultRoot, "image.png"), pixel);
  await mkdir(resolve(vaultRoot, "web/assets"), { recursive: true });
  await writeFile(resolve(vaultRoot, "web/assets/pixel.png"), pixel);
  await writeFile(
    resolve(vaultRoot, "web/index.html"),
    [
      '<h1 class="safe-card">HTML Safe fixture</h1>',
      "<script>parent.__slateHtmlExecuted = true</script>",
      '<img alt="相対ピクセル" src="./assets/pixel.png">',
      '<a href="./next.html">HTML relative link</a>',
      "<h2>Repeated section</h2>",
      "<h2>Repeated section</h2>",
      ...Array.from(
        { length: 60 },
        (_, index) => `<p>HTML scrolling fixture ${index + 1}</p>`,
      ),
      '<h2 id="章/一?α">末尾の章</h2>',
    ].join("\n"),
  );
  await writeFile(
    resolve(vaultRoot, "web/next.html"),
    "<h1>Relative destination</h1>\n",
  );
  await writeFile(
    resolve(vaultRoot, "guide.pdf"),
    Buffer.concat([
      Buffer.from("%PDF-1.4\n%", "ascii"),
      Buffer.from([0xe2, 0xe3, 0xcf, 0xd3]),
      Buffer.from(
        "\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0/Kids[]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
        "ascii",
      ),
    ]),
  );
}

if (import.meta.main) await globalSetup();
