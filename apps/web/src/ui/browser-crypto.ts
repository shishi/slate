import { sha256 } from "@noble/hashes/sha2.js";

export function operationId(): string {
  if (typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
    .slice(6, 8)
    .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

export async function sha256Digest(content: Uint8Array): Promise<string> {
  const digestSource =
    content.buffer instanceof ArrayBuffer &&
    !("resizable" in content.buffer && content.buffer.resizable)
      ? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
      : Uint8Array.from(content);
  const digest = globalThis.crypto.subtle
    ? new Uint8Array(
        await globalThis.crypto.subtle.digest("SHA-256", digestSource),
      )
    : sha256(digestSource);
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}
