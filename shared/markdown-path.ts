export const MARKDOWN_EXTENSIONS = [".md", ".markdown"] as const;

export function isMarkdownPath(path: string): boolean {
  const name = path.replace(/\/+$/, "").split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return (
    dot > 0 &&
    (MARKDOWN_EXTENSIONS as readonly string[]).includes(
      name.slice(dot).toLowerCase(),
    )
  );
}

export function hasMarkdownExtension(path: string): boolean {
  const folded = path.toLowerCase();
  return MARKDOWN_EXTENSIONS.some((extension) => folded.endsWith(extension));
}

export function stripMarkdownExtension(path: string): string {
  const folded = path.toLowerCase();
  const extension = MARKDOWN_EXTENSIONS.find((candidate) =>
    folded.endsWith(candidate),
  );
  return extension ? path.slice(0, -extension.length) : path;
}
