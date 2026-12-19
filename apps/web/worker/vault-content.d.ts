export function serveVaultContent(
  request: Request,
  path: string,
): Promise<Response>;
export function readDownloadBlob(path: string, source?: string): Promise<Blob>;
