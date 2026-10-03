import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";
import { defineConfig } from "vitest/config";

const pdfRoot = new URL("./node_modules/pdfjs-dist/", import.meta.url);
const pdfAssets = new Map<string, URL>(
  ["cmaps", "standard_fonts", "wasm", "iccs"].flatMap((directory) =>
    readdirSync(new URL(`${directory}/`, pdfRoot))
      .filter((name) => !name.startsWith("quickjs-eval"))
      .map(
        (name) =>
          [
            `/${directory}/${name}`,
            new URL(`${directory}/${name}`, pdfRoot),
          ] as const,
      ),
  ),
);

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "codemirror-languages",
              test: /node_modules[\\/]@codemirror[\\/]lang-(?:html|markdown)[\\/]/,
              priority: 1,
              includeDependenciesRecursively: false,
            },
            {
              name: "codemirror",
              test: /node_modules[\\/](?:@codemirror|@lezer|crelt|style-mod|w3c-keyname)[\\/]/,
            },
            {
              name: "preview",
              test: /node_modules[\\/](?:dompurify|hast-util|mdast-util|micromark|react-markdown|rehype-|remark-|unified|unist-util|vfile)/,
            },
            {
              name: "react",
              test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
            },
          ],
        },
      },
    },
  },
  plugins: [
    {
      name: "pdf-assets",
      configureServer(server) {
        server.middlewares.use("/pdf-assets", (request, response, next) => {
          const source = pdfAssets.get((request.url ?? "").split("?")[0] ?? "");
          if (!source) return next();
          response.setHeader(
            "Content-Type",
            source.pathname.endsWith(".wasm")
              ? "application/wasm"
              : source.pathname.endsWith(".js")
                ? "text/javascript"
                : "application/octet-stream",
          );
          response.end(readFileSync(source));
        });
      },
      generateBundle() {
        for (const [path, source] of pdfAssets)
          this.emitFile({
            type: "asset",
            fileName: `pdf-assets${path}`,
            source: readFileSync(source),
          });
      },
    },
    react(),
    VitePWA({
      registerType: "prompt",
      injectRegister: false,
      manifest: {
        name: "Slate ローカル Vault エディター",
        short_name: "Slate",
        description: "ローカル Vault をオフラインでも編集できるエディター",
        lang: "ja",
        start_url: "/",
        display: "standalone",
        background_color: "#17191d",
        theme_color: "#17191d",
        share_target: {
          action: "/share-target",
          method: "POST",
          enctype: "multipart/form-data",
          params: { files: [{ name: "files", accept: ["*/*"] }] },
        },
        icons: [
          {
            src: "/icon.svg",
            sizes: "any",
            type: "image/svg+xml",
            purpose: "any maskable",
          },
        ],
      },
      workbox: {
        importScripts: ["/share-target.js", "/vault-content.js"],
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        navigateFallback: "index.html",
        globPatterns: ["**/*.{css,html,js,svg,woff2}"],
      },
    }),
  ],
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8787",
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
  },
});
