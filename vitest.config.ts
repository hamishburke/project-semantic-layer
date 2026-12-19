import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    alias: { obsidian: new URL("./tests/smoke/obsidian-mock.ts", import.meta.url).pathname },
    exclude: ["tests/fixtures/**", "node_modules/**"],
    environment: "node",
  },
});
