import { cp, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const [appId, ...extra] = process.argv.slice(2);
if (!appId || !/^plugin_asdk_app[_a-zA-Z0-9]+$/.test(appId) || extra.length) {
  console.error(
    "Usage: bun run plugin:build plugin_asdk_app_<registered-connection-id>",
  );
  process.exit(1);
}

const source = new URL("../plugins/slate/", import.meta.url);
const output = resolve("dist/chatgpt-plugin");
await mkdir(output, { recursive: true });
await cp(new URL("plugin.json", source), resolve(output, "plugin.json"));
await cp(new URL("skills/", source), resolve(output, "skills"), {
  recursive: true,
});
await writeFile(
  resolve(output, ".app.json"),
  `${JSON.stringify({ apps: { slate: { id: appId, required: true } } }, null, 2)}\n`,
);
const catalog = resolve("dist/.agents/plugins");
await mkdir(catalog, { recursive: true });
await writeFile(
  resolve(catalog, "marketplace.json"),
  `${JSON.stringify(
    {
      name: "slate-local",
      interface: { displayName: "Slate" },
      plugins: [
        {
          name: "slate",
          source: { source: "local", path: "./chatgpt-plugin" },
          policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
          category: "Productivity",
        },
      ],
    },
    null,
    2,
  )}\n`,
);
console.log(`Built Slate plugin: ${output}`);
