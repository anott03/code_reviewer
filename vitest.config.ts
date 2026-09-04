import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/action/**/*.spec.ts", "test/contracts/**/*.spec.ts"],
    coverage: { enabled: false },
  },
});
