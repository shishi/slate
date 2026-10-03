import { describe, expect, test } from "bun:test";
import { previewPng } from "./global-setup";
import { pdfFixture } from "./pdf-fixture";

describe("E2E image fixture", () => {
  test("is large enough to inspect image-viewer behavior", () => {
    const png = previewPng();

    expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(640);
    expect(png.readUInt32BE(20)).toBe(360);
  });

  test("can create same-size images with distinct bytes", () => {
    expect(previewPng(0).equals(previewPng(1))).toBe(false);
  });
});

describe("E2E PDF fixture", () => {
  test("creates a one-page PDF with a resolvable cross-reference table", () => {
    const pdf = pdfFixture().toString("ascii");

    expect(pdf).toMatch(/\/Type \/Page\b/);
    expect(pdf).toContain("/Count 1");

    const startXref = pdf.match(/startxref\n(\d+)\n%%EOF/);
    expect(startXref).not.toBeNull();
    const xrefOffset = Number(startXref?.[1]);
    expect(pdf.slice(xrefOffset, xrefOffset + 4)).toBe("xref");

    const xrefEntries = pdf
      .slice(xrefOffset)
      .match(/xref\n0 6\n0000000000 65535 f \n((?:\d{10} 00000 n \n){5})/);
    expect(xrefEntries).not.toBeNull();
    const offsets = [
      ...(xrefEntries?.[1].matchAll(/(\d{10}) 00000 n/g) ?? []),
    ].map((entry) => Number(entry[1]));
    expect(offsets).toHaveLength(5);
    for (const [index, offset] of offsets.entries()) {
      expect(pdf.slice(offset)).toStartWith(`${index + 1} 0 obj`);
    }
  });
});
