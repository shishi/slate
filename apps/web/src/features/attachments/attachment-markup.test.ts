import { describe, expect, test } from "vitest";
import {
  attachmentMarkup,
  safeAttachmentName,
  vaultRelativeUrl,
} from "./attachment-markup";

describe("attachment markup", () => {
  test("normalizes unsafe portable filenames without discarding Unicode", () => {
    expect(safeAttachmentName(" 画:像?.png ")).toBe(" 画-像-.png");
    expect(safeAttachmentName("CON.txt")).toBe("_CON.txt");
    expect(safeAttachmentName(".. ")).toBe("attachment");
    expect(safeAttachmentName(".slate-tmp-pending.bin")).toBe(
      "_.slate-tmp-pending.bin",
    );
    expect(safeAttachmentName("draft.swp")).toBe("draft.swp_");
    expect(safeAttachmentName("backup~")).toBe("backup~_");
    expect(safeAttachmentName(".git")).toBe("_.git");

    for (const source of [
      ".slate-tmp-pending.bin",
      "draft.swp",
      "backup~",
      ".git",
      ".DS_Store",
      "Thumbs.db",
    ]) {
      const normalized = safeAttachmentName(source);
      expect(
        normalized === ".git" ||
          normalized === ".DS_Store" ||
          normalized === "Thumbs.db" ||
          normalized.endsWith(".swp") ||
          normalized.endsWith("~") ||
          normalized.startsWith(".slate-tmp-"),
      ).toBe(false);
    }
  });

  test("builds a bounded Vault-relative encoded URL from a nested note", () => {
    expect(
      vaultRelativeUrl("notes/daily/day.md", "_assets/my image(1).png"),
    ).toBe("../../_assets/my%20image%281%29.png");
  });

  test("embeds images and links other files for Markdown, HTML, and plain text", () => {
    const uploads = [
      {
        name: "pixel.png",
        type: "application/octet-stream",
        path: "_assets/pixel.png",
      },
      {
        name: "manual.pdf",
        type: "application/pdf",
        path: "_assets/manual.pdf",
      },
    ];

    expect(attachmentMarkup("notes/day.md", "markdown", uploads)).toBe(
      "![pixel.png](../_assets/pixel.png)\n[manual.pdf](../_assets/manual.pdf)",
    );
    expect(attachmentMarkup("notes/day.html", "html", uploads)).toBe(
      '<img alt="pixel.png" src="../_assets/pixel.png">\n<a href="../_assets/manual.pdf">manual.pdf</a>',
    );
    expect(attachmentMarkup("notes/day.txt", "plain", uploads)).toBe(
      "../_assets/pixel.png\n../_assets/manual.pdf",
    );
  });
});

test("embeds offline HEIC attachments even when the browser provides no MIME type", () => {
  const uploads = [
    { name: "photo.heic", path: "_assets/photo.heic", type: "" },
  ];
  expect(attachmentMarkup("note.md", "markdown", uploads)).toBe(
    "![photo.heic](_assets/photo.heic)",
  );
  expect(attachmentMarkup("note.html", "html", uploads)).toBe(
    '<img alt="photo.heic" src="_assets/photo.heic">',
  );
});
