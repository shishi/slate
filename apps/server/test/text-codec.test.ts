import { describe, expect, test } from "bun:test";
import {
  decodeEditableText,
  encodeEditableText,
} from "../../../shared/text-codec";

const utf8 = new Uint8Array([0x68, 0x69, 0x0a]);
const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69, 0x0d, 0x0a]);
const utf16Le = new Uint8Array([
  0xff, 0xfe, 0x68, 0x00, 0x69, 0x00, 0x0a, 0x00,
]);
const utf16Be = new Uint8Array([
  0xfe, 0xff, 0x00, 0x68, 0x00, 0x69, 0x00, 0x0d, 0x00, 0x0a,
]);

describe("editable text codec", () => {
  test.each([
    ["utf-8", utf8, "utf-8", false, "lf"],
    ["utf-8 BOM", utf8Bom, "utf-8", true, "crlf"],
    ["utf-16LE BOM", utf16Le, "utf-16le", true, "lf"],
    ["utf-16BE BOM", utf16Be, "utf-16be", true, "crlf"],
  ] as const)(
    "decodes and round-trips %s bytes",
    (_name, bytes, encoding, bom, newline) => {
      const decoded = decodeEditableText(bytes);

      expect(decoded).toMatchObject({ editable: true, encoding, bom, newline });
      if (!decoded.editable) throw new Error("fixture should be editable");
      expect(encodeEditableText(decoded.text, decoded)).toEqual(bytes);
    },
  );

  test("does not replace invalid unmarked bytes", () => {
    expect(decodeEditableText(new Uint8Array([0xc3, 0x28]))).toEqual({
      editable: false,
      reason: "unsupported_encoding",
    });
  });
});
