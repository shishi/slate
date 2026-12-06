import { generate, ident, walk } from "css-tree";
import { init, parse as parseModules } from "es-module-lexer";
import { type DefaultTreeAdapterMap, parse, serialize } from "parse5";
import { mediaTypeForPath } from "../../../../../shared/media-kind";
import { parseCss } from "./parse-css";
import { parseSrcset, serializeSrcset, vaultContentPath } from "./safe-url";

export const RUN_MAX_BYTES = 50 * 1024 * 1024;
const MAX_DEPENDENCIES = 256;
const MAX_DEPTH = 8;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
type Element = DefaultTreeAdapterMap["element"];
type Node = DefaultTreeAdapterMap["node"];

function dataUrl(bytes: Uint8Array, type: string): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return `data:${type};base64,${btoa(binary)}`;
}

function attribute(node: Element, name: string): string | undefined {
  return node.attrs.find((item) => item.name === name)?.value;
}

function setAttribute(node: Element, name: string, value: string): void {
  const item = node.attrs.find((item) => item.name === name);
  if (item) item.value = value;
  else node.attrs.push({ name, value });
}

function elementText(node: Element): string {
  return node.childNodes
    .map((child) => ("value" in child ? child.value : ""))
    .join("");
}

function setText(node: Element, value: string): void {
  node.childNodes = [{ nodeName: "#text", value, parentNode: node }];
}

