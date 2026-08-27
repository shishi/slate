import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";

const roots = { SLATE_VAULT_ROOT: "/vault", SLATE_STATE_ROOT: "/state" };

describe("loadConfig", () => {
  test("applies server defaults", () => {
    expect(loadConfig(roots)).toEqual({
      host: "127.0.0.1",
      port: 8787,
      vaultRoot: "/vault",
      stateRoot: "/state",
      allowedOrigin: "http://localhost:5173",
      version: "0.1.0",
    });
  });

  test("rejects relative Vault and state roots", () => {
    expect(() => loadConfig({ ...roots, SLATE_VAULT_ROOT: "vault" })).toThrow(
      "SLATE_VAULT_ROOT must be an absolute path",
    );
    expect(() => loadConfig({ ...roots, SLATE_STATE_ROOT: "state" })).toThrow(
      "SLATE_STATE_ROOT must be an absolute path",
    );
  });

  test("rejects an invalid port", () => {
    expect(() => loadConfig({ ...roots, PORT: "0" })).toThrow(
      "PORT must be a valid port",
    );
    expect(() => loadConfig({ ...roots, PORT: "not-a-port" })).toThrow(
      "PORT must be a valid port",
    );
  });
});
