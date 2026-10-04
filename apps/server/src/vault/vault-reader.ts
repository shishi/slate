import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, readdir } from "node:fs/promises";
import { basename, extname, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import {
  type DecodedText,
  decodeEditableText,
} from "../../../../shared/text-codec";
import { VaultError } from "../domain/errors";
import {
  resolveExistingVaultPath,
  resolveVaultEntryPath,
} from "../domain/path-policy";
import { readSymlinkEntry } from "../domain/symlink-entry";
import { isMarkdownPath } from "./markdown-path";

export const LARGE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_READ_BYTES = 50 * 1024 * 1024;

export type VaultEntry = {
  path: string;
  type: "directory" | "file" | "symlink";
  hidden: boolean;
  updatedAt?: string;
  size?: number;
  linkTarget?: string;
  linkTargetBase64?: string;
  revision?: string;
};

export type SymlinkRead = {
  kind: "symlink";
  linkTarget: string;
  linkTargetBase64?: string;
  revision: string;
  updatedAt: string;
  size: number;
};

export type TextRead = {
  kind: "text";
  content: string;
  revision: string;
  updatedAt: string;
  size: number;
  warning?: "large_file";
} & DecodedText & { editable: true };

export type BinaryRead = {
  kind: "binary";
  revision: string;
  updatedAt: string;
  size: number;
  mediaType: string;
  reason?: "file_too_large" | "unsupported_encoding";
};

export type RawRead = {
  bytes: Uint8Array<ArrayBuffer>;
  revision: string;
  updatedAt: string;
  size: number;
  mediaType: string;
};
export type OpenedContent = Omit<RawRead, "bytes"> & {
  stream(range?: [number, number]): ReadableStream;
  close(): Promise<void>;
};

type OpenedFile = Omit<RawRead, "bytes"> & {
  absolute: string;
  handle: FileHandle;
};

export function isExcludedVaultEntry(name: string): boolean {
  return (
    name === ".git" ||
    name === ".DS_Store" ||
    name === "Thumbs.db" ||
    name.endsWith(".swp") ||
    name.endsWith("~") ||
    name.startsWith(".slate-tmp-")
  );
}

function compareCodePoints(left: string, right: string): number {
  const leftPoints = [...left];
  const rightPoints = [...right];
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    const leftPoint = leftPoints[index];
    const rightPoint = rightPoints[index];
    if (!leftPoint || !rightPoint) break;
    const difference =
      (leftPoint.codePointAt(0) ?? 0) - (rightPoint.codePointAt(0) ?? 0);
    if (difference !== 0) return difference;
  }
  return leftPoints.length - rightPoints.length;
}

function compareEntries(
  left: { name: string; directory: boolean },
  right: { name: string; directory: boolean },
): number {
  if (left.directory !== right.directory) return left.directory ? -1 : 1;
  const folded = compareCodePoints(
    left.name.toLocaleLowerCase("en-US"),
    right.name.toLocaleLowerCase("en-US"),
  );
  return folded === 0 ? compareCodePoints(left.name, right.name) : folded;
}

function browserMediaTypeFor(path: string): string | null {
  switch (extname(path).toLowerCase()) {
    case ".pdf":
      return "application/pdf";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".svg":
      return "image/svg+xml";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".avif":
      return "image/avif";
    case ".bmp":
      return "image/bmp";
    case ".ico":
      return "image/x-icon";
    case ".mp3":
      return "audio/mpeg";
    case ".m4a":
      return "audio/mp4";
    case ".aac":
      return "audio/aac";
    case ".wav":
      return "audio/wav";
    case ".ogg":
    case ".oga":
      return "audio/ogg";
    case ".opus":
      return "audio/opus";
    case ".flac":
      return "audio/flac";
    case ".mp4":
    case ".m4v":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".ogv":
      return "video/ogg";
    case ".mov":
      return "video/quicktime";
    default:
      return null;
  }
}

function mediaTypeFor(path: string): string {
  if (isMarkdownPath(path)) return "text/plain; charset=utf-8";
  switch (extname(path).toLowerCase()) {
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".json":
      return "application/json";
    default:
      return browserMediaTypeFor(path) ?? "application/octet-stream";
  }
}

function contentMediaTypeFor(path: string): string {
  return browserMediaTypeFor(path) ?? "application/octet-stream";
}

