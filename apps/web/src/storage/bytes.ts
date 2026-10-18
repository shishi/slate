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
