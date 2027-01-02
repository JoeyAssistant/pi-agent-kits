import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["extensions/pi-mesh/test/**/*.test.ts", "extensions/quota-guard/test/**/*.test.ts", "extensions/model-switch/test/**/*.test.ts", "extensions/pi-spawn/test/**/*.test.ts", "extensions/pi-schedule/test/**/*.test.ts"],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    reporters: ["default"],
  },
});
