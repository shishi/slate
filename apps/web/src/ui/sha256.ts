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

export type UploadRead = {
  files: readonly Blob[];
  prepareBody: boolean;
};

export async function readHashedBlobs({ files, prepareBody }: UploadRead) {
  const snapshots = [];
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const hashing = digestBytes(bytes);
    const body = prepareBody ? new Blob([bytes]) : undefined;
    snapshots.push({ bytes, digest: await hashing, body });
  }
  return snapshots;
}
