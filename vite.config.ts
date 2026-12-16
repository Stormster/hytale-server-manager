import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    clearMocks: true,
    restoreMocks: true,
    unstubGlobals: true,
  },
  // Tailwind 4 runs as a Vite plugin; an empty inline config stops Vite from looking for a
  // postcss.config.js in parent folders.
  css: { postcss: {} },
  clearScreen: false,
  build: {
    // Tauri's guidance: WebView2 on Windows, WebKit elsewhere (macOS, WebKitGTK).
    target: process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome105" : "safari13",
    rolldownOptions: {
      // Some modules are imported both statically and dynamically on purpose (lazy Tauri
      // calls); the dynamic import then stays in the main chunk, which is harmless.
      checks: { ineffectiveDynamicImport: false },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
