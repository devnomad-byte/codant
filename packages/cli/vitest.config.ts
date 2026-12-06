import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    testTimeout: 15000,
    hookTimeout: 15000,
    fileParallelism: false,
  },
});
