import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("packages the Slate skill with the selected registered MCP connection", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "slate-plugin-"));
  try {
    const id = "plugin_asdk_app_test_connection";
    const child = Bun.spawn(
      [
        process.execPath,
        new URL("../scripts/build-chatgpt-plugin.ts", import.meta.url).pathname,
        id,
      ],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited, stderr).toBe(0);
    const root = join(cwd, "dist/chatgpt-plugin");
    const catalog = JSON.parse(
      await readFile(
        join(cwd, "dist/.agents/plugins/marketplace.json"),
        "utf8",
      ),
    );
    expect(join(cwd, "dist", catalog.plugins[0].source.path)).toBe(root);
    const manifest = JSON.parse(
      await readFile(join(root, "plugin.json"), "utf8"),
    );
    expect(manifest.name).toBe("slate");
    const mapping = JSON.parse(
      await readFile(
        join(root, manifest.extensions["com.openai"].apps),
        "utf8",
      ),
    );
    expect(mapping).toEqual({ apps: { slate: { id, required: true } } });
    const skill = await readFile(join(root, "skills/vault/SKILL.md"), "utf8");
    expect(skill).toBe(
      await readFile(
        new URL("../plugins/slate/skills/vault/SKILL.md", import.meta.url),
        "utf8",
      ),
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
