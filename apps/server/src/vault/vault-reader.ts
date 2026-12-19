import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, open, readdir } from "node:fs/promises";
import { basename, extname, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { timestampFrontmatterSource } from "../../../../shared/frontmatter";
import { mediaKind, mediaTypeForPath } from "../../../../shared/media-kind";
import {
  type DecodedText,
  decodeEditableText,
} from "../../../../shared/text-codec";
import { hashOpenFile } from "../change/atomic-file";
import { VaultError } from "../domain/errors";
import {
  resolveExistingVaultPath,
  resolveVaultEntryPath,
} from "../domain/path-policy";
import { readSymlinkEntry } from "../domain/symlink-entry";
import { isMarkdownPath } from "./markdown-path";

export const LARGE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_READ_BYTES = 50 * 1024 * 1024;

export type VaultReadAccess = <T>(operation: () => Promise<T>) => Promise<T>;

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
  frontmatterSource?: string;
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
  status: Stats;
};

export function isExcludedVaultEntry(name: string): boolean {
  return (
    name === ".DS_Store" ||
    name === "Thumbs.db" ||
    name.endsWith(".swp") ||
    name.endsWith("~") ||
    // Linux SMB2 rename_pending_delete uses .__smb%04X for internal files.
    /^\.__smb[0-9A-F]{4}$/.test(name) ||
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
  left: { name: string; foldedName: string; directory: boolean },
  right: { name: string; foldedName: string; directory: boolean },
): number {
  if (left.directory !== right.directory) return left.directory ? -1 : 1;
  const folded = compareCodePoints(left.foldedName, right.foldedName);
  return folded === 0 ? compareCodePoints(left.name, right.name) : folded;
}

export function mediaTypeFor(path: string): string {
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
      return mediaTypeForPath(path);
  }
}

function contentMediaTypeFor(path: string): string {
  const type = mediaTypeForPath(path);
  return mediaKind(type) ? type : "application/octet-stream";
}

async function readBytesForHandle(
  handle: FileHandle,
  status: Stats,
): Promise<Uint8Array<ArrayBuffer>> {
  const size = status.size;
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
  await assertFileUnchanged(handle, status);
  if (position !== size) throw new Error("file_changed_during_read");
  return bytes;
}

/** The file changed while it was read; reading it again sees the newer content. */
export function isFileChangedDuringRead(error: unknown): boolean {
  return error instanceof Error && error.message === "file_changed_during_read";
}

async function assertFileUnchanged(
  handle: FileHandle,
  before: Stats,
): Promise<void> {
  const after = await handle.stat();
  // Replacing a path unlinks the opened inode without changing its bytes.
  if (
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    (before.ctimeMs !== after.ctimeMs && before.nlink === after.nlink)
  )
    throw new Error("file_changed_during_read");
}

