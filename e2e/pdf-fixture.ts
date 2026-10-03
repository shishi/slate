export function pdfFixture(pageTexts = ["Slate PDF fixture"]): Buffer {
  const header = "%PDF-1.4\n%Slate\n";
  const fontId = 3 + pageTexts.length * 2;
  const kids = pageTexts
    .map((_text, index) => `${3 + index * 2} 0 R`)
    .join(" ");
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageTexts.length} >>\nendobj\n`,
  ];
  for (const [index, text] of pageTexts.entries()) {
    const pageId = 3 + index * 2;
    const escaped = text.replace(/[\\()]/g, (value) => `\\${value}`);
    const content = `BT\n/F1 20 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${pageId + 1} 0 R >>\nendobj\n`,
      `${pageId + 1} 0 obj\n<< /Length ${Buffer.byteLength(content, "ascii")} >>\nstream\n${content}endstream\nendobj\n`,
    );
  }
  objects.push(
    `${fontId} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`,
  );
  const offsets: number[] = [];
  let body = header;
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body, "ascii"));
    body += object;
  }
  const xrefOffset = Buffer.byteLength(body, "ascii");
  const size = objects.length + 1;
  const xref = [
    "xref",
    `0 ${size}`,
    "0000000000 65535 f ",
    ...offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n `),
    "trailer",
    `<< /Size ${size} /Root 1 0 R >>`,
    "startxref",
    String(xrefOffset),
    "%%EOF",
    "",
  ].join("\n");
  return Buffer.from(`${body}${xref}`, "ascii");
}
