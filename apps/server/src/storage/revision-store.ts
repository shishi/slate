import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { hashOpenFile, syncDirectory } from "../change/atomic-file";
import {
  resolveWriteSafePath,
  resolveWriteSafeRoot,
} from "../domain/path-policy";
import { VaultReader } from "../vault/vault-reader";

export type StagedUpload = {
  content: Uint8Array;
  revision: string;
  publish: () => Promise<void>;
};

export class RevisionStore {
  constructor(private readonly stateRoot: string) {}

  private async path(revision: string): Promise<string> {
    if (!/^[0-9a-f]{64}$/.test(revision)) throw new Error("invalid_revision");
    return resolveWriteSafePath(this.stateRoot, `history/${revision}`);
  }

  async discardInterruptedUploads(): Promise<void> {
    const history = await resolveWriteSafePath(this.stateRoot, "history");
    const entries = await readdir(history, { withFileTypes: true }).catch(
      (error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      },
    );
    const staged = entries.filter(
      (entry) =>
        entry.isFile() &&
        /^\.slate-tmp-upload-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(
          entry.name,
        ),
    );
    for (const entry of staged) await rm(join(history, entry.name));
    if (staged.length) await syncDirectory(history);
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
    await this.withStagedStream(
      stream,
      revision,
      undefined,
      (_revision, publish) => publish(),
    );
  }

  async withStagedUpload<T>(
    stream: ReadableStream<Uint8Array>,
    use: (upload: StagedUpload) => Promise<T>,
  ): Promise<T> {
    const chunks: Uint8Array[] = [];
    return this.withStagedStream(
      stream,
      undefined,
      chunks,
      (revision, publish) => {
        const content = Buffer.concat(chunks);
        chunks.length = 0;
        return use({ content, revision, publish });
      },
    );
  }

  private async withStagedStream<T>(
    stream: ReadableStream<Uint8Array>,
    expectedRevision: string | undefined,
    chunks: Uint8Array[] | undefined,
    use: (revision: string, publish: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const reader = stream.getReader();
    const first = reader.read();
    void first.catch(() => undefined);
    let finished = false;
    try {
      const stateRoot = await resolveWriteSafeRoot(this.stateRoot);
      const history = await resolveWriteSafePath(stateRoot, "history");
      await mkdir(history, { recursive: true });
      await syncDirectory(stateRoot);
      const temp = join(
        history,
        `.slate-tmp-${chunks ? "upload-" : ""}${randomUUID()}`,
      );
      const handle = await open(
        temp,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      );
      const hash = createHash("sha256");
      try {
        for (
          let chunk = await first;
          !chunk.done;
          chunk = await reader.read()
        ) {
          chunks?.push(chunk.value);
          hash.update(chunk.value);
          await handle.writeFile(chunk.value);
        }
        finished = true;
        const revision = hash.digest("hex");
        if (expectedRevision !== undefined && revision !== expectedRevision)
          throw new Error("revision_capture_changed");
        await handle.chmod(0o400);
        await handle.sync();
        await handle.close();
        return await use(revision, async () => {
          const destination = await this.path(revision);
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
        });
      } finally {
        await handle.close().catch(() => {});
        await rm(temp, { force: true });
        await syncDirectory(history);
      }
    } finally {
      if (!finished) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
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
