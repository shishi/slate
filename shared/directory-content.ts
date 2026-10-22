export type DirectoryContentEntry = readonly [
  path: string,
  kind: "directory" | "file" | "symlink",
  revision?: string,
];

export type CopySnapshotEntry = { path: string } & (
  | { kind: "directory" }
  | { kind: "file"; contentBase64: string; frontmatterSource?: string }
  | { kind: "symlink"; target: string; targetBase64?: string }
);

export const DIRECTORY_CONTENT_REVISION_PREFIX = "tree-v1:";

export function serializeDirectoryContent(
  entries: readonly DirectoryContentEntry[],
): string {
  // A fixed order keeps browser revision guards independent of locale.
  return JSON.stringify(
    [...entries].sort((left, right) =>
      left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0,
    ),
  );
}
