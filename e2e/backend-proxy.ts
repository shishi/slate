/**
 * The address the browser reaches in E2E runs. It forwards to the backend
 * unless the outage marker file asks for a failed network or a 503.
 */
export function startBackendProxy(options: {
  port: number;
  backendPort: number;
  outageMarker: string;
}) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: options.port,
    maxRequestBodySize: Infinity,
    // Bun closes a connection idle for about 10 s. Playwright's request client
    // keeps idle connections with no limit and reuses them, so a request sent
    // as one closes fails with "socket hang up". Leave closing to the client.
    idleTimeout: 0,
    async fetch(request) {
      let outageMode: string | undefined;
      try {
        outageMode = (await Bun.file(options.outageMarker).text()).trim();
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
      url.port = String(options.backendPort);
      try {
        return await fetch(new Request(url, request));
      } catch {
        return new Response("E2E backend proxy failure", { status: 502 });
      }
    },
  });
}
