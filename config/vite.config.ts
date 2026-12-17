import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));

export default defineConfig({
  root,
  plugins: [react(), tailwindcss()],
  publicDir: "public",
  build: { outDir: "dist/client", emptyOutDir: true },
  // Dev only: forward /api to the TypeScript server on :8000.
  server: { proxy: { "/api": "http://127.0.0.1:8000" } },
});
