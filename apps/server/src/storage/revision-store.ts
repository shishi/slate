import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { hashOpenFile, syncDirectory } from "../change/atomic-file";
import {
  resolveWriteSafePath,
  resolveWriteSafeRoot,
} from "../domain/path-policy";
import { VaultReader } from "../vault/vault-reader";

export class RevisionStore {
  constructor(private readonly stateRoot: string) {}

  private async path(revision: string): Promise<string> {
    if (!/^[0-9a-f]{64}$/.test(revision)) throw new Error("invalid_revision");
    return resolveWriteSafePath(this.stateRoot, `history/${revision}`);
  }

  async has(revision: string): Promise<boolean> {
    try {
      return (await lstat(await this.path(revision))).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async captureBytes(
    bytes: Uint8Array,
    expectedRevision?: string,
  ): Promise<string> {
    const revision =
      expectedRevision ?? createHash("sha256").update(bytes).digest("hex");
    await this.captureStream(
      revision,
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    );
    return revision;
  }

  async captureStream(
    revision: string,
    stream: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const destination = await this.path(revision);
    const stateRoot = await resolveWriteSafeRoot(this.stateRoot);
    const history = await resolveWriteSafePath(stateRoot, "history");
    await mkdir(history, { recursive: true });
    await syncDirectory(stateRoot);
    const temp = join(history, `.slate-tmp-${randomUUID()}`);
    const handle = await open(
      temp,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    const reader = stream.getReader();
    const hash = createHash("sha256");
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        hash.update(chunk.value);
        await handle.writeFile(chunk.value);
      }
      if (hash.digest("hex") !== revision)
        throw new Error("revision_capture_changed");
      await handle.chmod(0o400);
      await handle.sync();
      await handle.close();
      try {
        // Only the immutable staged copy is linked; a Vault inode is never shared.
        await link(temp, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = await open(
          destination,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        try {
          if (
            !(await existing.stat()).isFile() ||
            (await hashOpenFile(existing)) !== revision
          )
            throw new Error("revision_content_corrupt");
        } finally {
          await existing.close();
        }
      }
      await syncDirectory(history);
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      await handle.close().catch(() => {});
      await rm(temp, { force: true });
      await syncDirectory(history);
    }
  }

  async openContent(revision: string) {
    await this.path(revision);
    const content = await new VaultReader(
      join(this.stateRoot, "history"),
    ).openContent(revision);
    if (content.revision !== revision) {
      await content.close();
      throw new Error("revision_content_corrupt");
    }
    return content;
  }

  async readBytes(revision: string): Promise<Uint8Array<ArrayBuffer>> {
    const content = await this.openContent(revision);
    try {
      return new Uint8Array(await new Response(content.stream()).arrayBuffer());
    } finally {
      await content.close();
    }
  }
}