export async function buildHtmlRunBundle(
  path: string,
  source: string,
  read: (path: string) => Promise<Uint8Array>,
): Promise<{ html: string; dependencies: string[] }> {
  let bytes = encoder.encode(source).byteLength;
  let expandedBytes = bytes;
  const checkSize = () => {
    if (bytes > RUN_MAX_BYTES) throw new Error("run_size_limit");
  };
  checkSize();
  const encodedUrl = (content: Uint8Array, type: string): string => {
    expandedBytes += 4 * Math.ceil(content.byteLength / 3) + type.length + 13;
    if (expandedBytes > RUN_MAX_BYTES) throw new Error("run_size_limit");
    return dataUrl(content, type);
  };
  const resources = new Map<string, Uint8Array>();
  const modules = new Map<string, Promise<void>>();
  const imports: Record<string, string> = Object.create(null);
  const alias = (path: string) => `slate-vault:${path}`;
  const resource = async (path: string, depth: number): Promise<Uint8Array> => {
    if (depth > MAX_DEPTH) throw new Error(`run_depth_limit:${path}`);
    const cached = resources.get(path);
    if (cached) return cached;
    if (resources.size >= MAX_DEPENDENCIES)
      throw new Error("run_dependency_limit");
    let value: Uint8Array;
    try {
      value = await read(path);
    } catch {
      throw new Error(`run_dependency_unavailable:${path}`);
    }
    bytes += value.byteLength;
    checkSize();
    resources.set(path, value.slice());
    return resources.get(path) as Uint8Array;
  };
  const binaryUrl = async (from: string, url: string, depth: number) => {
    const dependency = vaultContentPath(from, url);
    if (!dependency) return url;
    const fragment = url.includes("#") ? url.slice(url.indexOf("#")) : "";
    return (
      encodedUrl(
        await resource(dependency, depth),
        mediaTypeForPath(dependency),
      ) + fragment
    );
  };
  const css = async (
    source: string,
    path: string,
    depth: number,
    ancestors: Set<string>,
  ): Promise<string> => {
    const tree = parseCss(source);
    const references: Array<{ node: { value: string }; stylesheet: boolean }> =
      [];
    walk(tree, function (node) {
      if (
        node.type === "Atrule" &&
        ident.decode(node.name).toLowerCase() === "import"
      ) {
        const target =
          node.prelude?.type === "AtrulePrelude"
            ? node.prelude.children.first
            : undefined;
        if (target?.type === "Url" || target?.type === "String")
          references.push({ node: target, stylesheet: true });
        return this.skip;
      }
      if (node.type === "Url") references.push({ node, stylesheet: false });
    });
    for (const { node, stylesheet } of references) {
      const dependency = vaultContentPath(path, node.value);
      if (!dependency) continue;
      if (stylesheet) {
        if (ancestors.has(dependency))
          throw new Error(`run_css_cycle:${dependency}`);
        const text = decoder.decode(await resource(dependency, depth + 1));
        node.value = encodedUrl(
          encoder.encode(
            await css(
              text,
              dependency,
              depth + 1,
              new Set(ancestors).add(dependency),
            ),
          ),
          "text/css",
        );
      } else node.value = await binaryUrl(path, node.value, depth + 1);
    }
    return generate(tree);
  };
  await init;
  const javascript = async (
    source: string,
    path: string,
    depth: number,
  ): Promise<string> => {
    const [references] = parseModules(source);
    const edits: Array<{ start: number; end: number; value: string }> = [];
    for (const reference of references) {
      if (reference.d === -2) continue; // import.meta is not a dependency.
      if (reference.n === undefined)
        throw new Error(`run_dynamic_import:${path}`);
      const dependency = vaultContentPath(path, reference.n);
      if (!dependency) continue; // External imports remain subject to the child CSP.
      await module(dependency, depth + 1);
      edits.push({
        start: reference.d >= 0 ? reference.s : reference.s - 1,
        end: reference.d >= 0 ? reference.e : reference.e + 1,
        value: JSON.stringify(alias(dependency)).replaceAll("<", "\\u003c"),
      });
    }
    for (const edit of edits.sort((a, b) => b.start - a.start))
      source =
        source.slice(0, edit.start) + edit.value + source.slice(edit.end);
    return source;
  };
  const module = async (path: string, depth: number): Promise<void> => {
    if (modules.has(path)) return;
    const pending = (async () => {
      const content = await resource(path, depth);
      if (path.toLowerCase().endsWith(".json"))
        imports[alias(path)] = encodedUrl(content, "application/json");
      else
        imports[alias(path)] = encodedUrl(
          encoder.encode(
            await javascript(decoder.decode(content), path, depth),
          ),
          "text/javascript",
        );
    })();
    modules.set(path, pending);
    await pending;
  };
  const document = parse(source);
  const visit = async (node: Node): Promise<void> => {
    if ("tagName" in node) {
      node.attrs = node.attrs.filter(
        (item) =>
          !["integrity", "crossorigin"].includes(item.name) &&
          (item.name !== "srcset" || ["img", "source"].includes(node.tagName)),
      );
      if (node.tagName === "script") {
        const type = attribute(node, "type")?.toLowerCase();
        if (type === "importmap") setText(node, "{}");
        else {
          const src = attribute(node, "src");
          const dependency = src ? vaultContentPath(path, src) : null;
          if (dependency) {
            if (type === "module") {
              await module(dependency, 1);
              setAttribute(node, "src", imports[alias(dependency)]);
            } else
              setAttribute(
                node,
                "src",
                encodedUrl(
                  encoder.encode(
                    await javascript(
                      decoder.decode(await resource(dependency, 1)),
                      dependency,
                      1,
                    ),
                  ),
                  "text/javascript",
                ),
              );
          } else if (
            !src &&
            (!type ||
              ["module", "text/javascript", "application/javascript"].includes(
                type,
              ))
          )
            setText(node, await javascript(elementText(node), path, 0));
        }
      } else if (node.tagName === "style")
        setText(node, await css(elementText(node), path, 0, new Set()));
      else if (
        node.tagName === "link" &&
        attribute(node, "rel")
          ?.toLowerCase()
          .split(/\s+/)
          .includes("stylesheet")
      ) {
        const href = attribute(node, "href");
        const dependency = href ? vaultContentPath(path, href) : null;
        if (dependency)
          setAttribute(
            node,
            "href",
            encodedUrl(
              encoder.encode(
                await css(
                  decoder.decode(await resource(dependency, 1)),
                  dependency,
                  1,
                  new Set([dependency]),
                ),
              ),
              "text/css",
            ),
          );
      } else if (
        ["img", "audio", "video", "source", "track", "input"].includes(
          node.tagName,
        )
      ) {
        const srcset = attribute(node, "srcset");
        if (srcset) {
          // Alternative resolutions are optional: a missing candidate is dropped instead of stopping
          // the run, as long as size and dependency limits still apply.
          const candidates = [];
          for (const { url, descriptor } of parseSrcset(srcset)) {
            try {
              candidates.push({
                url: await binaryUrl(path, url, 1),
                descriptor,
              });
            } catch (error) {
              if (
                !(error instanceof Error) ||
                !error.message.startsWith("run_dependency_unavailable:")
              )
                throw error;
            }
          }
          setAttribute(node, "srcset", serializeSrcset(candidates));
        }
        for (const name of ["src", "poster"]) {
          const url = attribute(node, name);
          if (url) setAttribute(node, name, await binaryUrl(path, url, 1));
        }
      }
      const style = attribute(node, "style");
      if (style) {
        const wrapped = await css(`x{${style}}`, path, 0, new Set());
        setAttribute(
          node,
          "style",
          wrapped.slice(wrapped.indexOf("{") + 1, -1),
        );
      }
    }
    if ("childNodes" in node)
      for (const child of node.childNodes) await visit(child);
    if ("content" in node) await visit(node.content);
  };
  await visit(document);
  await Promise.all(modules.values());
  const htmlNode = document.childNodes.find(
    (node): node is Element => "tagName" in node && node.tagName === "html",
  );
  const head = htmlNode?.childNodes.find(
    (node): node is Element => "tagName" in node && node.tagName === "head",
  );
  if (head && Object.keys(imports).length) {
    const importMap = parse(
      `<script type="importmap">${JSON.stringify({ imports }).replaceAll("<", "\\u003c")}</script>`,
    );
    const mapHtml = importMap.childNodes.find(
      (node): node is Element => "tagName" in node && node.tagName === "html",
    );
    const mapHead = mapHtml?.childNodes.find(
      (node): node is Element => "tagName" in node && node.tagName === "head",
    );
    if (mapHead)
      for (const node of mapHead.childNodes) {
        node.parentNode = head;
        head.childNodes.unshift(node);
      }
  }
  const html = serialize(document);
  // Base64 and repeated CSS references must also fit in the delivered artifact.
  if (encoder.encode(html).byteLength > RUN_MAX_BYTES)
    throw new Error("run_size_limit");
  return { html, dependencies: [...resources.keys()] };
}
