import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type OutageMarkerPathOptions = {
  processId?: number;
  randomUUID?: () => string;
  temporaryDirectory?: string;
};

export function createOutageMarkerPath({
  processId = process.pid,
  randomUUID: createUUID = randomUUID,
  temporaryDirectory = tmpdir(),
}: OutageMarkerPathOptions = {}): string {
  return join(
    temporaryDirectory,
    `slate-e2e-backend-outage-${processId}-${createUUID()}`,
  );
}

export async function removeOutageMarker(
  path: string,
  remove: (path: string) => Promise<void> = unlink,
): Promise<void> {
  try {
    await remove(path);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      if (error.code === "ENOENT") return;
    }
    throw error;
  }
}
