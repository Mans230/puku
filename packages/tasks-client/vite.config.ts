import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

// Package-local test runs need the same error-message translations as the repo root.
export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["../shared/src/testing/i18n.ts"],
  },
});
