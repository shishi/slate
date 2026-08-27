import { mkdir } from "node:fs/promises";
import { createApp } from "../src/app";

const app = createApp({
  host: "127.0.0.1",
  port: 8787,
  vaultRoot: "/",
  stateRoot: "/",
  allowedOrigin: "http://localhost:5173",
  version: "0.1.0",
});
await mkdir("openapi", { recursive: true });
await Bun.write(
  "openapi/openapi.json",
  `${JSON.stringify(
    app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Slate API", version: "0.1.0" },
    }),
    null,
    2,
  )}\n`,
);
