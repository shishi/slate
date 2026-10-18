import { isAbsolute } from "node:path";
import { removeOutageMarker } from "./outage-marker";

const outageMarker = process.env.SLATE_E2E_OUTAGE_MARKER;
if (!outageMarker || !isAbsolute(outageMarker)) {
  throw new Error("SLATE_E2E_OUTAGE_MARKER must be an absolute path");
}

await removeOutageMarker(outageMarker);

const backend = Bun.spawn(["bun", "apps/server/src/index.ts"], {
  env: {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: "8788",
  },
  stderr: "inherit",
  stdout: "inherit",
});

let stopping = false;
const proxy = Bun.serve({
  hostname: "127.0.0.1",
  port: 8787,
  maxRequestBodySize: Infinity,
  async fetch(request) {
    let outageMode: string | undefined;
    try {
      outageMode = (await Bun.file(outageMarker).text()).trim();
    } catch (error) {
      if (
        !error ||
        typeof error !== "object" ||
        !("code" in error) ||
        error.code !== "ENOENT"
      )
        throw error;
    }
    if (outageMode !== undefined) {
      return outageMode === "network"
        ? Response.error()
        : new Response("E2E backend unavailable", { status: 503 });
    }
    const url = new URL(request.url);
    url.port = "8788";
    try {
      return await fetch(new Request(url, request));
    } catch {
      return new Response("E2E backend proxy failure", { status: 502 });
    }
  },
});

async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  proxy.stop(true);
  backend.kill("SIGTERM");
  await backend.exited;
  await removeOutageMarker(outageMarker);
}

function reportCleanupFailure(error: unknown): void {
  console.error({
    level: "error",
    message: "E2E outage marker cleanup failed",
    error,
  });
  process.exitCode = 1;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void stop().catch(reportCleanupFailure);
  });
}

void backend.exited.then(async (exitCode) => {
  if (stopping) return;
  proxy.stop(true);
  try {
    await removeOutageMarker(outageMarker);
  } catch (error) {
    reportCleanupFailure(error);
  }
  process.exitCode = exitCode === 0 ? 1 : exitCode;
});
