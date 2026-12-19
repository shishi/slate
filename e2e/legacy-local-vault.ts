import type { Page } from "@playwright/test";

export async function copyFilesToLegacyVault(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const request = <T>(read: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
    const database = await request(indexedDB.open("slate"));
    let legacy: IDBDatabase | undefined;
    try {
      if (database.version === 8) return;
      const files = await request<{ path: string; contentId: string }[]>(
        database.transaction("localFiles").objectStore("localFiles").getAll(),
      );
      if (files.length === 0) return;
      const openLegacy = indexedDB.open("slate-local-vault", 1);
      openLegacy.onupgradeneeded = () =>
        openLegacy.result.createObjectStore("files", { keyPath: "path" });
      legacy = await request(openLegacy);
      for (const file of files) {
        const row = await request<{ bytes: Uint8Array | Blob } | undefined>(
          database
            .transaction("fileContents")
            .objectStore("fileContents")
            .get(file.contentId),
        );
        if (!row) throw new Error(`Missing stored content for ${file.path}`);
        const content =
          row.bytes instanceof Blob
            ? new Uint8Array(await row.bytes.arrayBuffer())
            : row.bytes;
        const writing = legacy.transaction("files", "readwrite");
        await new Promise<void>((resolve, reject) => {
          writing.oncomplete = () => resolve();
          writing.onabort = () => reject(writing.error);
          writing.objectStore("files").put({ path: file.path, content });
        });
      }
    } finally {
      database.close();
      legacy?.close();
    }
  });
}
