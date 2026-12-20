import { isAbsolute } from "node:path";

export type ServerConfig = {
  host: string;
  port: number;
  vaultRoot: string;
  stateRoot: string;
  allowedOrigin: string;
  version: string;
  runOrigin?: string;
};

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  const vaultRoot = env.SLATE_VAULT_ROOT;
  const stateRoot = env.SLATE_STATE_ROOT;
  if (!vaultRoot || !isAbsolute(vaultRoot))
    throw new Error("SLATE_VAULT_ROOT must be an absolute path");
  if (!stateRoot || !isAbsolute(stateRoot))
    throw new Error("SLATE_STATE_ROOT must be an absolute path");
  const port = Number(env.PORT ?? "8787");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("PORT must be a valid port");
  const allowedOrigin = env.SLATE_ALLOWED_ORIGIN ?? "http://localhost:5173";
  const runOrigin = env.SLATE_RUN_ORIGIN;
  if (runOrigin) {
    const main = URL.parse(allowedOrigin);
    if (!main) throw new Error("SLATE_ALLOWED_ORIGIN must be a valid URL");
    const url = URL.parse(runOrigin);
    if (
      !url ||
      url.origin !== runOrigin ||
      !["https:", "http:"].includes(url.protocol) ||
      url.origin === main.origin
    )
      throw new Error("SLATE_RUN_ORIGIN must be a separate HTTP origin");
  }
  return {
    host: env.HOST ?? "127.0.0.1",
    port,
    vaultRoot,
    stateRoot,
    allowedOrigin,
    version: env.SLATE_VERSION ?? "0.1.0",
    ...(runOrigin ? { runOrigin } : {}),
  };
}
