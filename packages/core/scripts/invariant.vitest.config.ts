import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [`${process.env.INVARIANT_DIR ?? "test/invariants"}/**/*.test.ts`],
    setupFiles: ["test/invariants/fc-ledger.ts"],
    maxWorkers: 4,
    testTimeout: 10_000,
  },
});
