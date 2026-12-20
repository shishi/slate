import { defineConfig } from "orval";

export default defineConfig({
  slate: {
    input: "./openapi/openapi.json",
    output: {
      target: "./apps/web/src/api/generated.ts",
      client: "fetch",
      formatter: "biome",
      override: {
        transformer(operation) {
          for (const response of operation.response.types.success) {
            if (response.key === "204" && response.value === "void") {
              response.value = "undefined";
            }
          }
          return operation;
        },
        fetch: {
          useRuntimeFetcher: true,
        },
      },
    },
  },
});
