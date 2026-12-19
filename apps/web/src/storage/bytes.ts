export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let index = 0;
  if (
    left.byteLength >= 4 &&
    left.buffer instanceof ArrayBuffer &&
    right.buffer instanceof ArrayBuffer &&
    left.byteOffset % 4 === 0 &&
    right.byteOffset % 4 === 0
  ) {
    const length = Math.floor(left.byteLength / 4);
    const leftWords = new Uint32Array(left.buffer, left.byteOffset, length);
    const rightWords = new Uint32Array(right.buffer, right.byteOffset, length);
    for (let word = 0; word < length; word += 1) {
      if (leftWords[word] !== rightWords[word]) return false;
    }
    index = length * 4;
  }
  for (; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export function localBytesBlob(bytes: Uint8Array): Blob {
  return new Blob([
    bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : Uint8Array.from(bytes),
  ]);
}

const snapshotBlobs = new WeakMap<Uint8Array, { blob: Blob; digest: string }>();

export function rememberSnapshotBlob(
  bytes: Uint8Array,
  blob: Blob,
  digest: string,
) {
  snapshotBlobs.set(bytes, { blob, digest });
}

export function snapshotBlob(
  bytes: Uint8Array,
  expectedDigest: string | undefined,
) {
  const saved = snapshotBlobs.get(bytes);
  return saved && saved.digest === expectedDigest ? saved.blob : undefined;
}

export async function readStoredBytes(
  value: Blob | Uint8Array,
): Promise<Uint8Array> {
  return ArrayBuffer.isView(value)
    ? value
    : new Uint8Array(await value.arrayBuffer());
}
