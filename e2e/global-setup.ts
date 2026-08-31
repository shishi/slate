import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuffer = Buffer.from(type, "ascii");
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, typeBuffer, data, checksum]);
}

export function previewPng(variant = 0): Buffer {
  const width = 640;
  const height = 360;
  const stride = 1 + width * 3;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    pixels[y * stride] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = y * stride + 1 + x * 3;
      const lightTile = (Math.floor(x / 80) + Math.floor(y / 60)) % 2 === 0;
      pixels[offset] = (lightTile ? 72 : 36) + variant;
      pixels[offset + 1] = (lightTile ? 112 : 58) + variant;
      pixels[offset + 2] = (lightTile ? 168 : 102) + variant;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function onePagePdf(): Buffer {
  const header = "%PDF-1.4\n%Slate\n";
  const pageContent = "BT\n/F1 20 Tf\n72 720 Td\n(Slate PDF fixture) Tj\nET\n";
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(pageContent, "ascii")} >>\nstream\n${pageContent}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  const offsets: number[] = [];
  let body = header;
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body, "ascii"));
    body += object;
  }
  const xrefOffset = Buffer.byteLength(body, "ascii");
  const xref = [
    "xref",
    "0 6",
    "0000000000 65535 f ",
    ...offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n `),
    "trailer",
    "<< /Size 6 /Root 1 0 R >>",
    "startxref",
    String(xrefOffset),
    "%%EOF",
    "",
  ].join("\n");
  return Buffer.from(`${body}${xref}`, "ascii");
}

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
  await mkdir(resolve(vaultRoot, ".obsidian"), { recursive: true });
  await writeFile(resolve(vaultRoot, ".obsidian/workspace.json"), "{}\n");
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
  await writeFile(
    resolve(vaultRoot, "attachment.md"),
    "# Attachment fixture\n\nAttach files below.\n",
  );
  await writeFile(
    resolve(vaultRoot, "references.md"),
    "# Reference fixture\n\n[[reference-target]]\n\n[[missing-target]]\n",
  );
  await writeFile(
    resolve(vaultRoot, "reference-source.md"),
    "# Reference source\n\n[Current](references.md)\n",
  );
  await writeFile(
    resolve(vaultRoot, "reference-target.md"),
    "# Reference target\n",
  );
  await writeFile(
    resolve(vaultRoot, "obsidian.md"),
    [
      "# Obsidian fixture",
      "",
      "[[wiki-target#Destination heading|Open destination]]",
      "",
      "==Highlighted text== #project/slate %%hidden comment%%",
      "",
      "> [!WARNING] Review this",
      "> Callout body",
      "",
      "![[image.png|Embedded image]]",
      "",
      "Reference[^1]",
      "",
      "[^1]: Footnote body",
    ].join("\n"),
  );
  await writeFile(
    resolve(vaultRoot, "wiki-target.md"),
    [
      "# Target document",
      "",
      ...Array.from(
        { length: 50 },
        (_, index) => `Navigation spacer ${index + 1}`,
      ),
      "",
      "## Destination heading",
    ].join("\n\n"),
  );
  await writeFile(
    resolve(vaultRoot, "math-mermaid.md"),
    [
      "# Math and Mermaid fixture",
      "",
      "Inline $E = mc^2$.",
      "",
      "$$",
      String.raw`\int_0^1 x^2\,dx`,
      "$$",
      "",
      "```mermaid",
      "flowchart LR",
      "  Source --> Preview",
      "```",
    ].join("\n"),
  );
  await writeFile(
    resolve(vaultRoot, "unsafe-mermaid.md"),
    [
      "# Unsafe Mermaid fixture",
      "",
      "```mermaid",
      "flowchart LR",
      '  A@{ img: "https://example.com/tracker.png", label: "Track" }',
      "```",
    ].join("\n"),
  );

  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z5vYAAAAASUVORK5CYII=",
    "base64",
  );
  await writeFile(resolve(vaultRoot, "image.png"), previewPng());
  await mkdir(resolve(vaultRoot, "_assets"), { recursive: true });
  await writeFile(resolve(vaultRoot, "_assets/orphan.png"), previewPng(1));
  await writeFile(
    resolve(vaultRoot, "scripted.svg"),
    [
      '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24">',
      "<title>Script isolation fixture</title>",
      "<script>parent.document.documentElement.dataset.slateSvgScript = 'ran'</script>",
      '<rect width="32" height="24" fill="#8cb4ff"/>',
      "</svg>",
    ].join(""),
  );
  await writeFile(resolve(vaultRoot, "recording.mp3"), "not playable");
  await writeFile(resolve(vaultRoot, "clip.mp4"), "not playable");
  await writeFile(
    resolve(vaultRoot, "archive.bin"),
    new Uint8Array([0, 255, 1, 2]),
  );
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
  await writeFile(resolve(vaultRoot, "guide.pdf"), onePagePdf());
}

if (import.meta.main) await globalSetup();
