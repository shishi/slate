import mime from "mime";

export function mediaTypeForPath(path: string, fallbackType?: string): string {
  // Slate edits TypeScript sources; .ts and .mts also name MPEG transport streams.
  if (/\.(?:[cm]?ts|tsx)$/iu.test(path)) return "text/plain";
  // mime also accepts bare extensions; Vault entries are always file paths.
  const type = mime.getType(`./${path}`);
  return type && type !== "application/octet-stream"
    ? type
    : fallbackType || "application/octet-stream";
}

export function mediaKind(
  mediaType: string | undefined,
): "image" | "audio" | "video" | "pdf" | null {
  const type = mediaType?.split(";", 1)[0]?.trim().toLowerCase();
  if (type === "application/pdf") return "pdf";
  if (type?.startsWith("image/")) return "image";
  if (type?.startsWith("audio/")) return "audio";
  if (type?.startsWith("video/")) return "video";
  return null;
}
