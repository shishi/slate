import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBackendProxy } from "./backend-proxy";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("tells each client to close its connection after the answer", async () => {
  const directory = await mkdtemp(join(tmpdir(), "slate-backend-proxy-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const backend = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  cleanups.push(() => backend.stop(true));
  const proxy = startBackendProxy({
    port: 0,
    backendPort: backend.port as number,
    outageMarker: join(directory, "outage"),
  });
  cleanups.push(() => proxy.stop(true));
  let received = "";
  const response = Promise.withResolvers<void>();
  // Playwright's request client keeps a connection the answer does not ask
  // it to close, and later sends on it even as the proxy closes it.
  const connection = await Bun.connect({
    hostname: "127.0.0.1",
    port: proxy.port as number,
    socket: {
      data(_socket, data) {
        received += data.toString();
        if (received.endsWith("\r\n\r\nok")) response.resolve();
      },
    },
  });
  cleanups.push(() => connection.end());
  connection.write(`GET /ok HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\n\r\n`);
  await response.promise;

  const head = received.split("\r\n\r\n")[0]?.toLowerCase() ?? "";
  expect(head.split("\r\n")).toContain("connection: close");
  expect(received.endsWith("\r\n\r\nok")).toBe(true);
});

test("serves the worker while keeping every API request away from the backend", async () => {
  const directory = await mkdtemp(join(tmpdir(), "slate-backend-proxy-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const outageMarker = join(directory, "outage");
  const received: string[] = [];
  const backend = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      received.push(new URL(request.url).pathname);
      return new Response("served");
    },
  });
  cleanups.push(() => backend.stop(true));
  const proxy = startBackendProxy({
    port: 0,
    backendPort: backend.port as number,
    outageMarker,
  });
  cleanups.push(() => proxy.stop(true));
  await writeFile(outageMarker, "network-api\n");
  await Promise.all(
    [
      ["/api/v1/content?path=file.bin", "GET"],
      ["/api/v1/operations/save", "POST"],
    ].map(async ([path, method]) => {
      let receivedBytes = "";
      const closed = Promise.withResolvers<void>();
      const socket = await Bun.connect({
        hostname: "127.0.0.1",
        port: proxy.port as number,
        socket: {
          data(_socket, bytes) {
            receivedBytes += bytes.toString();
          },
          close() {
            closed.resolve();
          },
        },
      });
      socket.write(
        `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      await closed.promise;
      expect(receivedBytes).toBe("");
    }),
  );
  expect(await (await fetch(new URL("/sw.js", proxy.url))).text()).toBe(
    "served",
  );
  expect(received).toEqual(["/sw.js"]);
});
