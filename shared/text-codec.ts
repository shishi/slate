export type TextEncoding = "utf-8" | "utf-16le" | "utf-16be";

export type TextFormat = {
  encoding: TextEncoding;
  bom: boolean;
  newline: "lf" | "crlf";
};

export type DecodedText =
  | ({ editable: true; text: string } & TextFormat)
  | { editable: false; reason: "unsupported_encoding" };

const utf8Bom = [0xef, 0xbb, 0xbf];
const utf16LeBom = [0xff, 0xfe];
const utf16BeBom = [0xfe, 0xff];

function beginsWith(bytes: Uint8Array, prefix: number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

function newlineFor(text: string): "lf" | "crlf" {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const lfCount = (text.replace(/\r\n/g, "").match(/\n/g) ?? []).length;
  return crlfCount > lfCount ? "crlf" : "lf";
}

function decode(
  bytes: Uint8Array,
  encoding: TextEncoding,
  offset: number,
): string {
  return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(
    bytes.subarray(offset),
  );
}

export function decodeEditableText(bytes: Uint8Array): DecodedText {
  let format: TextFormat = { encoding: "utf-8", bom: false, newline: "lf" };
  let offset = 0;
  if (beginsWith(bytes, utf8Bom)) {
    format = { ...format, bom: true };
    offset = utf8Bom.length;
  } else if (beginsWith(bytes, utf16LeBom)) {
    format = { encoding: "utf-16le", bom: true, newline: "lf" };
    offset = utf16LeBom.length;
  } else if (beginsWith(bytes, utf16BeBom)) {
    format = { encoding: "utf-16be", bom: true, newline: "lf" };
    offset = utf16BeBom.length;
  }

  try {
    const text = decode(bytes, format.encoding, offset);
    return { editable: true, text, ...format, newline: newlineFor(text) };
  } catch {
    return { editable: false, reason: "unsupported_encoding" };
  }
}

export function decodeTextToUtf8(
  bytes: Uint8Array,
  encoding: TextEncoding,
): { text: string; bytes: Uint8Array } {
  if (encoding === "utf-8") {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      return {
        text,
        bytes: beginsWith(bytes, utf8Bom)
          ? bytes.subarray(utf8Bom.length)
          : bytes,
      };
    } catch {
      // Stored format metadata does not guarantee valid UTF-8 bytes.
    }
  }
  const text = new TextDecoder(encoding).decode(bytes);
  return { text, bytes: new TextEncoder().encode(text) };
}

export function encodeEditableText(
  text: string,
  format: TextFormat,
): Uint8Array {
  const payload = new TextEncoder().encode(text);
  if (format.encoding === "utf-8") {
    return format.bom ? new Uint8Array([...utf8Bom, ...payload]) : payload;
  }

  const codeUnits = new Uint8Array(text.length * 2);
  for (let index = 0; index < text.length; index += 1) {
    const codeUnit = text.charCodeAt(index);
    if (format.encoding === "utf-16le") {
      codeUnits[index * 2] = codeUnit & 0xff;
      codeUnits[index * 2 + 1] = codeUnit >> 8;
    } else {
      codeUnits[index * 2] = codeUnit >> 8;
      codeUnits[index * 2 + 1] = codeUnit & 0xff;
    }
  }
  const bom = format.encoding === "utf-16le" ? utf16LeBom : utf16BeBom;
  return format.bom ? new Uint8Array([...bom, ...codeUnits]) : codeUnits;
}
