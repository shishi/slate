import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";
import { defineConfig } from "vitest/config";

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
