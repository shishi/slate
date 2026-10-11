import { BlobWriter, Uint8ArrayReader, ZipWriter } from "@zip.js/zip.js";
import type { VaultEntry } from "../../api/generated";
import { downloadFile } from "../viewers/media-viewer";

export async function downloadSelection(
  paths: string[],
  entries: VaultEntry[],
): Promise<void> {
  const selectedPaths = new Set(paths);
  const directories = entries.filter(
    (entry) => entry.type === "directory" && selectedPaths.has(entry.path),
  );
  const writer = new ZipWriter(new BlobWriter("application/zip"), {
    level: 0,
    useWebWorkers: false,
  });
  for (const entry of entries) {
    if (
      !selectedPaths.has(entry.path) &&
      !directories.some((directory) =>
        entry.path.startsWith(`${directory.path}/`),
      )
    )
      continue;
    if (entry.type === "directory") {
      await writer.add(`${entry.path}/`, undefined, { directory: true });
    } else if (entry.type === "symlink") {
      if (
        entry.linkTarget === undefined &&
        entry.linkTargetBase64 === undefined
      )
        throw new Error("download_failed");
      const target =
        entry.linkTargetBase64 !== undefined
          ? Uint8Array.from(atob(entry.linkTargetBase64), (char) =>
              char.charCodeAt(0),
            )
          : new TextEncoder().encode(entry.linkTarget);
      await writer.add(entry.path, new Uint8ArrayReader(target), {
        unixMode: 0o120777,
      });
    } else {
      const response = await fetch(
        `/api/v1/content?path=${encodeURIComponent(entry.path)}`,
      );
      if (!response.ok) throw new Error("download_failed");
      await writer.add(
        entry.path,
        response.body ?? new Uint8ArrayReader(new Uint8Array()),
      );
    }
  }
  await downloadFile("slate-selection.zip", await writer.close());
}
