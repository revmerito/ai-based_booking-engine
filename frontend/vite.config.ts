import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import type { IncomingMessage } from "node:http";

// https://vitejs.dev/config/
export default defineConfig(() => ({
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: "./src/setupTests.ts",
    exclude: ["tests/e2e/**", "node_modules/**"],
  },
  server: {
    host: "::",
    port: 8080,
    proxy: {
      ...(process.env.PUBLIC_BOOKING_GO === "true"
        ? {
            "/book": {
              target: "http://127.0.0.1:8090",
              bypass(req: IncomingMessage) {
                if (/^\/book\/[^/]+\/chat(?:\?|$)/.test(req.url || "")) return "/index.html";
              },
            },
            "/booking-assets": { target: "http://127.0.0.1:8090" },
            "/api/v1/public/chat": { target: process.env.PYTHON_BACKEND_URL || "http://127.0.0.1:8000" },
            "/api/v1/public": { target: "http://127.0.0.1:8090" },
          }
        : {}),
      "/api": {
        target: "http://[IP_ADDRESS]",
        secure: false,
        ws: true,
      },
      "/static": {
        target: "http://[IP_ADDRESS]",
        changeOrigin: true,
        secure: false,
      },
    },
  },
  preview: {
    host: "0.0.0.0",
    port: 4173,
  },
  build: {
    sourcemap: false,
  },
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
}));
