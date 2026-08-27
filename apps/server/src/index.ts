import { serve } from "bun";
import { createApp } from "./app";
import { loadConfig } from "./config";

const config = loadConfig();
serve({
  fetch: createApp(config).fetch,
  hostname: config.host,
  port: config.port,
});
console.log(`Slate server listening on http://${config.host}:${config.port}`);
