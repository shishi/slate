import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { type DefaultTreeAdapterMap, parse } from "parse5";

export type LinkMetadata = {
  title: string;
  cardTitle?: string;
  description?: string;
  image?: string;
  siteName?: string;
};

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3],
] as const)
  blocked.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["::", 96],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  blocked.addSubnet(address, prefix, "ipv6");

function webUrl(value: string): URL {
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error("invalid_link_url");
  }
  return url;
}

export function parseLinkMetadata(html: string, url: URL): LinkMetadata {
  const document = parse(html);
  const meta = new Map<string, string>();
  let title = "";
  const clean = (text: string) => text.replace(/\s+/gu, " ").trim();
  const visit = (node: DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node) {
      if (node.tagName === "title" && !title) {
        title = clean(
          node.childNodes
            .map((child) => ("value" in child ? child.value : ""))
            .join(""),
        );
      }
      if (node.tagName === "meta") {
        const attributes = new Map(
          node.attrs.map(({ name, value }) => [name, value]),
        );
        const key = (
          attributes.get("property") || attributes.get("name")
        )?.toLowerCase();
        const content = clean(attributes.get("content") ?? "");
        if (key && content && !meta.has(key)) meta.set(key, content);
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child);
  };
  visit(document);
  const ogTitle = meta.get("og:title");
  let image: string | undefined;
  try {
    const rawImage = meta.get("og:image:secure_url") || meta.get("og:image");
    if (rawImage) image = webUrl(new URL(rawImage, url).href).href;
  } catch {
    /* Omit unusable image metadata. */
  }
  return {
    title: (title || ogTitle || url.hostname).slice(0, 1000),
    cardTitle: (ogTitle || title || url.hostname).slice(0, 1000),
    ...(meta.get("og:description") || meta.get("description")
      ? {
          description: (
            meta.get("og:description") || meta.get("description")
          )?.slice(0, 2000),
        }
      : {}),
    ...(image ? { image } : {}),
    siteName: (meta.get("og:site_name") || url.hostname).slice(0, 200),
  };
}

export async function fetchLinkMetadata(value: string): Promise<LinkMetadata> {
  let url = webUrl(value);
  const signal = AbortSignal.timeout(8000);
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    signal.throwIfAborted();
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(hostname)
      ? [{ address: hostname, family: isIP(hostname) }]
      : await Promise.race([
          lookup(hostname, { all: true }),
          new Promise<never>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          ),
        ]);
    signal.throwIfAborted();
    if (
      !addresses.length ||
      addresses.some(({ address, family }) =>
        blocked.check(address, family === 6 ? "ipv6" : "ipv4"),
      )
    ) {
      throw new Error("link_address_forbidden");
    }
    const address = addresses[0];
    const result = await new Promise<{ location?: string; html?: string }>(
      (resolve, reject) => {
        const request = (
          url.protocol === "https:" ? httpsRequest : httpRequest
        )(
          url,
          {
            signal,
            // Use exactly the validated address; do not resolve again at connection time.
            lookup: (_hostname, options, callback) => {
              if (typeof options === "object" && options.all)
                callback(null, [address]);
              else callback(null, address.address, address.family);
            },
            family: address.family,
            headers: {
              Accept: "text/html,application/xhtml+xml",
              "Accept-Encoding": "identity",
              "User-Agent": "Slate-Link-Preview/1.0",
            },
          },
          (response) => {
            if (
              [301, 302, 303, 307, 308].includes(response.statusCode ?? 0) &&
              response.headers.location
            ) {
              resolve({ location: response.headers.location });
              response.destroy();
              return;
            }
            if (
              (response.statusCode ?? 500) >= 400 ||
              !/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(
                response.headers["content-type"] ?? "",
              )
            ) {
              response.destroy();
              reject(new Error("link_metadata_unavailable"));
              return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            response.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > 1024 * 1024) {
                request.destroy(new Error("link_page_too_large"));
                return;
              }
              chunks.push(chunk);
            });
            response.on("error", reject);
            response.on("end", () => {
              const bytes = Buffer.concat(chunks);
              const charset =
                /charset\s*=\s*["']?([^\s;"']+)/i.exec(
                  response.headers["content-type"] ?? "",
                )?.[1] ??
                /<meta\b[^>]*charset\s*=\s*["']?([^\s;"'/>]+)/i.exec(
                  bytes.subarray(0, 1024).toString("ascii"),
                )?.[1] ??
                "utf-8";
              try {
                resolve({ html: new TextDecoder(charset).decode(bytes) });
              } catch {
                resolve({ html: bytes.toString("utf8") });
              }
            });
          },
        );
        request.on("error", reject);
        request.end();
      },
    );
    if (result.location) {
      url = webUrl(new URL(result.location, url).href);
      continue;
    }
    return parseLinkMetadata(result.html ?? "", url);
  }
  throw new Error("link_redirect_limit");
}