export class VaultReader {
  constructor(
    readonly root: string,
    private readonly textReadSettings?: () => {
      textWarningMiB: number;
      textMaxMiB: number;
    },
    private readonly readAccess: VaultReadAccess = (operation) => operation(),
    private readonly frontmatterSource?: (
      path: string,
      revision: string,
    ) => string | undefined,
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

  listTree(
    onUnsupportedPath?: (path: string, directory: boolean) => void,
  ): Promise<VaultEntry[]> {
    return this.readAccess(() => this.listTreeUnlocked(onUnsupportedPath));
  }

  private async listTreeUnlocked(
    onUnsupportedPath?: (path: string, directory: boolean) => void,
  ): Promise<VaultEntry[]> {
    const root = resolve(this.root);
    const rootStatus = await lstat(root);
    if (rootStatus.isSymbolicLink())
      throw new VaultError("symlink_unsupported");
    const visit = async (
      directory: string,
      inheritedHidden: boolean,
    ): Promise<{ directories: VaultEntry[]; files: VaultEntry[] }> => {
      const children = await readdir(directory, { withFileTypes: true });
      const inspected = await Promise.all(
        children
          .filter((child) => !isExcludedVaultEntry(child.name))
          .map(async (child) => {
            const absolute = resolve(directory, child.name);
            const status = await lstat(absolute);
            return {
              name: child.name,
              foldedName: child.name.toLocaleLowerCase("en-US"),
              absolute,
              status,
              directory: status.isDirectory(),
            };
          }),
      );
      const visible = inspected
        .filter((child) => {
          if (!child.name.includes("\\")) return true;
          onUnsupportedPath?.(
            relative(root, child.absolute).split(sep).join("/"),
            child.directory,
          );
          return false;
        })
        .sort(compareEntries);
      const subtrees = await Promise.all(
        visible.map(async (child) => {
          const directories: VaultEntry[] = [];
          const files: VaultEntry[] = [];
          const path = relative(root, child.absolute).split(sep).join("/");
          const hidden = inheritedHidden || child.name.startsWith(".");
          if (child.directory) {
            directories.push({
              path,
              type: "directory",
              hidden,
              updatedAt: child.status.mtime.toISOString(),
            });
            const subtree = await visit(child.absolute, hidden);
            directories.push(...subtree.directories);
            files.push(...subtree.files);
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
          return { directories, files };
        }),
      );
      return {
        directories: subtrees.flatMap((subtree) => subtree.directories),
        files: subtrees.flatMap((subtree) => subtree.files),
      };
    };

    const { directories, files } = await visit(root, false);
    return [...directories, ...files];
  }

  read(
    path: string,
    maxReadBytes = this.maxReadBytes,
  ): Promise<TextRead | BinaryRead | SymlinkRead> {
    return this.readAccess(() => this.readUnlocked(path, maxReadBytes));
  }

  readForSearch(path: string) {
    return this.readAccess(async () => {
      const { revision: _revision, ...file } = await this.readUnlocked(
        path,
        this.maxReadBytes,
        false,
      );
      return file;
    });
  }

  private async readUnlocked(
    path: string,
    maxReadBytes: number,
    includeRevision = true,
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
    const file = await this.openFile(entry, false);
    try {
      const tooLarge = file.size > Math.min(this.maxReadBytes, maxReadBytes);
      if (tooLarge || mediaKind(file.mediaType)) {
        if (includeRevision) {
          file.revision = await hashOpenFile(file.handle);
          await assertFileUnchanged(file.handle, file.status);
        }
        return {
          kind: "binary",
          revision: file.revision,
          updatedAt: file.updatedAt,
          size: file.size,
          mediaType: file.mediaType,
          ...(tooLarge ? { reason: "file_too_large" } : {}),
        };
      }
      const bytes = await readBytesForHandle(file.handle, file.status);
      file.revision = includeRevision
        ? createHash("sha256").update(bytes).digest("hex")
        : "";
      const decoded = decodeEditableText(bytes);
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
        ...(includeRevision &&
        isMarkdownPath(path) &&
        !timestampFrontmatterSource(decoded.text)
          ? { frontmatterSource: this.frontmatterSource?.(path, file.revision) }
          : {}),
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

  readRaw(path: string): Promise<RawRead> {
    return this.readAccess(() => this.readRawUnlocked(path));
  }

  private async readRawUnlocked(path: string): Promise<RawRead> {
    const file = await this.openFile(
      await resolveExistingVaultPath(this.root, path),
      false,
    );
    try {
      const bytes = await readBytesForHandle(file.handle, file.status);
      return {
        bytes,
        revision: createHash("sha256").update(bytes).digest("hex"),
        updatedAt: file.updatedAt,
        size: bytes.byteLength,
        mediaType: file.mediaType,
      };
    } finally {
      await file.handle.close();
    }
  }

  openContent(path: string): Promise<OpenedContent> {
    return this.readAccess(() => this.openContentUnlocked(path));
  }

  private async openContentUnlocked(path: string): Promise<OpenedContent> {
    const file = await this.openFile(
      await resolveExistingVaultPath(this.root, path),
    );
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
        source.once("close", () => {
          void close().catch(() => {});
        });
        const stream = Readable.toWeb(source) as unknown as ReadableStream;
        const hash = range ? undefined : createHash("sha256");
        const transformed = stream.pipeThrough(
          new TransformStream({
            transform(chunk, controller) {
              hash?.update(chunk);
              controller.enqueue(chunk);
            },
            async flush() {
              try {
                await assertFileUnchanged(file.handle, file.status);
                if (hash && hash.digest("hex") !== file.revision)
                  throw new Error("file_changed_during_read");
              } finally {
                source.destroy();
                await close();
              }
            },
          }),
        );
        const reader = transformed.getReader();
        return new ReadableStream(
          {
            async pull(controller) {
              const { done, value } = await reader.read();
              if (done) controller.close();
              else controller.enqueue(value);
            },
            async cancel(reason) {
              try {
                await reader.cancel(reason);
              } finally {
                source.destroy();
                await close();
              }
            },
          },
          { highWaterMark: 0 },
        );
      },
      close,
    };
  }

  private async openFile(
    absolute: string,
    includeRevision = true,
  ): Promise<OpenedFile> {
    let handle: FileHandle | undefined;
    try {
      handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
      const fileStatus = await handle.stat();
      if (!fileStatus.isFile()) throw new VaultError("vault_path_not_found");
      const revision = includeRevision ? await hashOpenFile(handle) : "";
      if (includeRevision) await assertFileUnchanged(handle, fileStatus);
      return {
        absolute,
        handle,
        status: fileStatus,
        revision,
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
