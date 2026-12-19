import { readdir, readlink } from "node:fs/promises";

export async function openDescriptorCount(
  target: string,
): Promise<number | undefined> {
  let descriptors: string[];
  try {
    descriptors = await readdir("/proc/self/fd");
  } catch {
    return undefined;
  }
  const targets = await Promise.all(
    descriptors.map(async (descriptor) => {
      try {
        return await readlink(`/proc/self/fd/${descriptor}`);
      } catch {
        return undefined;
      }
    }),
  );
  return targets.filter((openTarget) => openTarget === target).length;
}
