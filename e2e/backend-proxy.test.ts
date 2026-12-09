import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBackendProxy } from "./backend-proxy";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("answers a request on a connection left idle past ten seconds", async () => {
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
  let closed = false;
  // Playwright's request client keeps idle connections with no time limit
  // and sends its next request on one of them.
  const connection = await Bun.connect({
    hostname: "127.0.0.1",
    port: proxy.port as number,
    socket: {
      data(_socket, data) {
        received += data.toString();
      },
      close() {
        closed = true;
      },
    },
  });
  cleanups.push(() => connection.end());
  const answers = () => received.split("HTTP/1.1 200 OK").length - 1;
  const request = `GET /ok HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\n\r\n`;
  connection.write(request);
  while (answers() < 1) await Bun.sleep(10);

  await Bun.sleep(12_000);
  connection.write(request);
  while (answers() < 2 && !closed) await Bun.sleep(10);

  expect({ closed, answers: answers() }).toEqual({ closed: false, answers: 2 });
}, 20_000);
