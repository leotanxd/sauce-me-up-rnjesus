import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: fileURLToPath(new URL("..", import.meta.url)),
  test: {
    globals: false,
    projects: [
      {
        plugins: [react()],
        test: {
          name: "client",
          environment: "jsdom",
          setupFiles: ["./src/client/test/setup.ts"],
          include: ["src/client/**/*.test.{ts,tsx}"],
        },
      },
      {
        test: {
          name: "server",
          environment: "node",
          include: ["tests/**/*.test.ts", "src/server/**/*.test.ts", "src/shared/**/*.test.ts"],
        },
      },
    ],
  },
});
