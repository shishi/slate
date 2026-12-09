// Bun closes a connection idle for about 10 s. Playwright's request client
// keeps idle connections and reuses them, so a request it sends as one closes
// fails with "socket hang up". Each answer asks the client to close instead.
const closing = { connection: "close" };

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
          : new Response("E2E backend unavailable", {
              status: 503,
              headers: closing,
            });
      }
      const url = new URL(request.url);
      url.port = String(options.backendPort);
      let response: Response;
      try {
        response = await fetch(new Request(url, request));
      } catch {
        return new Response("E2E backend proxy failure", {
          status: 502,
          headers: closing,
        });
      }
      const headers = new Headers(response.headers);
      headers.set("connection", closing.connection);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    },
  });
}
