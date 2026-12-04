import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, "test/invariant-score-fixtures/**"],
    maxWorkers: 4,
    testTimeout: 10_000,
  },
});
