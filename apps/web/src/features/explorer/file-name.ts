export function pathBasename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1);
}

export function compareExtensions(leftName: string, rightName: string): number {
  return extension(leftName).localeCompare(extension(rightName), "en", {
    sensitivity: "base",
  });
}
