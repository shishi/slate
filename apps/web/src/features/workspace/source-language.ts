export type SourceLanguage =
  | "markdown"
  | "html"
  | "json"
  | "css"
  | "javascript"
  | "javascript-jsx"
  | "typescript"
  | "typescript-jsx"
  | "plain";

export function sourceLanguageForPath(path: string): SourceLanguage {
  const basename = path.split("/").at(-1) ?? path;
  const extension = basename.includes(".")
    ? basename.split(".").at(-1)?.toLowerCase()
    : undefined;
  switch (extension) {
    case "md":
    case "markdown":
      return "markdown";
    case "html":
    case "htm":
      return "html";
    case "json":
      return "json";
    case "css":
      return "css";
    case "js":
    case "mjs":
    case "cjs":
      return "javascript";
    case "jsx":
      return "javascript-jsx";
    case "ts":
    case "mts":
    case "cts":
      return "typescript";
    case "tsx":
      return "typescript-jsx";
    default:
      return "plain";
  }
}
