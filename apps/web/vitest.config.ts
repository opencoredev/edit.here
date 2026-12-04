import { defineConfig } from "vitest/config";
import { libheifNoticePlugin } from "./libheif-notice";

export default defineConfig({
  plugins: [libheifNoticePlugin(process.env)],
  test: {
    include: ["test/**/*.test.ts"],
    maxWorkers: 4,
    testTimeout: 10_000,
  },
});
