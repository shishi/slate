export default {
  slate: {
    input: "./openapi/openapi.json",
    output: {
      target: "./apps/web/src/api/generated.ts",
      client: "fetch",
      formatter: "biome",
      override: {
        fetch: {
          useRuntimeFetcher: true,
        },
      },
    },
  },
};
