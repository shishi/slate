import { digestBytes, readHashedBlobs, type UploadRead } from "./sha256";

self.onmessage = async ({
  data,
}: MessageEvent<UploadRead | Uint8Array<ArrayBuffer>>) => {
  try {
    if (data instanceof Uint8Array) {
      const digest = await digestBytes(data);
      self.postMessage({ bytes: data, digest }, { transfer: [data.buffer] });
    } else {
      const files = await readHashedBlobs(data);
      self.postMessage(files, {
        transfer: files.map((file) => file.bytes.buffer),
      });
    }
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
