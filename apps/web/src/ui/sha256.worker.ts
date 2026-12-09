import { digestBytes } from "./sha256";

self.onmessage = async ({
  data,
}: MessageEvent<readonly Blob[] | Uint8Array<ArrayBuffer>>) => {
  try {
    if (data instanceof Uint8Array) {
      const digest = await digestBytes(data);
      self.postMessage({ bytes: data, digest }, { transfer: [data.buffer] });
    } else {
      const bytes = await Promise.all(
        data.map(async (file) => new Uint8Array(await file.arrayBuffer())),
      );
      self.postMessage(bytes, { transfer: bytes.map((file) => file.buffer) });
    }
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
