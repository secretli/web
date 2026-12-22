/// <reference types="vitest/config" />
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:8080",
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    exclude: ["e2e/**", "node_modules/**"],
    // Deriving a key from a password is meant to take long, and with coverage
    // takes seconds: the tests use Node's scrypt. An alias reaches into the
    // format library only when Vite transforms that too.
    alias: {
      "@noble/hashes/scrypt.js": fileURLToPath(
        new URL("./src/lib/__tests__/nodeScrypt.ts", import.meta.url),
      ),
    },
    server: { deps: { inline: [/@secretli\/format/] } },
    coverage: { provider: "v8", reporter: ["text", "lcov"] },
  },
});
