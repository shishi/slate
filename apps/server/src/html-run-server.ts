const CHILD_POLICY =
  "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";
const MAX_BYTES = 50 * 1024 * 1024;

const bootstrap = `
const mainOrigin = document.querySelector('script[data-main-origin]').dataset.mainOrigin;
const send = (type, message) => parent.postMessage({type, message}, mainOrigin);
let ready = false;
window.addEventListener('message', event => {
  if (!ready || event.source !== parent || event.origin !== mainOrigin || event.data?.type !== 'slate-run-start' || typeof event.data.html !== 'string') return;
  if (new TextEncoder().encode(event.data.html).byteLength > ${MAX_BYTES}) return;
  const frame = document.createElement('iframe');
  frame.title = typeof event.data.title === 'string' ? event.data.title : document.title;
  if (event.data.lang === 'ja' || event.data.lang === 'en') document.documentElement.lang = event.data.lang;
  frame.sandbox = 'allow-scripts';
  frame.referrerPolicy = 'no-referrer';
  frame.srcdoc = ${JSON.stringify(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${CHILD_POLICY}">`)} + event.data.html;
  document.body.replaceChildren(frame);
});
(async () => {
  // Creating a peer without an offer performs no network requests. The enforced
  // Connection-Allowlist filters its ICE servers before the native layer.
  if (typeof RTCPeerConnection !== 'function') throw new Error('run_browser_unsupported');
  const peer = new RTCPeerConnection({iceServers:[{urls:'stun:run-security-check.invalid:3478'}]});
  const networkBlocked = (peer.getConfiguration().iceServers ?? []).length === 0;
  peer.close();
  if (!networkBlocked) throw new Error('run_browser_unsupported');
  if (!navigator.serviceWorker) throw new Error('run_secure_context_required');
  await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  ready = true;
  send('slate-run-ready');
})().catch(error => send('slate-run-error', error.message));
`;

const worker = `
const CACHE = 'slate-run-shell-v1';
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await cache.addAll(['/', '/bootstrap.js']);
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !['/', '/bootstrap.js'].includes(url.pathname) || url.search) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const response = await fetch(event.request);
      if (!response.ok) throw new Error('run_shell_unavailable');
      await cache.put(event.request, response.clone());
      return response;
    } catch (error) {
      const cached = await cache.match(event.request);
      if (cached) return cached;
      throw error;
    }
  })());
});
`;

function mainOrigin(value: string | undefined): string {
  if (!value) throw new Error("SLATE_MAIN_ORIGIN is required");
  const url = new URL(value);
  if (url.origin !== value || !["http:", "https:"].includes(url.protocol))
    throw new Error("SLATE_MAIN_ORIGIN must be an HTTP origin");
  return url.origin;
}

export function createHtmlRunHandler(origin: string) {
  origin = mainOrigin(origin);
  const policy = `default-src 'none'; script-src 'self' 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors ${origin}`;
  const shell = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Slate HTML Run</title><style>html,body{height:100%;margin:0}iframe{width:100%;height:100%;border:0;display:block}</style><script defer src="/bootstrap.js" data-main-origin="${origin}"></script><body></body></html>`;
  return (request: Request): Response => {
    const url = new URL(request.url);
    if (!["GET", "HEAD"].includes(request.method))
      return new Response(null, {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    const asset = url.search
      ? undefined
      : (
          {
            "/": { content: shell, type: "text/html; charset=utf-8" },
            "/bootstrap.js": {
              content: bootstrap,
              type: "text/javascript; charset=utf-8",
            },
            "/sw.js": {
              content: worker,
              type: "text/javascript; charset=utf-8",
            },
          } as Record<string, { content: string; type: string }>
        )[url.pathname];
    if (!asset) return new Response(null, { status: 404 });
    return new Response(request.method === "HEAD" ? null : asset.content, {
      headers: {
        "Content-Type": asset.type,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          url.pathname === "/sw.js"
            ? "default-src 'none'; connect-src 'self'; script-src 'self'"
            : policy,
        "Connection-Allowlist": "(response-origin);webrtc=block",
        "Permissions-Policy":
          "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
      },
    });
  };
}

if (import.meta.main) {
  const origin = mainOrigin(process.env.SLATE_MAIN_ORIGIN);
  const port = Number(process.env.PORT ?? "8789");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("PORT must be a valid port");
  Bun.serve({
    hostname: process.env.HOST ?? "127.0.0.1",
    port,
    fetch: createHtmlRunHandler(origin),
  });
  console.log(`Slate HTML Run listening on port ${port}`);
}
