import { sha256 } from "@noble/hashes/sha2.js";

export async function digestBytes(
  content: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const digest = globalThis.crypto.subtle
    ? new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", content))
    : sha256(content);
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}
