// ESLint flat config: recommended JS + TS sets, plus the classic
// React Hooks rule pair for the client.
import { fileURLToPath } from "node:url";
import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

const basePath = fileURLToPath(new URL("..", import.meta.url));
const unusedVars = [
  "error",
  { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
];

export default tseslint.config(
  { basePath, ignores: ["dist", "test-results", "playwright-report", "node_modules"] },
  {
    basePath,
    files: ["src/client/**/*.{ts,tsx}"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: { ecmaVersion: 2024, globals: globals.browser },
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "@typescript-eslint/no-unused-vars": unusedVars,
    },
  },
  {
    basePath,
    files: [
      "src/server/**/*.ts",
      "src/shared/**/*.ts",
      "tests/**/*.ts",
      "e2e/**/*.ts",
      "scripts/**/*.ts",
      "config/*.config.ts",
      "config/eslint.config.js",
    ],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: { ecmaVersion: 2024, globals: globals.node },
    rules: { "@typescript-eslint/no-unused-vars": unusedVars },
  },
);
