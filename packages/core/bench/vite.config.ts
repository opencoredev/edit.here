import path from "node:path";

// Bundles the bench into one Node script, dependencies included, so it runs without a loader.
// A plain object: vite is a dependency of apps/web, not of this package.
export default {
  logLevel: "warn",
  build: {
    ssr: path.join(import.meta.dirname, "core.bench.ts"),
    outDir: process.env.BENCH_DIR ?? "bench-dist",
    emptyOutDir: true,
    target: "node22",
    minify: false,
    rolldownOptions: { output: { entryFileNames: "core.bench.mjs" } },
  },
  ssr: { noExternal: true },
};
