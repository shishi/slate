import { supportsOpfsWrites } from "../storage/opfs-file";
import { digestBytes, readHashedBlobs, type UploadRead } from "./sha256";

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

const chunkSize = 4 * 1024 * 1024;

type HashedBytes = { bytes: Uint8Array<ArrayBuffer>; digest: string };

export async function hashByteCopy(content: Uint8Array): Promise<HashedBytes> {
  const bytes = new Uint8Array(content.byteLength);
  if (content.byteLength <= chunkSize || typeof window === "undefined") {
    bytes.set(content);
    return { bytes, digest: await digestBytes(bytes) };
  }

  const continuation = new MessageChannel();
  try {
    let started = performance.now();
    for (let offset = 0; offset < content.byteLength; offset += chunkSize) {
      bytes.set(content.subarray(offset, offset + chunkSize), offset);
      if (performance.now() - started >= 8) {
        await new Promise<void>((resolve) => {
          continuation.port1.onmessage = () => resolve();
          continuation.port2.postMessage(null);
        });
        started = performance.now();
      }
    }
  } finally {
    continuation.port1.close();
    continuation.port2.close();
  }
  return runByteWorker(bytes);
}

type UploadBytes = Array<HashedBytes & { body?: Blob }>;

export async function readHashedUpload(
  files: readonly Blob[],
  prepareBody?: boolean,
): Promise<UploadBytes> {
  const useWorker =
    typeof Worker !== "undefined" &&
    files.reduce((total, file) => total + file.size, 0) > chunkSize;
  const request = {
    files,
    prepareBody:
      prepareBody ??
      (!supportsOpfsWrites() ||
        (useWorker && files.length === 1 && navigator.onLine !== false)),
  };
  return useWorker ? runByteWorker(request) : readHashedBlobs(request);
}

function runByteWorker(input: UploadRead): Promise<UploadBytes>;
function runByteWorker(input: Uint8Array<ArrayBuffer>): Promise<HashedBytes>;
async function runByteWorker(
  input: UploadRead | Uint8Array<ArrayBuffer>,
): Promise<UploadBytes | HashedBytes> {
  const worker = new Worker(new URL("./sha256.worker.ts", import.meta.url), {
    type: "module",
  });
  try {
    return await new Promise<UploadBytes | HashedBytes>((resolve, reject) => {
      worker.onmessage = ({
        data,
      }: MessageEvent<UploadBytes | HashedBytes | { error: string }>) => {
        if ("error" in data) reject(new Error(data.error));
        else resolve(data);
      };
      worker.onerror = (event) => reject(new Error(event.message));
      worker.onmessageerror = () => reject(new Error("digest_message_error"));
      worker.postMessage(
        input,
        input instanceof Uint8Array ? [input.buffer] : [],
      );
    });
  } finally {
    worker.terminate();
  }
}

export async function sha256Digest(content: Uint8Array): Promise<string> {
  if (content.byteLength > chunkSize)
    return (await hashByteCopy(content)).digest;
  const source =
    content.buffer instanceof ArrayBuffer && !content.buffer.resizable
      ? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
      : Uint8Array.from(content);
  return digestBytes(source);
}