async function revisionForHandle(handle: FileHandle): Promise<string> {
  const hash = createHash("sha256");
  const chunk = new Uint8Array(64 * 1024);
  let position = 0;
  while (true) {
    const { bytesRead } = await handle.read(
      chunk,
      0,
      chunk.byteLength,
      position,
    );
    if (bytesRead === 0) return hash.digest("hex");
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
}

async function readBytesForHandle(
  handle: FileHandle,
  size: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(size);
  let position = 0;
  while (position < size) {
    const { bytesRead } = await handle.read(
      bytes,
      position,
      size - position,
      position,
    );
    if (bytesRead === 0) break;
    position += bytesRead;
  }
  return position === size ? bytes : bytes.slice(0, position);
}

export class VaultReader {
  constructor(
    readonly root: string,
    private readonly textReadSettings?: () => {
      textWarningMiB: number;
      textMaxMiB: number;
    },
  ) {}

  get largeFileBytes(): number {
    return this.textReadSettings
      ? this.textReadSettings().textWarningMiB * 1024 * 1024
      : LARGE_FILE_BYTES;
  }

  get maxReadBytes(): number {
    return this.textReadSettings
      ? this.textReadSettings().textMaxMiB * 1024 * 1024
      : MAX_READ_BYTES;
  }

  async listTree(): Promise<VaultEntry[]> {
    const root = resolve(this.root);
    const rootStatus = await lstat(root);
    if (rootStatus.isSymbolicLink())
      throw new VaultError("symlink_unsupported");
    const directories: VaultEntry[] = [];
    const files: VaultEntry[] = [];

    const visit = async (
      directory: string,
      inheritedHidden: boolean,
    ): Promise<void> => {
      const children = await readdir(directory, { withFileTypes: true });
      const inspected = await Promise.all(
        children.map(async (child) => {
          const absolute = resolve(directory, child.name);
          const status = await lstat(absolute);
          return {
            name: child.name,
            absolute,
            status,
            directory: status.isDirectory(),
          };
        }),
      );
      const visible = inspected
        .filter(
          (child) =>
            !isExcludedVaultEntry(child.name) && !child.name.includes("\\"),
        )
        .sort(compareEntries);
      for (const child of visible) {
        const path = relative(root, child.absolute).split(sep).join("/");
        const hidden = inheritedHidden || child.name.startsWith(".");
        if (child.directory) {
          directories.push({
            path,
            type: "directory",
            hidden,
            updatedAt: child.status.mtime.toISOString(),
          });
          await visit(child.absolute, hidden);
        } else if (child.status.isSymbolicLink()) {
          const link = await readSymlinkEntry(child.absolute);
          files.push({
            path,
            type: "symlink",
            hidden,
            linkTarget: link.linkTarget,
            ...(link.linkTargetBase64
              ? { linkTargetBase64: link.linkTargetBase64 }
              : {}),
            revision: link.revision,
            size: link.size,
            updatedAt: link.updatedAt,
          });
        } else if (child.status.isFile()) {
          files.push({
            path,
            type: "file",
            hidden,
            updatedAt: child.status.mtime.toISOString(),
            size: child.status.size,
          });
        }
      }
    };

    await visit(root, false);
    return [...directories, ...files];
  }

  async read(
    path: string,
    maxReadBytes = this.maxReadBytes,
  ): Promise<TextRead | BinaryRead | SymlinkRead> {
    const entry = await resolveVaultEntryPath(this.root, path);
    const status = await lstat(entry).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new VaultError("vault_path_not_found");
      throw error;
    });
    if (status.isSymbolicLink()) {
      const link = await readSymlinkEntry(entry);
      return {
        kind: "symlink",
        linkTarget: link.linkTarget,
        ...(link.linkTargetBase64
          ? { linkTargetBase64: link.linkTargetBase64 }
          : {}),
        revision: link.revision,
        size: link.size,
        updatedAt: link.updatedAt,
      };
    }
    const file = await this.openFile(path);
    try {
      if (file.size > Math.min(this.maxReadBytes, maxReadBytes)) {
        return {
          kind: "binary",
          revision: file.revision,
          updatedAt: file.updatedAt,
          size: file.size,
          mediaType: file.mediaType,
          reason: "file_too_large",
        };
      }
      if (
        file.mediaType === "application/pdf" ||
        file.mediaType.startsWith("image/") ||
        file.mediaType.startsWith("audio/") ||
        file.mediaType.startsWith("video/")
      ) {
        return {
          kind: "binary",
          revision: file.revision,
          updatedAt: file.updatedAt,
          size: file.size,
          mediaType: file.mediaType,
        };
      }
      const decoded = decodeEditableText(
        await readBytesForHandle(file.handle, file.size),
      );
      if (!decoded.editable) {
        return {
          kind: "binary",
          revision: file.revision,
          updatedAt: file.updatedAt,
          size: file.size,
          mediaType: file.mediaType,
          reason: decoded.reason,
        };
      }
      return {
        kind: "text",
        content: decoded.text,
        revision: file.revision,
        updatedAt: file.updatedAt,
        size: file.size,
        ...decoded,
        warning: file.size > this.largeFileBytes ? "large_file" : undefined,
      };
    } finally {
      await file.handle.close();
    }
  }

  async readRaw(path: string): Promise<RawRead> {
    const file = await this.openFile(path);
    try {
      const bytes = await readBytesForHandle(file.handle, file.size);
      return {
        bytes,
        revision: file.revision,
        updatedAt: file.updatedAt,
        size: file.size,
        mediaType: file.mediaType,
      };
    } finally {
      await file.handle.close();
    }
  }

  async openContent(path: string): Promise<OpenedContent> {
    const file = await this.openFile(path);
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await file.handle.close();
    };
    return {
      revision: file.revision,
      updatedAt: file.updatedAt,
      size: file.size,
      mediaType: contentMediaTypeFor(basename(file.absolute)),
      stream: (range) => {
        const source = file.handle.createReadStream({
          start: range?.[0] ?? 0,
          end: range?.[1],
          autoClose: false,
        });
        source.once("end", () => source.destroy());
        source.once("close", () => {
          void close().catch(() => {});
        });
        return Readable.toWeb(source) as unknown as ReadableStream;
      },
      close,
    };
  }

  private async openFile(path: string): Promise<OpenedFile> {
    const absolute = await resolveExistingVaultPath(this.root, path);
    let handle: FileHandle | undefined;
    try {
      handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
      const fileStatus = await handle.stat();
      if (!fileStatus.isFile()) throw new VaultError("vault_path_not_found");
      return {
        absolute,
        handle,
        revision: await revisionForHandle(handle),
        updatedAt: fileStatus.mtime.toISOString(),
        size: fileStatus.size,
        mediaType: mediaTypeFor(basename(absolute)),
      };
    } catch (error) {
      await handle?.close();
      throw error;
    }
  }
}
